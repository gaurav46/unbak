//! Deterministic HMAC-SHA256 tokenization and joint mixed-radix Feistel format-preserving
//! encryption (FPE).

use std::fmt::Write as _;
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

/// Reusable scratch buffers for format-preserving Feistel tokenization.
///
/// All buffers holding plaintext-derived symbols, skeletons, or PRF masks are automatically
/// zeroized on drop.
#[derive(Default, Zeroize, ZeroizeOnDrop)]
pub(crate) struct FpeScratch {
    sym_vals: Vec<u8>,
    sym_radices: Vec<u8>,
    skeleton: String,
    left_vals: Vec<u8>,
    left_radices: Vec<u8>,
    right_vals: Vec<u8>,
    right_radices: Vec<u8>,
    prf_buf: Vec<u8>,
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
    let n = array.len();
    let entity_tag = entity_type.domain_tag().as_bytes();
    let tok_prefix = FramedHmacPrefix::new(key, DOMAIN_TOKENIZE).with_part(entity_tag);

    match array.data_type() {
        DataType::Utf8 => tokenize_utf8_array::<i32>(
            column,
            array,
            entity_tag,
            key,
            &tok_prefix,
            format_preserving,
        ),
        DataType::LargeUtf8 => tokenize_utf8_array::<i64>(
            column,
            array,
            entity_tag,
            key,
            &tok_prefix,
            format_preserving,
        ),
        DataType::Int32 => {
            tokenize_int_array::<Int32Type>(column, array, &tok_prefix, digest_to_positive_i32)
        }
        DataType::Int64 => {
            tokenize_int_array::<Int64Type>(column, array, &tok_prefix, digest_to_positive_i64)
        }
        DataType::Int16 => {
            tokenize_int_array::<Int16Type>(column, array, &tok_prefix, digest_to_positive_i16)
        }
        DataType::Int8 => {
            tokenize_int_array::<Int8Type>(column, array, &tok_prefix, digest_to_positive_i8)
        }
        DataType::UInt8 => {
            tokenize_int_array::<UInt8Type>(column, array, &tok_prefix, |digest| digest[0])
        }
        DataType::Binary => tokenize_binary_array::<i32>(column, array, &tok_prefix),
        DataType::LargeBinary => tokenize_binary_array::<i64>(column, array, &tok_prefix),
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
                    expand_digest_into(&tok_prefix, val.expose_secret(), byte_width, &mut out_buf);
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
    entity_tag: &[u8],
    key: &SecretBytes,
    tok_prefix: &FramedHmacPrefix,
    format_preserving: bool,
) -> Result<ArrayRef> {
    let n = array.len();
    let typed = downcast::<GenericStringArray<O>>(array, column, "tokenize")?;
    let mut builder = GenericStringBuilder::<O>::with_capacity(n, n.saturating_mul(28));
    if format_preserving {
        let fpe_prefix = FramedHmacPrefix::new(key, DOMAIN_FPE).with_part(entity_tag);
        let mut scratch = FpeScratch::default();
        for i in 0..n {
            if typed.is_null(i) {
                builder.append_null();
            } else {
                let val = Sensitive::new(typed.value(i));
                fpe_tokenize_str_into(val.expose_secret(), tok_prefix, &fpe_prefix, &mut scratch);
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
        fpe_tokenize_str_into(value, &tok_prefix, &fpe_prefix, &mut scratch);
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
pub(crate) fn fpe_tokenize_str_into(
    value: &str,
    tok_prefix: &FramedHmacPrefix,
    fpe_prefix: &FramedHmacPrefix,
    scratch: &mut FpeScratch,
) {
    // Reject non-ASCII inputs from FPE and fall back to opaque HMAC tokenization so accented or
    // Unicode characters can never pass through unencrypted.
    if !value.is_ascii() {
        tokenize_str_into(value, tok_prefix, &mut scratch.out);
        return;
    }

    scratch.sym_vals.clear();
    scratch.sym_radices.clear();
    scratch.skeleton.clear();

    for b in value.bytes() {
        if b.is_ascii_digit() {
            scratch.sym_vals.push(b - b'0');
            scratch.sym_radices.push(10);
            scratch.skeleton.push('D');
        } else if b.is_ascii_uppercase() {
            scratch.sym_vals.push(b - b'A');
            scratch.sym_radices.push(26);
            scratch.skeleton.push('U');
        } else if b.is_ascii_lowercase() {
            scratch.sym_vals.push(b - b'a');
            scratch.sym_radices.push(26);
            scratch.skeleton.push('L');
        } else {
            scratch.skeleton.push(char::from(b));
        }
    }

    if scratch.sym_vals.is_empty() {
        tokenize_str_into(value, tok_prefix, &mut scratch.out);
        return;
    }

    let tweak_prefix = fpe_prefix.with_part(scratch.skeleton.as_bytes());
    feistel_permute_mixed_radix(&tweak_prefix, scratch);

    let mut sym_idx = 0_usize;
    scratch.out.clear();
    scratch.out.reserve(value.len());

    for b in value.bytes() {
        if b.is_ascii_digit() {
            scratch
                .out
                .push(char::from(b'0' + scratch.sym_vals[sym_idx]));
            sym_idx += 1;
        } else if b.is_ascii_uppercase() {
            scratch
                .out
                .push(char::from(b'A' + scratch.sym_vals[sym_idx]));
            sym_idx += 1;
        } else if b.is_ascii_lowercase() {
            scratch
                .out
                .push(char::from(b'a' + scratch.sym_vals[sym_idx]));
            sym_idx += 1;
        } else {
            scratch.out.push(char::from(b));
        }
    }
}

/// Bijective 8-round unbalanced mixed-radix Feistel permutation over `scratch.sym_vals` and
/// `scratch.sym_radices` (`0 <= value < radix`, `radix` in `{10, 26}`).
///
/// Each round mixes the entire `right` half into `left` via `HMAC-SHA256(key, DOMAIN_FPE, ...)`
/// using carry-propagating mixed-radix addition, then swaps `(left, right)`. Because
/// `FEISTEL_ROUNDS` is even (8), every position returns with its exact original radix while every
/// output symbol depends cryptographically on every input symbol across all character classes.
fn feistel_permute_mixed_radix(tweak_prefix: &FramedHmacPrefix, scratch: &mut FpeScratch) {
    let n = scratch.sym_vals.len();
    if n == 0 {
        return;
    }
    if n == 1 {
        let val = scratch.sym_vals[0];
        let radix = scratch.sym_radices[0];
        let digest = tweak_prefix.finalize_with(&[&[0]]);
        let shift = 1 + (digest[0] % (radix - 1));
        scratch.sym_vals[0] = (val + shift) % radix;
        return;
    }

    let mid = n / 2;
    scratch.left_vals.clear();
    scratch
        .left_vals
        .extend_from_slice(&scratch.sym_vals[..mid]);
    scratch.left_radices.clear();
    scratch
        .left_radices
        .extend_from_slice(&scratch.sym_radices[..mid]);
    scratch.right_vals.clear();
    scratch
        .right_vals
        .extend_from_slice(&scratch.sym_vals[mid..]);
    scratch.right_radices.clear();
    scratch
        .right_radices
        .extend_from_slice(&scratch.sym_radices[mid..]);

    for round in 0..FEISTEL_ROUNDS {
        prf_expand_feistel_round_into(
            tweak_prefix,
            round,
            &scratch.right_vals,
            scratch.left_vals.len(),
            &mut scratch.prf_buf,
        );
        let mut carry = 0_u16;
        for ((val, &radix), &mask) in scratch
            .left_vals
            .iter_mut()
            .zip(scratch.left_radices.iter())
            .zip(scratch.prf_buf.iter())
        {
            let r = u16::from(radix);
            let sum = u16::from(*val) + u16::from(mask % radix) + carry;
            #[expect(clippy::cast_possible_truncation)]
            {
                *val = (sum % r) as u8;
            }
            carry = sum / r;
        }
        std::mem::swap(&mut scratch.left_vals, &mut scratch.right_vals);
        std::mem::swap(&mut scratch.left_radices, &mut scratch.right_radices);
    }

    scratch.sym_vals[..mid].copy_from_slice(&scratch.left_vals);
    scratch.sym_vals[mid..].copy_from_slice(&scratch.right_vals);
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
}
