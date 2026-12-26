//! In-place character-class scrambling (`character_scramble`).
//!
//! Replaces ASCII and Unicode letters with letters and ASCII and Unicode digits with digits while
//! preserving punctuation, whitespace, and symbols verbatim.
//!
//! - When `consistent == false` (default), lazily seeds a counter-mode `HMAC-SHA256` CSPRNG
//!   stream once per `ScrambleScratch` from OS entropy (`getrandom::fill`) in zeroized scratch
//!   memory with no cryptographic key required.
//! - When `consistent == true`, derives deterministic pseudorandom bytes via domain-separated
//!   HMAC-SHA256 (`DOMAIN_CHAR_SCRAMBLE`) over `(entity_type, value, block_counter)` so identical
//!   inputs map to identical scrambled outputs across tables and batches.

use std::fmt;
use std::sync::Arc;

use arrow_array::builder::GenericStringBuilder;
use arrow_array::{Array, ArrayRef, GenericStringArray, OffsetSizeTrait};
use arrow_schema::DataType;
use hmac::{Hmac, KeyInit, Mac};
use sha2::Sha256;
use unbak_core::{SecretBytes, Sensitive};
use unbak_policy::EntityType;
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

use crate::downcast;
use crate::entity::{
    DOMAIN_CHAR_SCRAMBLE, DOMAIN_CHAR_SCRAMBLE_REF, ENTITY_KEY_ABSENT_TAG, ENTITY_KEY_PRESENT_TAG,
    EntityKeyColumn, FramedHmacPrefix,
};
use crate::error::{DeidError, Result};

const UPPER_ALPHABET: &[u8; 26] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const LOWER_ALPHABET: &[u8; 26] = b"abcdefghijklmnopqrstuvwxyz";
const MIXED_ALPHABET: &[u8; 52] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const DIGIT_ALPHABET: &[u8; 10] = b"0123456789";

pub(crate) struct CsprngStream {
    mac: Option<Hmac<Sha256>>,
    counter: u64,
    rng_buf: [u8; 32],
    rng_pos: usize,
}

impl Default for CsprngStream {
    fn default() -> Self {
        Self {
            mac: None,
            counter: 0,
            rng_buf: [0_u8; 32],
            rng_pos: 32,
        }
    }
}

impl CsprngStream {
    fn seed_mac(column: &str, operation: &'static str) -> Result<Hmac<Sha256>> {
        let mut seed = Zeroizing::new([0_u8; 32]);
        getrandom::fill(&mut seed[..]).map_err(|_| DeidError::RngFailed {
            column: column.to_owned(),
            operation,
        })?;
        // HMAC-SHA256 accepts keys of any length (RFC 2104); `new_from_slice` is infallible for HMAC.
        #[expect(clippy::expect_used)]
        Ok(Hmac::<Sha256>::new_from_slice(&seed[..]).expect("HMAC-SHA256 accepts any key size"))
    }

    fn refill(&mut self, column: &str, operation: &'static str) -> Result<()> {
        if self.counter == u64::MAX {
            self.mac = None;
            self.counter = 0;
        }
        let base_mac = if let Some(mac) = self.mac.as_ref() {
            mac
        } else {
            let mac = Self::seed_mac(column, operation)?;
            self.counter = 0;
            self.mac.insert(mac)
        };
        let mut block_mac = base_mac.clone();
        block_mac.update(&self.counter.to_be_bytes());
        let digest = block_mac.finalize().into_bytes();
        self.rng_buf.copy_from_slice(&digest);
        self.counter += 1;
        self.rng_pos = 0;
        Ok(())
    }

    fn next_byte(&mut self, column: &str, operation: &'static str) -> Result<u8> {
        if self.rng_pos >= self.rng_buf.len() {
            self.refill(column, operation)?;
        }
        let b = self.rng_buf[self.rng_pos];
        self.rng_pos += 1;
        Ok(b)
    }

    pub(crate) fn next_u64(&mut self, column: &str, operation: &'static str) -> Result<u64> {
        let mut bytes = Zeroizing::new([0_u8; 8]);
        let remaining = self.rng_buf.len().saturating_sub(self.rng_pos);
        if remaining >= 8 {
            if let Some(chunk) = self.rng_buf.get(self.rng_pos..self.rng_pos + 8) {
                bytes.copy_from_slice(chunk);
            }
            self.rng_pos += 8;
        } else {
            if remaining > 0
                && let Some(tail) = self.rng_buf.get(self.rng_pos..)
            {
                bytes[..remaining].copy_from_slice(tail);
            }
            self.refill(column, operation)?;
            let needed = 8 - remaining;
            if let Some(head) = self.rng_buf.get(..needed) {
                bytes[remaining..].copy_from_slice(head);
            }
            self.rng_pos = needed;
        }
        Ok(u64::from_be_bytes(*bytes))
    }

    #[cfg(test)]
    pub(crate) fn is_seeded(&self) -> bool {
        self.mac.is_some()
    }

    #[cfg(test)]
    pub(crate) fn counter(&self) -> u64 {
        self.counter
    }
}

impl Zeroize for CsprngStream {
    fn zeroize(&mut self) {
        self.mac = None;
        self.counter.zeroize();
        self.rng_buf.zeroize();
        self.rng_pos = self.rng_buf.len();
    }
}

/// Redacted, automatically zeroized per-batch scratch buffer for character scrambling.
pub(crate) struct ScrambleScratch {
    out: String,
    stream: CsprngStream,
}

impl Default for ScrambleScratch {
    fn default() -> Self {
        Self {
            out: String::with_capacity(64),
            stream: CsprngStream::default(),
        }
    }
}

impl Zeroize for ScrambleScratch {
    fn zeroize(&mut self) {
        self.out.zeroize();
        self.stream.zeroize();
    }
}

impl Drop for ScrambleScratch {
    fn drop(&mut self) {
        self.zeroize();
    }
}

impl ZeroizeOnDrop for ScrambleScratch {}

impl ScrambleScratch {
    pub(crate) fn with_capacity(cap: usize) -> Self {
        Self {
            out: String::with_capacity(cap),
            stream: CsprngStream::default(),
        }
    }

    pub(crate) fn as_str(&self) -> &str {
        self.out.as_str()
    }

    pub(crate) fn clear_output_and_zeroize(&mut self) {
        self.out.zeroize();
    }

    fn next_csprng_byte(&mut self, column: &str) -> Result<u8> {
        self.stream.next_byte(column, "character_scramble")
    }
}

impl fmt::Debug for ScrambleScratch {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("ScrambleScratch(<redacted>)")
    }
}

struct DeterministicByteStream<'a> {
    prefix: &'a FramedHmacPrefix,
    value_bytes: &'a [u8],
    value_prefix: Option<FramedHmacPrefix>,
    counter: u32,
    block: Zeroizing<[u8; 32]>,
    pos: usize,
}

impl<'a> DeterministicByteStream<'a> {
    fn new(prefix: &'a FramedHmacPrefix, value_bytes: &'a [u8]) -> Self {
        Self {
            prefix,
            value_bytes,
            value_prefix: None,
            counter: 0,
            block: Zeroizing::new([0_u8; 32]),
            pos: 32,
        }
    }

    fn from_value_prefix(prefix: &'a FramedHmacPrefix, value_prefix: FramedHmacPrefix) -> Self {
        Self {
            prefix,
            value_bytes: &[],
            value_prefix: Some(value_prefix),
            counter: 0,
            block: Zeroizing::new([0_u8; 32]),
            pos: 32,
        }
    }

    fn next_byte(&mut self) -> u8 {
        if self.pos >= 32 {
            let value_prefix = self
                .value_prefix
                .get_or_insert_with(|| self.prefix.with_part(self.value_bytes));
            let ctr_bytes = self.counter.to_be_bytes();
            let digest = value_prefix.finalize_with(&[&ctr_bytes]);
            self.block.copy_from_slice(&digest);
            self.counter = self.counter.wrapping_add(1);
            self.pos = 0;
        }
        let b = self.block[self.pos];
        self.pos += 1;
        b
    }
}

/// Rejection-sample a uniform index in `0..modulus` from a byte stream (`modulus <= 52`).
fn sample_uniform<F>(modulus: u8, mut next_byte: F) -> Result<usize>
where
    F: FnMut() -> Result<u8>,
{
    let limit = (256_u16 / u16::from(modulus)) * u16::from(modulus);
    loop {
        let b = u16::from(next_byte()?);
        if b < limit {
            return Ok(usize::from(b % u16::from(modulus)));
        }
    }
}

fn scramble_char<F>(ch: char, preserve_case: bool, next_byte: &mut F) -> Result<char>
where
    F: FnMut() -> Result<u8>,
{
    if ch.is_ascii_digit() || (!ch.is_ascii() && ch.is_numeric()) {
        let idx = sample_uniform(10, next_byte)?;
        return Ok(char::from(DIGIT_ALPHABET[idx]));
    }
    if ch.is_alphabetic() {
        if preserve_case {
            if ch.is_uppercase() {
                let idx = sample_uniform(26, next_byte)?;
                return Ok(char::from(UPPER_ALPHABET[idx]));
            }
            let idx = sample_uniform(26, next_byte)?;
            return Ok(char::from(LOWER_ALPHABET[idx]));
        }
        let idx = sample_uniform(52, next_byte)?;
        return Ok(char::from(MIXED_ALPHABET[idx]));
    }
    Ok(ch)
}

/// Scramble `value` into `scratch.out` using either keyed deterministic HMAC-SHA256 (when
/// `consistent_prefix` is `Some`) or unkeyed CSPRNG (when `consistent_prefix` is `None`).
pub(crate) fn character_scramble_str_into(
    column: &str,
    value: &str,
    preserve_case: bool,
    consistent_prefix: Option<&FramedHmacPrefix>,
    scratch: &mut ScrambleScratch,
) -> Result<()> {
    scratch.out.clear();
    scratch.out.reserve(value.len());

    if let Some(prefix) = consistent_prefix {
        let mut stream = DeterministicByteStream::new(prefix, value.as_bytes());
        let mut next = || -> Result<u8> { Ok(stream.next_byte()) };
        for ch in value.chars() {
            let mapped = scramble_char(ch, preserve_case, &mut next)?;
            scratch.out.push(mapped);
        }
    } else {
        for ch in value.chars() {
            let mut next = || scratch.next_csprng_byte(column);
            let mapped = scramble_char(ch, preserve_case, &mut next)?;
            scratch.out.push(mapped);
        }
    }

    Ok(())
}

/// Scramble a single string in place, replacing letters with letters and digits with digits while
/// preserving punctuation, whitespace, and symbols.
///
/// When `key` is `Some`, produces deterministic output scoped by `entity_type`. When `key` is
/// `None`, uses unkeyed OS CSPRNG.
///
/// # Errors
/// Returns [`DeidError::RngFailed`] if the OS CSPRNG fails in unkeyed mode.
pub fn character_scramble_str(
    value: &str,
    preserve_case: bool,
    entity_type: &EntityType,
    key: Option<&SecretBytes>,
) -> Result<String> {
    let prefix = key.map(|k| {
        FramedHmacPrefix::new(k, DOMAIN_CHAR_SCRAMBLE)
            .with_part(entity_type.domain_tag().as_bytes())
    });
    let mut scratch = ScrambleScratch::with_capacity(value.len());
    character_scramble_str_into(
        "character_scramble",
        value,
        preserve_case,
        prefix.as_ref(),
        &mut scratch,
    )?;
    let out = scratch.as_str().to_owned();
    scratch.clear_output_and_zeroize();
    Ok(out)
}

fn character_scramble_str_with_stream(
    value: &str,
    preserve_case: bool,
    mut stream: DeterministicByteStream<'_>,
    scratch: &mut ScrambleScratch,
) -> Result<()> {
    scratch.out.clear();
    scratch.out.reserve(value.len());
    let mut next = || -> Result<u8> { Ok(stream.next_byte()) };
    for ch in value.chars() {
        let mapped = scramble_char(ch, preserve_case, &mut next)?;
        scratch.out.push(mapped);
    }
    Ok(())
}

/// Apply character-class scrambling to an Arrow `Utf8` or `LargeUtf8` column.
///
/// When `ref_keys` and `key` are both `Some`, derives deterministic bytes from the reference
/// column cell using [`DOMAIN_CHAR_SCRAMBLE_REF`] and [`ENTITY_KEY_PRESENT_TAG`] /
/// [`ENTITY_KEY_ABSENT_TAG`] framing instead of hashing each target cell's own value.
///
/// # Errors
/// Returns [`DeidError::UnsupportedType`] for non-UTF-8 columns, [`DeidError::LengthMismatch`] if
/// `ref_keys` length mismatches `array.len()`, or [`DeidError::RngFailed`] if unkeyed CSPRNG fails.
pub fn character_scramble_array(
    column: &str,
    array: &dyn Array,
    preserve_case: bool,
    entity_type: &EntityType,
    key: Option<&SecretBytes>,
    ref_keys: Option<&[Option<Sensitive<String>>]>,
) -> Result<ArrayRef> {
    let ek_col = ref_keys.map(EntityKeyColumn::from_slice);
    character_scramble_array_with_ref(
        column,
        array,
        preserve_case,
        entity_type,
        key,
        ek_col.as_ref(),
        None,
    )
}

/// Apply character-class scrambling to an Arrow `Utf8` or `LargeUtf8` column with an optional
/// borrowed [`EntityKeyColumn`] reference array and optional conditional-override row index map.
///
/// # Errors
/// Returns [`DeidError::UnsupportedType`] for non-UTF-8 columns, [`DeidError::LengthMismatch`] if
/// `ref_keys` length mismatches `array.len()`, or [`DeidError::RngFailed`] if unkeyed CSPRNG fails.
pub(crate) fn character_scramble_array_with_ref(
    column: &str,
    array: &dyn Array,
    preserve_case: bool,
    entity_type: &EntityType,
    key: Option<&SecretBytes>,
    ref_keys: Option<&EntityKeyColumn<'_>>,
    row_indices: Option<&[usize]>,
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
    match array.data_type() {
        DataType::Utf8 => character_scramble_utf8_array::<i32>(
            column,
            array,
            preserve_case,
            entity_type,
            key,
            ref_keys,
            row_indices,
        ),
        DataType::LargeUtf8 => character_scramble_utf8_array::<i64>(
            column,
            array,
            preserve_case,
            entity_type,
            key,
            ref_keys,
            row_indices,
        ),
        other => Err(DeidError::UnsupportedType {
            column: column.to_owned(),
            operation: "character_scramble",
            data_type: format!("{other:?}"),
        }),
    }
}

fn character_scramble_utf8_array<O: OffsetSizeTrait>(
    column: &str,
    array: &dyn Array,
    preserve_case: bool,
    entity_type: &EntityType,
    key: Option<&SecretBytes>,
    ref_keys: Option<&EntityKeyColumn<'_>>,
    row_indices: Option<&[usize]>,
) -> Result<ArrayRef> {
    let n = array.len();
    let typed = downcast::<GenericStringArray<O>>(array, column, "character_scramble")?;
    let mut builder = GenericStringBuilder::<O>::with_capacity(n, n.saturating_mul(16));
    let mut scratch = ScrambleScratch::with_capacity(64);

    if let (Some(k), Some(keys)) = (key, ref_keys) {
        let ref_base = FramedHmacPrefix::new(k, DOMAIN_CHAR_SCRAMBLE_REF)
            .with_part(entity_type.domain_tag().as_bytes())
            .with_part(column.as_bytes());
        let present_prefix = ref_base.with_part(ENTITY_KEY_PRESENT_TAG);
        let absent_prefix = ref_base.with_part(ENTITY_KEY_ABSENT_TAG);

        for i in 0..n {
            if typed.is_null(i) {
                builder.append_null();
            } else {
                let val = Sensitive::new(typed.value(i));
                let row_idx = row_indices.map_or(i, |idxs| idxs[i]);
                let stream = match keys.get(row_idx) {
                    Some(ref_val) => {
                        DeterministicByteStream::new(&present_prefix, ref_val.as_bytes())
                    }
                    None => DeterministicByteStream::from_value_prefix(
                        &absent_prefix,
                        absent_prefix.clone(),
                    ),
                };
                character_scramble_str_with_stream(
                    val.expose_secret(),
                    preserve_case,
                    stream,
                    &mut scratch,
                )?;
                builder.append_value(scratch.as_str());
                scratch.clear_output_and_zeroize();
            }
        }
        return Ok(Arc::new(builder.finish()));
    }

    let prefix = key.map(|k| {
        FramedHmacPrefix::new(k, DOMAIN_CHAR_SCRAMBLE)
            .with_part(entity_type.domain_tag().as_bytes())
    });

    for i in 0..n {
        if typed.is_null(i) {
            builder.append_null();
        } else {
            let val = Sensitive::new(typed.value(i));
            character_scramble_str_into(
                column,
                val.expose_secret(),
                preserve_case,
                prefix.as_ref(),
                &mut scratch,
            )?;
            builder.append_value(scratch.as_str());
            scratch.clear_output_and_zeroize();
        }
    }
    Ok(Arc::new(builder.finish()))
}

#[cfg(test)]
mod tests {
    use arrow_array::{LargeStringArray, StringArray};
    use proptest::prelude::*;

    use super::*;

    fn random_test_key() -> SecretBytes {
        let mut raw = Zeroizing::new([0_u8; 32]);
        getrandom::fill(&mut raw[..]).expect("getrandom");
        SecretBytes::new(&raw[..])
    }

    #[test]
    fn unkeyed_character_scramble_preserves_classes_case_and_punctuation_on_utf8_and_large_utf8() {
        let values = vec![
            Some("ABC.123 123-456-789 Go!"),
            Some("café-9876"),
            Some("日本語-0123"),
            Some(""),
            None,
        ];
        let utf8 = StringArray::from(values.clone());
        let out_utf8 =
            character_scramble_array("code", &utf8, true, &EntityType::Patient, None, None)
                .expect("utf8 scramble");
        let out_utf8 = out_utf8
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("utf8");

        let large = LargeStringArray::from(values.clone());
        let out_large =
            character_scramble_array("code", &large, true, &EntityType::Patient, None, None)
                .expect("large utf8 scramble");
        let out_large = out_large
            .as_any()
            .downcast_ref::<LargeStringArray>()
            .expect("large utf8");

        assert!(out_utf8.is_null(4));
        assert!(out_large.is_null(4));
        assert_eq!(out_utf8.value(3), "");
        assert_eq!(out_large.value(3), "");

        let sample = out_utf8.value(0);
        assert_eq!(
            sample.chars().count(),
            "ABC.123 123-456-789 Go!".chars().count()
        );
        for (orig, masked) in "ABC.123 123-456-789 Go!".chars().zip(sample.chars()) {
            if orig.is_ascii_uppercase() {
                assert!(masked.is_ascii_uppercase());
            } else if orig.is_ascii_lowercase() {
                assert!(masked.is_ascii_lowercase());
            } else if orig.is_ascii_digit() {
                assert!(masked.is_ascii_digit());
            } else {
                assert_eq!(orig, masked);
            }
        }

        // Unicode letters & digits also map to letters/digits with punctuation preserved.
        let unicode_masked = out_utf8.value(1);
        let chars: Vec<char> = unicode_masked.chars().collect();
        assert_eq!(chars.len(), 9);
        assert!(chars[0..4].iter().all(char::is_ascii_lowercase));
        assert_eq!(chars[4], '-');
        assert!(chars[5..9].iter().all(char::is_ascii_digit));
    }

    #[test]
    fn keyed_character_scramble_is_deterministic_across_calls_and_changes_with_key() {
        let key1 = random_test_key();
        let key2 = random_test_key();

        let a1 =
            character_scramble_str("ProductId:123-Go!", true, &EntityType::Patient, Some(&key1))
                .expect("scramble 1");
        let a2 =
            character_scramble_str("ProductId:123-Go!", true, &EntityType::Patient, Some(&key1))
                .expect("scramble 2");
        let b1 =
            character_scramble_str("ProductId:123-Go!", true, &EntityType::Patient, Some(&key2))
                .expect("scramble 3");
        assert_eq!(a1, a2);
        assert_ne!(a1, b1);

        let mut scratch = ScrambleScratch::with_capacity(16);
        scratch.out.push_str("sensitive-text");
        assert_eq!(format!("{scratch:?}"), "ScrambleScratch(<redacted>)");
        scratch.clear_output_and_zeroize();
        assert_eq!(scratch.as_str(), "");
    }

    fn reference_scramble_str(
        value: &str,
        preserve_case: bool,
        prefix: &FramedHmacPrefix,
    ) -> String {
        let value_bytes = value.as_bytes();
        let mut counter: u32 = 0;
        let mut block = [0_u8; 32];
        let mut pos = 32_usize;
        let mut next = || -> Result<u8> {
            if pos >= 32 {
                let ctr_bytes = counter.to_be_bytes();
                block = prefix.finalize_with(&[value_bytes, &ctr_bytes]);
                counter = counter.wrapping_add(1);
                pos = 0;
            }
            let b = block[pos];
            pos += 1;
            Ok(b)
        };
        let mut out = String::with_capacity(value.len());
        for ch in value.chars() {
            out.push(scramble_char(ch, preserve_case, &mut next).expect("reference scramble"));
        }
        out
    }

    fn make_ascii_string(len: usize) -> String {
        let pattern = "AbCdEf0123456789-XyZ_";
        let mut s = String::with_capacity(len);
        while s.len() < len {
            let rem = len - s.len();
            s.push_str(&pattern[..rem.min(pattern.len())]);
        }
        s
    }

    #[test]
    fn deterministic_byte_stream_is_lazy_and_bit_exact_with_reference_across_blocks() {
        let key = random_test_key();
        let prefix = FramedHmacPrefix::new(&key, DOMAIN_CHAR_SCRAMBLE)
            .with_part(EntityType::Patient.domain_tag().as_bytes());

        let inputs = [
            String::new(),
            "--- !!! ...".to_owned(),
            make_ascii_string(64),
            make_ascii_string(512),
            make_ascii_string(4096),
            "café-日本語-Ελλάδα-٠١٢٣-🎉".repeat(32),
        ];

        for input in &inputs {
            let value_bytes = input.as_bytes();
            let mut stream = DeterministicByteStream::new(&prefix, value_bytes);
            assert!(
                stream.value_prefix.is_none(),
                "value_prefix must stay lazily uninitialized before first byte is drawn"
            );

            // Compare 6 full 32-byte HMAC blocks (192 bytes) against uncached finalize_with.
            for block_idx in 0_u32..6 {
                let expected = prefix.finalize_with(&[value_bytes, &block_idx.to_be_bytes()]);
                let mut actual = [0_u8; 32];
                for byte in &mut actual {
                    *byte = stream.next_byte();
                }
                assert!(stream.value_prefix.is_some());
                assert_eq!(
                    actual,
                    expected,
                    "block {block_idx} mismatch for input len {}",
                    value_bytes.len()
                );
            }
        }
    }

    #[test]
    fn keyed_character_scramble_is_bit_exact_on_multiblock_empty_punctuation_and_unicode_inputs() {
        let key = random_test_key();
        let entity = EntityType::Patient;
        let prefix = FramedHmacPrefix::new(&key, DOMAIN_CHAR_SCRAMBLE)
            .with_part(entity.domain_tag().as_bytes());

        let inputs = [
            String::new(),
            "--- !!! ... \t\n @#$%^&*()_+={}[]|;:',.<>?/".to_owned(),
            "Ab1-Cd2".to_owned(),
            make_ascii_string(64),
            make_ascii_string(512),
            make_ascii_string(4096),
            "café-9876".to_owned(),
            "日本語-0123-Ελλάδα-Кириллица-٠١٢٣".to_owned(),
            "café-日本語-Ω9-🎉 ".repeat(40),
        ];

        for input in &inputs {
            for preserve_case in [true, false] {
                let actual = character_scramble_str(input, preserve_case, &entity, Some(&key))
                    .expect("deterministic scramble");
                let expected = reference_scramble_str(input, preserve_case, &prefix);
                assert_eq!(
                    actual,
                    expected,
                    "bit-exact mismatch for input len {} (preserve_case={preserve_case})",
                    input.len()
                );
            }
        }

        // Empty and punctuation-only inputs should remain identical without drawing stream bytes.
        let punct = "--- !!! ... \t\n @#$%";
        assert_eq!(
            character_scramble_str("", true, &entity, Some(&key)).expect("empty"),
            ""
        );
        assert_eq!(
            character_scramble_str(punct, true, &entity, Some(&key)).expect("punct"),
            punct
        );
    }

    #[test]
    fn unkeyed_character_scramble_handles_multiblock_strings_and_advances_stream_counter() {
        let mut scratch = ScrambleScratch::with_capacity(64);
        let inputs = [
            make_ascii_string(64),
            make_ascii_string(512),
            make_ascii_string(4096),
            "café-日本語-Ω9-🎉 ".repeat(40),
        ];

        for input in &inputs {
            for preserve_case in [true, false] {
                let prev_counter = scratch.stream.counter;
                character_scramble_str_into("col", input, preserve_case, None, &mut scratch)
                    .expect("unkeyed multiblock scramble");
                let out = scratch.as_str();
                assert_eq!(out.chars().count(), input.chars().count());
                for (orig, masked) in input.chars().zip(out.chars()) {
                    if orig.is_ascii_digit() || (!orig.is_ascii() && orig.is_numeric()) {
                        assert!(masked.is_ascii_digit());
                    } else if orig.is_alphabetic() {
                        if preserve_case {
                            if orig.is_uppercase() {
                                assert!(masked.is_ascii_uppercase());
                            } else {
                                assert!(masked.is_ascii_lowercase());
                            }
                        } else {
                            assert!(masked.is_ascii_alphabetic());
                        }
                    } else {
                        assert_eq!(orig, masked);
                    }
                }
                assert!(scratch.stream.mac.is_some());
                assert!(
                    scratch.stream.counter > prev_counter,
                    "multi-block input len {} must advance stream counter",
                    input.len()
                );
                scratch.clear_output_and_zeroize();
            }
        }
    }

    #[test]
    fn unkeyed_character_scramble_produces_distinct_outputs_across_instances() {
        let input = make_ascii_string(128);
        let out1 = character_scramble_str(&input, true, &EntityType::Patient, None)
            .expect("unkeyed scramble 1");
        let out2 = character_scramble_str(&input, true, &EntityType::Patient, None)
            .expect("unkeyed scramble 2");
        assert_ne!(out1, out2);

        let arr = StringArray::from(vec![Some(input.as_str()), Some(input.as_str())]);
        let arr_out1 =
            character_scramble_array("code", &arr, true, &EntityType::Patient, None, None)
                .expect("array scramble 1");
        let arr_out2 =
            character_scramble_array("code", &arr, true, &EntityType::Patient, None, None)
                .expect("array scramble 2");
        let a1 = arr_out1
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("utf8");
        let a2 = arr_out2
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("utf8");
        assert_ne!(a1.value(0), a1.value(1));
        assert_ne!(a1.value(0), a2.value(0));
    }

    #[test]
    fn unkeyed_scramble_scratch_is_lazily_seeded_on_empty_and_punctuation_inputs() {
        let mut scratch = ScrambleScratch::default();
        assert!(scratch.stream.mac.is_none());
        assert_eq!(scratch.stream.counter, 0);
        assert_eq!(scratch.stream.rng_pos, 32);

        let non_alnum_inputs = ["", "--- !!! ... \t\n @#$%^&*()_+={}[]|;:',.<>?/", "🎉🚀✨"];
        for input in non_alnum_inputs {
            character_scramble_str_into("col", input, true, None, &mut scratch)
                .expect("non-alnum scramble");
            assert_eq!(scratch.as_str(), input);
            assert!(
                scratch.stream.mac.is_none(),
                "stream must remain unseeded for non-alphanumeric input {input:?}"
            );
            assert_eq!(scratch.stream.counter, 0);
            assert_eq!(scratch.stream.rng_pos, 32);
            scratch.clear_output_and_zeroize();
        }
    }

    #[test]
    fn scramble_scratch_zeroize_resets_stream_state_and_clear_output_preserves_stream() {
        let mut scratch = ScrambleScratch::with_capacity(64);
        character_scramble_str_into("col", &make_ascii_string(128), true, None, &mut scratch)
            .expect("scramble");
        assert!(scratch.stream.mac.is_some());
        let counter_after_first = scratch.stream.counter;
        assert!(counter_after_first >= 4);

        // `clear_output_and_zeroize` must clear `out` while keeping the seeded stream active.
        scratch.clear_output_and_zeroize();
        assert_eq!(scratch.as_str(), "");
        assert!(scratch.stream.mac.is_some());
        assert_eq!(scratch.stream.counter, counter_after_first);

        // `zeroize` must drop the HMAC state, zero `rng_buf`, and reset `counter` and `rng_pos`.
        scratch.zeroize();
        assert_eq!(scratch.as_str(), "");
        assert!(scratch.stream.mac.is_none());
        assert_eq!(scratch.stream.counter, 0);
        assert_eq!(scratch.stream.rng_buf, [0_u8; 32]);
        assert_eq!(scratch.stream.rng_pos, 32);

        // Reusing after `zeroize` lazily reseeds and produces valid scrambled output.
        character_scramble_str_into("col", "AbCd-1234", true, None, &mut scratch)
            .expect("scramble after zeroize");
        assert!(scratch.stream.mac.is_some());
        assert_eq!(scratch.stream.counter, 1);
        assert_eq!(scratch.as_str().len(), 9);
    }

    #[test]
    fn csprng_stream_reseeds_and_resets_counter_at_u64_max() {
        let mut scratch = ScrambleScratch::default();
        let _ = scratch.next_csprng_byte("col").expect("initial seed");
        assert!(scratch.stream.mac.is_some());
        assert_eq!(scratch.stream.counter, 1);

        // Force counter to u64::MAX and exhaust current buffer; next byte must reseed and reset counter.
        scratch.stream.counter = u64::MAX;
        scratch.stream.rng_pos = scratch.stream.rng_buf.len();
        let _ = scratch.next_csprng_byte("col").expect("reseed at u64::MAX");
        assert!(scratch.stream.mac.is_some());
        assert_eq!(scratch.stream.counter, 1);
        assert_eq!(scratch.stream.rng_pos, 1);
    }

    #[test]
    fn csprng_stream_next_u64_refills_every_four_draws_and_handles_unaligned_reads() {
        let mut stream = CsprngStream::default();
        assert!(!stream.is_seeded());
        assert_eq!(stream.counter(), 0);

        let mut seen = Vec::with_capacity(5);
        for i in 0..4 {
            let v = stream.next_u64("col", "noise").expect("aligned draw");
            seen.push(v);
            assert!(stream.is_seeded());
            assert_eq!(stream.counter(), 1);
            assert_eq!(stream.rng_pos, (i + 1) * 8);
        }

        // Fifth draw must refill a second 32-byte block.
        let fifth = stream.next_u64("col", "noise").expect("second block draw");
        seen.push(fifth);
        assert_eq!(stream.counter(), 2);
        assert_eq!(stream.rng_pos, 8);
        assert!(seen.windows(2).any(|w| w[0] != w[1]));

        // Advance to an unaligned position near the end of the buffer (3 bytes remaining)
        // and verify next_u64 spans across the refill boundary cleanly.
        stream.rng_pos = 29;
        let _ = stream
            .next_u64("col", "noise")
            .expect("unaligned boundary draw");
        assert_eq!(stream.counter(), 3);
        assert_eq!(stream.rng_pos, 5);
    }

    proptest! {
        #[test]
        fn prop_character_scramble_preserves_length_and_character_classes(input in ".{0,64}") {
            let key = random_test_key();
            let out = character_scramble_str(&input, true, &EntityType::Patient, Some(&key))
                .expect("scramble");
            prop_assert_eq!(out.chars().count(), input.chars().count());
            for (orig, masked) in input.chars().zip(out.chars()) {
                if orig.is_ascii_digit() || (!orig.is_ascii() && orig.is_numeric()) {
                    prop_assert!(masked.is_ascii_digit());
                } else if orig.is_alphabetic() {
                    prop_assert!(masked.is_ascii_alphabetic());
                    if orig.is_uppercase() {
                        prop_assert!(masked.is_ascii_uppercase());
                    } else {
                        prop_assert!(masked.is_ascii_lowercase());
                    }
                } else {
                    prop_assert_eq!(orig, masked);
                }
            }
        }
    }
}
