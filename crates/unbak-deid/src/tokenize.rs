//! Deterministic HMAC-SHA256 tokenization and joint mixed-radix Feistel format-preserving
//! encryption (FPE).

use std::sync::Arc;

use arrow_array::builder::{
    BinaryBuilder, FixedSizeBinaryBuilder, Int8Builder, Int16Builder, Int32Builder, Int64Builder,
    LargeBinaryBuilder, LargeStringBuilder, StringBuilder, UInt8Builder,
};
use arrow_array::{
    Array, ArrayRef, BinaryArray, FixedSizeBinaryArray, Int8Array, Int16Array, Int32Array,
    Int64Array, LargeBinaryArray, LargeStringArray, StringArray, UInt8Array,
};
use arrow_schema::DataType;
use unbak_core::{SecretBytes, Sensitive};
use unbak_policy::EntityType;
use unbak_types::LogicalType;

use crate::entity::{DOMAIN_FPE, DOMAIN_TOKENIZE, encode_hex_lower, hmac_sha256_framed};
use crate::error::{DeidError, Result};

/// Number of Feistel rounds used for format-preserving mixed-radix permutations.
const FEISTEL_ROUNDS: u8 = 8;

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
#[allow(clippy::too_many_lines)]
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

    match array.data_type() {
        DataType::Utf8 => {
            let typed = downcast::<StringArray>(array, column)?;
            let mut builder = StringBuilder::with_capacity(n, n.saturating_mul(28));
            for i in 0..n {
                if typed.is_null(i) {
                    builder.append_null();
                } else {
                    let val = Sensitive::new(typed.value(i));
                    let out =
                        tokenize_str(val.expose_secret(), entity_type, key, format_preserving);
                    builder.append_value(out);
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        DataType::LargeUtf8 => {
            let typed = downcast::<LargeStringArray>(array, column)?;
            let mut builder = LargeStringBuilder::with_capacity(n, n.saturating_mul(28));
            for i in 0..n {
                if typed.is_null(i) {
                    builder.append_null();
                } else {
                    let val = Sensitive::new(typed.value(i));
                    let out =
                        tokenize_str(val.expose_secret(), entity_type, key, format_preserving);
                    builder.append_value(out);
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        DataType::Int32 => {
            let typed = downcast::<Int32Array>(array, column)?;
            let mut builder = Int32Builder::with_capacity(n);
            for i in 0..n {
                if typed.is_null(i) {
                    builder.append_null();
                } else {
                    let norm = Sensitive::new(typed.value(i).to_string());
                    let digest = hmac_sha256_framed(
                        key,
                        DOMAIN_TOKENIZE,
                        &[entity_tag, norm.expose_secret().as_bytes()],
                    );
                    builder.append_value(digest_to_positive_i32(&digest));
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        DataType::Int64 => {
            let typed = downcast::<Int64Array>(array, column)?;
            let mut builder = Int64Builder::with_capacity(n);
            for i in 0..n {
                if typed.is_null(i) {
                    builder.append_null();
                } else {
                    let norm = Sensitive::new(typed.value(i).to_string());
                    let digest = hmac_sha256_framed(
                        key,
                        DOMAIN_TOKENIZE,
                        &[entity_tag, norm.expose_secret().as_bytes()],
                    );
                    builder.append_value(digest_to_positive_i64(&digest));
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        DataType::Int16 => {
            let typed = downcast::<Int16Array>(array, column)?;
            let mut builder = Int16Builder::with_capacity(n);
            for i in 0..n {
                if typed.is_null(i) {
                    builder.append_null();
                } else {
                    let norm = Sensitive::new(typed.value(i).to_string());
                    let digest = hmac_sha256_framed(
                        key,
                        DOMAIN_TOKENIZE,
                        &[entity_tag, norm.expose_secret().as_bytes()],
                    );
                    let raw = u16::from_be_bytes([digest[0], digest[1]]) & 0x7FFF;
                    let tok = i16::try_from(raw).unwrap_or(1).max(1);
                    builder.append_value(tok);
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        DataType::Int8 => {
            let typed = downcast::<Int8Array>(array, column)?;
            let mut builder = Int8Builder::with_capacity(n);
            for i in 0..n {
                if typed.is_null(i) {
                    builder.append_null();
                } else {
                    let norm = Sensitive::new(typed.value(i).to_string());
                    let digest = hmac_sha256_framed(
                        key,
                        DOMAIN_TOKENIZE,
                        &[entity_tag, norm.expose_secret().as_bytes()],
                    );
                    let tok = i8::try_from(digest[0] & 0x7F).unwrap_or(1).max(1);
                    builder.append_value(tok);
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        DataType::UInt8 => {
            let typed = downcast::<UInt8Array>(array, column)?;
            let mut builder = UInt8Builder::with_capacity(n);
            for i in 0..n {
                if typed.is_null(i) {
                    builder.append_null();
                } else {
                    let norm = Sensitive::new(typed.value(i).to_string());
                    let digest = hmac_sha256_framed(
                        key,
                        DOMAIN_TOKENIZE,
                        &[entity_tag, norm.expose_secret().as_bytes()],
                    );
                    builder.append_value(digest[0]);
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        DataType::Binary => {
            let typed = downcast::<BinaryArray>(array, column)?;
            let mut builder = BinaryBuilder::with_capacity(n, n.saturating_mul(32));
            for i in 0..n {
                if typed.is_null(i) {
                    builder.append_null();
                } else {
                    let val = Sensitive::new(typed.value(i));
                    let digest = hmac_sha256_framed(
                        key,
                        DOMAIN_TOKENIZE,
                        &[entity_tag, val.expose_secret()],
                    );
                    builder.append_value(digest);
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        DataType::LargeBinary => {
            let typed = downcast::<LargeBinaryArray>(array, column)?;
            let mut builder = LargeBinaryBuilder::with_capacity(n, n.saturating_mul(32));
            for i in 0..n {
                if typed.is_null(i) {
                    builder.append_null();
                } else {
                    let val = Sensitive::new(typed.value(i));
                    let digest = hmac_sha256_framed(
                        key,
                        DOMAIN_TOKENIZE,
                        &[entity_tag, val.expose_secret()],
                    );
                    builder.append_value(digest);
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        DataType::FixedSizeBinary(width) => {
            let typed = downcast::<FixedSizeBinaryArray>(array, column)?;
            let byte_width = usize::try_from(*width).map_err(|_| DeidError::UnsupportedType {
                column: column.to_owned(),
                operation: "tokenize",
                data_type: format!("FixedSizeBinary({width})"),
            })?;
            let mut builder = FixedSizeBinaryBuilder::with_capacity(n, *width);
            for i in 0..n {
                if typed.is_null(i) {
                    builder.append_null();
                } else {
                    let val = Sensitive::new(typed.value(i));
                    let mut out = expand_digest(key, entity_tag, val.expose_secret(), byte_width);
                    if *logical_type == LogicalType::Uuid && out.len() == 16 {
                        // Set RFC 4122 version 4 and variant bits for valid synthetic UUIDs.
                        out[6] = (out[6] & 0x0F) | 0x40;
                        out[8] = (out[8] & 0x3F) | 0x80;
                    }
                    builder
                        .append_value(&out)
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
    if format_preserving {
        return fpe_tokenize_str(value, entity_type, key);
    }
    let digest = hmac_sha256_framed(
        key,
        DOMAIN_TOKENIZE,
        &[entity_type.domain_tag().as_bytes(), value.as_bytes()],
    );
    let hex = encode_hex_lower(&digest[..12]);
    format!("tok_{hex}")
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
fn fpe_tokenize_str(value: &str, entity_type: &EntityType, key: &SecretBytes) -> String {
    // Reject non-ASCII inputs from FPE and fall back to opaque HMAC tokenization so accented or
    // Unicode characters can never pass through unencrypted.
    if !value.is_ascii() {
        return tokenize_str(value, entity_type, key, false);
    }

    let mut symbols: Vec<(u8, u8)> = Vec::with_capacity(value.len());
    let mut skeleton = String::with_capacity(value.len());

    for b in value.bytes() {
        if b.is_ascii_digit() {
            symbols.push((b - b'0', 10));
            skeleton.push('D');
        } else if b.is_ascii_uppercase() {
            symbols.push((b - b'A', 26));
            skeleton.push('U');
        } else if b.is_ascii_lowercase() {
            symbols.push((b - b'a', 26));
            skeleton.push('L');
        } else {
            skeleton.push(char::from(b));
        }
    }

    if symbols.is_empty() {
        return tokenize_str(value, entity_type, key, false);
    }

    let entity_tag = entity_type.domain_tag().as_bytes();
    let tweak = skeleton.as_bytes();
    feistel_permute_mixed_radix(&mut symbols, key, entity_tag, tweak);

    let mut sym_idx = 0_usize;
    let mut out = String::with_capacity(value.len());

    for b in value.bytes() {
        if b.is_ascii_digit() {
            out.push(char::from(b'0' + symbols[sym_idx].0));
            sym_idx += 1;
        } else if b.is_ascii_uppercase() {
            out.push(char::from(b'A' + symbols[sym_idx].0));
            sym_idx += 1;
        } else if b.is_ascii_lowercase() {
            out.push(char::from(b'a' + symbols[sym_idx].0));
            sym_idx += 1;
        } else {
            out.push(char::from(b));
        }
    }

    out
}

/// Bijective 8-round unbalanced mixed-radix Feistel permutation over a slice of `(value, radix)`
/// pairs (`0 <= value < radix`, `radix` in `{10, 26}`).
///
/// Each round mixes the entire `right` half into `left` via `HMAC-SHA256(key, DOMAIN_FPE, ...)`
/// using carry-propagating mixed-radix addition, then swaps `(left, right)`. Because
/// `FEISTEL_ROUNDS` is even (8), every position returns with its exact original radix while every
/// output symbol depends cryptographically on every input symbol across all character classes.
fn feistel_permute_mixed_radix(
    symbols: &mut [(u8, u8)],
    key: &SecretBytes,
    entity_tag: &[u8],
    tweak: &[u8],
) {
    let n = symbols.len();
    if n == 0 {
        return;
    }
    if n == 1 {
        let (val, radix) = symbols[0];
        let digest = hmac_sha256_framed(key, DOMAIN_FPE, &[entity_tag, tweak, &[0]]);
        let shift = 1 + (digest[0] % (radix - 1));
        symbols[0].0 = (val + shift) % radix;
        return;
    }

    let mid = n / 2;
    let mut left = symbols[..mid].to_vec();
    let mut right = symbols[mid..].to_vec();
    let mut right_vals = Vec::with_capacity(right.len().max(left.len()));

    for round in 0..FEISTEL_ROUNDS {
        right_vals.clear();
        right_vals.extend(right.iter().map(|&(v, _)| v));
        let round_buf = [round];
        let prf_bytes = prf_expand(
            key,
            DOMAIN_FPE,
            &[entity_tag, tweak, &round_buf, &right_vals],
            left.len(),
        );
        let mut carry = 0_u16;
        for ((val, radix), &mask) in left.iter_mut().zip(prf_bytes.iter()) {
            let r = u16::from(*radix);
            let sum = u16::from(*val) + u16::from(mask % *radix) + carry;
            #[allow(clippy::cast_possible_truncation)]
            {
                *val = (sum % r) as u8;
            }
            carry = sum / r;
        }
        std::mem::swap(&mut left, &mut right);
    }

    symbols[..mid].copy_from_slice(&left);
    symbols[mid..].copy_from_slice(&right);
}

fn prf_expand(key: &SecretBytes, domain: &[u8], base_parts: &[&[u8]], needed: usize) -> Vec<u8> {
    let mut out = Vec::with_capacity(needed);
    let mut counter: u32 = 0;
    while out.len() < needed {
        let ctr_bytes = counter.to_be_bytes();
        let mut parts: Vec<&[u8]> = Vec::with_capacity(base_parts.len() + 1);
        parts.extend_from_slice(base_parts);
        parts.push(&ctr_bytes);
        let block = hmac_sha256_framed(key, domain, &parts);
        let remaining = needed - out.len();
        out.extend_from_slice(&block[..remaining.min(block.len())]);
        counter = counter.wrapping_add(1);
    }
    out
}

fn expand_digest(key: &SecretBytes, entity_tag: &[u8], value: &[u8], needed: usize) -> Vec<u8> {
    if needed <= 32 {
        let digest = hmac_sha256_framed(key, DOMAIN_TOKENIZE, &[entity_tag, value]);
        return digest[..needed].to_vec();
    }
    prf_expand(key, DOMAIN_TOKENIZE, &[entity_tag, value], needed)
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

fn downcast<'a, T: 'static>(arr: &'a dyn Array, column: &str) -> Result<&'a T> {
    arr.as_any()
        .downcast_ref::<T>()
        .ok_or_else(|| DeidError::UnsupportedType {
            column: column.to_owned(),
            operation: "tokenize",
            data_type: format!("{:?}", arr.data_type()),
        })
}
