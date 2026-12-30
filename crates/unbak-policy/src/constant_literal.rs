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
/// Tries `Date32`, `Time64Nanosecond`, `TimestampMicrosecond`, and `TimestampNanosecond` in order
/// and requires both literals to parse as the same temporal kind with `start < end`.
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
    let needs_nanos =
        has_sub_microsecond_fraction(start_trimmed) || has_sub_microsecond_fraction(end_trimmed);
    for ty in [
        LogicalType::Date32,
        LogicalType::Time64Nanosecond,
        LogicalType::TimestampMicrosecond,
        LogicalType::TimestampNanosecond,
    ] {
        if needs_nanos && matches!(ty, LogicalType::TimestampMicrosecond) {
            continue;
        }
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
        LogicalType::List(_) => {
            Err("constant literal is not supported directly on list columns; use `array_map` with an element `constant` rule".to_owned())
        }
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

fn has_sub_microsecond_fraction(raw: &str) -> bool {
    let trimmed = raw.trim();
    let without_tz = strip_iso_tz_offset(trimmed).map_or(trimmed, |(body, _)| body);
    let Some((_, time_s)) = without_tz
        .split_once('T')
        .or_else(|| without_tz.split_once('t'))
        .or_else(|| without_tz.split_once(' '))
    else {
        return false;
    };
    let Some((_, frac)) = time_s.split_once('.') else {
        return false;
    };
    frac.len() > 6 && frac.len() <= 9 && frac.bytes().all(|b| b.is_ascii_digit())
}

fn strip_iso_tz_offset(raw: &str) -> std::result::Result<(&str, i64), String> {
    if let Some(stripped) = raw.strip_suffix('Z').or_else(|| raw.strip_suffix('z')) {
        return Ok((stripped, 0));
    }
    if raw.len() >= 6 {
        let split_at = raw.len() - 6;
        let tail = raw.as_bytes();
        let sign_b = tail[split_at];
        if (sign_b == b'+' || sign_b == b'-') && tail[split_at + 3] == b':' {
            let hh_s = &raw[split_at + 1..split_at + 3];
            let mm_s = &raw[split_at + 4..split_at + 6];
            if hh_s.bytes().all(|b| b.is_ascii_digit()) && mm_s.bytes().all(|b| b.is_ascii_digit())
            {
                let off_hours: i64 = hh_s
                    .parse()
                    .map_err(|_| "invalid timezone offset hours in timestamp literal".to_owned())?;
                let off_mins: i64 = mm_s.parse().map_err(|_| {
                    "invalid timezone offset minutes in timestamp literal".to_owned()
                })?;
                if !(0..24).contains(&off_hours) || !(0..60).contains(&off_mins) {
                    return Err("out-of-range timezone offset in timestamp literal".to_owned());
                }
                let sign: i64 = if sign_b == b'+' { 1 } else { -1 };
                let offset_secs = sign * (off_hours * 3_600 + off_mins * 60);
                return Ok((&raw[..split_at], offset_secs));
            }
        }
    }
    Ok((raw, 0))
}

fn parse_timestamp(raw: &str, nanos_precision: bool) -> std::result::Result<i64, String> {
    let (stripped, offset_secs) = strip_iso_tz_offset(raw)?;
    let (date_s, time_s) = stripped
        .split_once('T')
        .or_else(|| stripped.split_once('t'))
        .or_else(|| stripped.split_once(' '))
        .ok_or_else(|| {
            "expected timestamp literal in YYYY-MM-DDTHH:MM:SS[.fraction][Z|±HH:MM] format"
                .to_owned()
        })?;
    let days = i64::from(parse_date32(date_s)?);
    let time_nanos = parse_time64_nanos(time_s)?;
    if nanos_precision {
        days.checked_mul(86_400_000_000_000)
            .and_then(|d| d.checked_add(time_nanos))
            .and_then(|ns| {
                offset_secs
                    .checked_mul(1_000_000_000)
                    .and_then(|off| ns.checked_sub(off))
            })
            .ok_or_else(|| "timestamp literal overflows TimestampNanosecond".to_owned())
    } else {
        days.checked_mul(86_400_000_000)
            .and_then(|d| d.checked_add(time_nanos / 1_000))
            .and_then(|us| {
                offset_secs
                    .checked_mul(1_000_000)
                    .and_then(|off| us.checked_sub(off))
            })
            .ok_or_else(|| "timestamp literal overflows TimestampMicrosecond".to_owned())
    }
}
