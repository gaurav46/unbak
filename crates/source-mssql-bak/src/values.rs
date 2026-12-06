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

/// Windows-1252 (CP1252) upper-half (`0x80..=0xFF`) Unicode code-point lookup table for
/// `char`/`varchar` decoding under default `Latin1_General` collations.
const CP1252_HIGH: [char; 128] = [
    '\u{20AC}', '\u{0081}', '\u{201A}', '\u{0192}', '\u{201E}', '\u{2026}', '\u{2020}', '\u{2021}',
    '\u{02C6}', '\u{2030}', '\u{0160}', '\u{2039}', '\u{0152}', '\u{008D}', '\u{017D}', '\u{008F}',
    '\u{0090}', '\u{2018}', '\u{2019}', '\u{201C}', '\u{201D}', '\u{2022}', '\u{2013}', '\u{2014}',
    '\u{02DC}', '\u{2122}', '\u{0161}', '\u{203A}', '\u{0153}', '\u{009D}', '\u{017E}', '\u{0178}',
    '\u{00A0}', '\u{00A1}', '\u{00A2}', '\u{00A3}', '\u{00A4}', '\u{00A5}', '\u{00A6}', '\u{00A7}',
    '\u{00A8}', '\u{00A9}', '\u{00AA}', '\u{00AB}', '\u{00AC}', '\u{00AD}', '\u{00AE}', '\u{00AF}',
    '\u{00B0}', '\u{00B1}', '\u{00B2}', '\u{00B3}', '\u{00B4}', '\u{00B5}', '\u{00B6}', '\u{00B7}',
    '\u{00B8}', '\u{00B9}', '\u{00BA}', '\u{00BB}', '\u{00BC}', '\u{00BD}', '\u{00BE}', '\u{00BF}',
    '\u{00C0}', '\u{00C1}', '\u{00C2}', '\u{00C3}', '\u{00C4}', '\u{00C5}', '\u{00C6}', '\u{00C7}',
    '\u{00C8}', '\u{00C9}', '\u{00CA}', '\u{00CB}', '\u{00CC}', '\u{00CD}', '\u{00CE}', '\u{00CF}',
    '\u{00D0}', '\u{00D1}', '\u{00D2}', '\u{00D3}', '\u{00D4}', '\u{00D5}', '\u{00D6}', '\u{00D7}',
    '\u{00D8}', '\u{00D9}', '\u{00DA}', '\u{00DB}', '\u{00DC}', '\u{00DD}', '\u{00DE}', '\u{00DF}',
    '\u{00E0}', '\u{00E1}', '\u{00E2}', '\u{00E3}', '\u{00E4}', '\u{00E5}', '\u{00E6}', '\u{00E7}',
    '\u{00E8}', '\u{00E9}', '\u{00EA}', '\u{00EB}', '\u{00EC}', '\u{00ED}', '\u{00EE}', '\u{00EF}',
    '\u{00F0}', '\u{00F1}', '\u{00F2}', '\u{00F3}', '\u{00F4}', '\u{00F5}', '\u{00F6}', '\u{00F7}',
    '\u{00F8}', '\u{00F9}', '\u{00FA}', '\u{00FB}', '\u{00FC}', '\u{00FD}', '\u{00FE}', '\u{00FF}',
];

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
/// Uses an ASCII fast path when all bytes are `< 0x80`. Preserves trailing spaces for `char(n)`.
pub fn decode_cp1252_into<'a>(raw: &'a [u8], scratch: &'a mut String) -> &'a str {
    if raw.is_ascii() {
        // ASCII is guaranteed valid UTF-8; use `from_utf8` with safe fallback (no unwrap).
        if let Ok(s) = std::str::from_utf8(raw) {
            return s;
        }
    }
    scratch.clear();
    scratch.reserve(raw.len());
    for &b in raw {
        if b < 0x80 {
            scratch.push(char::from(b));
        } else {
            scratch.push(CP1252_HIGH[usize::from(b - 0x80)]);
        }
    }
    scratch.as_str()
}

/// Decode a SQL Server `nchar`/`nvarchar` UTF-16LE byte slice into UTF-8 inside `scratch`.
///
/// Handles BMP characters and UTF-16 surrogate pairs. Preserves trailing spaces for `nchar(n)`.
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
    Ok(scratch.as_str())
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
    let days = u32::from_le_bytes([arr[0], arr[1], arr[2], 0]);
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
    let ticks = i32::from_le_bytes([arr[0], arr[1], arr[2], arr[3]]);
    let days = i32::from_le_bytes([arr[4], arr[5], arr[6], arr[7]]);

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
    let minutes = u16::from_le_bytes([arr[0], arr[1]]);
    let days = u16::from_le_bytes([arr[2], arr[3]]);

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

    let days = u32::from_le_bytes([raw[time_len], raw[time_len + 1], raw[time_len + 2], 0]);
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
    let ticks = u64::from_le_bytes([raw[0], raw[1], raw[2], raw[3], raw[4], 0, 0, 0]);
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

    let days = u32::from_le_bytes([raw[5], raw[6], raw[7], 0]);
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
}
