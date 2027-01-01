//! Keyed monoalphabetic character substitution (`character_substitution`).
//!
//! Builds deterministic, keyed Fisher-Yates permutations from `FramedHmacPrefix` using
//! [`DOMAIN_CHAR_SUBSTITUTION`] so every character maps bijectively within its character class
//! and Unicode block:
//!
//! - ASCII uppercase (`A..=Z`), ASCII lowercase (`a..=z`), and ASCII digits (`0..=9`).
//! - When `preserve_case` is `false`, ASCII uppercase and lowercase letters are permuted together
//!   in a single 52-character alphabet (and cased non-ASCII letters within each Unicode block are
//!   similarly combined), hiding original letter case while preserving strict bijection.
//! - Non-ASCII Unicode letters and numeric characters are permuted bijectively within their
//!   Unicode block (bounded to at most 256 code points per block/sub-block) and case class.
//! - Whitespace, punctuation, combining marks, and unrecognized symbols pass through unchanged.
//!
//! Because every character class maps 1-to-1 and depends only on the key and character (not on
//! string position or surrounding characters), `character_substitution` preserves:
//! - Uniqueness on primary keys and unique text columns (bijection).
//! - Substring consistency (identical characters/substrings always substitute identically).
//! - Referential integrity across foreign keys when propagated with the same key and casing mode.

use std::collections::{HashMap, VecDeque};
use std::fmt;
use std::sync::{Arc, RwLock};

use arrow_array::builder::GenericStringBuilder;
use arrow_array::{Array, ArrayRef, GenericStringArray, OffsetSizeTrait};
use arrow_schema::DataType;
use unbak_core::SecretBytes;
use unbak_policy::EntityType;
use zeroize::Zeroizing;

use crate::downcast;
use crate::entity::{DOMAIN_CHAR_SUBSTITUTION, FramedHmacPrefix};
use crate::error::{DeidError, Result};

const UPPER_ALPHABET: [u8; 26] = *b"ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const LOWER_ALPHABET: [u8; 26] = *b"abcdefghijklmnopqrstuvwxyz";
const MIXED_ALPHABET: [u8; 52] = *b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const DIGIT_ALPHABET: [u8; 10] = *b"0123456789";

/// Hard upper bound on cached non-ASCII Unicode block permutations per compiled rule.
const MAX_CACHED_UNICODE_BLOCKS: usize = 256;

/// Standard Unicode blocks (`start..=end`, each `<= 256` code points) for common scripts.
/// Code points outside these ranges fall back to their aligned 256-codepoint block.
const UNICODE_BLOCKS: &[(u32, u32)] = &[
    (0x0080, 0x00FF), // Latin-1 Supplement
    (0x0100, 0x017F), // Latin Extended-A
    (0x0180, 0x024F), // Latin Extended-B
    (0x0370, 0x03FF), // Greek and Coptic
    (0x0400, 0x04FF), // Cyrillic
    (0x0500, 0x052F), // Cyrillic Supplement
    (0x0530, 0x058F), // Armenian
    (0x0590, 0x05FF), // Hebrew
    (0x0600, 0x06FF), // Arabic
    (0x0900, 0x097F), // Devanagari
    (0x0980, 0x09FF), // Bengali
    (0x0A00, 0x0A7F), // Gurmukhi
    (0x0A80, 0x0AFF), // Gujarati
    (0x0B80, 0x0BFF), // Tamil
    (0x0C00, 0x0C7F), // Telugu
    (0x0C80, 0x0CFF), // Kannada
    (0x0D00, 0x0D7F), // Malayalam
    (0x0E00, 0x0E7F), // Thai
    (0x10A0, 0x10FF), // Georgian
    (0x1100, 0x11FF), // Hangul Jamo
    (0x1E00, 0x1EFF), // Latin Extended Additional
    (0x1F00, 0x1FFF), // Greek Extended
    (0x3040, 0x309F), // Hiragana
    (0x30A0, 0x30FF), // Katakana
    (0xFF00, 0xFFEF), // Halfwidth and Fullwidth Forms
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[repr(u8)]
enum UnicodeCharClass {
    UpperLetter = 1,
    LowerLetter = 2,
    MixedLetter = 3,
    CaselessLetter = 4,
    Numeric = 5,
}

impl UnicodeCharClass {
    fn classify(ch: char, preserve_case: bool) -> Option<Self> {
        if ch.is_alphabetic() {
            if ch.is_uppercase() || ch.is_lowercase() {
                if preserve_case {
                    if ch.is_uppercase() {
                        Some(Self::UpperLetter)
                    } else {
                        Some(Self::LowerLetter)
                    }
                } else {
                    Some(Self::MixedLetter)
                }
            } else {
                Some(Self::CaselessLetter)
            }
        } else if ch.is_numeric() {
            Some(Self::Numeric)
        } else {
            None
        }
    }

    fn matches(self, ch: char) -> bool {
        match self {
            Self::UpperLetter => ch.is_alphabetic() && ch.is_uppercase(),
            Self::LowerLetter => ch.is_alphabetic() && ch.is_lowercase(),
            Self::MixedLetter => ch.is_alphabetic() && (ch.is_uppercase() || ch.is_lowercase()),
            Self::CaselessLetter => ch.is_alphabetic() && !ch.is_uppercase() && !ch.is_lowercase(),
            Self::Numeric => !ch.is_alphabetic() && ch.is_numeric(),
        }
    }
}

fn unicode_block_bounds(ch: char) -> (u32, u32) {
    let cp = u32::from(ch);
    let idx = UNICODE_BLOCKS.partition_point(|&(_, block_end)| block_end < cp);
    if let Some(&(block_start, block_end)) = UNICODE_BLOCKS.get(idx)
        && cp >= block_start
    {
        return (block_start, block_end);
    }

    let mut start = cp & !0xFF;
    let mut end = start | 0xFF;
    if let Some(prev_idx) = idx.checked_sub(1) {
        let (_, prev_end) = UNICODE_BLOCKS[prev_idx];
        if prev_end >= start {
            start = prev_end + 1;
        }
    }
    if let Some(&(next_start, _)) = UNICODE_BLOCKS.get(idx)
        && next_start <= end
    {
        end = next_start - 1;
    }
    (start, end)
}

struct HmacRng {
    prefix: FramedHmacPrefix,
    counter: u32,
    block: Zeroizing<[u8; 32]>,
    pos: usize,
}

impl HmacRng {
    fn new(base: &FramedHmacPrefix, tag: &[u8]) -> Self {
        Self {
            prefix: base.with_part(tag),
            counter: 0,
            block: Zeroizing::new([0_u8; 32]),
            pos: 32,
        }
    }

    fn next_u32(&mut self) -> u32 {
        if self.pos + 4 > 32 {
            let ctr_bytes = self.counter.to_be_bytes();
            let digest = self.prefix.finalize_with(&[&ctr_bytes]);
            self.block.copy_from_slice(&digest);
            self.counter = self.counter.wrapping_add(1);
            self.pos = 0;
        }
        let bytes = [
            self.block[self.pos],
            self.block[self.pos + 1],
            self.block[self.pos + 2],
            self.block[self.pos + 3],
        ];
        self.pos += 4;
        u32::from_be_bytes(bytes)
    }

    /// Unbiased rejection sampling in `0..bound` (`bound >= 1`).
    fn next_uniform(&mut self, bound: usize) -> usize {
        debug_assert!(bound >= 1);
        let Ok(bound_u32) = u32::try_from(bound) else {
            return 0;
        };
        if bound_u32 <= 1 {
            return 0;
        }
        let threshold = bound_u32.wrapping_neg() % bound_u32;
        loop {
            let v = self.next_u32();
            if v >= threshold {
                return (v % bound_u32) as usize;
            }
        }
    }
}

/// Deterministic keyed Fisher-Yates shuffle.
fn fisher_yates_shuffle<T>(items: &mut [T], base: &FramedHmacPrefix, tag: &[u8]) {
    if items.len() <= 1 {
        return;
    }
    let mut rng = HmacRng::new(base, tag);
    for i in (1..items.len()).rev() {
        let j = rng.next_uniform(i + 1);
        items.swap(i, j);
    }
}

struct UnicodeBlockPerm {
    start: u32,
    table: Box<[Option<char>]>,
}

impl UnicodeBlockPerm {
    fn build(base: &FramedHmacPrefix, start: u32, end: u32, class: UnicodeCharClass) -> Self {
        let span = usize::try_from(end.saturating_sub(start).saturating_add(1)).unwrap_or(0);
        let mut alphabet = Vec::with_capacity(span);
        for cp in start..=end {
            if let Some(ch) = char::from_u32(cp)
                && class.matches(ch)
            {
                alphabet.push(ch);
            }
        }
        let mut permuted = alphabet.clone();
        let mut tag = [0_u8; 17];
        tag[0..8].copy_from_slice(b"unicode:");
        tag[8..12].copy_from_slice(&start.to_be_bytes());
        tag[12..16].copy_from_slice(&end.to_be_bytes());
        tag[16] = class as u8;
        fisher_yates_shuffle(&mut permuted, base, &tag);

        let mut table = vec![None; span].into_boxed_slice();
        for (src, dst) in alphabet.into_iter().zip(permuted) {
            if let Some(offset) = u32::from(src).checked_sub(start)
                && let Ok(idx) = usize::try_from(offset)
                && let Some(slot) = table.get_mut(idx)
            {
                *slot = Some(dst);
            }
        }
        Self { start, table }
    }

    #[inline]
    fn map(&self, ch: char) -> char {
        u32::from(ch)
            .checked_sub(self.start)
            .and_then(|offset| usize::try_from(offset).ok())
            .and_then(|idx| self.table.get(idx).copied().flatten())
            .unwrap_or(ch)
    }
}

type UnicodeBlockKey = (u32, u32, UnicodeCharClass);

struct UnicodeBlockCache {
    entries: HashMap<UnicodeBlockKey, Arc<UnicodeBlockPerm>>,
    order: VecDeque<UnicodeBlockKey>,
    capacity: usize,
}

impl UnicodeBlockCache {
    fn new(capacity: usize) -> Self {
        Self {
            entries: HashMap::new(),
            order: VecDeque::new(),
            capacity,
        }
    }

    fn get(&self, key: &UnicodeBlockKey) -> Option<Arc<UnicodeBlockPerm>> {
        self.entries.get(key).map(Arc::clone)
    }

    fn insert_or_get(
        &mut self,
        key: UnicodeBlockKey,
        perm: Arc<UnicodeBlockPerm>,
    ) -> Arc<UnicodeBlockPerm> {
        if let Some(existing) = self.entries.get(&key) {
            return Arc::clone(existing);
        }
        if self.capacity == 0 {
            return perm;
        }
        while self.entries.len() >= self.capacity {
            if let Some(evicted) = self.order.pop_front() {
                self.entries.remove(&evicted);
            } else {
                break;
            }
        }
        self.order.push_back(key);
        self.entries.insert(key, Arc::clone(&perm));
        perm
    }
}

struct BatchUnicodeBlockCache {
    last: Option<(UnicodeBlockKey, Arc<UnicodeBlockPerm>)>,
    blocks: HashMap<UnicodeBlockKey, Arc<UnicodeBlockPerm>>,
}

impl BatchUnicodeBlockCache {
    fn new() -> Self {
        Self {
            last: None,
            blocks: HashMap::new(),
        }
    }
}

enum AsciiLetterPerm {
    PreserveCase { upper: [u8; 26], lower: [u8; 26] },
    MixedCase([u8; 52]),
}

/// Precompiled monoalphabetic substitution tables for a keyed
/// `ColumnRule::CharacterSubstitution` rule.
///
/// Built once per column/leaf rule in `DeidTransform::from_plan` and reused across all streaming
/// Arrow batches. Underlying HMAC state zeroizes on drop via `hmac/zeroize`, and `Debug` is
/// redacted.
pub(crate) struct CompiledCharacterSubstitution {
    base_prefix: FramedHmacPrefix,
    preserve_case: bool,
    ascii_digits: [u8; 10],
    ascii_letters: AsciiLetterPerm,
    unicode_blocks: RwLock<UnicodeBlockCache>,
}

impl fmt::Debug for CompiledCharacterSubstitution {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("CompiledCharacterSubstitution(<redacted>)")
    }
}

impl CompiledCharacterSubstitution {
    /// Compile deterministic ASCII permutation tables and base HMAC state for non-ASCII Unicode
    /// blocks.
    #[must_use]
    pub(crate) fn compile(
        entity_type: &EntityType,
        key: &SecretBytes,
        preserve_case: bool,
    ) -> Self {
        let base_prefix = FramedHmacPrefix::new(key, DOMAIN_CHAR_SUBSTITUTION)
            .with_part(entity_type.domain_tag().as_bytes());

        let mut ascii_digits = DIGIT_ALPHABET;
        fisher_yates_shuffle(&mut ascii_digits, &base_prefix, b"ascii:digit");

        let ascii_letters = if preserve_case {
            let mut upper = UPPER_ALPHABET;
            let mut lower = LOWER_ALPHABET;
            fisher_yates_shuffle(&mut upper, &base_prefix, b"ascii:upper");
            fisher_yates_shuffle(&mut lower, &base_prefix, b"ascii:lower");
            AsciiLetterPerm::PreserveCase { upper, lower }
        } else {
            let mut mixed = MIXED_ALPHABET;
            fisher_yates_shuffle(&mut mixed, &base_prefix, b"ascii:mixed");
            AsciiLetterPerm::MixedCase(mixed)
        };

        Self {
            base_prefix,
            preserve_case,
            ascii_digits,
            ascii_letters,
            unicode_blocks: RwLock::new(UnicodeBlockCache::new(MAX_CACHED_UNICODE_BLOCKS)),
        }
    }

    fn resolve_unicode_block(&self, cache_key: UnicodeBlockKey) -> Arc<UnicodeBlockPerm> {
        if let Ok(guard) = self.unicode_blocks.read()
            && let Some(perm) = guard.get(&cache_key)
        {
            return perm;
        }

        let (start, end, class) = cache_key;
        let built = Arc::new(UnicodeBlockPerm::build(
            &self.base_prefix,
            start,
            end,
            class,
        ));

        if let Ok(mut guard) = self.unicode_blocks.write() {
            return guard.insert_or_get(cache_key, built);
        }

        built
    }

    #[cfg(test)]
    fn substitute_non_ascii(&self, ch: char) -> char {
        let Some(class) = UnicodeCharClass::classify(ch, self.preserve_case) else {
            return ch;
        };
        let (start, end) = unicode_block_bounds(ch);
        self.resolve_unicode_block((start, end, class)).map(ch)
    }

    #[inline]
    fn substitute_non_ascii_with_last(
        &self,
        ch: char,
        last_block: &mut Option<(UnicodeBlockKey, Arc<UnicodeBlockPerm>)>,
    ) -> char {
        let Some(class) = UnicodeCharClass::classify(ch, self.preserve_case) else {
            return ch;
        };
        let cp = u32::from(ch);
        if let Some(((start, end, last_class), perm)) = last_block.as_ref()
            && *last_class == class
            && cp >= *start
            && cp <= *end
        {
            return perm.map(ch);
        }
        let (start, end) = unicode_block_bounds(ch);
        let cache_key = (start, end, class);
        let perm = self.resolve_unicode_block(cache_key);
        let mapped = perm.map(ch);
        *last_block = Some((cache_key, perm));
        mapped
    }

    #[inline]
    fn substitute_non_ascii_with_batch_cache(
        &self,
        ch: char,
        cache: &mut BatchUnicodeBlockCache,
    ) -> char {
        let Some(class) = UnicodeCharClass::classify(ch, self.preserve_case) else {
            return ch;
        };
        let cp = u32::from(ch);
        if let Some(((start, end, last_class), perm)) = cache.last.as_ref()
            && *last_class == class
            && cp >= *start
            && cp <= *end
        {
            return perm.map(ch);
        }
        let (start, end) = unicode_block_bounds(ch);
        let cache_key = (start, end, class);
        let perm = if let Some(existing) = cache.blocks.get(&cache_key) {
            Arc::clone(existing)
        } else {
            let resolved = self.resolve_unicode_block(cache_key);
            if cache.blocks.len() < MAX_CACHED_UNICODE_BLOCKS {
                cache.blocks.insert(cache_key, Arc::clone(&resolved));
            }
            resolved
        };
        let mapped = perm.map(ch);
        cache.last = Some((cache_key, perm));
        mapped
    }

    #[inline]
    fn substitute_ascii(&self, b: u8) -> char {
        if b.is_ascii_digit() {
            return char::from(self.ascii_digits[usize::from(b - b'0')]);
        }
        if b.is_ascii_uppercase() {
            let idx = usize::from(b - b'A');
            return match &self.ascii_letters {
                AsciiLetterPerm::PreserveCase { upper, .. } => char::from(upper[idx]),
                AsciiLetterPerm::MixedCase(mixed) => char::from(mixed[idx]),
            };
        }
        if b.is_ascii_lowercase() {
            let idx = usize::from(b - b'a');
            return match &self.ascii_letters {
                AsciiLetterPerm::PreserveCase { lower, .. } => char::from(lower[idx]),
                AsciiLetterPerm::MixedCase(mixed) => char::from(mixed[26 + idx]),
            };
        }
        char::from(b)
    }

    #[cfg(test)]
    #[inline]
    fn substitute_char(&self, ch: char) -> char {
        if ch.is_ascii() {
            return self.substitute_ascii(ch as u8);
        }
        self.substitute_non_ascii(ch)
    }

    /// Substitute all eligible characters in `value`, writing the result into `out`.
    pub(crate) fn substitute_str_into(&self, value: &str, out: &mut String) {
        out.clear();
        out.reserve(value.len());
        let mut last_block: Option<(UnicodeBlockKey, Arc<UnicodeBlockPerm>)> = None;
        for ch in value.chars() {
            let mapped = if ch.is_ascii() {
                self.substitute_ascii(ch as u8)
            } else {
                self.substitute_non_ascii_with_last(ch, &mut last_block)
            };
            out.push(mapped);
        }
    }

    fn substitute_str_into_with_batch_cache(
        &self,
        value: &str,
        out: &mut String,
        cache: &mut BatchUnicodeBlockCache,
    ) {
        out.clear();
        out.reserve(value.len());
        for ch in value.chars() {
            let mapped = if ch.is_ascii() {
                self.substitute_ascii(ch as u8)
            } else {
                self.substitute_non_ascii_with_batch_cache(ch, cache)
            };
            out.push(mapped);
        }
    }
}

/// Apply keyed monoalphabetic character substitution to a single string.
#[must_use]
pub fn character_substitution_str(
    value: &str,
    preserve_case: bool,
    entity_type: &EntityType,
    key: &SecretBytes,
) -> String {
    let compiled = CompiledCharacterSubstitution::compile(entity_type, key, preserve_case);
    let mut out = String::with_capacity(value.len());
    compiled.substitute_str_into(value, &mut out);
    out
}

/// Apply keyed monoalphabetic character substitution to an Arrow `Utf8` or `LargeUtf8` column.
///
/// # Errors
/// Returns [`DeidError::UnsupportedType`] for non-UTF-8 columns.
pub fn character_substitution_array(
    column: &str,
    array: &dyn Array,
    preserve_case: bool,
    entity_type: &EntityType,
    key: &SecretBytes,
) -> Result<ArrayRef> {
    let compiled = CompiledCharacterSubstitution::compile(entity_type, key, preserve_case);
    character_substitution_array_with_compiled(column, array, &compiled)
}

pub(crate) fn character_substitution_array_with_compiled(
    column: &str,
    array: &dyn Array,
    compiled: &CompiledCharacterSubstitution,
) -> Result<ArrayRef> {
    match array.data_type() {
        DataType::Utf8 => {
            let src: &GenericStringArray<i32> = downcast(array, column, "character_substitution")?;
            Ok(Arc::new(substitute_generic_utf8::<i32>(src, compiled)))
        }
        DataType::LargeUtf8 => {
            let src: &GenericStringArray<i64> = downcast(array, column, "character_substitution")?;
            Ok(Arc::new(substitute_generic_utf8::<i64>(src, compiled)))
        }
        other => Err(DeidError::UnsupportedType {
            operation: "character_substitution",
            column: column.to_owned(),
            data_type: other.to_string(),
        }),
    }
}

fn substitute_generic_utf8<O: OffsetSizeTrait>(
    src: &GenericStringArray<O>,
    compiled: &CompiledCharacterSubstitution,
) -> GenericStringArray<O> {
    let mut builder = GenericStringBuilder::<O>::with_capacity(src.len(), src.value_data().len());
    let mut scratch = Zeroizing::new(String::with_capacity(64));
    let mut batch_cache = BatchUnicodeBlockCache::new();
    for i in 0..src.len() {
        if src.is_null(i) {
            builder.append_null();
        } else {
            compiled.substitute_str_into_with_batch_cache(
                src.value(i),
                &mut scratch,
                &mut batch_cache,
            );
            builder.append_value(scratch.as_str());
        }
    }
    builder.finish()
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use arrow_array::{Int64Array, LargeStringArray, StringArray};

    use super::*;

    fn test_key(seed: u8) -> SecretBytes {
        let bytes: Vec<u8> = (0..32_u8).map(|i| i.wrapping_add(seed)).collect();
        SecretBytes::new(bytes)
    }

    #[test]
    fn ascii_classes_are_bijections_and_preserve_case() {
        let key = test_key(1);
        let compiled = CompiledCharacterSubstitution::compile(&EntityType::Patient, &key, true);

        let mut upper_seen = HashSet::new();
        for ch in 'A'..='Z' {
            let mapped = compiled.substitute_char(ch);
            assert!(mapped.is_ascii_uppercase(), "expected uppercase for {ch}");
            assert!(
                upper_seen.insert(mapped),
                "duplicate upper mapping {mapped}"
            );
        }
        assert_eq!(upper_seen.len(), 26);

        let mut lower_seen = HashSet::new();
        for ch in 'a'..='z' {
            let mapped = compiled.substitute_char(ch);
            assert!(mapped.is_ascii_lowercase(), "expected lowercase for {ch}");
            assert!(
                lower_seen.insert(mapped),
                "duplicate lower mapping {mapped}"
            );
        }
        assert_eq!(lower_seen.len(), 26);

        let mut digit_seen = HashSet::new();
        for ch in '0'..='9' {
            let mapped = compiled.substitute_char(ch);
            assert!(mapped.is_ascii_digit(), "expected digit for {ch}");
            assert!(
                digit_seen.insert(mapped),
                "duplicate digit mapping {mapped}"
            );
        }
        assert_eq!(digit_seen.len(), 10);
    }

    #[test]
    fn preserve_case_false_is_bijection_over_52_ascii_letters() {
        let key = test_key(7);
        let compiled = CompiledCharacterSubstitution::compile(&EntityType::Patient, &key, false);

        let mut seen = HashSet::new();
        for ch in ('A'..='Z').chain('a'..='z') {
            let mapped = compiled.substitute_char(ch);
            assert!(
                mapped.is_ascii_alphabetic(),
                "expected ASCII letter for {ch}"
            );
            assert!(seen.insert(mapped), "duplicate mixed-case mapping {mapped}");
        }
        assert_eq!(seen.len(), 52);
    }

    #[test]
    fn substring_consistency_and_determinism() {
        let key = test_key(42);
        let a = character_substitution_str("ACCT-1042-AA", true, &EntityType::Patient, &key);
        let b = character_substitution_str("ACCT-2042-BB", true, &EntityType::Patient, &key);

        // Shared prefix "ACCT-" and shared middle "042-" must substitute identically.
        assert_eq!(&a[0..5], &b[0..5]);
        assert_eq!(&a[6..10], &b[6..10]);
        // Repeated character "AA" maps to a repeated character, "BB" maps to another repeated char.
        let a_chars: Vec<char> = a.chars().collect();
        let b_chars: Vec<char> = b.chars().collect();
        assert_eq!(a_chars[10], a_chars[11]);
        assert_eq!(b_chars[10], b_chars[11]);
        assert_ne!(a_chars[10], b_chars[10]);
        // Punctuation preserved.
        assert_eq!(a_chars[4], '-');
        assert_eq!(a_chars[9], '-');
        // Different key produces different output.
        let other_key = test_key(99);
        let c = character_substitution_str("ACCT-1042-AA", true, &EntityType::Patient, &other_key);
        assert_ne!(a, c);
    }

    #[test]
    fn unicode_blocks_preserve_block_case_and_bijection() {
        let key = test_key(13);
        let compiled = CompiledCharacterSubstitution::compile(&EntityType::Patient, &key, true);

        // Greek uppercase letters (U+0391..=U+03A1) stay in Greek & Coptic block and uppercase.
        let mut greek_seen = HashSet::new();
        for ch in '\u{0391}'..='\u{03A1}' {
            let mapped = compiled.substitute_char(ch);
            assert!((0x0370..=0x03FF).contains(&u32::from(mapped)));
            assert!(mapped.is_uppercase());
            assert!(greek_seen.insert(mapped));
        }
        assert_eq!(greek_seen.len(), 17);

        // Cyrillic lowercase letters stay in Cyrillic block and lowercase.
        let mut cyr_seen = HashSet::new();
        for ch in 'а'..='я' {
            let mapped = compiled.substitute_char(ch);
            assert!((0x0400..=0x04FF).contains(&u32::from(mapped)));
            assert!(mapped.is_lowercase());
            assert!(cyr_seen.insert(mapped));
        }
        assert_eq!(cyr_seen.len(), 32);

        // Devanagari digits (U+0966..=U+096F) stay in Devanagari block and numeric.
        let mut dev_digits = HashSet::new();
        for ch in '\u{0966}'..='\u{096F}' {
            let mapped = compiled.substitute_char(ch);
            assert!((0x0900..=0x097F).contains(&u32::from(mapped)));
            assert!(mapped.is_numeric());
            assert!(dev_digits.insert(mapped));
        }
        assert_eq!(dev_digits.len(), 10);

        // Combining acute accent (U+0301) passes through unchanged.
        assert_eq!(compiled.substitute_char('\u{0301}'), '\u{0301}');
    }

    #[test]
    fn empty_null_and_punctuation_only_edge_cases() {
        let key = test_key(5);
        assert_eq!(
            character_substitution_str("", true, &EntityType::Patient, &key),
            ""
        );
        assert_eq!(
            character_substitution_str("  --- /.,!@#$%()  ", true, &EntityType::Patient, &key),
            "  --- /.,!@#$%()  "
        );

        let arr = StringArray::from(vec![Some("ACCT-1042"), None, Some(""), Some("---!")]);
        let out = character_substitution_array("code", &arr, true, &EntityType::Patient, &key)
            .expect("utf8 array should succeed");
        let out_str = out.as_any().downcast_ref::<StringArray>().unwrap();
        assert_eq!(out_str.len(), 4);
        assert!(!out_str.is_null(0));
        assert!(out_str.is_null(1));
        assert_eq!(out_str.value(2), "");
        assert_eq!(out_str.value(3), "---!");

        let large_arr = LargeStringArray::from(vec![Some("ACCT-1042"), None]);
        let large_out =
            character_substitution_array("code", &large_arr, true, &EntityType::Patient, &key)
                .expect("large utf8 array should succeed");
        let large_str = large_out
            .as_any()
            .downcast_ref::<LargeStringArray>()
            .unwrap();
        assert_eq!(large_str.value(0), out_str.value(0));
        assert!(large_str.is_null(1));

        let int_arr = Int64Array::from(vec![1, 2, 3]);
        let err = character_substitution_array("id", &int_arr, true, &EntityType::Patient, &key)
            .expect_err("non-utf8 array must fail");
        assert!(matches!(err, DeidError::UnsupportedType { .. }));
    }

    #[test]
    fn debug_is_redacted() {
        let key = test_key(11);
        let compiled = CompiledCharacterSubstitution::compile(&EntityType::Patient, &key, true);
        assert_eq!(
            format!("{compiled:?}"),
            "CompiledCharacterSubstitution(<redacted>)"
        );
    }

    #[test]
    fn unicode_fallback_blocks_are_disjoint_from_explicit_blocks() {
        let probes = [
            ('\u{0250}', '\u{024F}'), // IPA vs Latin Extended-B
            ('\u{0B05}', '\u{0B85}'), // Oriya vs Tamil
            ('\u{1000}', '\u{10A0}'), // Myanmar vs Georgian
            ('\u{3005}', '\u{3041}'), // CJK Symbols vs Hiragana
            ('\u{3005}', '\u{30A1}'), // CJK Symbols vs Katakana
        ];
        for (fallback_ch, explicit_ch) in probes {
            let (fs, fe) = unicode_block_bounds(fallback_ch);
            let (es, ee) = unicode_block_bounds(explicit_ch);
            assert!(
                fe < es || ee < fs,
                "fallback block ({fs:#x}..={fe:#x}) overlaps explicit block ({es:#x}..={ee:#x})"
            );
        }
        let key = test_key(29);
        for (a, b) in probes {
            let oa = character_substitution_str(&a.to_string(), true, &EntityType::Patient, &key);
            let ob = character_substitution_str(&b.to_string(), true, &EntityType::Patient, &key);
            assert_ne!(oa, ob, "cross-block characters must never collide");
        }
    }

    fn reference_linear_unicode_block_bounds(ch: char) -> (u32, u32) {
        let cp = u32::from(ch);
        let mut start = cp & !0xFF;
        let mut end = start | 0xFF;
        for &(block_start, block_end) in UNICODE_BLOCKS {
            if cp >= block_start && cp <= block_end {
                return (block_start, block_end);
            }
            if block_end < cp && block_end >= start {
                start = block_end + 1;
            }
            if block_start > cp && block_start <= end {
                end = block_start - 1;
            }
        }
        (start, end)
    }

    #[test]
    fn unicode_block_bounds_matches_linear_scan_across_all_chars() {
        // Verify UNICODE_BLOCKS is strictly sorted and disjoint.
        for window in UNICODE_BLOCKS.windows(2) {
            assert!(window[0].0 <= window[0].1);
            assert!(window[0].1 < window[1].0);
        }

        for cp in 0x0000_u32..=0x10_FFFF_u32 {
            let Some(ch) = char::from_u32(cp) else {
                continue;
            };
            let fast = unicode_block_bounds(ch);
            let expected = reference_linear_unicode_block_bounds(ch);
            assert_eq!(fast, expected, "mismatch at U+{cp:04X}");
            assert!(fast.0 <= cp && cp <= fast.1, "bounds exclude U+{cp:04X}");
            assert!(fast.1 - fast.0 < 256, "block larger than 256 at U+{cp:04X}");
            // Partition invariant: every char in [start, end] resolves to the exact same bounds.
            if let Some(start_ch) = char::from_u32(fast.0) {
                assert_eq!(unicode_block_bounds(start_ch), fast);
            }
            if let Some(end_ch) = char::from_u32(fast.1) {
                assert_eq!(unicode_block_bounds(end_ch), fast);
            }
        }
    }

    #[test]
    fn cjk_and_hangul_spanning_over_64_blocks_are_deterministic_and_cached() {
        let key = test_key(73);
        let compiled = CompiledCharacterSubstitution::compile(&EntityType::Patient, &key, true);

        // 82 CJK Unified Ideographs blocks (U+4E00..=U+9FFF) + 44 Hangul Syllables blocks (U+AC00..=U+D7AF).
        let mut samples = Vec::new();
        for block in 0x4E_u32..=0x9F_u32 {
            let ch = char::from_u32((block << 8) | 0x12).expect("valid CJK scalar");
            assert!(ch.is_alphabetic());
            samples.push(ch);
        }
        for block in 0xAC_u32..=0xD7_u32 {
            let ch = char::from_u32((block << 8) | 0x34).expect("valid Hangul scalar");
            assert!(ch.is_alphabetic());
            samples.push(ch);
        }
        assert_eq!(samples.len(), 126);

        let full_str: String = samples.iter().copied().collect();
        let arr = StringArray::from(vec![
            Some(full_str.as_str()),
            None,
            Some("漢字-한글-ABC-123"),
        ]);
        let large_arr = LargeStringArray::from(vec![
            Some(full_str.as_str()),
            None,
            Some("漢字-한글-ABC-123"),
        ]);

        let out_arr = character_substitution_array_with_compiled("txt", &arr, &compiled)
            .expect("utf8 array should succeed");
        let out_utf8 = out_arr.as_any().downcast_ref::<StringArray>().unwrap();

        let out_large = character_substitution_array_with_compiled("txt", &large_arr, &compiled)
            .expect("large utf8 array should succeed");
        let out_large_utf8 = out_large
            .as_any()
            .downcast_ref::<LargeStringArray>()
            .unwrap();

        let mut str_out = String::new();
        compiled.substitute_str_into(&full_str, &mut str_out);
        let char_out: String = samples
            .iter()
            .map(|&c| compiled.substitute_char(c))
            .collect();

        assert_eq!(out_utf8.value(0), str_out);
        assert_eq!(out_large_utf8.value(0), str_out);
        assert_eq!(char_out, str_out);
        assert_eq!(out_utf8.value(2), out_large_utf8.value(2));

        // All 126 blocks (plus any from row 2) fit within MAX_CACHED_UNICODE_BLOCKS (256).
        let guard = compiled.unicode_blocks.read().expect("cache lock");
        assert!(guard.entries.len() >= 126);
        assert!(guard.entries.len() <= MAX_CACHED_UNICODE_BLOCKS);
        assert_eq!(guard.entries.len(), guard.order.len());
        drop(guard);

        // Verify bijection over an entire Hangul block (U+AC00..=U+ACFF).
        let mut hangul_seen = HashSet::new();
        for cp in 0xAC00_u32..=0xACFF_u32 {
            let ch = char::from_u32(cp).unwrap();
            let mapped = compiled.substitute_char(ch);
            assert!((0xAC00..=0xACFF).contains(&u32::from(mapped)));
            assert!(hangul_seen.insert(mapped));
        }
        assert_eq!(hangul_seen.len(), 256);
    }

    #[test]
    fn unicode_block_cache_evicts_fifo_without_thrashing() {
        let key = test_key(55);
        let compiled = CompiledCharacterSubstitution::compile(&EntityType::Patient, &key, true);

        // Collect > MAX_CACHED_UNICODE_BLOCKS distinct (start, end, class) representative chars.
        let mut reps: Vec<(char, UnicodeBlockKey)> = Vec::new();
        let mut seen_keys = HashSet::new();
        for cp in 0x0080_u32..=0x2_FFFF_u32 {
            let Some(ch) = char::from_u32(cp) else {
                continue;
            };
            let Some(class) = UnicodeCharClass::classify(ch, true) else {
                continue;
            };
            let (start, end) = unicode_block_bounds(ch);
            let k = (start, end, class);
            if seen_keys.insert(k) {
                reps.push((ch, k));
                if reps.len() == MAX_CACHED_UNICODE_BLOCKS + 32 {
                    break;
                }
            }
        }
        assert_eq!(reps.len(), MAX_CACHED_UNICODE_BLOCKS + 32);

        let expected: Vec<char> = reps
            .iter()
            .map(|&(ch, _)| compiled.substitute_char(ch))
            .collect();

        {
            let guard = compiled.unicode_blocks.read().expect("cache lock");
            assert_eq!(guard.entries.len(), MAX_CACHED_UNICODE_BLOCKS);
            assert_eq!(guard.order.len(), MAX_CACHED_UNICODE_BLOCKS);
            // Oldest 32 entries were evicted; newest entries are cached (no permanent thrashing).
            for &(_, old_key) in &reps[..32] {
                assert!(!guard.entries.contains_key(&old_key));
            }
            for &(_, new_key) in &reps[32..] {
                assert!(guard.entries.contains_key(&new_key));
            }
        }

        // Re-substituting evicted entries produces bit-for-bit identical output.
        for (&(ch, _), &exp) in reps[..32].iter().zip(&expected[..32]) {
            assert_eq!(compiled.substitute_char(ch), exp);
        }

        // BatchUnicodeBlockCache.blocks must also stay capped at MAX_CACHED_UNICODE_BLOCKS
        // on high-diversity batches while preserving exact output.
        let batch_input: String = reps.iter().map(|&(ch, _)| ch).collect();
        let expected_str: String = expected.iter().copied().collect();
        let mut batch_cache = BatchUnicodeBlockCache::new();
        let mut batch_out = String::new();
        compiled.substitute_str_into_with_batch_cache(
            &batch_input,
            &mut batch_out,
            &mut batch_cache,
        );
        assert_eq!(batch_out, expected_str);
        assert_eq!(batch_cache.blocks.len(), MAX_CACHED_UNICODE_BLOCKS);
    }

    #[test]
    fn concurrent_threads_and_poisoned_lock_preserve_determinism() {
        let key = test_key(88);
        let compiled = Arc::new(CompiledCharacterSubstitution::compile(
            &EntityType::Patient,
            &key,
            true,
        ));

        let rows: Vec<String> = (0x4E_u32..=0x9F_u32)
            .map(|b| {
                let cjk = char::from_u32((b << 8) | 0x05).unwrap();
                let hangul = char::from_u32(((0xAC + (b % 44)) << 8) | 0x10).unwrap();
                format!("{cjk}{cjk}-{hangul}-ΑΒΓ-АБВ-123")
            })
            .collect();
        let baseline = character_substitution_array_with_compiled(
            "col",
            &StringArray::from(rows.clone()),
            &compiled,
        )
        .expect("baseline batch");
        let baseline_str = baseline.as_any().downcast_ref::<StringArray>().unwrap();

        let mut handles = Vec::new();
        for _ in 0..4 {
            let c = Arc::clone(&compiled);
            let r = rows.clone();
            handles.push(std::thread::spawn(move || {
                let arr = StringArray::from(r);
                let out = character_substitution_array_with_compiled("col", &arr, &c)
                    .expect("thread batch");
                let out_str = out.as_any().downcast_ref::<StringArray>().unwrap();
                (0..out_str.len())
                    .map(|i| out_str.value(i).to_owned())
                    .collect::<Vec<_>>()
            }));
        }
        for h in handles {
            let res = h.join().expect("thread join");
            for (i, val) in res.iter().enumerate() {
                assert_eq!(val, baseline_str.value(i));
            }
        }

        // Poison the RwLock on a separate instance and verify fallback does not panic and stays deterministic.
        let poisoned = Arc::new(CompiledCharacterSubstitution::compile(
            &EntityType::Patient,
            &key,
            true,
        ));
        let p_clone = Arc::clone(&poisoned);
        let _ = std::thread::spawn(move || {
            let _guard = p_clone.unicode_blocks.write().expect("lock");
            panic!("intentional poison");
        })
        .join();
        assert!(poisoned.unicode_blocks.read().is_err());
        let mut out = String::new();
        poisoned.substitute_str_into(&rows[0], &mut out);
        assert_eq!(out, baseline_str.value(0));
    }
}
