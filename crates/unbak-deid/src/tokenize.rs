//! Deterministic HMAC-SHA256 tokenization and joint mixed-radix Feistel format-preserving
//! encryption (FPE).

use std::borrow::Borrow;
use std::collections::HashMap;
use std::collections::hash_map::Entry;
use std::fmt::{self, Write as _};
use std::hash::{Hash, Hasher};
use std::sync::Arc;

use arrow_array::builder::{
    FixedSizeBinaryBuilder, GenericBinaryBuilder, GenericStringBuilder, PrimitiveBuilder,
};
use arrow_array::types::{
    ArrowPrimitiveType, Int8Type, Int16Type, Int32Type, Int64Type, UInt8Type,
};
use arrow_array::{
    Array, ArrayRef, FixedSizeBinaryArray, GenericBinaryArray, GenericStringArray, OffsetSizeTrait,
    PrimitiveArray,
};
use arrow_schema::DataType;
use unbak_core::{SecretBytes, Sensitive};
use unbak_policy::EntityType;
use unbak_types::LogicalType;
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

use crate::downcast;
use crate::entity::{DOMAIN_FPE, DOMAIN_TOKENIZE, FramedHmacPrefix, write_hex_lower};
use crate::error::{DeidError, Result};

/// Number of Feistel rounds used for format-preserving mixed-radix permutations.
const FEISTEL_ROUNDS: u8 = 8;

/// Maximum number of distinct `(fpe_prefix, skeleton)` entries cached per batch.
///
/// Bounding the cache prevents unbounded memory growth on free-text columns with high-cardinality
/// format skeletons while capturing all skeletons on structured columns (typically 1–5 formats).
const MAX_FPE_SKELETON_CACHE_ENTRIES: usize = 64;

/// Precompiled HMAC-SHA256 prefixes for a single `ColumnRule::Tokenize` rule.
///
/// Built once per column/conditional rule in `DeidTransform::from_plan` and reused across all
/// streaming Arrow batches, avoiding repeated `HmacSha256::new_from_slice` key-schedule setup.
/// Underlying HMAC states zeroize on drop via `hmac/zeroize`, and `Debug` is redacted.
pub(crate) struct CompiledTokenizePlan {
    tok_prefix: FramedHmacPrefix,
    fpe_prefix: Option<FramedHmacPrefix>,
}

impl fmt::Debug for CompiledTokenizePlan {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CompiledTokenizePlan")
            .field("tok_prefix", &self.tok_prefix)
            .field("fpe_prefix", &self.fpe_prefix)
            .finish()
    }
}

impl CompiledTokenizePlan {
    /// Precompute the tokenization (and optional FPE) `FramedHmacPrefix` states for `entity_type`.
    #[must_use]
    pub(crate) fn compile(
        entity_type: &EntityType,
        key: &SecretBytes,
        format_preserving: bool,
    ) -> Self {
        let entity_tag = entity_type.domain_tag().as_bytes();
        let tok_prefix = FramedHmacPrefix::new(key, DOMAIN_TOKENIZE).with_part(entity_tag);
        let fpe_prefix =
            format_preserving.then(|| FramedHmacPrefix::new(key, DOMAIN_FPE).with_part(entity_tag));
        Self {
            tok_prefix,
            fpe_prefix,
        }
    }
}

/// Zeroizing map key wrapping an FPE format skeleton string with zero-allocation `&str` lookup.
struct ZeroizingSkeletonKey(Zeroizing<String>);

impl PartialEq for ZeroizingSkeletonKey {
    fn eq(&self, other: &Self) -> bool {
        self.0.as_str() == other.0.as_str()
    }
}

impl Eq for ZeroizingSkeletonKey {}

impl Hash for ZeroizingSkeletonKey {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.0.as_str().hash(state);
    }
}

impl Borrow<str> for ZeroizingSkeletonKey {
    fn borrow(&self) -> &str {
        self.0.as_str()
    }
}

/// Cached HMAC-SHA256 midstates for one `(fpe_prefix, skeleton)` pair.
struct CachedFpeSkeleton {
    /// Midstate after `(key, DOMAIN_FPE, entity_type, skeleton)` for single-symbol inputs (`n == 1`).
    tweak_prefix: FramedHmacPrefix,
    /// Midstates after `(key, DOMAIN_FPE, entity_type, skeleton, round)` for all 8 Feistel rounds.
    round_prefixes: [FramedHmacPrefix; FEISTEL_ROUNDS as usize],
}

impl CachedFpeSkeleton {
    fn new(fpe_prefix: &FramedHmacPrefix, skeleton: &str) -> Self {
        let tweak_prefix = fpe_prefix.with_part(skeleton.as_bytes());
        let round_prefixes = std::array::from_fn(|round| {
            let round_byte = [u8::try_from(round).unwrap_or(0)];
            tweak_prefix.with_part(&round_byte)
        });
        Self {
            tweak_prefix,
            round_prefixes,
        }
    }
}

struct PrefixSkeletonBucket {
    prefix_ptr: usize,
    entries: HashMap<ZeroizingSkeletonKey, CachedFpeSkeleton>,
}

/// Bounded per-batch cache of FPE skeleton and Feistel round HMAC midstates.
///
/// Entries are partitioned by the `fpe_prefix` address so a shared `SemiStructuredScratch` never
/// reuses cached midstates across distinct FPE rules and does not thrash when multiple FPE leaf
/// rules execute within the same document. Total entries across all prefixes are capped at
/// [`MAX_FPE_SKELETON_CACHE_ENTRIES`], and all skeleton keys and HMAC states zeroize on drop.
#[derive(Default)]
struct FpeSkeletonCache {
    buckets: Vec<PrefixSkeletonBucket>,
    total_entries: usize,
}

impl FpeSkeletonCache {
    fn get(&self, fpe_prefix: &FramedHmacPrefix, skeleton: &str) -> Option<&CachedFpeSkeleton> {
        let prefix_ptr = std::ptr::from_ref(fpe_prefix).addr();
        let bucket = self
            .buckets
            .iter()
            .find(|bucket| bucket.prefix_ptr == prefix_ptr)?;
        bucket.entries.get(skeleton)
    }

    fn insert(
        &mut self,
        fpe_prefix: &FramedHmacPrefix,
        skeleton: &str,
    ) -> Option<&CachedFpeSkeleton> {
        let prefix_ptr = std::ptr::from_ref(fpe_prefix).addr();
        if let Some(bucket_idx) = self
            .buckets
            .iter()
            .position(|bucket| bucket.prefix_ptr == prefix_ptr)
        {
            if self.total_entries >= MAX_FPE_SKELETON_CACHE_ENTRIES {
                return self.buckets[bucket_idx].entries.get(skeleton);
            }
            let key = ZeroizingSkeletonKey(Zeroizing::new(skeleton.to_owned()));
            return Some(match self.buckets[bucket_idx].entries.entry(key) {
                Entry::Occupied(entry) => entry.into_mut(),
                Entry::Vacant(entry) => {
                    self.total_entries += 1;
                    entry.insert(CachedFpeSkeleton::new(fpe_prefix, skeleton))
                }
            });
        }
        if self.total_entries >= MAX_FPE_SKELETON_CACHE_ENTRIES {
            return None;
        }
        let key = ZeroizingSkeletonKey(Zeroizing::new(skeleton.to_owned()));
        let mut entries = HashMap::new();
        entries.insert(key, CachedFpeSkeleton::new(fpe_prefix, skeleton));
        self.total_entries += 1;
        self.buckets.push(PrefixSkeletonBucket {
            prefix_ptr,
            entries,
        });
        self.buckets
            .last()
            .and_then(|bucket| bucket.entries.get(skeleton))
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.total_entries
    }
}

impl Zeroize for FpeSkeletonCache {
    fn zeroize(&mut self) {
        self.buckets.clear();
        self.total_entries = 0;
    }
}

impl Drop for FpeSkeletonCache {
    fn drop(&mut self) {
        self.zeroize();
    }
}

impl ZeroizeOnDrop for FpeSkeletonCache {}

/// Plaintext-derived working buffers for a single FPE Feistel evaluation.
#[derive(Default, Zeroize, ZeroizeOnDrop)]
struct FpeWorkScratch {
    sym_vals: Vec<u8>,
    sym_radices: Vec<u8>,
    skeleton: String,
    left_vals: Vec<u8>,
    left_radices: Vec<u8>,
    right_vals: Vec<u8>,
    right_radices: Vec<u8>,
    prf_buf: Vec<u8>,
}

/// Reusable scratch buffers and bounded skeleton prefix cache for format-preserving Feistel
/// tokenization.
///
/// All buffers holding plaintext-derived symbols, skeletons, PRF masks, and cached HMAC prefixes
/// are automatically zeroized on drop.
#[derive(Default, Zeroize, ZeroizeOnDrop)]
pub(crate) struct FpeScratch {
    work: FpeWorkScratch,
    skeleton_cache: FpeSkeletonCache,
    pub(crate) out: String,
}

/// Deterministically tokenize an Arrow array using length-prefixed, domain-separated
/// `HMAC-SHA256(key, DOMAIN_TOKENIZE, [entity_type, value])`.
///
/// When `format_preserving` is `true` on `Utf8`/`LargeUtf8`, applies a deterministic, bijective
/// joint mixed-radix Feistel FPE permutation across all ASCII alphanumeric positions while
/// preserving separators and exact character length. Inputs containing any non-ASCII character
/// fall back to full HMAC tokenization so non-ASCII characters never leak verbatim.
///
/// # Errors
/// Returns [`DeidError::UnsupportedType`] or [`DeidError::Arrow`].
pub fn tokenize_array(
    column: &str,
    array: &dyn Array,
    logical_type: &LogicalType,
    entity_type: &EntityType,
    key: &SecretBytes,
    format_preserving: bool,
) -> Result<ArrayRef> {
    let plan = CompiledTokenizePlan::compile(entity_type, key, format_preserving);
    tokenize_array_compiled(column, array, logical_type, &plan)
}

/// Execute tokenization over an Arrow array using a precompiled [`CompiledTokenizePlan`].
pub(crate) fn tokenize_array_compiled(
    column: &str,
    array: &dyn Array,
    logical_type: &LogicalType,
    plan: &CompiledTokenizePlan,
) -> Result<ArrayRef> {
    let n = array.len();
    let tok_prefix = &plan.tok_prefix;

    match array.data_type() {
        DataType::Utf8 => {
            tokenize_utf8_array::<i32>(column, array, tok_prefix, plan.fpe_prefix.as_ref())
        }
        DataType::LargeUtf8 => {
            tokenize_utf8_array::<i64>(column, array, tok_prefix, plan.fpe_prefix.as_ref())
        }
        DataType::Int32 => {
            tokenize_int_array::<Int32Type>(column, array, tok_prefix, digest_to_positive_i32)
        }
        DataType::Int64 => {
            tokenize_int_array::<Int64Type>(column, array, tok_prefix, digest_to_positive_i64)
        }
        DataType::Int16 => {
            tokenize_int_array::<Int16Type>(column, array, tok_prefix, digest_to_positive_i16)
        }
        DataType::Int8 => {
            tokenize_int_array::<Int8Type>(column, array, tok_prefix, digest_to_positive_i8)
        }
        DataType::UInt8 => {
            tokenize_int_array::<UInt8Type>(column, array, tok_prefix, |digest| digest[0])
        }
        DataType::Binary => tokenize_binary_array::<i32>(column, array, tok_prefix),
        DataType::LargeBinary => tokenize_binary_array::<i64>(column, array, tok_prefix),
        DataType::FixedSizeBinary(width) => {
            let typed = downcast::<FixedSizeBinaryArray>(array, column, "tokenize")?;
            let byte_width = usize::try_from(*width).map_err(|_| DeidError::UnsupportedType {
                column: column.to_owned(),
                operation: "tokenize",
                data_type: format!("FixedSizeBinary({width})"),
            })?;
            let mut builder = FixedSizeBinaryBuilder::with_capacity(n, *width);
            let mut out_buf = Vec::with_capacity(byte_width);
            for i in 0..n {
                if typed.is_null(i) {
                    builder.append_null();
                } else {
                    let val = Sensitive::new(typed.value(i));
                    expand_digest_into(tok_prefix, val.expose_secret(), byte_width, &mut out_buf);
                    if *logical_type == LogicalType::Uuid && out_buf.len() == 16 {
                        // Set RFC 4122 version 4 and variant bits for valid synthetic UUIDs.
                        out_buf[6] = (out_buf[6] & 0x0F) | 0x40;
                        out_buf[8] = (out_buf[8] & 0x3F) | 0x80;
                    }
                    builder
                        .append_value(&out_buf)
                        .map_err(|err| DeidError::arrow("tokenize_fixed_size_binary", &err))?;
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        other => Err(DeidError::UnsupportedType {
            column: column.to_owned(),
            operation: "tokenize",
            data_type: format!("{other:?}"),
        }),
    }
}

fn tokenize_utf8_array<O: OffsetSizeTrait>(
    column: &str,
    array: &dyn Array,
    tok_prefix: &FramedHmacPrefix,
    fpe_prefix: Option<&FramedHmacPrefix>,
) -> Result<ArrayRef> {
    let n = array.len();
    let typed = downcast::<GenericStringArray<O>>(array, column, "tokenize")?;
    let mut builder = GenericStringBuilder::<O>::with_capacity(n, n.saturating_mul(28));
    if let Some(fpe_prefix) = fpe_prefix {
        let mut scratch = FpeScratch::default();
        for i in 0..n {
            if typed.is_null(i) {
                builder.append_null();
            } else {
                let val = Sensitive::new(typed.value(i));
                fpe_tokenize_str_into(val.expose_secret(), tok_prefix, fpe_prefix, &mut scratch);
                builder.append_value(&scratch.out);
            }
        }
    } else {
        let mut out_buf = String::with_capacity(28);
        for i in 0..n {
            if typed.is_null(i) {
                builder.append_null();
            } else {
                let val = Sensitive::new(typed.value(i));
                tokenize_str_into(val.expose_secret(), tok_prefix, &mut out_buf);
                builder.append_value(&out_buf);
            }
        }
    }
    Ok(Arc::new(builder.finish()))
}

fn tokenize_int_array<T: ArrowPrimitiveType>(
    column: &str,
    array: &dyn Array,
    tok_prefix: &FramedHmacPrefix,
    map_digest: fn(&[u8; 32]) -> T::Native,
) -> Result<ArrayRef>
where
    T::Native: std::fmt::Display,
{
    let n = array.len();
    let typed = downcast::<PrimitiveArray<T>>(array, column, "tokenize")?;
    let mut builder = PrimitiveBuilder::<T>::with_capacity(n);
    let mut norm_buf = Zeroizing::new(String::with_capacity(24));
    for i in 0..n {
        if typed.is_null(i) {
            builder.append_null();
        } else {
            norm_buf.clear();
            let _ = write!(&mut *norm_buf, "{}", typed.value(i));
            let digest = tok_prefix.finalize_with(&[norm_buf.as_bytes()]);
            builder.append_value(map_digest(&digest));
        }
    }
    Ok(Arc::new(builder.finish()))
}

fn tokenize_binary_array<O: OffsetSizeTrait>(
    column: &str,
    array: &dyn Array,
    tok_prefix: &FramedHmacPrefix,
) -> Result<ArrayRef> {
    let n = array.len();
    let typed = downcast::<GenericBinaryArray<O>>(array, column, "tokenize")?;
    let mut builder = GenericBinaryBuilder::<O>::with_capacity(n, n.saturating_mul(32));
    for i in 0..n {
        if typed.is_null(i) {
            builder.append_null();
        } else {
            let val = Sensitive::new(typed.value(i));
            let digest = tok_prefix.finalize_with(&[val.expose_secret()]);
            builder.append_value(digest);
        }
    }
    Ok(Arc::new(builder.finish()))
}

/// Deterministically tokenize a single string value.
///
/// - When `format_preserving == false`, returns `"tok_<24 lowercase hex chars>"` derived from
///   `HMAC-SHA256(key, DOMAIN_TOKENIZE, [entity_type, value])` (96-bit collision-resistant token).
/// - When `format_preserving == true`, preserves ASCII punctuation, separators, and character
///   classes via a deterministic joint mixed-radix Feistel FPE permutation over all ASCII
///   alphanumeric positions. Strings containing any non-ASCII character fall back to standard
///   HMAC tokenization (`"tok_..."`) so non-ASCII characters never leak verbatim.
#[must_use]
pub fn tokenize_str(
    value: &str,
    entity_type: &EntityType,
    key: &SecretBytes,
    format_preserving: bool,
) -> String {
    let entity_tag = entity_type.domain_tag().as_bytes();
    let tok_prefix = FramedHmacPrefix::new(key, DOMAIN_TOKENIZE).with_part(entity_tag);
    if format_preserving {
        let fpe_prefix = FramedHmacPrefix::new(key, DOMAIN_FPE).with_part(entity_tag);
        let mut scratch = FpeScratch::default();
        fpe_tokenize_str_into_uncached(value, &tok_prefix, &fpe_prefix, &mut scratch);
        return std::mem::take(&mut scratch.out);
    }
    let mut out = String::with_capacity(28);
    tokenize_str_into(value, &tok_prefix, &mut out);
    out
}

pub(crate) fn tokenize_str_into(value: &str, tok_prefix: &FramedHmacPrefix, out: &mut String) {
    let digest = tok_prefix.finalize_with(&[value.as_bytes()]);
    out.clear();
    out.push_str("tok_");
    write_hex_lower(&digest[..12], out);
}

/// Format-preserving tokenization over ASCII alphanumeric characters using a single joint
/// mixed-radix 8-round Feistel permutation keyed by `(key, DOMAIN_FPE, entity_type, skeleton)`.
///
/// - Non-ASCII inputs fall back immediately to full HMAC tokenization (`"tok_..."`) so no
///   non-ASCII character is ever copied verbatim.
/// - Digits (`0..=9`, radix 10), uppercase (`A..=Z`, radix 26), and lowercase (`a..=z`, radix 26)
///   are permuted jointly in one mixed-radix Feistel network, preventing shared-prefix leakage
///   across distinct values (e.g., `"NY-123456"` vs `"NY-987654"`).
/// - ASCII punctuation/separators remain at their exact positions.
/// - Reuses bounded per-batch cached skeleton and Feistel round HMAC midstates in
///   `scratch.skeleton_cache`, falling back to stack-local prefix hashing once the cache cap is
///   reached.
pub(crate) fn fpe_tokenize_str_into(
    value: &str,
    tok_prefix: &FramedHmacPrefix,
    fpe_prefix: &FramedHmacPrefix,
    scratch: &mut FpeScratch,
) {
    if !prepare_fpe_symbols(value, tok_prefix, &mut scratch.work, &mut scratch.out) {
        return;
    }

    if let Some(cached) = scratch
        .skeleton_cache
        .get(fpe_prefix, &scratch.work.skeleton)
    {
        feistel_permute_mixed_radix_cached(cached, &mut scratch.work);
    } else if let Some(cached) = scratch
        .skeleton_cache
        .insert(fpe_prefix, &scratch.work.skeleton)
    {
        feistel_permute_mixed_radix_cached(cached, &mut scratch.work);
    } else {
        let tweak_prefix = fpe_prefix.with_part(scratch.work.skeleton.as_bytes());
        feistel_permute_mixed_radix_uncached(&tweak_prefix, &mut scratch.work);
    }

    write_fpe_output(value, &scratch.work.sym_vals, &mut scratch.out);
}

fn fpe_tokenize_str_into_uncached(
    value: &str,
    tok_prefix: &FramedHmacPrefix,
    fpe_prefix: &FramedHmacPrefix,
    scratch: &mut FpeScratch,
) {
    if !prepare_fpe_symbols(value, tok_prefix, &mut scratch.work, &mut scratch.out) {
        return;
    }

    let tweak_prefix = fpe_prefix.with_part(scratch.work.skeleton.as_bytes());
    feistel_permute_mixed_radix_uncached(&tweak_prefix, &mut scratch.work);
    write_fpe_output(value, &scratch.work.sym_vals, &mut scratch.out);
}

fn prepare_fpe_symbols(
    value: &str,
    tok_prefix: &FramedHmacPrefix,
    work: &mut FpeWorkScratch,
    out: &mut String,
) -> bool {
    // Reject non-ASCII inputs from FPE and fall back to opaque HMAC tokenization so accented or
    // Unicode characters can never pass through unencrypted.
    if !value.is_ascii() {
        tokenize_str_into(value, tok_prefix, out);
        return false;
    }

    work.sym_vals.clear();
    work.sym_radices.clear();
    work.skeleton.clear();

    for b in value.bytes() {
        if b.is_ascii_digit() {
            work.sym_vals.push(b - b'0');
            work.sym_radices.push(10);
            work.skeleton.push('D');
        } else if b.is_ascii_uppercase() {
            work.sym_vals.push(b - b'A');
            work.sym_radices.push(26);
            work.skeleton.push('U');
        } else if b.is_ascii_lowercase() {
            work.sym_vals.push(b - b'a');
            work.sym_radices.push(26);
            work.skeleton.push('L');
        } else {
            work.skeleton.push(char::from(b));
        }
    }

    if work.sym_vals.is_empty() {
        tokenize_str_into(value, tok_prefix, out);
        return false;
    }

    true
}

fn write_fpe_output(value: &str, sym_vals: &[u8], out: &mut String) {
    let mut sym_idx = 0_usize;
    out.clear();
    out.reserve(value.len());

    for b in value.bytes() {
        if b.is_ascii_digit() {
            out.push(char::from(b'0' + sym_vals[sym_idx]));
            sym_idx += 1;
        } else if b.is_ascii_uppercase() {
            out.push(char::from(b'A' + sym_vals[sym_idx]));
            sym_idx += 1;
        } else if b.is_ascii_lowercase() {
            out.push(char::from(b'a' + sym_vals[sym_idx]));
            sym_idx += 1;
        } else {
            out.push(char::from(b));
        }
    }
}

/// Bijective 8-round unbalanced mixed-radix Feistel permutation using precomputed per-round
/// `FramedHmacPrefix` midstates.
fn feistel_permute_mixed_radix_cached(cached: &CachedFpeSkeleton, work: &mut FpeWorkScratch) {
    let n = work.sym_vals.len();
    if n == 0 {
        return;
    }
    if n == 1 {
        apply_single_symbol_shift(&cached.tweak_prefix, work);
        return;
    }

    let mid = split_feistel_halves(work);
    for round_prefix in &cached.round_prefixes {
        prf_expand_feistel_round_prefix_into(
            round_prefix,
            &work.right_vals,
            work.left_vals.len(),
            &mut work.prf_buf,
        );
        feistel_mix_and_swap(work);
    }

    work.sym_vals[..mid].copy_from_slice(&work.left_vals);
    work.sym_vals[mid..].copy_from_slice(&work.right_vals);
}

/// Bijective 8-round unbalanced mixed-radix Feistel permutation over `work.sym_vals` and
/// `work.sym_radices` (`0 <= value < radix`, `radix` in `{10, 26}`).
///
/// Each round mixes the entire `right` half into `left` via `HMAC-SHA256(key, DOMAIN_FPE, ...)`
/// using carry-propagating mixed-radix addition, then swaps `(left, right)`. Because
/// `FEISTEL_ROUNDS` is even (8), every position returns with its exact original radix while every
/// output symbol depends cryptographically on every input symbol across all character classes.
fn feistel_permute_mixed_radix_uncached(
    tweak_prefix: &FramedHmacPrefix,
    work: &mut FpeWorkScratch,
) {
    let n = work.sym_vals.len();
    if n == 0 {
        return;
    }
    if n == 1 {
        apply_single_symbol_shift(tweak_prefix, work);
        return;
    }

    let mid = split_feistel_halves(work);
    for round in 0..FEISTEL_ROUNDS {
        prf_expand_feistel_round_into(
            tweak_prefix,
            round,
            &work.right_vals,
            work.left_vals.len(),
            &mut work.prf_buf,
        );
        feistel_mix_and_swap(work);
    }

    work.sym_vals[..mid].copy_from_slice(&work.left_vals);
    work.sym_vals[mid..].copy_from_slice(&work.right_vals);
}

fn apply_single_symbol_shift(tweak_prefix: &FramedHmacPrefix, work: &mut FpeWorkScratch) {
    let val = work.sym_vals[0];
    let radix = work.sym_radices[0];
    let digest = tweak_prefix.finalize_with(&[&[0]]);
    let shift = 1 + (digest[0] % (radix - 1));
    work.sym_vals[0] = (val + shift) % radix;
}

fn split_feistel_halves(work: &mut FpeWorkScratch) -> usize {
    let mid = work.sym_vals.len() / 2;
    work.left_vals.clear();
    work.left_vals.extend_from_slice(&work.sym_vals[..mid]);
    work.left_radices.clear();
    work.left_radices
        .extend_from_slice(&work.sym_radices[..mid]);
    work.right_vals.clear();
    work.right_vals.extend_from_slice(&work.sym_vals[mid..]);
    work.right_radices.clear();
    work.right_radices
        .extend_from_slice(&work.sym_radices[mid..]);
    mid
}

fn feistel_mix_and_swap(work: &mut FpeWorkScratch) {
    let mut carry = 0_u16;
    for ((val, &radix), &mask) in work
        .left_vals
        .iter_mut()
        .zip(work.left_radices.iter())
        .zip(work.prf_buf.iter())
    {
        let r = u16::from(radix);
        let sum = u16::from(*val) + u16::from(mask % radix) + carry;
        #[expect(clippy::cast_possible_truncation)]
        {
            *val = (sum % r) as u8;
        }
        carry = sum / r;
    }
    std::mem::swap(&mut work.left_vals, &mut work.right_vals);
    std::mem::swap(&mut work.left_radices, &mut work.right_radices);
}

fn prf_expand_feistel_round_prefix_into(
    round_prefix: &FramedHmacPrefix,
    right_vals: &[u8],
    needed: usize,
    out: &mut Vec<u8>,
) {
    out.clear();
    if needed <= 32 {
        let ctr_bytes = 0_u32.to_be_bytes();
        let block = round_prefix.finalize_with(&[right_vals, &ctr_bytes]);
        out.extend_from_slice(&block[..needed]);
        return;
    }
    let round_right_prefix = round_prefix.with_part(right_vals);
    prf_expand_into(&round_right_prefix, needed, out);
}

fn prf_expand_feistel_round_into(
    tweak_prefix: &FramedHmacPrefix,
    round: u8,
    right_vals: &[u8],
    needed: usize,
    out: &mut Vec<u8>,
) {
    out.clear();
    let round_buf = [round];
    if needed <= 32 {
        let ctr_bytes = 0_u32.to_be_bytes();
        let block = tweak_prefix.finalize_with(&[&round_buf, right_vals, &ctr_bytes]);
        out.extend_from_slice(&block[..needed]);
        return;
    }
    let round_prefix = tweak_prefix.with_part(&round_buf).with_part(right_vals);
    prf_expand_into(&round_prefix, needed, out);
}

fn prf_expand_into(base_prefix: &FramedHmacPrefix, needed: usize, out: &mut Vec<u8>) {
    out.clear();
    out.reserve(needed);
    let mut counter: u32 = 0;
    while out.len() < needed {
        let ctr_bytes = counter.to_be_bytes();
        let block = base_prefix.finalize_with(&[&ctr_bytes]);
        let remaining = needed - out.len();
        out.extend_from_slice(&block[..remaining.min(block.len())]);
        counter = counter.wrapping_add(1);
    }
}

fn expand_digest_into(
    tok_prefix: &FramedHmacPrefix,
    value: &[u8],
    needed: usize,
    out: &mut Vec<u8>,
) {
    if needed <= 32 {
        let digest = tok_prefix.finalize_with(&[value]);
        out.clear();
        out.extend_from_slice(&digest[..needed]);
        return;
    }
    let value_prefix = tok_prefix.with_part(value);
    prf_expand_into(&value_prefix, needed, out);
}

fn digest_to_positive_i32(digest: &[u8; 32]) -> i32 {
    let raw = u32::from_be_bytes([digest[0], digest[1], digest[2], digest[3]]) & 0x7FFF_FFFF;
    let val = i32::try_from(raw).unwrap_or(1);
    if val == 0 { 1 } else { val }
}

fn digest_to_positive_i64(digest: &[u8; 32]) -> i64 {
    let raw = u64::from_be_bytes([
        digest[0], digest[1], digest[2], digest[3], digest[4], digest[5], digest[6], digest[7],
    ]) & 0x7FFF_FFFF_FFFF_FFFF;
    let val = i64::try_from(raw).unwrap_or(1);
    if val == 0 { 1 } else { val }
}

fn digest_to_positive_i16(digest: &[u8; 32]) -> i16 {
    let raw = u16::from_be_bytes([digest[0], digest[1]]) & 0x7FFF;
    i16::try_from(raw).unwrap_or(1).max(1)
}

fn digest_to_positive_i8(digest: &[u8; 32]) -> i8 {
    i8::try_from(digest[0] & 0x7F).unwrap_or(1).max(1)
}

#[cfg(test)]
mod tests {
    use arrow_array::{Int8Array, Int16Array, Int32Array, Int64Array, UInt8Array};

    use super::*;

    #[test]
    fn digest_mappers_preserve_bitmasks_and_minimum_one() {
        let zero = [0x00_u8; 32];
        assert_eq!(digest_to_positive_i8(&zero), 1);
        assert_eq!(digest_to_positive_i16(&zero), 1);
        assert_eq!(digest_to_positive_i32(&zero), 1);
        assert_eq!(digest_to_positive_i64(&zero), 1);

        let sign_bit_only = [
            0x80_u8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
            0, 0, 0, 0, 0,
        ];
        assert_eq!(digest_to_positive_i8(&sign_bit_only), 1);
        assert_eq!(digest_to_positive_i16(&sign_bit_only), 1);
        assert_eq!(digest_to_positive_i32(&sign_bit_only), 1);
        assert_eq!(digest_to_positive_i64(&sign_bit_only), 1);

        let all_ones = [0xFF_u8; 32];
        assert_eq!(digest_to_positive_i8(&all_ones), i8::MAX);
        assert_eq!(digest_to_positive_i16(&all_ones), i16::MAX);
        assert_eq!(digest_to_positive_i32(&all_ones), i32::MAX);
        assert_eq!(digest_to_positive_i64(&all_ones), i64::MAX);
    }

    #[test]
    fn tokenize_int_arrays_are_deterministic_positive_and_preserve_nulls() {
        let key = SecretBytes::new(vec![0x5A_u8; 32]);
        let ent = EntityType::Patient;
        let tok_prefix =
            FramedHmacPrefix::new(&key, DOMAIN_TOKENIZE).with_part(ent.domain_tag().as_bytes());

        let i32_in = Int32Array::from(vec![Some(-42), None, Some(0), Some(12345)]);
        let i32_out1 =
            tokenize_array("c", &i32_in, &LogicalType::Int32, &ent, &key, false).unwrap();
        let i32_out2 =
            tokenize_array("c", &i32_in, &LogicalType::Int32, &ent, &key, false).unwrap();
        assert_eq!(i32_out1.as_ref(), i32_out2.as_ref());
        let i32_typed = i32_out1.as_any().downcast_ref::<Int32Array>().unwrap();
        assert!(i32_typed.is_null(1));
        for idx in [0, 2, 3] {
            assert!(i32_typed.value(idx) >= 1);
        }

        let i64_in = Int64Array::from(vec![Some(-999_999), None, Some(0), Some(42)]);
        let i64_out1 =
            tokenize_array("c", &i64_in, &LogicalType::Int64, &ent, &key, false).unwrap();
        let i64_out2 =
            tokenize_array("c", &i64_in, &LogicalType::Int64, &ent, &key, false).unwrap();
        assert_eq!(i64_out1.as_ref(), i64_out2.as_ref());
        let i64_typed = i64_out1.as_any().downcast_ref::<Int64Array>().unwrap();
        assert!(i64_typed.is_null(1));
        for idx in [0, 2, 3] {
            assert!(i64_typed.value(idx) >= 1);
        }

        let i16_in = Int16Array::from(vec![Some(-7), None, Some(0), Some(300)]);
        let i16_out1 =
            tokenize_array("c", &i16_in, &LogicalType::Int16, &ent, &key, false).unwrap();
        let i16_out2 =
            tokenize_array("c", &i16_in, &LogicalType::Int16, &ent, &key, false).unwrap();
        assert_eq!(i16_out1.as_ref(), i16_out2.as_ref());
        let i16_typed = i16_out1.as_any().downcast_ref::<Int16Array>().unwrap();
        assert!(i16_typed.is_null(1));
        for idx in [0, 2, 3] {
            assert!(i16_typed.value(idx) >= 1);
        }

        let i8_in = Int8Array::from(vec![Some(-3), None, Some(0), Some(12)]);
        let i8_out1 = tokenize_array("c", &i8_in, &LogicalType::Int8, &ent, &key, false).unwrap();
        let i8_out2 = tokenize_array("c", &i8_in, &LogicalType::Int8, &ent, &key, false).unwrap();
        assert_eq!(i8_out1.as_ref(), i8_out2.as_ref());
        let i8_typed = i8_out1.as_any().downcast_ref::<Int8Array>().unwrap();
        assert!(i8_typed.is_null(1));
        for idx in [0, 2, 3] {
            assert!(i8_typed.value(idx) >= 1);
        }

        let u8_in = UInt8Array::from(vec![Some(0), None, Some(5), Some(255)]);
        let u8_out1 = tokenize_array("c", &u8_in, &LogicalType::UInt8, &ent, &key, false).unwrap();
        let u8_out2 = tokenize_array("c", &u8_in, &LogicalType::UInt8, &ent, &key, false).unwrap();
        assert_eq!(u8_out1.as_ref(), u8_out2.as_ref());
        let u8_typed = u8_out1.as_any().downcast_ref::<UInt8Array>().unwrap();
        assert!(u8_typed.is_null(1));
        assert_eq!(u8_typed.value(2), tok_prefix.finalize_with(&[b"5"])[0]);
    }

    fn derived_test_key(seed: u8) -> SecretBytes {
        SecretBytes::new(
            (0..32_u8)
                .map(|i| seed.wrapping_add(i.wrapping_mul(19)))
                .collect::<Vec<_>>(),
        )
    }

    #[test]
    fn fpe_cached_array_matches_uncached_tokenize_str_across_edge_cases() {
        use arrow_array::{LargeStringArray, StringArray};

        let key = derived_test_key(0x2B);
        let ent = EntityType::Patient;
        let long_ascii_a = format!(
            "AB-{}-{}-cd",
            "1234567890".repeat(4),
            "ABCDEFGHIJ".repeat(4)
        );
        let long_ascii_b = format!(
            "XY-{}-{}-ef",
            "0987654321".repeat(4),
            "ZYXWVUTSRQ".repeat(4)
        );
        let inputs: Vec<Option<&str>> = vec![
            Some("NY-123-4567-AB"),
            Some("NY-987-6543-CD"),
            Some("NY-001-0002-ef"),
            Some("NY-003-0004-gh"),
            None,
            // Single-symbol inputs (n == 1)
            Some("7"),
            Some("9"),
            Some("A"),
            Some("z"),
            Some("---5---"),
            Some("#Q#"),
            // Long inputs requiring multi-block PRF expansion (needed > 32)
            Some(long_ascii_a.as_str()),
            Some(long_ascii_b.as_str()),
            // Non-ASCII and punctuation-only fallbacks
            Some("MÜN-123456"),
            Some("café-99"),
            Some(""),
            Some("---"),
            Some("!@#"),
        ];

        let utf8_arr = StringArray::from(inputs.clone());
        let large_utf8_arr = LargeStringArray::from(inputs.clone());
        let plan = CompiledTokenizePlan::compile(&ent, &key, true);

        let out_utf8 =
            tokenize_array("col", &utf8_arr, &LogicalType::Utf8, &ent, &key, true).unwrap();
        let out_compiled =
            tokenize_array_compiled("col", &utf8_arr, &LogicalType::Utf8, &plan).unwrap();
        let out_large =
            tokenize_array("col", &large_utf8_arr, &LogicalType::Utf8, &ent, &key, true).unwrap();

        let utf8_typed = out_utf8.as_any().downcast_ref::<StringArray>().unwrap();
        let compiled_typed = out_compiled.as_any().downcast_ref::<StringArray>().unwrap();
        let large_typed = out_large
            .as_any()
            .downcast_ref::<LargeStringArray>()
            .unwrap();

        for (i, raw) in inputs.iter().enumerate() {
            match raw {
                None => {
                    assert!(utf8_typed.is_null(i));
                    assert!(compiled_typed.is_null(i));
                    assert!(large_typed.is_null(i));
                }
                Some(val) => {
                    let expected = tokenize_str(val, &ent, &key, true);
                    assert_eq!(utf8_typed.value(i), expected);
                    assert_eq!(compiled_typed.value(i), expected);
                    assert_eq!(large_typed.value(i), expected);
                }
            }
        }
    }

    #[test]
    fn fpe_skeleton_cache_stays_bounded_at_cap_with_exact_parity() {
        let key = derived_test_key(0x4C);
        let ent = EntityType::Patient;
        let plan = CompiledTokenizePlan::compile(&ent, &key, true);
        let fpe_prefix = plan.fpe_prefix.as_ref().unwrap();
        let mut scratch = FpeScratch::default();

        // Feed 100 unique skeletons (exceeding the 64-entry cap), then revisit both cached and
        // overflow skeletons.
        let values: Vec<String> = (1..=100)
            .map(|len| format!("{}-{}", "A".repeat(len), len))
            .collect();
        for pass in 0..2 {
            for val in &values {
                fpe_tokenize_str_into(val, &plan.tok_prefix, fpe_prefix, &mut scratch);
                let expected = tokenize_str(val, &ent, &key, true);
                assert_eq!(scratch.out, expected, "mismatch on pass {pass}");
                assert!(scratch.skeleton_cache.len() <= MAX_FPE_SKELETON_CACHE_ENTRIES);
            }
        }
        assert_eq!(scratch.skeleton_cache.len(), MAX_FPE_SKELETON_CACHE_ENTRIES);
    }

    #[test]
    fn fpe_skeleton_cache_duplicate_insert_does_not_overcount() {
        let key = derived_test_key(0x5D);
        let plan = CompiledTokenizePlan::compile(&EntityType::Patient, &key, true);
        let fpe_prefix = plan.fpe_prefix.as_ref().unwrap();
        let mut cache = FpeSkeletonCache::default();

        assert!(cache.insert(fpe_prefix, "DDD-DD-DDDD").is_some());
        assert_eq!(cache.len(), 1);
        assert!(cache.insert(fpe_prefix, "DDD-DD-DDDD").is_some());
        assert_eq!(cache.len(), 1);

        // Fill up to the cap with distinct skeletons, then verify duplicate insert of an existing
        // skeleton still returns Some without exceeding the cap, while a new skeleton returns None.
        for idx in 1..MAX_FPE_SKELETON_CACHE_ENTRIES {
            let skel = format!("U-{}", "D".repeat(idx));
            assert!(cache.insert(fpe_prefix, &skel).is_some());
        }
        assert_eq!(cache.len(), MAX_FPE_SKELETON_CACHE_ENTRIES);
        assert!(cache.insert(fpe_prefix, "DDD-DD-DDDD").is_some());
        assert!(cache.insert(fpe_prefix, "NEW-SKELETON").is_none());
        assert_eq!(cache.len(), MAX_FPE_SKELETON_CACHE_ENTRIES);
    }

    #[test]
    fn fpe_skeleton_cache_isolates_distinct_fpe_prefixes() {
        let key_a = derived_test_key(0x11);
        let key_b = derived_test_key(0x22);
        let plan_a = CompiledTokenizePlan::compile(&EntityType::Patient, &key_a, true);
        let plan_b = CompiledTokenizePlan::compile(&EntityType::Patient, &key_b, true);
        let plan_c = CompiledTokenizePlan::compile(&EntityType::Member, &key_a, true);

        let fpe_a = plan_a.fpe_prefix.as_ref().unwrap();
        let fpe_b = plan_b.fpe_prefix.as_ref().unwrap();
        let fpe_c = plan_c.fpe_prefix.as_ref().unwrap();

        let mut scratch = FpeScratch::default();
        let samples = ["MRN-123456", "MRN-654321", "7", "A"];
        for val in samples {
            fpe_tokenize_str_into(val, &plan_a.tok_prefix, fpe_a, &mut scratch);
            let out_a = scratch.out.clone();

            fpe_tokenize_str_into(val, &plan_b.tok_prefix, fpe_b, &mut scratch);
            let out_b = scratch.out.clone();

            fpe_tokenize_str_into(val, &plan_c.tok_prefix, fpe_c, &mut scratch);
            let out_c = scratch.out.clone();

            assert_eq!(out_a, tokenize_str(val, &EntityType::Patient, &key_a, true));
            assert_eq!(out_b, tokenize_str(val, &EntityType::Patient, &key_b, true));
            assert_eq!(out_c, tokenize_str(val, &EntityType::Member, &key_a, true));
            if val.len() > 1 {
                assert_ne!(out_a, out_b);
                assert_ne!(out_a, out_c);
            }
        }
        // 3 distinct prefixes × 3 distinct skeletons ("UUU-DDDDDD", "D", "U") = 9 entries
        assert_eq!(scratch.skeleton_cache.len(), 9);
    }

    #[test]
    fn compiled_tokenize_plan_debug_is_redacted() {
        let key = derived_test_key(0x7E);
        let plan = CompiledTokenizePlan::compile(&EntityType::Patient, &key, true);
        let rendered = format!("{plan:?}");
        assert!(rendered.contains("FramedHmacPrefix(<redacted>)"));
    }
}
