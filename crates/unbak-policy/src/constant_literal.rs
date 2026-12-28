//! Typed constant literal parsing and validation for [`crate::ColumnRule::Constant`].
//!
//! Shared between `unbak-policy` (compile-time validation) and `unbak-deid` (runtime Arrow array
//! materialization) so literal parsing is guaranteed to be identical across policy compilation
//! and execution. Error messages never include raw cell data.

use unbak_types::LogicalType;

/// Parsed, validated constant value matching a specific [`LogicalType`].
#[derive(Debug, Clone, PartialEq)]
pub enum ParsedConstant {
    /// Boolean value.
    Boolean(bool),
    /// Signed 8-bit integer.
    Int8(i8),
    /// Signed 16-bit integer.
    Int16(i16),
    /// Signed 32-bit integer.
    Int32(i32),
    /// Signed 64-bit integer.
    Int64(i64),
    /// Unsigned 8-bit integer.
    UInt8(u8),
    /// Finite 32-bit IEEE 754 float.
    Float32(f32),
    /// Finite 64-bit IEEE 754 float.
    Float64(f64),
    /// Unscaled 128-bit integer for `Decimal(precision, scale)`.
    Decimal128 {
        /// Unscaled integer representation (`value * 10^scale`).
        value: i128,
        /// Declared precision (`1..=38`).
        precision: u8,
        /// Declared scale (`0..=precision`).
        scale: i8,
    },
    /// UTF-8 string (`Utf8` or `LargeUtf8`).
    Utf8(String),
    /// Byte payload (`Binary`, `LargeBinary`, `FixedSizeBinary`, or 16-byte `Uuid`).
    Binary(Vec<u8>),
    /// Calendar date as signed days since Unix epoch (`1970-01-01`).
    Date32(i32),
    /// Nanoseconds since midnight (`0..86_400_000_000_000`).
    Time64Nanosecond(i64),
    /// Microseconds since Unix epoch.
    TimestampMicrosecond(i64),
    /// Nanoseconds since Unix epoch.
    TimestampNanosecond(i64),
}

/// Parsed, validated `[start, end)` bounds for [`crate::ColumnRule::RandomTimestamp`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TemporalBounds {
    /// Calendar date bounds as signed days since Unix epoch (`start < end`).
    Date32 {
        /// Inclusive lower bound.
        start: i32,
        /// Exclusive upper bound.
        end: i32,
    },
    /// Time-of-day bounds as nanoseconds since midnight (`start < end`).
    Time64Nanosecond {
        /// Inclusive lower bound.
        start: i64,
        /// Exclusive upper bound.
        end: i64,
    },
    /// Timestamp bounds as microseconds since Unix epoch (`start < end`).
    TimestampMicrosecond {
        /// Inclusive lower bound.
        start: i64,
        /// Exclusive upper bound.
        end: i64,
    },
    /// Timestamp bounds as nanoseconds since Unix epoch (`start < end`).
    TimestampNanosecond {
        /// Inclusive lower bound.
        start: i64,
        /// Exclusive upper bound.
        end: i64,
    },
}

/// Parse and validate `[start, end)` bounds for a specific temporal [`LogicalType`] using
/// [`parse_constant_literal`].
///
/// # Errors
/// Returns an actionable, cell-value-free description when `logical_type` is not a supported
/// temporal type, either literal fails to parse, or `start >= end`.
pub fn parse_temporal_bounds_for_type(
    logical_type: &LogicalType,
    start_raw: &str,
    end_raw: &str,
) -> std::result::Result<TemporalBounds, String> {
    let start_parsed = parse_constant_literal(logical_type, start_raw)
        .map_err(|err| format!("invalid `start_timestamp`: {err}"))?;
    let end_parsed = parse_constant_literal(logical_type, end_raw)
        .map_err(|err| format!("invalid `end_timestamp`: {err}"))?;
    match (start_parsed, end_parsed) {
        (ParsedConstant::Date32(start), ParsedConstant::Date32(end)) => {
            if start >= end {
                return Err(
                    "`start_timestamp` must be strictly less than `end_timestamp`".to_owned(),
                );
            }
            Ok(TemporalBounds::Date32 { start, end })
        }
        (ParsedConstant::Time64Nanosecond(start), ParsedConstant::Time64Nanosecond(end)) => {
            if start >= end {
                return Err(
                    "`start_timestamp` must be strictly less than `end_timestamp`".to_owned(),
                );
            }
            Ok(TemporalBounds::Time64Nanosecond { start, end })
        }
        (
            ParsedConstant::TimestampMicrosecond(start),
            ParsedConstant::TimestampMicrosecond(end),
        ) => {
            if start >= end {
                return Err(
                    "`start_timestamp` must be strictly less than `end_timestamp`".to_owned(),
                );
            }
            Ok(TemporalBounds::TimestampMicrosecond { start, end })
        }
        (ParsedConstant::TimestampNanosecond(start), ParsedConstant::TimestampNanosecond(end)) => {
            if start >= end {
                return Err(
                    "`start_timestamp` must be strictly less than `end_timestamp`".to_owned(),
                );
            }
            Ok(TemporalBounds::TimestampNanosecond { start, end })
        }
        _ => Err(format!(
            "expected a temporal column (Date32, Time64Nanosecond, TimestampMicrosecond, or TimestampNanosecond), got `{logical_type}`"
        )),
    }
}

/// Parse and validate `[start, end)` bounds when the column's concrete temporal [`LogicalType`]
/// is not statically known (e.g., semi-structured JSON/XML leaf rules or catalog-free API validation).
///
/// Tries `Date32`, `Time64Nanosecond`, and timestamps (`TimestampNanosecond` before
/// `TimestampMicrosecond` when either literal specifies more than 6 fractional digits so
/// sub-microsecond bounds are not silently truncated; otherwise `TimestampMicrosecond` before
/// `TimestampNanosecond`) and requires both literals to parse as the same temporal kind with
/// `start < end`.
///
/// # Errors
/// Returns an actionable, cell-value-free description when neither literal parses as a matching
/// ISO 8601 date, time, or timestamp pair or when `start >= end`.
pub fn parse_temporal_bounds_any(
    start_raw: &str,
    end_raw: &str,
) -> std::result::Result<TemporalBounds, String> {
    let start_trimmed = start_raw.trim();
    let end_trimmed = end_raw.trim();
    if start_trimmed.is_empty() || end_trimmed.is_empty() {
        return Err("both `start_timestamp` and `end_timestamp` must be non-empty".to_owned());
    }
    let prefer_nanos =
        has_sub_microsecond_precision(start_trimmed) || has_sub_microsecond_precision(end_trimmed);
    let candidate_types = if prefer_nanos {
        [
            LogicalType::Date32,
            LogicalType::Time64Nanosecond,
            LogicalType::TimestampNanosecond,
            LogicalType::TimestampMicrosecond,
        ]
    } else {
        [
            LogicalType::Date32,
            LogicalType::Time64Nanosecond,
            LogicalType::TimestampMicrosecond,
            LogicalType::TimestampNanosecond,
        ]
    };
    for ty in candidate_types {
        if let (Ok(s), Ok(e)) = (
            parse_constant_literal(&ty, start_trimmed),
            parse_constant_literal(&ty, end_trimmed),
        ) {
            return match (s, e) {
                (ParsedConstant::Date32(start), ParsedConstant::Date32(end)) => {
                    if start >= end {
                        Err(
                            "`start_timestamp` must be strictly less than `end_timestamp`"
                                .to_owned(),
                        )
                    } else {
                        Ok(TemporalBounds::Date32 { start, end })
                    }
                }
                (
                    ParsedConstant::Time64Nanosecond(start),
                    ParsedConstant::Time64Nanosecond(end),
                ) => {
                    if start >= end {
                        Err(
                            "`start_timestamp` must be strictly less than `end_timestamp`"
                                .to_owned(),
                        )
                    } else {
                        Ok(TemporalBounds::Time64Nanosecond { start, end })
                    }
                }
                (
                    ParsedConstant::TimestampMicrosecond(start),
                    ParsedConstant::TimestampMicrosecond(end),
                ) => {
                    if start >= end {
                        Err(
                            "`start_timestamp` must be strictly less than `end_timestamp`"
                                .to_owned(),
                        )
                    } else {
                        Ok(TemporalBounds::TimestampMicrosecond { start, end })
                    }
                }
                (
                    ParsedConstant::TimestampNanosecond(start),
                    ParsedConstant::TimestampNanosecond(end),
                ) => {
                    if start >= end {
                        Err(
                            "`start_timestamp` must be strictly less than `end_timestamp`"
                                .to_owned(),
                        )
                    } else {
                        Ok(TemporalBounds::TimestampNanosecond { start, end })
                    }
                }
                _ => unreachable!(),
            };
        }
    }
    Err(
        "expected matching ISO 8601 date (`YYYY-MM-DD`), time (`HH:MM:SS[.fraction]`), or timestamp (`YYYY-MM-DDTHH:MM:SS[.fraction][Z|±HH:MM]`) literals"
            .to_owned(),
    )
}

fn has_sub_microsecond_precision(raw: &str) -> bool {
    let Some((_, after_dot)) = raw.split_once('.') else {
        return false;
    };
    after_dot.bytes().take_while(u8::is_ascii_digit).count() > 6
}

/// Parse and validate a constant literal string against `logical_type`.
///
/// # Errors
/// Returns an actionable, cell-value-free description when `raw` cannot be parsed into
/// `logical_type` or exceeds its representable bounds.
pub fn parse_constant_literal(
    logical_type: &LogicalType,
    raw: &str,
) -> std::result::Result<ParsedConstant, String> {
    let trimmed = raw.trim();
    match logical_type {
        LogicalType::Boolean => {
            if trimmed.eq_ignore_ascii_case("true") {
                Ok(ParsedConstant::Boolean(true))
            } else if trimmed.eq_ignore_ascii_case("false") {
                Ok(ParsedConstant::Boolean(false))
            } else {
                Err("expected boolean literal (`true` or `false`)".to_owned())
            }
        }
        LogicalType::Int8 => trimmed
            .parse::<i8>()
            .map(ParsedConstant::Int8)
            .map_err(|_| "expected valid Int8 integer literal (-128..=127)".to_owned()),
        LogicalType::Int16 => trimmed
            .parse::<i16>()
            .map(ParsedConstant::Int16)
            .map_err(|_| "expected valid Int16 integer literal (-32768..=32767)".to_owned()),
        LogicalType::Int32 => trimmed
            .parse::<i32>()
            .map(ParsedConstant::Int32)
            .map_err(|_| "expected valid Int32 integer literal".to_owned()),
        LogicalType::Int64 => trimmed
            .parse::<i64>()
            .map(ParsedConstant::Int64)
            .map_err(|_| "expected valid Int64 integer literal".to_owned()),
        LogicalType::UInt8 => trimmed
            .parse::<u8>()
            .map(ParsedConstant::UInt8)
            .map_err(|_| "expected valid UInt8 integer literal (0..=255)".to_owned()),
        LogicalType::Float32 => {
            let v = trimmed
                .parse::<f32>()
                .map_err(|_| "expected valid finite Float32 literal".to_owned())?;
            if !v.is_finite() {
                return Err("Float32 constant literal must be finite".to_owned());
            }
            Ok(ParsedConstant::Float32(if v == 0.0 { 0.0 } else { v }))
        }
        LogicalType::Float64 => {
            let v = trimmed
                .parse::<f64>()
                .map_err(|_| "expected valid finite Float64 literal".to_owned())?;
            if !v.is_finite() {
                return Err("Float64 constant literal must be finite".to_owned());
            }
            Ok(ParsedConstant::Float64(if v == 0.0 { 0.0 } else { v }))
        }
        LogicalType::Decimal { precision, scale } => {
            let unscaled = parse_decimal_i128(trimmed, *precision, *scale)?;
            Ok(ParsedConstant::Decimal128 {
                value: unscaled,
                precision: *precision,
                scale: *scale,
            })
        }
        LogicalType::Utf8 | LogicalType::LargeUtf8 => Ok(ParsedConstant::Utf8(raw.to_owned())),
        LogicalType::Binary | LogicalType::LargeBinary => {
            let bytes = parse_binary_literal(raw)?;
            Ok(ParsedConstant::Binary(bytes))
        }
        LogicalType::FixedSizeBinary(len) => {
            let expected = usize::try_from(*len)
                .map_err(|_| "invalid FixedSizeBinary byte length".to_owned())?;
            let bytes = parse_binary_literal(raw)?;
            if bytes.len() != expected {
                return Err(format!(
                    "expected FixedSizeBinary({len}) literal of {expected} bytes, got {} bytes",
                    bytes.len()
                ));
            }
            Ok(ParsedConstant::Binary(bytes))
        }
        LogicalType::Date32 => parse_date32(trimmed).map(ParsedConstant::Date32),
        LogicalType::Time64Nanosecond => {
            parse_time64_nanos(trimmed).map(ParsedConstant::Time64Nanosecond)
        }
        LogicalType::TimestampMicrosecond => {
            parse_timestamp(trimmed, false).map(ParsedConstant::TimestampMicrosecond)
        }
        LogicalType::TimestampNanosecond => {
            parse_timestamp(trimmed, true).map(ParsedConstant::TimestampNanosecond)
        }
        LogicalType::Uuid => parse_uuid_bytes(trimmed).map(ParsedConstant::Binary),
    }
}

fn parse_binary_literal(raw: &str) -> std::result::Result<Vec<u8>, String> {
    let trimmed = raw.trim();
    if let Some(hex) = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
    {
        if !hex.len().is_multiple_of(2) {
            return Err("hex binary literal must have an even number of digits".to_owned());
        }
        let mut out = Vec::with_capacity(hex.len() / 2);
        let bytes = hex.as_bytes();
        for pair in bytes.as_chunks::<2>().0 {
            let hi = hex_nibble(pair[0])
                .ok_or_else(|| "hex binary literal contains non-hex character".to_owned())?;
            let lo = hex_nibble(pair[1])
                .ok_or_else(|| "hex binary literal contains non-hex character".to_owned())?;
            out.push((hi << 4) | lo);
        }
        Ok(out)
    } else {
        Ok(raw.as_bytes().to_vec())
    }
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn parse_uuid_bytes(raw: &str) -> std::result::Result<Vec<u8>, String> {
    let hex: String = if raw.len() == 36 {
        let bytes = raw.as_bytes();
        if bytes[8] != b'-' || bytes[13] != b'-' || bytes[18] != b'-' || bytes[23] != b'-' {
            return Err(
                "expected canonical UUID literal (xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx)".to_owned(),
            );
        }
        raw.chars().filter(|&c| c != '-').collect()
    } else if raw.len() == 32 {
        raw.to_owned()
    } else {
        return Err(
            "expected canonical UUID literal (xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx)".to_owned(),
        );
    };

    let mut out = Vec::with_capacity(16);
    for pair in hex.as_bytes().as_chunks::<2>().0 {
        let hi = hex_nibble(pair[0])
            .ok_or_else(|| "UUID literal contains non-hex character".to_owned())?;
        let lo = hex_nibble(pair[1])
            .ok_or_else(|| "UUID literal contains non-hex character".to_owned())?;
        out.push((hi << 4) | lo);
    }
    Ok(out)
}

fn parse_decimal_i128(raw: &str, precision: u8, scale: i8) -> std::result::Result<i128, String> {
    if raw.is_empty() {
        return Err(format!("expected Decimal({precision}, {scale}) literal"));
    }
    let scale_usize =
        usize::try_from(scale).map_err(|_| format!("invalid decimal scale {scale}"))?;
    let (negative, rest) = if let Some(r) = raw.strip_prefix('-') {
        (true, r)
    } else if let Some(r) = raw.strip_prefix('+') {
        (false, r)
    } else {
        (false, raw)
    };
    if rest.is_empty() {
        return Err(format!("expected Decimal({precision}, {scale}) literal"));
    }

    let (int_part, frac_part) = match rest.split_once('.') {
        Some((i, f)) => {
            if f.contains('.') {
                return Err(format!(
                    "expected Decimal({precision}, {scale}) literal with at most one decimal point"
                ));
            }
            (i, f)
        }
        None => (rest, ""),
    };

    if int_part.is_empty() && frac_part.is_empty() {
        return Err(format!("expected Decimal({precision}, {scale}) literal"));
    }
    if !int_part.bytes().all(|b| b.is_ascii_digit())
        || !frac_part.bytes().all(|b| b.is_ascii_digit())
    {
        return Err(format!(
            "expected Decimal({precision}, {scale}) literal with ASCII digits only"
        ));
    }
    if frac_part.len() > scale_usize {
        return Err(format!(
            "Decimal({precision}, {scale}) literal has too many fractional digits (max {scale})"
        ));
    }

    let mut acc: i128 = 0;
    for b in int_part.bytes() {
        acc = acc
            .checked_mul(10)
            .and_then(|v| v.checked_add(i128::from(b - b'0')))
            .ok_or_else(|| format!("literal overflows Decimal({precision}, {scale})"))?;
    }
    for b in frac_part.bytes() {
        acc = acc
            .checked_mul(10)
            .and_then(|v| v.checked_add(i128::from(b - b'0')))
            .ok_or_else(|| format!("literal overflows Decimal({precision}, {scale})"))?;
    }
    for _ in frac_part.len()..scale_usize {
        acc = acc
            .checked_mul(10)
            .ok_or_else(|| format!("literal overflows Decimal({precision}, {scale})"))?;
    }

    let max_abs = 10_i128
        .checked_pow(u32::from(precision))
        .map_or(i128::MAX, |p| p - 1);
    if acc > max_abs {
        return Err(format!(
            "literal exceeds precision for Decimal({precision}, {scale})"
        ));
    }

    if negative { Ok(-acc) } else { Ok(acc) }
}

fn is_leap_year(year: i32) -> bool {
    (year % 4 == 0 && year % 100 != 0) || (year % 400 == 0)
}

fn days_in_month(year: i32, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if is_leap_year(year) {
                29
            } else {
                28
            }
        }
        _ => 0,
    }
}

/// Howard Hinnant's civil-from-days inverse: days since 1970-01-01.
fn days_from_civil(year: i32, month: u32, day: u32) -> i32 {
    let y = i64::from(year) - i64::from(month <= 2);
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let m = i64::from(month);
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + i64::from(day) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    i32::try_from(days).unwrap_or(0)
}

fn parse_date32(raw: &str) -> std::result::Result<i32, String> {
    let mut parts = raw.split('-');
    let (Some(y_s), Some(m_s), Some(d_s), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return Err("expected Date32 literal in YYYY-MM-DD format".to_owned());
    };
    if y_s.len() != 4 || m_s.len() != 2 || d_s.len() != 2 {
        return Err("expected Date32 literal in YYYY-MM-DD format".to_owned());
    }
    let year: i32 = y_s
        .parse()
        .map_err(|_| "invalid year in Date32 literal".to_owned())?;
    let month: u32 = m_s
        .parse()
        .map_err(|_| "invalid month in Date32 literal".to_owned())?;
    let day: u32 = d_s
        .parse()
        .map_err(|_| "invalid day in Date32 literal".to_owned())?;
    if !(1..=12).contains(&month) || day < 1 || day > days_in_month(year, month) {
        return Err("invalid calendar date in Date32 literal".to_owned());
    }
    Ok(days_from_civil(year, month, day))
}

fn parse_time64_nanos(raw: &str) -> std::result::Result<i64, String> {
    let (hms, frac) = match raw.split_once('.') {
        Some((t, f)) => (t, f),
        None => (raw, ""),
    };
    let mut parts = hms.split(':');
    let (Some(h_s), Some(m_s), Some(s_s), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return Err("expected Time64Nanosecond literal in HH:MM:SS[.nnnnnnnnn] format".to_owned());
    };
    let hour: i64 = h_s
        .parse()
        .map_err(|_| "invalid hour in Time64Nanosecond literal".to_owned())?;
    let minute: i64 = m_s
        .parse()
        .map_err(|_| "invalid minute in Time64Nanosecond literal".to_owned())?;
    let second: i64 = s_s
        .parse()
        .map_err(|_| "invalid second in Time64Nanosecond literal".to_owned())?;
    if !(0..24).contains(&hour) || !(0..60).contains(&minute) || !(0..60).contains(&second) {
        return Err("out-of-range time component in Time64Nanosecond literal".to_owned());
    }
    let nanos = parse_subsecond_nanos(frac)?;
    Ok(((hour * 3600 + minute * 60 + second) * 1_000_000_000) + nanos)
}

fn parse_subsecond_nanos(frac: &str) -> std::result::Result<i64, String> {
    if frac.is_empty() {
        return Ok(0);
    }
    if frac.len() > 9 || !frac.bytes().all(|b| b.is_ascii_digit()) {
        return Err("invalid sub-second fraction (up to 9 ASCII digits)".to_owned());
    }
    let mut nanos: i64 = 0;
    for b in frac.bytes() {
        nanos = nanos * 10 + i64::from(b - b'0');
    }
    for _ in frac.len()..9 {
        nanos *= 10;
    }
    Ok(nanos)
}

fn parse_tz_offset_secs(raw: &str, sign: i64) -> std::result::Result<i64, String> {
    let bytes = raw.as_bytes();
    if bytes.len() != 5 || bytes[2] != b':' {
        return Err("invalid timezone offset in timestamp literal (expected ±HH:MM)".to_owned());
    }
    let h_s = &raw[..2];
    let m_s = &raw[3..];
    if !h_s.bytes().all(|b| b.is_ascii_digit()) || !m_s.bytes().all(|b| b.is_ascii_digit()) {
        return Err("invalid timezone offset in timestamp literal (expected ±HH:MM)".to_owned());
    }
    let off_h: i64 = h_s
        .parse()
        .map_err(|_| "invalid timezone offset hour in timestamp literal".to_owned())?;
    let off_m: i64 = m_s
        .parse()
        .map_err(|_| "invalid timezone offset minute in timestamp literal".to_owned())?;
    if !(0..24).contains(&off_h) || !(0..60).contains(&off_m) {
        return Err("out-of-range timezone offset in timestamp literal".to_owned());
    }
    Ok(sign * (off_h * 3600 + off_m * 60))
}

fn parse_timestamp(raw: &str, nanos_precision: bool) -> std::result::Result<i64, String> {
    let (date_s, time_and_tz) = raw
        .split_once('T')
        .or_else(|| raw.split_once('t'))
        .or_else(|| raw.split_once(' '))
        .ok_or_else(|| {
            "expected timestamp literal in YYYY-MM-DDTHH:MM:SS[.fraction][Z|±HH:MM] format"
                .to_owned()
        })?;
    let (time_s, offset_secs) = if let Some(t) = time_and_tz
        .strip_suffix('Z')
        .or_else(|| time_and_tz.strip_suffix('z'))
    {
        (t, 0_i64)
    } else if let Some(pos) = time_and_tz.rfind(['+', '-']) {
        let sign = if time_and_tz.as_bytes()[pos] == b'+' {
            1_i64
        } else {
            -1_i64
        };
        let off = parse_tz_offset_secs(&time_and_tz[pos + 1..], sign)?;
        (&time_and_tz[..pos], off)
    } else {
        (time_and_tz, 0_i64)
    };
    let days = i64::from(parse_date32(date_s)?);
    let time_nanos = parse_time64_nanos(time_s)?;
    if nanos_precision {
        let total = i128::from(days) * 86_400_000_000_000_i128 + i128::from(time_nanos)
            - i128::from(offset_secs) * 1_000_000_000_i128;
        i64::try_from(total)
            .map_err(|_| "timestamp literal overflows TimestampNanosecond".to_owned())
    } else {
        let total = i128::from(days) * 86_400_000_000_i128 + i128::from(time_nanos / 1_000)
            - i128::from(offset_secs) * 1_000_000_i128;
        i64::try_from(total)
            .map_err(|_| "timestamp literal overflows TimestampMicrosecond".to_owned())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_timestamp_normalizes_timezone_offsets_to_utc() {
        let utc_micros =
            parse_constant_literal(&LogicalType::TimestampMicrosecond, "2024-01-01T00:00:00Z")
                .expect("utc timestamp");
        let plus_micros = parse_constant_literal(
            &LogicalType::TimestampMicrosecond,
            "2024-01-01T05:30:00+05:30",
        )
        .expect("positive offset");
        let minus_micros = parse_constant_literal(
            &LogicalType::TimestampMicrosecond,
            "2023-12-31T16:00:00-08:00",
        )
        .expect("negative offset");
        assert_eq!(utc_micros, plus_micros);
        assert_eq!(utc_micros, minus_micros);

        let utc_nanos = parse_constant_literal(
            &LogicalType::TimestampNanosecond,
            "2024-01-01T00:00:00.123456789Z",
        )
        .expect("utc nanos");
        let plus_nanos = parse_constant_literal(
            &LogicalType::TimestampNanosecond,
            "2024-01-01T05:30:00.123456789+05:30",
        )
        .expect("positive offset nanos");
        assert_eq!(utc_nanos, plus_nanos);

        // Bounds differing only by timezone offset are ordered by their UTC instant.
        let bounds = parse_temporal_bounds_any("2024-01-01T00:00:00+05:30", "2024-01-01T00:00:00Z")
            .expect("offset earlier than Z");
        assert!(
            matches!(bounds, TemporalBounds::TimestampMicrosecond { start, end } if start < end)
        );

        // Invalid offsets are rejected.
        for bad in [
            "2024-01-01T00:00:00+24:00",
            "2024-01-01T00:00:00+05:60",
            "2024-01-01T00:00:00+5:30",
            "2024-01-01T00:00:00+05:30Z",
            "2024-01-01T00:00:00+0530",
        ] {
            assert!(
                parse_constant_literal(&LogicalType::TimestampMicrosecond, bad).is_err(),
                "expected `{bad}` to be rejected"
            );
        }
    }

    #[test]
    fn parse_temporal_bounds_any_preserves_sub_microsecond_precision() {
        let bounds = parse_temporal_bounds_any(
            "2024-01-01T00:00:00.000000001Z",
            "2024-01-01T00:00:00.000000002Z",
        )
        .expect("nanosecond bounds must not truncate to equal microseconds");
        match bounds {
            TemporalBounds::TimestampNanosecond { start, end } => {
                assert_eq!(end - start, 1);
            }
            other => panic!("expected TimestampNanosecond, got {other:?}"),
        }

        // Mixed precision where only one bound has >6 fractional digits also uses nanos.
        let mixed =
            parse_temporal_bounds_any("2024-01-01T00:00:00Z", "2024-01-01T00:00:00.000000001Z")
                .expect("mixed nanosecond bound");
        match mixed {
            TemporalBounds::TimestampNanosecond { start, end } => {
                assert_eq!(end - start, 1);
            }
            other => panic!("expected TimestampNanosecond, got {other:?}"),
        }

        // <=6 fractional digits continues to prefer TimestampMicrosecond.
        let micros =
            parse_temporal_bounds_any("2024-01-01T00:00:00.000001Z", "2024-01-01T00:00:00.000002Z")
                .expect("microsecond bounds");
        assert!(matches!(
            micros,
            TemporalBounds::TimestampMicrosecond { start, end } if end - start == 1
        ));
    }
}
