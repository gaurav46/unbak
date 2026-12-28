//! Null, partial redaction, HIPAA Safe Harbor ZIP3 generalization, year-only date truncation,
//! numeric bucketing, and Arrow type casting (plan §3.4).

use std::fmt;
use std::sync::Arc;

use arrow_array::builder::{
    Date32Builder, Float32Builder, Float64Builder, GenericStringBuilder, Int8Builder, Int16Builder,
    Int32Builder, Int64Builder, TimestampMicrosecondBuilder, TimestampNanosecondBuilder,
    UInt8Builder,
};
use arrow_array::{
    Array, ArrayRef, Date32Array, Float32Array, Float64Array, GenericStringArray, Int8Array,
    Int16Array, Int32Array, Int64Array, OffsetSizeTrait, TimestampMicrosecondArray,
    TimestampNanosecondArray, UInt8Array, new_null_array,
};
use arrow_schema::{DataType, TimeUnit};
use unbak_core::Sensitive;
use unbak_policy::GeneralizeMode;
use unbak_types::LogicalType;
use zeroize::{Zeroize, Zeroizing};

use crate::date_shift::{MICROS_PER_DAY, NANOS_PER_DAY, civil_from_days, days_from_civil};
use crate::downcast;
use crate::error::{DeidError, Result};

/// Redacted, automatically zeroized per-batch scratch buffer for string redaction.
struct RedactedScratch(Zeroizing<String>);

impl RedactedScratch {
    fn with_capacity(cap: usize) -> Self {
        Self(Zeroizing::new(String::with_capacity(cap)))
    }

    fn as_mut_string(&mut self) -> &mut String {
        &mut self.0
    }

    fn as_str(&self) -> &str {
        self.0.as_str()
    }

    fn clear_and_zeroize(&mut self) {
        self.0.zeroize();
    }
}

impl fmt::Debug for RedactedScratch {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("RedactedScratch(<redacted>)")
    }
}

/// Official 17 HIPAA Safe Harbor low-population 3-digit ZIP prefixes (population <= 20,000) that
/// MUST be generalized to `"000"`.
pub const HIPAA_LOW_POP_ZIP3: [&str; 17] = [
    "036", "059", "063", "102", "203", "556", "692", "790", "821", "823", "830", "831", "878",
    "879", "884", "890", "893",
];

/// Produce an all-null Arrow array matching `array`'s data type and length.
#[must_use]
pub fn null_array(array: &dyn Array) -> ArrayRef {
    new_null_array(array.data_type(), array.len())
}

pub(crate) fn redact_str_into(value: &str, mask_char: char, keep_last: usize, out: &mut String) {
    out.clear();
    let char_count = value.chars().count();
    let keep = if char_count <= keep_last {
        0
    } else {
        keep_last
    };
    let mask_end = char_count - keep;
    out.reserve(value.len());
    for (idx, ch) in value.chars().enumerate() {
        if idx < mask_end && ch.is_alphanumeric() {
            out.push(mask_char);
        } else {
            out.push(ch);
        }
    }
}

/// Partially redact a single string using `mask_char`, keeping the last `keep_last` characters
/// only when the string is strictly longer than `keep_last`.
///
/// Non-alphanumeric separators (such as `-`, `(`, `)`, spaces) in the masked prefix are preserved
/// for readability (e.g., `"900-00-0001"` with `('*', 4)` → `"***-**-0001"`). If
/// `value.chars().count() <= keep_last`, every alphanumeric character is masked so short values
/// can never leak unmasked.
#[must_use]
pub fn redact_str(value: &str, mask_char: char, keep_last: usize) -> String {
    let mut out = String::with_capacity(value.len());
    redact_str_into(value, mask_char, keep_last, &mut out);
    out
}

/// Apply [`redact_str`] to an Arrow `Utf8` or `LargeUtf8` column.
///
/// # Errors
/// Returns [`DeidError::UnsupportedType`] for non-UTF-8 columns.
pub fn redact_array(
    column: &str,
    array: &dyn Array,
    mask_char: char,
    keep_last: usize,
) -> Result<ArrayRef> {
    match array.data_type() {
        DataType::Utf8 => redact_utf8_array::<i32>(column, array, mask_char, keep_last),
        DataType::LargeUtf8 => redact_utf8_array::<i64>(column, array, mask_char, keep_last),
        other => Err(DeidError::UnsupportedType {
            column: column.to_owned(),
            operation: "redact",
            data_type: format!("{other:?}"),
        }),
    }
}

fn redact_utf8_array<O: OffsetSizeTrait>(
    column: &str,
    array: &dyn Array,
    mask_char: char,
    keep_last: usize,
) -> Result<ArrayRef> {
    let n = array.len();
    let typed = downcast::<GenericStringArray<O>>(array, column, "redact")?;
    let mut builder = GenericStringBuilder::<O>::with_capacity(n, n.saturating_mul(16));
    let mut scratch = RedactedScratch::with_capacity(64);
    for i in 0..n {
        if typed.is_null(i) {
            builder.append_null();
        } else {
            let val = Sensitive::new(typed.value(i));
            redact_str_into(
                val.expose_secret(),
                mask_char,
                keep_last,
                scratch.as_mut_string(),
            );
            builder.append_value(scratch.as_str());
            scratch.clear_and_zeroize();
        }
    }
    Ok(Arc::new(builder.finish()))
}

/// Extract up to 3 ASCII digits into a stack buffer and apply HIPAA Safe Harbor low-population
/// ZIP3 generalization without heap allocation.
pub(crate) fn generalize_zip3_bytes(value: &str) -> [u8; 3] {
    let mut digits = [0_u8; 3];
    let mut count = 0_usize;
    for b in value.bytes() {
        if b.is_ascii_digit()
            && let Some(slot) = digits.get_mut(count)
        {
            *slot = b;
            count += 1;
            if count == 3 {
                break;
            }
        }
    }
    if count < 3 {
        return *b"000";
    }
    if let Ok(prefix) = std::str::from_utf8(&digits)
        && !HIPAA_LOW_POP_ZIP3.contains(&prefix)
    {
        return digits;
    }
    *b"000"
}

/// Apply HIPAA Safe Harbor ZIP→3 generalization to a single ZIP string.
///
/// Extracts the first 3 ASCII digits; if fewer than 3 digits exist or the 3-digit prefix is in
/// [`HIPAA_LOW_POP_ZIP3`], returns `"000"`.
#[cfg(any(test, feature = "test-support"))]
#[must_use]
pub fn generalize_zip3_safe_harbor(value: &str) -> String {
    let zip3 = generalize_zip3_bytes(value);
    std::str::from_utf8(&zip3).unwrap_or("000").to_owned()
}

/// Apply a [`GeneralizeMode`] to an Arrow array.
///
/// # Errors
/// Returns [`DeidError::UnsupportedType`] or [`DeidError::DateOverflow`].
pub fn generalize_array(column: &str, array: &dyn Array, mode: GeneralizeMode) -> Result<ArrayRef> {
    match mode {
        GeneralizeMode::Zip3SafeHarbor => generalize_zip_array(column, array),
        GeneralizeMode::YearOnly
        | GeneralizeMode::MonthOnly
        | GeneralizeMode::DayOnly
        | GeneralizeMode::HourOnly
        | GeneralizeMode::MinuteOnly
        | GeneralizeMode::SecondOnly => generalize_temporal_array(column, array, mode),
        GeneralizeMode::Bucket(width) => generalize_bucket_array(column, array, width),
    }
}

/// Cast an Arrow array to `target_type`, scrubbing any Arrow error so cell values never leak.
///
/// # Errors
/// Returns [`DeidError::Type`] or [`DeidError::Arrow`].
pub fn cast_array(array: &dyn Array, target_type: &LogicalType) -> Result<ArrayRef> {
    let target_dt = target_type.to_arrow_type()?;
    arrow_cast::cast(array, &target_dt).map_err(|err| DeidError::arrow("cast_column", &err))
}

fn generalize_zip_array(column: &str, array: &dyn Array) -> Result<ArrayRef> {
    match array.data_type() {
        DataType::Utf8 => generalize_zip_utf8_array::<i32>(column, array),
        DataType::LargeUtf8 => generalize_zip_utf8_array::<i64>(column, array),
        other => Err(DeidError::UnsupportedType {
            column: column.to_owned(),
            operation: "generalize_zip3",
            data_type: format!("{other:?}"),
        }),
    }
}

fn generalize_zip_utf8_array<O: OffsetSizeTrait>(
    column: &str,
    array: &dyn Array,
) -> Result<ArrayRef> {
    let n = array.len();
    let typed = downcast::<GenericStringArray<O>>(array, column, "generalize_zip3")?;
    let mut builder = GenericStringBuilder::<O>::with_capacity(n, n.saturating_mul(3));
    for i in 0..n {
        if typed.is_null(i) {
            builder.append_null();
        } else {
            let val = Sensitive::new(typed.value(i));
            let zip3 = generalize_zip3_bytes(val.expose_secret());
            builder.append_value(std::str::from_utf8(&zip3).unwrap_or("000"));
        }
    }
    Ok(Arc::new(builder.finish()))
}

const MICROS_PER_SECOND: i64 = 1_000_000;
const MICROS_PER_MINUTE: i64 = 60 * MICROS_PER_SECOND;
const MICROS_PER_HOUR: i64 = 60 * MICROS_PER_MINUTE;

const NANOS_PER_SECOND: i64 = 1_000_000_000;
const NANOS_PER_MINUTE: i64 = 60 * NANOS_PER_SECOND;
const NANOS_PER_HOUR: i64 = 60 * NANOS_PER_MINUTE;

fn temporal_operation_name(mode: GeneralizeMode) -> &'static str {
    match mode {
        GeneralizeMode::YearOnly => "generalize_year_only",
        GeneralizeMode::MonthOnly => "generalize_month_only",
        GeneralizeMode::DayOnly => "generalize_day_only",
        GeneralizeMode::HourOnly => "generalize_hour_only",
        GeneralizeMode::MinuteOnly => "generalize_minute_only",
        GeneralizeMode::SecondOnly => "generalize_second_only",
        GeneralizeMode::Zip3SafeHarbor => "generalize_zip3",
        GeneralizeMode::Bucket(_) => "generalize_bucket",
    }
}

fn truncate_timestamp_units(
    value: i64,
    mode: GeneralizeMode,
    units_per_second: i64,
    units_per_minute: i64,
    units_per_hour: i64,
    units_per_day: i64,
    column: &str,
) -> Result<i64> {
    let overflow = || DeidError::DateOverflow {
        column: column.to_owned(),
    };
    match mode {
        GeneralizeMode::YearOnly => {
            let day = i32::try_from(value.div_euclid(units_per_day)).map_err(|_| overflow())?;
            let (year, _, _) = civil_from_days(day);
            i64::from(days_from_civil(year, 1, 1))
                .checked_mul(units_per_day)
                .ok_or_else(overflow)
        }
        GeneralizeMode::MonthOnly => {
            let day = i32::try_from(value.div_euclid(units_per_day)).map_err(|_| overflow())?;
            let (year, month, _) = civil_from_days(day);
            i64::from(days_from_civil(year, month, 1))
                .checked_mul(units_per_day)
                .ok_or_else(overflow)
        }
        GeneralizeMode::DayOnly => value
            .div_euclid(units_per_day)
            .checked_mul(units_per_day)
            .ok_or_else(overflow),
        GeneralizeMode::HourOnly => value
            .div_euclid(units_per_hour)
            .checked_mul(units_per_hour)
            .ok_or_else(overflow),
        GeneralizeMode::MinuteOnly => value
            .div_euclid(units_per_minute)
            .checked_mul(units_per_minute)
            .ok_or_else(overflow),
        GeneralizeMode::SecondOnly => value
            .div_euclid(units_per_second)
            .checked_mul(units_per_second)
            .ok_or_else(overflow),
        GeneralizeMode::Zip3SafeHarbor | GeneralizeMode::Bucket(_) => unreachable!(),
    }
}

fn generalize_temporal_array(
    column: &str,
    array: &dyn Array,
    mode: GeneralizeMode,
) -> Result<ArrayRef> {
    let operation = temporal_operation_name(mode);
    let n = array.len();
    match array.data_type() {
        DataType::Date32 => {
            if matches!(
                mode,
                GeneralizeMode::HourOnly | GeneralizeMode::MinuteOnly | GeneralizeMode::SecondOnly
            ) {
                return Err(DeidError::UnsupportedType {
                    column: column.to_owned(),
                    operation,
                    data_type: format!("{:?}", array.data_type()),
                });
            }
            let typed = downcast::<Date32Array>(array, column, operation)?;
            let mut builder = Date32Builder::with_capacity(n);
            for i in 0..n {
                if typed.is_null(i) {
                    builder.append_null();
                } else {
                    let days = typed.value(i);
                    let truncated = match mode {
                        GeneralizeMode::YearOnly => {
                            let (year, _, _) = civil_from_days(days);
                            days_from_civil(year, 1, 1)
                        }
                        GeneralizeMode::MonthOnly => {
                            let (year, month, _) = civil_from_days(days);
                            days_from_civil(year, month, 1)
                        }
                        GeneralizeMode::DayOnly => days,
                        _ => unreachable!(),
                    };
                    builder.append_value(truncated);
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        DataType::Timestamp(TimeUnit::Microsecond, None) => {
            let typed = downcast::<TimestampMicrosecondArray>(array, column, operation)?;
            let mut builder = TimestampMicrosecondBuilder::with_capacity(n);
            for i in 0..n {
                if typed.is_null(i) {
                    builder.append_null();
                } else {
                    let truncated = truncate_timestamp_units(
                        typed.value(i),
                        mode,
                        MICROS_PER_SECOND,
                        MICROS_PER_MINUTE,
                        MICROS_PER_HOUR,
                        MICROS_PER_DAY,
                        column,
                    )?;
                    builder.append_value(truncated);
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        DataType::Timestamp(TimeUnit::Nanosecond, None) => {
            let typed = downcast::<TimestampNanosecondArray>(array, column, operation)?;
            let mut builder = TimestampNanosecondBuilder::with_capacity(n);
            for i in 0..n {
                if typed.is_null(i) {
                    builder.append_null();
                } else {
                    let truncated = truncate_timestamp_units(
                        typed.value(i),
                        mode,
                        NANOS_PER_SECOND,
                        NANOS_PER_MINUTE,
                        NANOS_PER_HOUR,
                        NANOS_PER_DAY,
                        column,
                    )?;
                    builder.append_value(truncated);
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        other => Err(DeidError::UnsupportedType {
            column: column.to_owned(),
            operation,
            data_type: format!("{other:?}"),
        }),
    }
}

#[expect(clippy::too_many_lines)]
fn generalize_bucket_array(column: &str, array: &dyn Array, width: i64) -> Result<ArrayRef> {
    let width = width.max(1);
    let n = array.len();
    match array.data_type() {
        DataType::Int8 => {
            let typed = downcast::<Int8Array>(array, column, "generalize_bucket")?;
            let mut builder = Int8Builder::with_capacity(n);
            for i in 0..n {
                if typed.is_null(i) {
                    builder.append_null();
                } else {
                    let b = bucket_i64(i64::from(typed.value(i)), width);
                    builder.append_value(i8::try_from(b).unwrap_or(i8::MIN));
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        DataType::Int16 => {
            let typed = downcast::<Int16Array>(array, column, "generalize_bucket")?;
            let mut builder = Int16Builder::with_capacity(n);
            for i in 0..n {
                if typed.is_null(i) {
                    builder.append_null();
                } else {
                    let b = bucket_i64(i64::from(typed.value(i)), width);
                    builder.append_value(i16::try_from(b).unwrap_or(i16::MIN));
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        DataType::Int32 => {
            let typed = downcast::<Int32Array>(array, column, "generalize_bucket")?;
            let mut builder = Int32Builder::with_capacity(n);
            for i in 0..n {
                if typed.is_null(i) {
                    builder.append_null();
                } else {
                    let b = bucket_i64(i64::from(typed.value(i)), width);
                    builder.append_value(i32::try_from(b).unwrap_or(i32::MIN));
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        DataType::Int64 => {
            let typed = downcast::<Int64Array>(array, column, "generalize_bucket")?;
            let mut builder = Int64Builder::with_capacity(n);
            for i in 0..n {
                if typed.is_null(i) {
                    builder.append_null();
                } else {
                    builder.append_value(bucket_i64(typed.value(i), width));
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        DataType::UInt8 => {
            let typed = downcast::<UInt8Array>(array, column, "generalize_bucket")?;
            let mut builder = UInt8Builder::with_capacity(n);
            for i in 0..n {
                if typed.is_null(i) {
                    builder.append_null();
                } else {
                    let b = bucket_i64(i64::from(typed.value(i)), width);
                    builder.append_value(u8::try_from(b).unwrap_or(0));
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        DataType::Float32 => {
            let typed = downcast::<Float32Array>(array, column, "generalize_bucket")?;
            let mut builder = Float32Builder::with_capacity(n);
            #[expect(clippy::cast_precision_loss)]
            let w = width as f64;
            for i in 0..n {
                if typed.is_null(i) {
                    builder.append_null();
                } else {
                    let v = f64::from(typed.value(i));
                    #[expect(clippy::cast_possible_truncation)]
                    let b = if v.is_finite() {
                        ((v / w).floor() * w) as f32
                    } else {
                        typed.value(i)
                    };
                    builder.append_value(b);
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        DataType::Float64 => {
            let typed = downcast::<Float64Array>(array, column, "generalize_bucket")?;
            let mut builder = Float64Builder::with_capacity(n);
            #[expect(clippy::cast_precision_loss)]
            let w = width as f64;
            for i in 0..n {
                if typed.is_null(i) {
                    builder.append_null();
                } else {
                    let v = typed.value(i);
                    let b = if v.is_finite() {
                        (v / w).floor() * w
                    } else {
                        v
                    };
                    builder.append_value(b);
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        other => Err(DeidError::UnsupportedType {
            column: column.to_owned(),
            operation: "generalize_bucket",
            data_type: format!("{other:?}"),
        }),
    }
}

fn bucket_i64(val: i64, width: i64) -> i64 {
    val.div_euclid(width).saturating_mul(width)
}

#[cfg(test)]
mod tests {
    use arrow_array::{LargeStringArray, StringArray};

    use super::*;

    #[test]
    fn redact_array_matches_redact_str_for_ascii_unicode_short_and_nulls() {
        let values = vec![
            Some("900-00-0001"),
            Some("1234"),
            Some("ab"),
            Some(""),
            None,
            Some("café-1234"),
            Some("日本語-9876"),
            Some("a-b-c-d-e"),
        ];

        let utf8 = StringArray::from(values.clone());
        let out_utf8 = redact_array("ssn", &utf8, '*', 4).expect("redact utf8");
        let out_utf8 = out_utf8
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("utf8");

        let large_arr = LargeStringArray::from(values.clone());
        let large_out = redact_array("ssn", &large_arr, '*', 4).expect("redact large utf8");
        let large_out = large_out
            .as_any()
            .downcast_ref::<LargeStringArray>()
            .expect("large utf8");

        for (i, raw) in values.iter().enumerate() {
            match raw {
                None => {
                    assert!(out_utf8.is_null(i));
                    assert!(large_out.is_null(i));
                }
                Some(s) => {
                    let expected = redact_str(s, '*', 4);
                    assert_eq!(out_utf8.value(i), expected);
                    assert_eq!(large_out.value(i), expected);
                }
            }
        }

        let mut scratch = RedactedScratch::with_capacity(16);
        scratch.as_mut_string().push_str("secret-value");
        let dbg = format!("{scratch:?}");
        assert_eq!(dbg, "RedactedScratch(<redacted>)");
        assert!(!dbg.contains("secret-value"));
        let cap_before = scratch.0.capacity();
        scratch.clear_and_zeroize();
        assert_eq!(scratch.as_str(), "");
        assert_eq!(scratch.0.capacity(), cap_before);
    }

    #[test]
    fn generalize_zip_array_matches_reference_for_low_pop_short_unicode_and_nulls() {
        let mut values: Vec<Option<String>> = HIPAA_LOW_POP_ZIP3
            .iter()
            .map(|p| Some(format!("{p}99")))
            .collect();
        values.extend([
            Some("02115-1234".to_owned()),
            Some("94107".to_owned()),
            Some("12".to_owned()),
            Some(String::new()),
            Some("〒123-4567".to_owned()),
            Some("ZIP: 036-99".to_owned()),
            None,
        ]);

        let utf8 = StringArray::from(values.clone());
        let out_utf8 =
            generalize_array("zip", &utf8, GeneralizeMode::Zip3SafeHarbor).expect("zip utf8");
        let out_utf8 = out_utf8
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("utf8");

        let large_arr = LargeStringArray::from(values.clone());
        let large_out = generalize_array("zip", &large_arr, GeneralizeMode::Zip3SafeHarbor)
            .expect("zip large utf8");
        let large_out = large_out
            .as_any()
            .downcast_ref::<LargeStringArray>()
            .expect("large utf8");

        for (i, raw) in values.iter().enumerate() {
            match raw {
                None => {
                    assert!(out_utf8.is_null(i));
                    assert!(large_out.is_null(i));
                }
                Some(s) => {
                    let expected = generalize_zip3_safe_harbor(s);
                    assert_eq!(out_utf8.value(i), expected);
                    assert_eq!(large_out.value(i), expected);
                }
            }
        }
    }
}
