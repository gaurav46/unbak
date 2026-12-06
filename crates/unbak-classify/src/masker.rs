//! Steward-safe sample masking for classification review previews.
//!
//! [`SampleMasker`] formats representative sample previews (such as `***-**-1234`,
//! `j***@***.invalid`, or `<redacted:N chars>`) so raw cell values are never exposed in the UI,
//! logs, or API responses unless an authorized approver performs an audited unmask.

use arrow_array::{
    Array, BinaryArray, Date32Array, FixedSizeBinaryArray, LargeBinaryArray, LargeStringArray,
    RecordBatch, StringArray, TimestampMicrosecondArray, TimestampMillisecondArray,
    TimestampNanosecondArray, TimestampSecondArray,
};
use arrow_schema::{DataType, TimeUnit};
use unbak_core::Sensitive;

use crate::profilers::{
    date32_year, is_valid_email, is_valid_luhn_card, is_valid_ssn, is_valid_us_phone,
    is_valid_us_zip, timestamp_year_and_is_midnight,
};
use crate::types::SensitivityLabel;

/// Produces safe masked previews of sampled column values for steward review.
#[derive(Debug, Clone)]
pub struct SampleMasker {
    /// Whether to recognize synthetic `900-xx-xxxx` SSNs when applying `***-**-1234` formatting.
    detect_synthetic_ssns: bool,
}

impl Default for SampleMasker {
    fn default() -> Self {
        Self::new()
    }
}

impl SampleMasker {
    /// Construct a [`SampleMasker`] with default settings (recognizing synthetic `900-xx-xxxx`
    /// SSNs for format-preserving masking).
    #[must_use]
    pub const fn new() -> Self {
        Self {
            detect_synthetic_ssns: true,
        }
    }

    /// Configure whether synthetic `900-xx-xxxx` SSNs use `***-**-1234` masking instead of
    /// `<redacted:N chars>`.
    #[must_use]
    pub const fn with_synthetic_ssns(mut self, detect_synthetic_ssns: bool) -> Self {
        self.detect_synthetic_ssns = detect_synthetic_ssns;
        self
    }

    /// Mask a single sensitive string value according to its [`SensitivityLabel`] and detected
    /// format.
    ///
    /// Never returns the raw input string.
    #[must_use]
    pub fn mask_value<S: AsRef<str>>(
        &self,
        value: &Sensitive<S>,
        label: SensitivityLabel,
    ) -> String {
        let raw = value.expose_secret().as_ref();
        let trimmed = raw.trim();
        let char_len = raw.chars().count();

        match label {
            SensitivityLabel::Secret
            | SensitivityLabel::FreeTextPossiblePhi
            | SensitivityLabel::Confidential
            | SensitivityLabel::Public => format!("<redacted:{char_len} chars>"),

            SensitivityLabel::PhiDirect | SensitivityLabel::Pii => {
                if is_valid_ssn(trimmed, self.detect_synthetic_ssns) {
                    return mask_last4_digits(trimmed, "***-**-")
                        .unwrap_or_else(|| format!("<redacted:{char_len} chars>"));
                }
                if is_valid_email(trimmed) {
                    return mask_email(trimmed)
                        .unwrap_or_else(|| format!("<redacted:{char_len} chars>"));
                }
                if is_valid_us_phone(trimmed) {
                    return mask_last4_digits(trimmed, "***-***-")
                        .unwrap_or_else(|| format!("<redacted:{char_len} chars>"));
                }
                if is_valid_luhn_card(trimmed) {
                    return mask_last4_digits(trimmed, "****-****-****-")
                        .unwrap_or_else(|| format!("<redacted:{char_len} chars>"));
                }
                format!("<redacted:{char_len} chars>")
            }

            SensitivityLabel::PhiQuasi => {
                if is_valid_us_zip(trimmed) {
                    return mask_zip3(trimmed)
                        .unwrap_or_else(|| format!("<redacted:{char_len} chars>"));
                }
                if let Some(masked_date) = mask_iso_date_prefix(trimmed) {
                    return masked_date;
                }
                format!("<redacted:{char_len} chars>")
            }
        }
    }

    /// Produce up to `max_samples` masked previews for `column_name` from an Arrow
    /// [`RecordBatch`].
    ///
    /// `None` entries represent `NULL` cells; `Some(String)` entries are always masked previews.
    /// Returns an empty `Vec` if `column_name` is absent or `max_samples == 0`.
    #[must_use]
    pub fn mask_column(
        &self,
        batch: &RecordBatch,
        column_name: &str,
        label: SensitivityLabel,
        max_samples: usize,
    ) -> Vec<Option<String>> {
        if max_samples == 0 {
            return Vec::new();
        }
        let Ok(col_idx) = batch.schema().index_of(column_name) else {
            return Vec::new();
        };

        let col = batch.column(col_idx).as_ref();
        let take = col.len().min(max_samples);
        let mut previews = Vec::with_capacity(take);

        match batch.schema().field(col_idx).data_type() {
            DataType::Utf8 => {
                if let Some(arr) = col.as_any().downcast_ref::<StringArray>() {
                    for idx in 0..take {
                        if arr.is_null(idx) {
                            previews.push(None);
                        } else {
                            let s = Sensitive::new(arr.value(idx));
                            previews.push(Some(self.mask_value(&s, label)));
                        }
                    }
                }
            }
            DataType::LargeUtf8 => {
                if let Some(arr) = col.as_any().downcast_ref::<LargeStringArray>() {
                    for idx in 0..take {
                        if arr.is_null(idx) {
                            previews.push(None);
                        } else {
                            let s = Sensitive::new(arr.value(idx));
                            previews.push(Some(self.mask_value(&s, label)));
                        }
                    }
                }
            }
            DataType::Date32 => {
                if let Some(arr) = col.as_any().downcast_ref::<Date32Array>() {
                    for idx in 0..take {
                        if arr.is_null(idx) {
                            previews.push(None);
                        } else if label == SensitivityLabel::PhiQuasi {
                            let year = date32_year(arr.value(idx));
                            previews.push(Some(format!("{year:04}-**-**")));
                        } else {
                            previews.push(Some("<redacted:date>".to_owned()));
                        }
                    }
                }
            }
            DataType::Timestamp(unit, _) => {
                mask_timestamp_column(col, *unit, label, take, &mut previews);
            }
            DataType::Binary => {
                if let Some(arr) = col.as_any().downcast_ref::<BinaryArray>() {
                    for idx in 0..take {
                        if arr.is_null(idx) {
                            previews.push(None);
                        } else {
                            previews
                                .push(Some(format!("<redacted:{} bytes>", arr.value(idx).len())));
                        }
                    }
                }
            }
            DataType::LargeBinary => {
                if let Some(arr) = col.as_any().downcast_ref::<LargeBinaryArray>() {
                    for idx in 0..take {
                        if arr.is_null(idx) {
                            previews.push(None);
                        } else {
                            previews
                                .push(Some(format!("<redacted:{} bytes>", arr.value(idx).len())));
                        }
                    }
                }
            }
            DataType::FixedSizeBinary(_) => {
                if let Some(arr) = col.as_any().downcast_ref::<FixedSizeBinaryArray>() {
                    for idx in 0..take {
                        if arr.is_null(idx) {
                            previews.push(None);
                        } else {
                            previews
                                .push(Some(format!("<redacted:{} bytes>", arr.value(idx).len())));
                        }
                    }
                }
            }
            _ => {
                for idx in 0..take {
                    if col.is_null(idx) {
                        previews.push(None);
                    } else {
                        previews.push(Some("<redacted:scalar>".to_owned()));
                    }
                }
            }
        }

        previews
    }
}

fn mask_timestamp_column(
    col: &dyn Array,
    unit: TimeUnit,
    label: SensitivityLabel,
    take: usize,
    out: &mut Vec<Option<String>>,
) {
    let format_ts = |raw: i64| -> String {
        if label == SensitivityLabel::PhiQuasi {
            let (year, _) = timestamp_year_and_is_midnight(raw, unit);
            format!("{year:04}-**-**T**:**:**")
        } else {
            "<redacted:timestamp>".to_owned()
        }
    };

    match unit {
        TimeUnit::Second => {
            if let Some(arr) = col.as_any().downcast_ref::<TimestampSecondArray>() {
                for idx in 0..take {
                    out.push((!arr.is_null(idx)).then(|| format_ts(arr.value(idx))));
                }
            }
        }
        TimeUnit::Millisecond => {
            if let Some(arr) = col.as_any().downcast_ref::<TimestampMillisecondArray>() {
                for idx in 0..take {
                    out.push((!arr.is_null(idx)).then(|| format_ts(arr.value(idx))));
                }
            }
        }
        TimeUnit::Microsecond => {
            if let Some(arr) = col.as_any().downcast_ref::<TimestampMicrosecondArray>() {
                for idx in 0..take {
                    out.push((!arr.is_null(idx)).then(|| format_ts(arr.value(idx))));
                }
            }
        }
        TimeUnit::Nanosecond => {
            if let Some(arr) = col.as_any().downcast_ref::<TimestampNanosecondArray>() {
                for idx in 0..take {
                    out.push((!arr.is_null(idx)).then(|| format_ts(arr.value(idx))));
                }
            }
        }
    }
}

fn mask_last4_digits(raw: &str, prefix: &str) -> Option<String> {
    let digits: Vec<char> = raw.chars().filter(char::is_ascii_digit).collect();
    if digits.len() < 4 {
        return None;
    }
    let tail: String = digits[digits.len() - 4..].iter().collect();
    Some(format!("{prefix}{tail}"))
}

fn mask_email(raw: &str) -> Option<String> {
    let (local, domain) = raw.split_once('@')?;
    let first = local.chars().next()?;
    let tld = domain.rsplit('.').next()?;
    if tld.is_empty() {
        return None;
    }
    Some(format!("{first}***@***.{tld}"))
}

/// The 17 HIPAA Safe Harbor low-population 3-digit ZIP prefixes (population <= 20,000),
/// sorted lexicographically for binary search.
const HIPAA_LOW_POP_ZIP3: [&str; 17] = [
    "036", "059", "063", "102", "203", "556", "692", "790", "821", "823", "830", "831", "878",
    "879", "884", "890", "893",
];

fn mask_zip3(raw: &str) -> Option<String> {
    let prefix = raw.get(..3)?;
    if !prefix.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    if HIPAA_LOW_POP_ZIP3.binary_search(&prefix).is_ok() {
        return Some("000**".to_owned());
    }
    Some(format!("{prefix}**"))
}

fn mask_iso_date_prefix(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    if bytes.len() >= 10
        && bytes[4] == b'-'
        && bytes[7] == b'-'
        && bytes[..4].iter().all(u8::is_ascii_digit)
        && bytes[5..7].iter().all(u8::is_ascii_digit)
        && bytes[8..10].iter().all(u8::is_ascii_digit)
    {
        let year = raw.get(..4)?;
        return Some(format!("{year}-**-**"));
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sample_masker_masks_ssn_email_phone_card_zip_and_secrets_safely() {
        let masker = SampleMasker::new();

        assert_eq!(
            masker.mask_value(&Sensitive::new("900-16-1234"), SensitivityLabel::PhiDirect),
            "***-**-1234"
        );
        assert_eq!(
            masker.mask_value(
                &Sensitive::new("jane.doe@synthetic.invalid"),
                SensitivityLabel::PhiDirect
            ),
            "j***@***.invalid"
        );
        assert_eq!(
            masker.mask_value(
                &Sensitive::new("(212) 555-0199"),
                SensitivityLabel::PhiDirect
            ),
            "***-***-0199"
        );
        assert_eq!(
            masker.mask_value(
                &Sensitive::new("4111-1111-1111-1111"),
                SensitivityLabel::Pii
            ),
            "****-****-****-1111"
        );
        assert_eq!(
            masker.mask_value(&Sensitive::new("00108-0001"), SensitivityLabel::PhiQuasi),
            "001**"
        );
        assert_eq!(
            masker.mask_value(&Sensitive::new("1975-05-15"), SensitivityLabel::PhiQuasi),
            "1975-**-**"
        );
        assert_eq!(
            masker.mask_value(
                &Sensitive::new("super-secret-api-token-99"),
                SensitivityLabel::Secret
            ),
            "<redacted:25 chars>"
        );
        assert_eq!(
            masker.mask_value(
                &Sensitive::new("Patient Alice Smith noted SSN 900-16-1234"),
                SensitivityLabel::FreeTextPossiblePhi
            ),
            "<redacted:41 chars>"
        );
        assert_eq!(
            masker.mask_value(&Sensitive::new("CanaryAlpha"), SensitivityLabel::PhiDirect),
            "<redacted:11 chars>"
        );
    }

    #[test]
    fn sample_masker_default_matches_new_and_masks_low_pop_zip3_to_000() {
        let masker = SampleMasker::default();
        assert_eq!(
            masker.mask_value(&Sensitive::new("900-16-1234"), SensitivityLabel::PhiDirect),
            "***-**-1234"
        );

        for low_pop in HIPAA_LOW_POP_ZIP3 {
            let zip5 = format!("{low_pop}01");
            assert_eq!(
                masker.mask_value(&Sensitive::new(&zip5), SensitivityLabel::PhiQuasi),
                "000**",
                "HIPAA low-pop ZIP3 `{low_pop}` must mask to 000**"
            );
        }
        assert_eq!(
            masker.mask_value(&Sensitive::new("94107"), SensitivityLabel::PhiQuasi),
            "941**"
        );
    }
}
