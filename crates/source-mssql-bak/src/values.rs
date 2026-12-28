//! Clean-room SQL Server wire-format value decoders for all 24 P0 SQL Server data types.
//!
//! Reference: Microsoft SQL Server Storage Engine documentation and clean-room byte-level
//! verification documented in `docs/formats/mssql-page-record.md`.
//!
//! Every decoder validates exact byte lengths and ranges using checked arithmetic and never
//! embeds raw values in error messages.

use crate::error::{BakError, BakResult};

/// Number of days between `0001-01-01` (SQL Server `date`/`datetime2` epoch) and `1970-01-01`
/// (Unix / Arrow `Date32` epoch) in the proleptic Gregorian calendar.
pub const DAYS_0001_TO_1970: i64 = 719_162;

/// Number of days between `1900-01-01` (SQL Server `datetime`/`smalldatetime` epoch) and
/// `1970-01-01` (Unix / Arrow epoch).
pub const DAYS_1900_TO_1970: i64 = 25_567;

/// Maximum valid SQL Server `date` day count (`9999-12-31` since `0001-01-01`).
const MAX_SQL_DATE_DAYS: u32 = 3_652_058;

/// Microseconds per calendar day (`86_400 * 1_000_000`).
const MICROS_PER_DAY: i64 = 86_400_000_000;

/// Nanoseconds per calendar day (`86_400 * 1_000_000_000`).
const NANOS_PER_DAY: i64 = 86_400_000_000_000;

/// Ticks per day in SQL Server `datetime` (`86_400 * 300 = 25_920_000`).
const DATETIME_TICKS_PER_DAY: i32 = 25_920_000;

/// Windows-1252 (CP1252) upper-half (`0x80..=0xFF`) pre-encoded UTF-8 lookup table for
/// `char`/`varchar` decoding under default `Latin1_General` collations.
const CP1252_HIGH_STR: [&str; 128] = [
    "\u{20AC}", "\u{0081}", "\u{201A}", "\u{0192}", "\u{201E}", "\u{2026}", "\u{2020}", "\u{2021}",
    "\u{02C6}", "\u{2030}", "\u{0160}", "\u{2039}", "\u{0152}", "\u{008D}", "\u{017D}", "\u{008F}",
    "\u{0090}", "\u{2018}", "\u{2019}", "\u{201C}", "\u{201D}", "\u{2022}", "\u{2013}", "\u{2014}",
    "\u{02DC}", "\u{2122}", "\u{0161}", "\u{203A}", "\u{0153}", "\u{009D}", "\u{017E}", "\u{0178}",
    "\u{00A0}", "\u{00A1}", "\u{00A2}", "\u{00A3}", "\u{00A4}", "\u{00A5}", "\u{00A6}", "\u{00A7}",
    "\u{00A8}", "\u{00A9}", "\u{00AA}", "\u{00AB}", "\u{00AC}", "\u{00AD}", "\u{00AE}", "\u{00AF}",
    "\u{00B0}", "\u{00B1}", "\u{00B2}", "\u{00B3}", "\u{00B4}", "\u{00B5}", "\u{00B6}", "\u{00B7}",
    "\u{00B8}", "\u{00B9}", "\u{00BA}", "\u{00BB}", "\u{00BC}", "\u{00BD}", "\u{00BE}", "\u{00BF}",
    "\u{00C0}", "\u{00C1}", "\u{00C2}", "\u{00C3}", "\u{00C4}", "\u{00C5}", "\u{00C6}", "\u{00C7}",
    "\u{00C8}", "\u{00C9}", "\u{00CA}", "\u{00CB}", "\u{00CC}", "\u{00CD}", "\u{00CE}", "\u{00CF}",
    "\u{00D0}", "\u{00D1}", "\u{00D2}", "\u{00D3}", "\u{00D4}", "\u{00D5}", "\u{00D6}", "\u{00D7}",
    "\u{00D8}", "\u{00D9}", "\u{00DA}", "\u{00DB}", "\u{00DC}", "\u{00DD}", "\u{00DE}", "\u{00DF}",
    "\u{00E0}", "\u{00E1}", "\u{00E2}", "\u{00E3}", "\u{00E4}", "\u{00E5}", "\u{00E6}", "\u{00E7}",
    "\u{00E8}", "\u{00E9}", "\u{00EA}", "\u{00EB}", "\u{00EC}", "\u{00ED}", "\u{00EE}", "\u{00EF}",
    "\u{00F0}", "\u{00F1}", "\u{00F2}", "\u{00F3}", "\u{00F4}", "\u{00F5}", "\u{00F6}", "\u{00F7}",
    "\u{00F8}", "\u{00F9}", "\u{00FA}", "\u{00FB}", "\u{00FC}", "\u{00FD}", "\u{00FE}", "\u{00FF}",
];

/// Locate the index of the first non-ASCII byte (`>= 0x80`) using 8-byte SWAR chunks.
#[inline]
fn find_first_non_ascii(bytes: &[u8]) -> Option<usize> {
    const HIGH_BIT_MASK: u64 = 0x8080_8080_8080_8080;
    let (chunks, remainder) = bytes.as_chunks::<8>();
    for (chunk_idx, &chunk) in chunks.iter().enumerate() {
        let masked = u64::from_le_bytes(chunk) & HIGH_BIT_MASK;
        if masked != 0 {
            let byte_in_chunk = (masked.trailing_zeros() / 8) as usize;
            return Some(chunk_idx * 8 + byte_in_chunk);
        }
    }
    let base = chunks.len() * 8;
    for (i, &b) in remainder.iter().enumerate() {
        if b >= 0x80 {
            return Some(base + i);
        }
    }
    None
}

/// Append a known-ASCII byte run (`< 0x80`) into `scratch`, using bulk `from_utf8` + `push_str`
/// for runs of 8 or more bytes and direct `push` for tiny runs to avoid call overhead.
#[inline]
fn push_ascii_run(bytes: &[u8], scratch: &mut String) {
    if bytes.len() >= 8 {
        if let Ok(s) = std::str::from_utf8(bytes) {
            scratch.push_str(s);
        }
    } else {
        for &b in bytes {
            scratch.push(char::from(b));
        }
    }
}

/// Decode a CP1252 slice containing at least one high byte (`>= 0x80`) into an already-cleared
/// `scratch`, copying contiguous ASCII runs in bulk via `push_str` and mapping high bytes via
/// `CP1252_HIGH_STR`.
#[inline(never)]
fn decode_cp1252_mixed_into(raw: &[u8], scratch: &mut String) {
    scratch.reserve(raw.len());
    if raw.len() < 32 {
        for &b in raw {
            if b < 0x80 {
                scratch.push(char::from(b));
            } else {
                scratch.push_str(CP1252_HIGH_STR[usize::from(b - 0x80)]);
            }
        }
        return;
    }
    let mut pos = 0usize;
    while pos < raw.len() {
        let rest = &raw[pos..];
        if let Some(rel_high) = find_first_non_ascii(rest) {
            push_ascii_run(&rest[..rel_high], scratch);
            pos += rel_high;
            while pos < raw.len() && raw[pos] >= 0x80 {
                scratch.push_str(CP1252_HIGH_STR[usize::from(raw[pos] - 0x80)]);
                pos += 1;
            }
        } else {
            push_ascii_run(rest, scratch);
            break;
        }
    }
}

/// Flush a slice of ASCII bytes (`< 0x80`) into `scratch` using safe bulk UTF-8 append.
#[inline]
fn flush_ascii_buf(buf: &[u8], scratch: &mut String) {
    if !buf.is_empty()
        && let Ok(s) = std::str::from_utf8(buf)
    {
        scratch.push_str(s);
    }
}

/// Decode a non-ASCII UTF-16LE byte slice (even length) into `scratch` via `char::decode_utf16`.
fn decode_utf16le_scalar_into(
    raw: &[u8],
    scratch: &mut String,
    column: &str,
    sql_type: &str,
) -> BakResult<()> {
    let units = raw
        .as_chunks::<2>()
        .0
        .iter()
        .map(|&pair| u16::from_le_bytes(pair));
    for decoded in char::decode_utf16(units) {
        let ch = decoded.map_err(|_| {
            val_err(
                column,
                sql_type,
                "invalid UTF-16LE code unit / unpaired surrogate",
            )
        })?;
        scratch.push(ch);
    }
    Ok(())
}

#[inline]
fn val_err(column: &str, sql_type: &str, detail: &'static str) -> BakError {
    BakError::InvalidValue {
        column: column.to_owned(),
        sql_type: sql_type.to_owned(),
        detail,
    }
}

/// Decode a SQL Server `bit` column from a 1-byte bit-packed byte at `bit_position` (`0..=7`).
///
/// # Errors
/// Returns [`BakError::InvalidValue`] if `raw.len() != 1` or `bit_position > 7`.
pub fn decode_bit(raw: &[u8], bit_position: u8, column: &str) -> BakResult<bool> {
    if raw.len() != 1 || bit_position > 7 {
        return Err(val_err(
            column,
            "bit",
            "invalid bit byte length or bit position",
        ));
    }
    Ok(((raw[0] >> bit_position) & 1) != 0)
}

/// Decode a SQL Server `tinyint` (`u8`).
///
/// # Errors
/// Returns [`BakError::InvalidValue`] if `raw.len() != 1`.
pub fn decode_tinyint(raw: &[u8], column: &str) -> BakResult<u8> {
    if raw.len() != 1 {
        return Err(val_err(column, "tinyint", "expected 1 byte"));
    }
    Ok(raw[0])
}

/// Decode a SQL Server `smallint` (`i16` LE).
///
/// # Errors
/// Returns [`BakError::InvalidValue`] if `raw.len() != 2`.
pub fn decode_smallint(raw: &[u8], column: &str) -> BakResult<i16> {
    let arr: [u8; 2] = raw
        .try_into()
        .map_err(|_| val_err(column, "smallint", "expected 2 bytes"))?;
    Ok(i16::from_le_bytes(arr))
}

/// Decode a SQL Server `int` (`i32` LE).
///
/// # Errors
/// Returns [`BakError::InvalidValue`] if `raw.len() != 4`.
pub fn decode_int(raw: &[u8], column: &str) -> BakResult<i32> {
    let arr: [u8; 4] = raw
        .try_into()
        .map_err(|_| val_err(column, "int", "expected 4 bytes"))?;
    Ok(i32::from_le_bytes(arr))
}

/// Decode a SQL Server `bigint` (`i64` LE).
///
/// # Errors
/// Returns [`BakError::InvalidValue`] if `raw.len() != 8`.
pub fn decode_bigint(raw: &[u8], column: &str) -> BakResult<i64> {
    let arr: [u8; 8] = raw
        .try_into()
        .map_err(|_| val_err(column, "bigint", "expected 8 bytes"))?;
    Ok(i64::from_le_bytes(arr))
}

/// Decode a SQL Server `real` (IEEE-754 `f32` LE).
///
/// # Errors
/// Returns [`BakError::InvalidValue`] if `raw.len() != 4`.
pub fn decode_real(raw: &[u8], column: &str) -> BakResult<f32> {
    let arr: [u8; 4] = raw
        .try_into()
        .map_err(|_| val_err(column, "real", "expected 4 bytes"))?;
    Ok(f32::from_le_bytes(arr))
}

/// Decode a SQL Server `float` (IEEE-754 `f64` LE).
///
/// # Errors
/// Returns [`BakError::InvalidValue`] if `raw.len() != 8`.
pub fn decode_float(raw: &[u8], column: &str) -> BakResult<f64> {
    let arr: [u8; 8] = raw
        .try_into()
        .map_err(|_| val_err(column, "float", "expected 8 bytes"))?;
    Ok(f64::from_le_bytes(arr))
}

/// Decode a sign-prefixed little-endian decimal byte slice (`2..=17` bytes: 1 sign byte followed
/// by `1..=16` unsigned little-endian magnitude bytes) into an unscaled `i128`.
///
/// # Errors
/// Returns [`BakError::InvalidValue`] if `raw.len()` is not in `2..=17`, the sign byte is not `0`
/// or `1`, or the magnitude overflows `i128`.
pub(crate) fn decode_signed_decimal_bytes(
    raw: &[u8],
    column: &str,
    sql_type: &str,
) -> BakResult<i128> {
    if !(2..=17).contains(&raw.len()) {
        return Err(val_err(
            column,
            sql_type,
            "decimal byte length must be in 2..=17",
        ));
    }

    let sign = raw[0];
    if sign != 0 && sign != 1 {
        return Err(val_err(
            column,
            sql_type,
            "decimal sign byte must be 0 (negative) or 1 (positive)",
        ));
    }

    let mut mag_bytes = [0u8; 16];
    let mag_slice = raw
        .get(1..)
        .ok_or_else(|| val_err(column, sql_type, "missing decimal magnitude bytes"))?;
    mag_bytes[..mag_slice.len()].copy_from_slice(mag_slice);
    let mag = u128::from_le_bytes(mag_bytes);

    let signed = i128::try_from(mag)
        .map_err(|_| val_err(column, sql_type, "decimal magnitude overflows i128"))?;
    if sign == 1 {
        Ok(signed)
    } else {
        signed
            .checked_neg()
            .ok_or_else(|| val_err(column, sql_type, "decimal negation overflow"))
    }
}

/// Decode a SQL Server `decimal(p, s)` or `numeric(p, s)` into an unscaled `i128` for Arrow
/// `Decimal128(p, s)`.
///
/// Wire format: 1 sign byte (`1` = non-negative, `0` = negative) followed by 4, 8, 12, or 16
/// little-endian unsigned magnitude bytes.
///
/// # Errors
/// Returns [`BakError::InvalidValue`] on invalid byte length, sign byte, or magnitude overflow.
pub fn decode_decimal(raw: &[u8], column: &str, sql_type: &str) -> BakResult<i128> {
    if !matches!(raw.len(), 5 | 9 | 13 | 17) {
        return Err(val_err(
            column,
            sql_type,
            "decimal byte length must be 5, 9, 13, or 17",
        ));
    }

    decode_signed_decimal_bytes(raw, column, sql_type)
}

/// Decode a SQL Server `money` (8-byte LE `i64` scaled by `10^-4`) into an unscaled `i128` for
/// Arrow `Decimal128(19, 4)`.
///
/// # Errors
/// Returns [`BakError::InvalidValue`] if `raw.len() != 8`.
pub fn decode_money(raw: &[u8], column: &str) -> BakResult<i128> {
    let arr: [u8; 8] = raw
        .try_into()
        .map_err(|_| val_err(column, "money", "expected 8 bytes"))?;
    Ok(i128::from(i64::from_le_bytes(arr)))
}

/// Decode a SQL Server `smallmoney` (4-byte LE `i32` scaled by `10^-4`) into an unscaled `i128`
/// for Arrow `Decimal128(10, 4)`.
///
/// # Errors
/// Returns [`BakError::InvalidValue`] if `raw.len() != 4`.
pub fn decode_smallmoney(raw: &[u8], column: &str) -> BakResult<i128> {
    let arr: [u8; 4] = raw
        .try_into()
        .map_err(|_| val_err(column, "smallmoney", "expected 4 bytes"))?;
    Ok(i128::from(i32::from_le_bytes(arr)))
}

/// Decode a SQL Server `char`/`varchar` CP1252 byte slice into UTF-8 inside `scratch`.
///
/// Uses a zero-copy ASCII fast path when all bytes are `< 0x80`, and bulk-copies contiguous ASCII
/// runs on mixed payloads. Preserves trailing spaces for `char(n)`.
pub fn decode_cp1252_into<'a>(raw: &'a [u8], scratch: &'a mut String) -> &'a str {
    if raw.is_ascii() {
        // ASCII is guaranteed valid UTF-8; use `from_utf8` with safe fallback (no unwrap).
        if let Ok(s) = std::str::from_utf8(raw) {
            return s;
        }
    }
    scratch.clear();
    decode_cp1252_mixed_into(raw, scratch);
    scratch.as_str()
}

/// Decode a SQL Server `char`/`varchar` CP1252 byte slice directly into `scratch`, always
/// populating `scratch` (used by `ROW`-compressed fixed-length `char(n)` decoding).
pub(crate) fn decode_cp1252_into_scratch(raw: &[u8], scratch: &mut String) {
    scratch.clear();
    if raw.is_ascii()
        && let Ok(s) = std::str::from_utf8(raw)
    {
        scratch.push_str(s);
        return;
    }
    decode_cp1252_mixed_into(raw, scratch);
}

/// Decode a SQL Server `nchar`/`nvarchar` UTF-16LE byte slice into UTF-8 inside `scratch` using
/// a stack buffer of `BUF_CAP` bytes for pure-ASCII runs.
fn decode_utf16le_with_buf<'a, const BUF_CAP: usize>(
    raw: &[u8],
    scratch: &'a mut String,
    column: &str,
    sql_type: &str,
) -> BakResult<&'a str> {
    const UTF16_NON_ASCII_MASK: u64 = 0xFF80_FF80_FF80_FF80;

    let mut ascii_buf = [0u8; BUF_CAP];
    let mut buf_len = 0usize;

    let (chunks, tail) = raw.as_chunks::<8>();
    let mut chunk_idx = 0usize;
    while chunk_idx < chunks.len() {
        let chunk = chunks[chunk_idx];
        let word = u64::from_le_bytes(chunk);
        if (word & UTF16_NON_ASCII_MASK) == 0 {
            if buf_len + 4 > BUF_CAP {
                flush_ascii_buf(&ascii_buf[..buf_len], scratch);
                buf_len = 0;
            }
            ascii_buf[buf_len] = chunk[0];
            ascii_buf[buf_len + 1] = chunk[2];
            ascii_buf[buf_len + 2] = chunk[4];
            ascii_buf[buf_len + 3] = chunk[6];
            buf_len += 4;
            chunk_idx += 1;
        } else {
            flush_ascii_buf(&ascii_buf[..buf_len], scratch);
            buf_len = 0;

            let start_byte = chunk_idx * 8;
            chunk_idx += 1;
            // Advance across all contiguous non-ASCII 8-byte chunks. Because every low surrogate
            // (0xDC00..=0xDFFF) has non-zero `(u & 0xFF80)`, no valid surrogate pair can ever be
            // split across the boundary where the next 8-byte chunk is pure ASCII.
            while chunk_idx < chunks.len()
                && (u64::from_le_bytes(chunks[chunk_idx]) & UTF16_NON_ASCII_MASK) != 0
            {
                chunk_idx += 1;
            }
            if chunk_idx == chunks.len() {
                decode_utf16le_scalar_into(&raw[start_byte..], scratch, column, sql_type)?;
                return Ok(scratch.as_str());
            }
            let end_byte = chunk_idx * 8;
            decode_utf16le_scalar_into(&raw[start_byte..end_byte], scratch, column, sql_type)?;
        }
    }

    let (tail_pairs, _) = tail.as_chunks::<2>();
    for (pair_idx, &[lo, hi]) in tail_pairs.iter().enumerate() {
        if hi == 0 && lo < 0x80 {
            if buf_len == BUF_CAP {
                flush_ascii_buf(&ascii_buf[..buf_len], scratch);
                buf_len = 0;
            }
            ascii_buf[buf_len] = lo;
            buf_len += 1;
        } else {
            flush_ascii_buf(&ascii_buf[..buf_len], scratch);
            decode_utf16le_scalar_into(&tail[pair_idx * 2..], scratch, column, sql_type)?;
            return Ok(scratch.as_str());
        }
    }

    flush_ascii_buf(&ascii_buf[..buf_len], scratch);
    Ok(scratch.as_str())
}

/// Decode a SQL Server `nchar`/`nvarchar` UTF-16LE byte slice into UTF-8 inside `scratch`.
///
/// Uses safe 8-byte SWAR chunking (`0xFF80_FF80_FF80_FF80`) to pack pure-ASCII code units into a
/// stack buffer and append validated runs in bulk, falling back to `char::decode_utf16` only on
/// non-ASCII chunks. Handles BMP characters and UTF-16 surrogate pairs. Preserves trailing spaces
/// for `nchar(n)`.
///
/// # Errors
/// Returns [`BakError::InvalidValue`] if `raw.len()` is odd or contains an unpaired UTF-16
/// surrogate.
pub fn decode_utf16le_into<'a>(
    raw: &[u8],
    scratch: &'a mut String,
    column: &str,
    sql_type: &str,
) -> BakResult<&'a str> {
    if !raw.len().is_multiple_of(2) {
        return Err(val_err(
            column,
            sql_type,
            "UTF-16LE payload has odd byte length",
        ));
    }
    scratch.clear();
    scratch.reserve(raw.len() / 2);

    if raw.len() <= 32 {
        decode_utf16le_with_buf::<16>(raw, scratch, column, sql_type)
    } else {
        decode_utf16le_with_buf::<256>(raw, scratch, column, sql_type)
    }
}

/// Decode a SQL Server `uniqueidentifier` (16-byte mixed-endian Microsoft GUID) into canonical
/// RFC 4122 big-endian 16-byte UUID order.
///
/// # Errors
/// Returns [`BakError::InvalidValue`] if `raw.len() != 16`.
pub fn decode_uniqueidentifier(raw: &[u8], column: &str) -> BakResult<[u8; 16]> {
    let b: [u8; 16] = raw
        .try_into()
        .map_err(|_| val_err(column, "uniqueidentifier", "expected 16 bytes"))?;
    Ok([
        b[3], b[2], b[1], b[0], // Data1: u32 LE -> BE
        b[5], b[4], // Data2: u16 LE -> BE
        b[7], b[6], // Data3: u16 LE -> BE
        b[8], b[9], b[10], b[11], b[12], b[13], b[14], b[15], // Data4: already BE
    ])
}

/// Decode a SQL Server `date` (3-byte LE unsigned days since `0001-01-01`) into Arrow `Date32`
/// (signed days since `1970-01-01`).
///
/// # Errors
/// Returns [`BakError::InvalidValue`] if `raw.len() != 3` or the day count exceeds `9999-12-31`.
pub fn decode_date(raw: &[u8], column: &str) -> BakResult<i32> {
    let arr: [u8; 3] = raw
        .try_into()
        .map_err(|_| val_err(column, "date", "expected 3 bytes"))?;
    let mut le = [0u8; 4];
    le[..3].copy_from_slice(&arr);
    let days = u32::from_le_bytes(le);
    if days > MAX_SQL_DATE_DAYS {
        return Err(val_err(column, "date", "date value exceeds 9999-12-31"));
    }
    let unix_days = i64::from(days) - DAYS_0001_TO_1970;
    i32::try_from(unix_days).map_err(|_| val_err(column, "date", "date overflows i32"))
}

/// Expected byte length for the time component of `time(scale)` or `datetime2(scale)`.
#[inline]
fn time_component_bytes(scale: u8, column: &str, sql_type: &str) -> BakResult<usize> {
    match scale {
        0..=2 => Ok(3),
        3..=4 => Ok(4),
        5..=7 => Ok(5),
        _ => Err(val_err(column, sql_type, "temporal scale must be in 0..=7")),
    }
}

/// Decode a SQL Server `time(scale)` (3..=5-byte LE unsigned ticks at `10^-scale` s) into Arrow
/// `Time64(Nanosecond)` (nanoseconds since midnight).
///
/// # Errors
/// Returns [`BakError::InvalidValue`] if length/scale is invalid or value is `>= 24h`.
pub fn decode_time_ns(raw: &[u8], scale: u8, column: &str) -> BakResult<i64> {
    let expected = time_component_bytes(scale, column, "time")?;
    if raw.len() != expected {
        return Err(val_err(
            column,
            "time",
            "time payload length does not match declared scale",
        ));
    }

    let mut le = [0u8; 8];
    le[..raw.len()].copy_from_slice(raw);
    let ticks = u64::from_le_bytes(le);

    let mult = 10u64.pow(u32::from(9 - scale));
    let ns_u64 = ticks
        .checked_mul(mult)
        .ok_or_else(|| val_err(column, "time", "time nanoseconds overflow"))?;
    let ns = i64::try_from(ns_u64)
        .map_err(|_| val_err(column, "time", "time nanoseconds overflow i64"))?;
    if !(0..NANOS_PER_DAY).contains(&ns) {
        return Err(val_err(column, "time", "time value out of 24-hour range"));
    }
    Ok(ns)
}

/// Decode a SQL Server `datetime` (4-byte ticks in `1/300` s + 4-byte signed days since
/// `1900-01-01`) into Arrow `Timestamp(Microsecond, None)`.
///
/// # Errors
/// Returns [`BakError::InvalidValue`] if `raw.len() != 8`, ticks are out of range, or arithmetic
/// overflows.
pub fn decode_datetime_us(raw: &[u8], column: &str) -> BakResult<i64> {
    let arr: [u8; 8] = raw
        .try_into()
        .map_err(|_| val_err(column, "datetime", "expected 8 bytes"))?;
    let (chunks, _) = arr.as_chunks::<4>();
    let ticks = i32::from_le_bytes(chunks[0]);
    let days = i32::from_le_bytes(chunks[1]);

    if !(0..DATETIME_TICKS_PER_DAY).contains(&ticks) {
        return Err(val_err(
            column,
            "datetime",
            "datetime 1/300s ticks out of 24-hour range",
        ));
    }

    // Exact SQL Server rounding from 1/300 s ticks to milliseconds: `round(ticks * 1000 / 300)`
    // equals `(ticks * 1000 + 150) / 300` for every `ticks in 0..25_920_000`.
    let ms = (i64::from(ticks) * 1000 + 150) / 300;
    let unix_days = i64::from(days) - DAYS_1900_TO_1970;
    let day_us = unix_days
        .checked_mul(MICROS_PER_DAY)
        .ok_or_else(|| val_err(column, "datetime", "datetime day microseconds overflow"))?;
    day_us
        .checked_add(ms * 1000)
        .ok_or_else(|| val_err(column, "datetime", "datetime total microseconds overflow"))
}

/// Decode a SQL Server `smalldatetime` (2-byte unsigned minutes + 2-byte unsigned days since
/// `1900-01-01`) into Arrow `Timestamp(Microsecond, None)`.
///
/// # Errors
/// Returns [`BakError::InvalidValue`] if `raw.len() != 4` or minutes `>= 1440`.
pub fn decode_smalldatetime_us(raw: &[u8], column: &str) -> BakResult<i64> {
    let arr: [u8; 4] = raw
        .try_into()
        .map_err(|_| val_err(column, "smalldatetime", "expected 4 bytes"))?;
    let (chunks, _) = arr.as_chunks::<2>();
    let minutes = u16::from_le_bytes(chunks[0]);
    let days = u16::from_le_bytes(chunks[1]);

    if minutes >= 1440 {
        return Err(val_err(
            column,
            "smalldatetime",
            "smalldatetime minutes out of 24-hour range",
        ));
    }

    let unix_days = i64::from(days) - DAYS_1900_TO_1970;
    let day_us = unix_days
        .checked_mul(MICROS_PER_DAY)
        .ok_or_else(|| val_err(column, "smalldatetime", "smalldatetime day overflow"))?;
    let min_us = i64::from(minutes) * 60_000_000;
    day_us
        .checked_add(min_us)
        .ok_or_else(|| val_err(column, "smalldatetime", "smalldatetime total overflow"))
}

/// Decode a SQL Server `datetime2(scale)` (`scale in 0..=6`) into Arrow
/// `Timestamp(Microsecond, None)`.
///
/// Wire format: `time_len` LE ticks (3..=5 bytes) followed by 3-byte LE days since `0001-01-01`.
///
/// # Errors
/// Returns [`BakError::InvalidValue`] on invalid length, scale, date, or time bounds.
pub fn decode_datetime2_us(raw: &[u8], scale: u8, column: &str) -> BakResult<i64> {
    if scale > 6 {
        return Err(val_err(
            column,
            "datetime2",
            "microsecond decoder requires scale in 0..=6",
        ));
    }
    let time_len = time_component_bytes(scale, column, "datetime2")?;
    let expected = time_len + 3;
    if raw.len() != expected {
        return Err(val_err(
            column,
            "datetime2",
            "datetime2 byte length does not match declared scale",
        ));
    }

    let mut tick_le = [0u8; 8];
    tick_le[..time_len].copy_from_slice(&raw[..time_len]);
    let ticks = u64::from_le_bytes(tick_le);
    let mult = 10u64.pow(u32::from(6 - scale));
    let time_us_u64 = ticks
        .checked_mul(mult)
        .ok_or_else(|| val_err(column, "datetime2", "datetime2 time microseconds overflow"))?;
    let time_us = i64::try_from(time_us_u64)
        .map_err(|_| val_err(column, "datetime2", "datetime2 time overflows i64"))?;
    if !(0..MICROS_PER_DAY).contains(&time_us) {
        return Err(val_err(
            column,
            "datetime2",
            "datetime2 time component out of 24-hour range",
        ));
    }

    let mut days_le = [0u8; 4];
    days_le[..3].copy_from_slice(&raw[time_len..expected]);
    let days = u32::from_le_bytes(days_le);
    if days > MAX_SQL_DATE_DAYS {
        return Err(val_err(
            column,
            "datetime2",
            "datetime2 date exceeds 9999-12-31",
        ));
    }

    let unix_days = i64::from(days) - DAYS_0001_TO_1970;
    let day_us = unix_days
        .checked_mul(MICROS_PER_DAY)
        .ok_or_else(|| val_err(column, "datetime2", "datetime2 day microseconds overflow"))?;
    day_us
        .checked_add(time_us)
        .ok_or_else(|| val_err(column, "datetime2", "datetime2 total microseconds overflow"))
}

/// Decode a SQL Server `datetime2(7)` into Arrow `Timestamp(Nanosecond, None)`.
///
/// # Errors
/// Returns [`BakError::InvalidValue`] on invalid length, out-of-range time/date, or if the
/// timestamp falls outside `i64` nanosecond range (`1677-09-21..2262-04-11`).
pub fn decode_datetime2_ns(raw: &[u8], column: &str) -> BakResult<i64> {
    if raw.len() != 8 {
        return Err(val_err(
            column,
            "datetime2",
            "datetime2(7) requires exactly 8 bytes",
        ));
    }
    let mut tick_le = [0u8; 8];
    tick_le[..5].copy_from_slice(&raw[..5]);
    let ticks = u64::from_le_bytes(tick_le);
    let time_ns_u64 = ticks.checked_mul(100).ok_or_else(|| {
        val_err(
            column,
            "datetime2",
            "datetime2(7) time nanoseconds overflow",
        )
    })?;
    let time_ns = i64::try_from(time_ns_u64)
        .map_err(|_| val_err(column, "datetime2", "datetime2(7) time overflows i64"))?;
    if !(0..NANOS_PER_DAY).contains(&time_ns) {
        return Err(val_err(
            column,
            "datetime2",
            "datetime2(7) time component out of 24-hour range",
        ));
    }

    let mut days_le = [0u8; 4];
    days_le[..3].copy_from_slice(&raw[5..8]);
    let days = u32::from_le_bytes(days_le);
    if days > MAX_SQL_DATE_DAYS {
        return Err(val_err(
            column,
            "datetime2",
            "datetime2(7) date exceeds 9999-12-31",
        ));
    }

    let unix_days = i64::from(days) - DAYS_0001_TO_1970;
    let day_ns = unix_days.checked_mul(NANOS_PER_DAY).ok_or_else(|| {
        val_err(
            column,
            "datetime2",
            "datetime2(7) overflows i64 nanoseconds",
        )
    })?;
    day_ns.checked_add(time_ns).ok_or_else(|| {
        val_err(
            column,
            "datetime2",
            "datetime2(7) total nanoseconds overflow",
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_decimal_positive_and_negative() {
        // +12345.6789 -> unscaled 123_456_789
        let mut raw = [0u8; 9];
        raw[0] = 1;
        raw[1..9].copy_from_slice(&123_456_789u64.to_le_bytes());
        assert_eq!(
            decode_decimal(&raw, "c", "decimal").expect("pos"),
            123_456_789
        );

        // -98765.4321 -> unscaled -987_654_321
        raw[0] = 0;
        raw[1..9].copy_from_slice(&987_654_321u64.to_le_bytes());
        assert_eq!(
            decode_decimal(&raw, "c", "decimal").expect("neg"),
            -987_654_321
        );
    }

    #[test]
    fn decodes_mixed_endian_uniqueidentifier() {
        // RFC 4122: 01020304-0506-0708-090A-0B0C0D0E0F10
        let mssql_wire = [
            0x04, 0x03, 0x02, 0x01, 0x06, 0x05, 0x08, 0x07, 0x09, 0x0A, 0x0B, 0x0C, 0x0D, 0x0E,
            0x0F, 0x10,
        ];
        let rfc = decode_uniqueidentifier(&mssql_wire, "u").expect("uuid");
        assert_eq!(
            rfc,
            [
                0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0A, 0x0B, 0x0C, 0x0D, 0x0E,
                0x0F, 0x10
            ]
        );
    }

    #[test]
    fn decodes_cp1252_and_utf16le_including_surrogate_pairs() {
        let mut scratch = String::new();
        assert_eq!(decode_cp1252_into(b"hello  ", &mut scratch), "hello  ");
        // CP1252 0x80 = '€', 0xE9 = 'é'
        assert_eq!(decode_cp1252_into(&[0x80, 0xE9], &mut scratch), "€é");

        // UTF-16LE for "Café Ω 終" + U+1F600 (surrogate pair D83D DE00)
        let src = "Café Ω 終😀";
        let utf16_bytes: Vec<u8> = src.encode_utf16().flat_map(u16::to_le_bytes).collect();
        assert_eq!(
            decode_utf16le_into(&utf16_bytes, &mut scratch, "c", "nvarchar").expect("utf16"),
            src
        );
    }

    #[test]
    fn decodes_temporal_epochs_accurately() {
        // 1970-01-01 -> date days = 719_162 -> Arrow Date32 = 0
        let date_bytes = 719_162u32.to_le_bytes();
        assert_eq!(decode_date(&date_bytes[0..3], "d").expect("date"), 0);

        // 1970-01-01 00:00:00 in datetime -> days = 25_567, ticks = 0 -> 0 us
        let mut dt_bytes = [0u8; 8];
        dt_bytes[4..8].copy_from_slice(&25_567i32.to_le_bytes());
        assert_eq!(decode_datetime_us(&dt_bytes, "dt").expect("dt"), 0);

        // 1970-01-01 00:00 in smalldatetime -> days = 25_567, mins = 0 -> 0 us
        let mut sdt_bytes = [0u8; 4];
        sdt_bytes[2..4].copy_from_slice(&25_567u16.to_le_bytes());
        assert_eq!(decode_smalldatetime_us(&sdt_bytes, "sdt").expect("sdt"), 0);
    }

    const REF_CP1252_HIGH: [char; 128] = [
        '\u{20AC}', '\u{0081}', '\u{201A}', '\u{0192}', '\u{201E}', '\u{2026}', '\u{2020}',
        '\u{2021}', '\u{02C6}', '\u{2030}', '\u{0160}', '\u{2039}', '\u{0152}', '\u{008D}',
        '\u{017D}', '\u{008F}', '\u{0090}', '\u{2018}', '\u{2019}', '\u{201C}', '\u{201D}',
        '\u{2022}', '\u{2013}', '\u{2014}', '\u{02DC}', '\u{2122}', '\u{0161}', '\u{203A}',
        '\u{0153}', '\u{009D}', '\u{017E}', '\u{0178}', '\u{00A0}', '\u{00A1}', '\u{00A2}',
        '\u{00A3}', '\u{00A4}', '\u{00A5}', '\u{00A6}', '\u{00A7}', '\u{00A8}', '\u{00A9}',
        '\u{00AA}', '\u{00AB}', '\u{00AC}', '\u{00AD}', '\u{00AE}', '\u{00AF}', '\u{00B0}',
        '\u{00B1}', '\u{00B2}', '\u{00B3}', '\u{00B4}', '\u{00B5}', '\u{00B6}', '\u{00B7}',
        '\u{00B8}', '\u{00B9}', '\u{00BA}', '\u{00BB}', '\u{00BC}', '\u{00BD}', '\u{00BE}',
        '\u{00BF}', '\u{00C0}', '\u{00C1}', '\u{00C2}', '\u{00C3}', '\u{00C4}', '\u{00C5}',
        '\u{00C6}', '\u{00C7}', '\u{00C8}', '\u{00C9}', '\u{00CA}', '\u{00CB}', '\u{00CC}',
        '\u{00CD}', '\u{00CE}', '\u{00CF}', '\u{00D0}', '\u{00D1}', '\u{00D2}', '\u{00D3}',
        '\u{00D4}', '\u{00D5}', '\u{00D6}', '\u{00D7}', '\u{00D8}', '\u{00D9}', '\u{00DA}',
        '\u{00DB}', '\u{00DC}', '\u{00DD}', '\u{00DE}', '\u{00DF}', '\u{00E0}', '\u{00E1}',
        '\u{00E2}', '\u{00E3}', '\u{00E4}', '\u{00E5}', '\u{00E6}', '\u{00E7}', '\u{00E8}',
        '\u{00E9}', '\u{00EA}', '\u{00EB}', '\u{00EC}', '\u{00ED}', '\u{00EE}', '\u{00EF}',
        '\u{00F0}', '\u{00F1}', '\u{00F2}', '\u{00F3}', '\u{00F4}', '\u{00F5}', '\u{00F6}',
        '\u{00F7}', '\u{00F8}', '\u{00F9}', '\u{00FA}', '\u{00FB}', '\u{00FC}', '\u{00FD}',
        '\u{00FE}', '\u{00FF}',
    ];

    fn ref_decode_cp1252(raw: &[u8]) -> String {
        let mut out = String::with_capacity(raw.len());
        for &b in raw {
            if b < 0x80 {
                out.push(char::from(b));
            } else {
                out.push(REF_CP1252_HIGH[usize::from(b - 0x80)]);
            }
        }
        out
    }

    fn ref_decode_utf16le(raw: &[u8]) -> Result<String, &'static str> {
        if !raw.len().is_multiple_of(2) {
            return Err("UTF-16LE payload has odd byte length");
        }
        let mut out = String::with_capacity(raw.len() / 2);
        let units = raw
            .as_chunks::<2>()
            .0
            .iter()
            .map(|&pair| u16::from_le_bytes(pair));
        for decoded in char::decode_utf16(units) {
            let ch = decoded.map_err(|_| "invalid UTF-16LE code unit / unpaired surrogate")?;
            out.push(ch);
        }
        Ok(out)
    }

    struct XorShift64(u64);

    impl XorShift64 {
        fn next_u64(&mut self) -> u64 {
            let mut x = self.0;
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            self.0 = x;
            x
        }
    }

    #[test]
    fn cp1252_high_str_table_matches_char_table_for_all_256_bytes() {
        for (idx, (&s, &ch)) in CP1252_HIGH_STR
            .iter()
            .zip(REF_CP1252_HIGH.iter())
            .enumerate()
        {
            assert_eq!(
                s,
                ch.to_string(),
                "mismatch at CP1252 byte 0x{:02X}",
                0x80 + idx
            );
        }

        let mut scratch = String::from("stale");
        for b in 0u8..=255 {
            let input = [b];
            let expected = ref_decode_cp1252(&input);
            let got = decode_cp1252_into(&input, &mut scratch);
            assert_eq!(got, expected, "decode_cp1252_into mismatch at 0x{b:02X}");

            scratch.push_str("stale");
            decode_cp1252_into_scratch(&input, &mut scratch);
            assert_eq!(
                scratch, expected,
                "decode_cp1252_into_scratch mismatch at 0x{b:02X}"
            );
        }
    }

    #[test]
    fn cp1252_decodes_empty_pure_ascii_utf8_bytes_and_mixed_alignments() {
        let mut scratch = String::from("stale-contents");
        assert_eq!(decode_cp1252_into(&[], &mut scratch), "");

        // Valid multi-byte UTF-8 sequence [0xC3, 0xA9] must decode as CP1252 "Ã©", not "é".
        assert_eq!(
            decode_cp1252_into(&[0xC3, 0xA9], &mut scratch),
            "\u{00C3}\u{00A9}"
        );

        // Undefined CP1252 bytes must retain exact scalar mapping.
        let undef = [0x81u8, 0x8D, 0x8F, 0x90, 0x9D];
        assert_eq!(
            decode_cp1252_into(&undef, &mut scratch),
            ref_decode_cp1252(&undef)
        );

        // Single high byte at every position across lengths 1..=40.
        for len in 1..=40 {
            let pure = vec![b'x'; len];
            assert_eq!(
                decode_cp1252_into(&pure, &mut scratch),
                ref_decode_cp1252(&pure)
            );
            for pos in 0..len {
                let mut mixed = pure.clone();
                mixed[pos] = 0x80;
                scratch.push_str("stale");
                assert_eq!(
                    decode_cp1252_into(&mixed, &mut scratch),
                    ref_decode_cp1252(&mixed),
                    "len={len} pos={pos}"
                );
            }
        }
    }

    #[test]
    fn cp1252_property_matches_scalar_reference() {
        let mut rng = XorShift64(0xDEAD_BEEF_CAFE_BABE);
        let mut scratch = String::new();
        for case in 0..400 {
            let len = usize::try_from(rng.next_u64() % 600).expect("fits usize");
            let mode = case % 4;
            let mut raw = Vec::with_capacity(len);
            for _ in 0..len {
                let v = rng.next_u64();
                let b = match mode {
                    0 => u8::try_from(v & 0x7F).expect("ascii"),
                    1 => {
                        if v.is_multiple_of(16) {
                            u8::try_from(0x80 + (v % 128)).expect("high")
                        } else {
                            u8::try_from(v & 0x7F).expect("ascii")
                        }
                    }
                    2 => u8::try_from(0x80 + (v % 128)).expect("high"),
                    _ => u8::try_from(v & 0xFF).expect("byte"),
                };
                raw.push(b);
            }
            let expected = ref_decode_cp1252(&raw);
            scratch.push_str("dirty");
            assert_eq!(decode_cp1252_into(&raw, &mut scratch), expected);
            scratch.push_str("dirty");
            decode_cp1252_into_scratch(&raw, &mut scratch);
            assert_eq!(scratch, expected);
        }
    }

    #[test]
    fn utf16le_handles_chunk_boundaries_surrogates_and_errors() {
        let mut scratch = String::from("stale");
        assert_eq!(
            decode_utf16le_into(&[], &mut scratch, "c", "nvarchar").expect("empty"),
            ""
        );

        // Odd byte lengths must fail with InvalidValue.
        for odd_len in [1usize, 3, 5, 7, 9, 17] {
            let raw = vec![0x41u8; odd_len];
            let err = decode_utf16le_into(&raw, &mut scratch, "col", "nvarchar")
                .expect_err("odd length must fail");
            assert!(matches!(
                err,
                BakError::InvalidValue {
                    detail: "UTF-16LE payload has odd byte length",
                    ..
                }
            ));
        }

        // Pure ASCII across buffer flush boundaries (including > 256 ASCII chars = > 512 bytes).
        for chars in [
            0usize, 1, 2, 3, 4, 5, 7, 8, 9, 63, 64, 65, 255, 256, 257, 520, 2048,
        ] {
            let mut raw = Vec::with_capacity(chars * 2);
            for i in 0..chars {
                let b = u8::try_from(i % 128).expect("ascii");
                raw.extend_from_slice(&[b, 0]);
            }
            scratch.push_str("dirty");
            let got = decode_utf16le_into(&raw, &mut scratch, "c", "nvarchar").expect("ascii");
            let expected = ref_decode_utf16le(&raw).expect("ref");
            assert_eq!(got, expected, "pure ascii chars={chars}");
        }

        // Surrogate pairs placed at every possible code-unit offset 0..=12 (straddling 8-byte
        // chunk boundaries and straddling into the <8-byte tail), with ASCII prefix and suffix.
        for prefix_units in 0..=12 {
            for suffix_units in 0..=12 {
                let mut raw = Vec::new();
                for i in 0..prefix_units {
                    raw.extend_from_slice(&[b'a' + u8::try_from(i % 26).expect("u8"), 0]);
                }
                // U+1F600 (0xD83D, 0xDE00)
                raw.extend_from_slice(&0xD83Du16.to_le_bytes());
                raw.extend_from_slice(&0xDE00u16.to_le_bytes());
                for i in 0..suffix_units {
                    raw.extend_from_slice(&[b'A' + u8::try_from(i % 26).expect("u8"), 0]);
                }
                let expected = ref_decode_utf16le(&raw).expect("ref");
                let got =
                    decode_utf16le_into(&raw, &mut scratch, "c", "nvarchar").expect("surrogate");
                assert_eq!(
                    got, expected,
                    "prefix_units={prefix_units} suffix_units={suffix_units}"
                );
            }
        }

        // Unpaired high surrogate (0xD83D) and low surrogate (0xDE00) at every offset, including
        // right before a pure-ASCII 8-byte chunk and in the tail.
        for bad_unit in [0xD800u16, 0xD83D, 0xDBFF, 0xDC00, 0xDE00, 0xDFFF] {
            for prefix_units in 0..=10 {
                for suffix_units in 0..=10 {
                    let mut raw = Vec::new();
                    for _ in 0..prefix_units {
                        raw.extend_from_slice(&[b'x', 0]);
                    }
                    raw.extend_from_slice(&bad_unit.to_le_bytes());
                    for _ in 0..suffix_units {
                        raw.extend_from_slice(&[b'y', 0]);
                    }
                    let err = decode_utf16le_into(&raw, &mut scratch, "c", "nvarchar")
                        .expect_err("unpaired surrogate must fail");
                    assert!(matches!(
                        err,
                        BakError::InvalidValue {
                            detail: "invalid UTF-16LE code unit / unpaired surrogate",
                            ..
                        }
                    ));
                }
            }
        }
    }

    #[test]
    fn utf16le_property_matches_scalar_reference() {
        let mut rng = XorShift64(0x1234_5678_9ABC_DEF0);
        let mut scratch = String::new();
        for case in 0..400 {
            let units = usize::try_from(rng.next_u64() % 350).expect("fits usize");
            let mode = case % 5;
            let mut raw = Vec::with_capacity(units * 2);
            let mut i = 0;
            while i < units {
                let v = rng.next_u64();
                match mode {
                    0 => {
                        // Pure ASCII (0x0000..=0x007F)
                        let u = u16::try_from(v & 0x7F).expect("ascii");
                        raw.extend_from_slice(&u.to_le_bytes());
                        i += 1;
                    }
                    1 => {
                        // Mostly ASCII with occasional BMP and valid surrogate pairs
                        if v.is_multiple_of(16) {
                            if v.is_multiple_of(32) && i + 1 < units {
                                raw.extend_from_slice(&0xD83Du16.to_le_bytes());
                                raw.extend_from_slice(&0xDE00u16.to_le_bytes());
                                i += 2;
                                continue;
                            }
                            let bmp = u16::try_from(0x0080 + (v % 0xD700)).expect("bmp");
                            raw.extend_from_slice(&bmp.to_le_bytes());
                        } else {
                            let u = u16::try_from(v & 0x7F).expect("ascii");
                            raw.extend_from_slice(&u.to_le_bytes());
                        }
                        i += 1;
                    }
                    2 => {
                        // Arbitrary u16 (includes invalid surrogates)
                        let u = u16::try_from(v & 0xFFFF).expect("u16");
                        raw.extend_from_slice(&u.to_le_bytes());
                        i += 1;
                    }
                    3 => {
                        // Boundary code units: 0x0000, 0x007F, 0x0080, 0x0100, 0xD800, 0xDC00, 0xFFFF
                        const BOUNDARY: [u16; 7] =
                            [0x0000, 0x007F, 0x0080, 0x0100, 0xD800, 0xDC00, 0xFFFF];
                        let idx = usize::try_from(v % 7).expect("idx");
                        raw.extend_from_slice(&BOUNDARY[idx].to_le_bytes());
                        i += 1;
                    }
                    _ => {
                        // Valid BMP + surrogate pairs mixed densely
                        if v.is_multiple_of(3) && i + 1 < units {
                            let hi = u16::try_from(0xD800 + (v % 0x400)).expect("hi");
                            let lo = u16::try_from(0xDC00 + ((v >> 16) % 0x400)).expect("lo");
                            raw.extend_from_slice(&hi.to_le_bytes());
                            raw.extend_from_slice(&lo.to_le_bytes());
                            i += 2;
                            continue;
                        }
                        let bmp = u16::try_from(v % 0xD800).expect("bmp");
                        raw.extend_from_slice(&bmp.to_le_bytes());
                        i += 1;
                    }
                }
            }

            let expected = ref_decode_utf16le(&raw);
            scratch.push_str("dirty");
            let got = decode_utf16le_into(&raw, &mut scratch, "c", "nvarchar");
            match (got, expected) {
                (Ok(s), Ok(exp)) => assert_eq!(s, exp, "case={case}"),
                (Err(BakError::InvalidValue { detail, .. }), Err(exp_detail)) => {
                    assert_eq!(detail, exp_detail, "case={case}");
                }
                (got, exp) => panic!("case={case} mismatch: got={got:?}, expected={exp:?}"),
            }
        }
    }
}
