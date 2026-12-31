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

use std::collections::HashMap;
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
const MAX_CACHED_UNICODE_BLOCKS: usize = 64;

/// Standard Unicode blocks (`start..=end`, each `<= 256` code points) for common scripts.
/// Entries must remain strictly sorted and non-overlapping. Code points outside these ranges fall
/// back to their aligned 256-codepoint block, clamped against adjacent explicit blocks so ranges
/// form a disjoint partition.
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
    let idx = UNICODE_BLOCKS.partition_point(|&(_, end)| end < cp);
    if let Some(&(start, end)) = UNICODE_BLOCKS.get(idx)
        && cp >= start
    {
        return (start, end);
    }
    let mut lo = cp & !0xFF;
    let mut hi = lo | 0xFF;
    if let Some(&(_, prev_end)) = idx.checked_sub(1).and_then(|i| UNICODE_BLOCKS.get(i)) {
        lo = lo.max(prev_end + 1);
    }
    if let Some(&(next_start, _)) = UNICODE_BLOCKS.get(idx) {
        hi = hi.min(next_start - 1);
    }
    (lo, hi)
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
    alphabet: Vec<char>,
    permuted: Vec<char>,
}

impl UnicodeBlockPerm {
    fn build(base: &FramedHmacPrefix, start: u32, end: u32, class: UnicodeCharClass) -> Self {
        let mut alphabet = Vec::new();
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
        Self { alphabet, permuted }
    }

    fn map(&self, ch: char) -> char {
        self.alphabet
            .binary_search(&ch)
            .map_or(ch, |idx| self.permuted[idx])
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
    unicode_blocks: RwLock<HashMap<(u32, u32, UnicodeCharClass), Arc<UnicodeBlockPerm>>>,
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
            unicode_blocks: RwLock::new(HashMap::new()),
        }
    }

    fn substitute_non_ascii(&self, ch: char) -> char {
        let Some(class) = UnicodeCharClass::classify(ch, self.preserve_case) else {
            return ch;
        };
        let (start, end) = unicode_block_bounds(ch);
        let cache_key = (start, end, class);

        if let Ok(guard) = self.unicode_blocks.read()
            && let Some(perm) = guard.get(&cache_key)
        {
            return perm.map(ch);
        }

        let built = Arc::new(UnicodeBlockPerm::build(
            &self.base_prefix,
            start,
            end,
            class,
        ));
        let mapped = built.map(ch);

        if let Ok(mut guard) = self.unicode_blocks.write()
            && guard.len() < MAX_CACHED_UNICODE_BLOCKS
        {
            guard.entry(cache_key).or_insert(built);
        }

        mapped
    }

    #[inline]
    fn substitute_char(&self, ch: char) -> char {
        if ch.is_ascii() {
            let b = ch as u8;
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
            return ch;
        }
        self.substitute_non_ascii(ch)
    }

    /// Substitute all eligible characters in `value`, writing the result into `out`.
    pub(crate) fn substitute_str_into(&self, value: &str, out: &mut String) {
        out.clear();
        out.reserve(value.len());
        for ch in value.chars() {
            out.push(self.substitute_char(ch));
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
    for i in 0..src.len() {
        if src.is_null(i) {
            builder.append_null();
        } else {
            compiled.substitute_str_into(src.value(i), &mut scratch);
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
    fn unicode_block_bounds_forms_disjoint_partition() {
        for pair in UNICODE_BLOCKS.windows(2) {
            assert!(
                pair[0].0 <= pair[0].1 && pair[0].1 < pair[1].0,
                "UNICODE_BLOCKS must be strictly sorted and non-overlapping: {pair:?}"
            );
        }

        // Verify exact clamped bounds for fallback ranges adjacent to explicit blocks.
        assert_eq!(unicode_block_bounds('\u{0250}'), (0x0250, 0x02FF));
        assert_eq!(unicode_block_bounds('\u{0B05}'), (0x0B00, 0x0B7F));
        assert_eq!(unicode_block_bounds('\u{1000}'), (0x1000, 0x109F));
        assert_eq!(unicode_block_bounds('\u{3005}'), (0x3000, 0x303F));
        assert_eq!(unicode_block_bounds('\u{FFF0}'), (0xFFF0, 0xFFFF));

        // Exhaustively verify BMP non-ASCII scalar values form a clean partition.
        let mut prev_bounds: Option<(u32, u32)> = None;
        for cp in 0x0080..=0xFFFF_u32 {
            let Some(ch) = char::from_u32(cp) else {
                continue;
            };
            let bounds = unicode_block_bounds(ch);
            assert!(
                bounds.0 <= cp && cp <= bounds.1,
                "cp {cp:#X} outside returned bounds {bounds:?}"
            );
            assert!(
                bounds.1 - bounds.0 < 256,
                "block size must remain <= 256 for {cp:#X}: {bounds:?}"
            );
            if let Some(prev) = prev_bounds
                && bounds != prev
            {
                assert!(
                    prev.1 < bounds.0,
                    "overlapping bounds at {cp:#X}: prev={prev:?}, cur={bounds:?}"
                );
            }
            prev_bounds = Some(bounds);
        }
    }

    #[test]
    fn cross_block_bijection_across_fallback_and_explicit_boundaries() {
        let key = test_key(29);
        let spans: &[(u32, u32)] = &[
            (0x0180, 0x02FF), // Latin Extended-B + IPA / Spacing Modifier Letters
            (0x0B00, 0x0BFF), // Oriya + Tamil
            (0x1000, 0x10FF), // Myanmar + Georgian
            (0x3000, 0x30FF), // CJK Symbols + Hiragana + Katakana
        ];

        for preserve_case in [true, false] {
            let compiled =
                CompiledCharacterSubstitution::compile(&EntityType::Patient, &key, preserve_case);
            for &(span_start, span_end) in spans {
                let mut outputs = HashSet::new();
                for cp in span_start..=span_end {
                    let Some(ch) = char::from_u32(cp) else {
                        continue;
                    };
                    let mapped = compiled.substitute_char(ch);
                    assert!(
                        outputs.insert(mapped),
                        "bijection broken in {span_start:#X}..={span_end:#X} (preserve_case={preserve_case}): {ch:?} ({cp:#X}) collided on {mapped:?}"
                    );
                    if UnicodeCharClass::classify(ch, preserve_case).is_some() {
                        let (lo, hi) = unicode_block_bounds(ch);
                        let mapped_cp = u32::from(mapped);
                        assert!(
                            (lo..=hi).contains(&mapped_cp),
                            "mapped char {mapped:?} ({mapped_cp:#X}) escaped block {lo:#X}..={hi:#X} for {ch:?} ({cp:#X})"
                        );
                    }
                }
            }
        }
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
}
