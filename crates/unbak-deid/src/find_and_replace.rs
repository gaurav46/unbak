//! Substring and linear-time regex find-and-replace on UTF-8 Arrow string arrays.
//!
//! Replaces every non-overlapping match of `find` with `replace` while leaving unmatched cells
//! and `NULL` values untouched. In regex mode, replacement text is wrapped in [`regex::NoExpand`]
//! so `$` characters are always inserted literally.

use std::borrow::Cow;
use std::sync::Arc;

use arrow_array::builder::{LargeStringBuilder, StringBuilder};
use arrow_array::{Array, ArrayRef, LargeStringArray, StringArray};
use arrow_schema::DataType;
use regex::Regex;
use unbak_policy::{
    MAX_FIND_REPLACE_LITERAL_BYTES, MAX_FIND_REPLACE_REPLACEMENT_BYTES, PolicyError,
    compile_find_and_replace_regex,
};
use zeroize::Zeroizing;

/// Maximum UTF-8 byte length allowed for a single `find_and_replace` output cell (1 MiB).
pub const MAX_FIND_REPLACE_OUTPUT_BYTES: usize = 1_048_576;

use crate::downcast;
use crate::error::{DeidError, Result};

#[derive(Debug, Clone)]
enum CompiledFindAndReplaceMatcher {
    Literal { find: String, replace: String },
    Regex { regex: Regex, replace: String },
}

/// Precompiled execution plan for [`unbak_policy::ColumnRule::FindAndReplace`].
#[derive(Debug, Clone)]
pub struct CompiledFindAndReplacePlan {
    matcher: CompiledFindAndReplaceMatcher,
}

impl CompiledFindAndReplacePlan {
    /// Validate and compile a `find_and_replace` rule for `column`.
    ///
    /// # Errors
    /// Returns [`DeidError::Policy`] if `find` is empty, or (when `use_regex` is `true`) if
    /// `find` exceeds [`unbak_policy::MAX_REGEX_PATTERN_BYTES`], fails linear-time `regex`
    /// compilation, or exceeds [`unbak_policy::MAX_REGEX_COMPILED_SIZE_BYTES`].
    pub fn compile(column: &str, find: &str, replace: &str, use_regex: bool) -> Result<Self> {
        if find.is_empty() {
            return Err(DeidError::Policy(PolicyError::InvalidRule {
                table: "<runtime>".to_owned(),
                column: column.to_owned(),
                reason: "`find_and_replace` `find` must be non-empty".to_owned(),
            }));
        }
        if replace.len() > MAX_FIND_REPLACE_REPLACEMENT_BYTES {
            return Err(DeidError::Policy(PolicyError::InvalidRule {
                table: "<runtime>".to_owned(),
                column: column.to_owned(),
                reason: format!(
                    "`find_and_replace` `replace` exceeds maximum of {MAX_FIND_REPLACE_REPLACEMENT_BYTES} bytes"
                ),
            }));
        }
        if !use_regex && find.len() > MAX_FIND_REPLACE_LITERAL_BYTES {
            return Err(DeidError::Policy(PolicyError::InvalidRule {
                table: "<runtime>".to_owned(),
                column: column.to_owned(),
                reason: format!(
                    "`find_and_replace` literal `find` exceeds maximum of {MAX_FIND_REPLACE_LITERAL_BYTES} bytes"
                ),
            }));
        }
        let matcher = if use_regex {
            let regex = compile_find_and_replace_regex(find).map_err(|reason| {
                DeidError::Policy(PolicyError::InvalidRule {
                    table: "<runtime>".to_owned(),
                    column: column.to_owned(),
                    reason,
                })
            })?;
            CompiledFindAndReplaceMatcher::Regex {
                regex,
                replace: replace.to_owned(),
            }
        } else {
            CompiledFindAndReplaceMatcher::Literal {
                find: find.to_owned(),
                replace: replace.to_owned(),
            }
        };
        Ok(Self { matcher })
    }

    /// Apply this plan to a single UTF-8 string value.
    ///
    /// Unmatched strings are returned borrowed without allocation.
    #[must_use]
    pub fn apply_str<'a>(&self, input: &'a str) -> Cow<'a, str> {
        match &self.matcher {
            CompiledFindAndReplaceMatcher::Literal { find, replace } => {
                if input.contains(find.as_str()) {
                    Cow::Owned(input.replace(find.as_str(), replace.as_str()))
                } else {
                    Cow::Borrowed(input)
                }
            }
            CompiledFindAndReplaceMatcher::Regex { regex, replace } => {
                regex.replace_all(input, regex::NoExpand(replace.as_str()))
            }
        }
    }

    /// Apply this plan to a single UTF-8 string value, writing the replaced text into `out` in a
    /// single scan and failing before allocating beyond [`MAX_FIND_REPLACE_OUTPUT_BYTES`].
    ///
    /// Returns `Ok(false)` without modifying `out` when `input` has zero matches, and `Ok(true)`
    /// after writing the replaced result into `out`.
    ///
    /// # Errors
    /// Returns [`DeidError::TemplateOutputExceeded`] if expansion exceeds
    /// [`MAX_FIND_REPLACE_OUTPUT_BYTES`] or overflows `usize`.
    pub fn try_apply_into(
        &self,
        column: &str,
        row_index: usize,
        input: &str,
        out: &mut String,
    ) -> Result<bool> {
        match &self.matcher {
            CompiledFindAndReplaceMatcher::Literal { find, replace } => {
                let mut last_end = 0_usize;
                let mut matched = false;
                for (start, m) in input.match_indices(find.as_str()) {
                    if !matched {
                        out.clear();
                        out.reserve(input.len().min(MAX_FIND_REPLACE_OUTPUT_BYTES));
                        matched = true;
                    }
                    push_str_bounded(out, &input[last_end..start], column, row_index)?;
                    push_str_bounded(out, replace.as_str(), column, row_index)?;
                    last_end = start + m.len();
                }
                if !matched {
                    return Ok(false);
                }
                push_str_bounded(out, &input[last_end..], column, row_index)?;
                Ok(true)
            }
            CompiledFindAndReplaceMatcher::Regex { regex, replace } => {
                let mut last_end = 0_usize;
                let mut matched = false;
                for m in regex.find_iter(input) {
                    if !matched {
                        out.clear();
                        out.reserve(input.len().min(MAX_FIND_REPLACE_OUTPUT_BYTES));
                        matched = true;
                    }
                    push_str_bounded(out, &input[last_end..m.start()], column, row_index)?;
                    push_str_bounded(out, replace.as_str(), column, row_index)?;
                    last_end = m.end();
                }
                if !matched {
                    return Ok(false);
                }
                push_str_bounded(out, &input[last_end..], column, row_index)?;
                Ok(true)
            }
        }
    }

    /// Apply this plan to a single UTF-8 string value, failing before allocation if the expanded
    /// result would exceed [`MAX_FIND_REPLACE_OUTPUT_BYTES`].
    ///
    /// # Errors
    /// Returns [`DeidError::TemplateOutputExceeded`] if expansion exceeds
    /// [`MAX_FIND_REPLACE_OUTPUT_BYTES`] or overflows `usize`.
    pub fn try_apply_str<'a>(
        &self,
        column: &str,
        row_index: usize,
        input: &'a str,
    ) -> Result<Cow<'a, str>> {
        let mut out = String::new();
        if self.try_apply_into(column, row_index, input, &mut out)? {
            Ok(Cow::Owned(out))
        } else {
            Ok(Cow::Borrowed(input))
        }
    }
}

fn push_str_bounded(out: &mut String, piece: &str, column: &str, row_index: usize) -> Result<()> {
    let next =
        out.len()
            .checked_add(piece.len())
            .ok_or_else(|| DeidError::TemplateOutputExceeded {
                column: column.to_owned(),
                row_index,
                max_bytes: MAX_FIND_REPLACE_OUTPUT_BYTES,
            })?;
    if next > MAX_FIND_REPLACE_OUTPUT_BYTES {
        return Err(DeidError::TemplateOutputExceeded {
            column: column.to_owned(),
            row_index,
            max_bytes: MAX_FIND_REPLACE_OUTPUT_BYTES,
        });
    }
    out.push_str(piece);
    Ok(())
}

/// Apply a precompiled [`CompiledFindAndReplacePlan`] to a `Utf8` or `LargeUtf8` Arrow array.
///
/// `NULL` entries and unmatched strings are preserved unchanged.
///
/// # Errors
/// Returns [`DeidError::UnsupportedType`] if `arr` is not `DataType::Utf8` or
/// `DataType::LargeUtf8`.
pub fn find_and_replace_array_compiled(
    column: &str,
    arr: &dyn Array,
    plan: &CompiledFindAndReplacePlan,
) -> Result<ArrayRef> {
    match arr.data_type() {
        DataType::Utf8 => {
            let s = downcast::<StringArray>(arr, column, "find_and_replace")?;
            let mut builder = StringBuilder::with_capacity(s.len(), s.values().len());
            let mut scratch = Zeroizing::new(String::new());
            let mut total_bytes: usize = 0;
            for i in 0..s.len() {
                if s.is_null(i) {
                    builder.append_null();
                } else {
                    let val = s.value(i);
                    let out_val = if plan.try_apply_into(column, i, val, &mut scratch)? {
                        scratch.as_str()
                    } else {
                        val
                    };
                    total_bytes = total_bytes.checked_add(out_val.len()).ok_or_else(|| {
                        DeidError::TemplateOutputExceeded {
                            column: column.to_owned(),
                            row_index: i,
                            max_bytes: MAX_FIND_REPLACE_OUTPUT_BYTES,
                        }
                    })?;
                    if i32::try_from(total_bytes).is_err() {
                        return Err(DeidError::TemplateOutputExceeded {
                            column: column.to_owned(),
                            row_index: i,
                            max_bytes: i32::MAX as usize,
                        });
                    }
                    builder.append_value(out_val);
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        DataType::LargeUtf8 => {
            let s = downcast::<LargeStringArray>(arr, column, "find_and_replace")?;
            let mut builder = LargeStringBuilder::with_capacity(s.len(), s.values().len());
            let mut scratch = Zeroizing::new(String::new());
            for i in 0..s.len() {
                if s.is_null(i) {
                    builder.append_null();
                } else {
                    let val = s.value(i);
                    let out_val = if plan.try_apply_into(column, i, val, &mut scratch)? {
                        scratch.as_str()
                    } else {
                        val
                    };
                    builder.append_value(out_val);
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        other => Err(DeidError::UnsupportedType {
            column: column.to_owned(),
            operation: "find_and_replace",
            data_type: format!("{other:?}"),
        }),
    }
}

/// Compile and apply `find_and_replace` directly to a `Utf8` or `LargeUtf8` Arrow array.
///
/// # Errors
/// Returns [`DeidError::Policy`] for invalid `find` parameters or [`DeidError::UnsupportedType`]
/// for non-UTF-8 arrays.
pub fn find_and_replace_array(
    column: &str,
    arr: &dyn Array,
    find: &str,
    replace: &str,
    use_regex: bool,
) -> Result<ArrayRef> {
    let plan = CompiledFindAndReplacePlan::compile(column, find, replace, use_regex)?;
    find_and_replace_array_compiled(column, arr, &plan)
}

#[cfg(test)]
mod tests {
    use arrow_array::Int32Array;

    use super::*;

    #[test]
    fn literal_replaces_all_occurrences_and_preserves_unmatched_and_nulls() {
        let input = StringArray::from(vec![
            Some("https://prod.example.test/hooks/prod.example.test"),
            Some("https://partner.example.org/events"),
            None,
        ]);
        let out = find_and_replace_array(
            "webhook_url",
            &input,
            "prod.example.test",
            "staging.example.test",
            false,
        )
        .expect("literal find_and_replace should succeed");
        let out = out
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("StringArray output");
        assert_eq!(
            out.value(0),
            "https://staging.example.test/hooks/staging.example.test"
        );
        assert_eq!(out.value(1), "https://partner.example.org/events");
        assert!(out.is_null(2));
    }

    #[test]
    fn empty_replace_deletes_matched_substrings() {
        let input = StringArray::from(vec![Some("prefix-value-prefix"), Some("unchanged"), None]);
        let out = find_and_replace_array("tag", &input, "prefix-", "", false)
            .expect("empty replace should delete matches");
        let out = out
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("StringArray output");
        assert_eq!(out.value(0), "value-prefix");
        assert_eq!(out.value(1), "unchanged");
        assert!(out.is_null(2));
    }

    #[test]
    fn regex_mode_uses_no_expand_so_dollar_signs_stay_literal() {
        let input = StringArray::from(vec![
            Some("order-1234 and order-5678"),
            Some("no digits here"),
            None,
        ]);
        let out = find_and_replace_array("note", &input, r"order-(\d+)", "$1-REDACTED-$$", true)
            .expect("regex find_and_replace should succeed");
        let out = out
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("StringArray output");
        assert_eq!(out.value(0), "$1-REDACTED-$$ and $1-REDACTED-$$");
        assert_eq!(out.value(1), "no digits here");
        assert!(out.is_null(2));
    }

    #[test]
    fn large_utf8_supported_and_non_utf8_rejected() {
        let input = LargeStringArray::from(vec![Some("alpha-beta"), None]);
        let out = find_and_replace_array("large_col", &input, "beta", "gamma", false)
            .expect("LargeUtf8 should succeed");
        let out = out
            .as_any()
            .downcast_ref::<LargeStringArray>()
            .expect("LargeStringArray output");
        assert_eq!(out.value(0), "alpha-gamma");
        assert!(out.is_null(1));

        let ints = Int32Array::from(vec![Some(1), Some(2)]);
        let err = find_and_replace_array("num_col", &ints, "1", "2", false)
            .expect_err("non-UTF-8 array must be rejected");
        assert!(matches!(err, DeidError::UnsupportedType { .. }));
    }

    #[test]
    fn empty_find_and_invalid_regex_are_rejected() {
        let input = StringArray::from(vec![Some("abc")]);
        assert!(find_and_replace_array("c", &input, "", "x", false).is_err());
        assert!(find_and_replace_array("c", &input, "[unclosed", "x", true).is_err());
    }

    #[test]
    fn try_apply_into_and_try_apply_str_literal_and_regex() {
        let literal = CompiledFindAndReplacePlan::compile("col", "foo", "bar-baz", false)
            .expect("compile literal");
        let mut out = String::from("stale-contents");
        assert!(
            literal
                .try_apply_into("col", 0, "foo and foo!", &mut out)
                .expect("literal match")
        );
        assert_eq!(out, "bar-baz and bar-baz!");
        assert_eq!(
            literal
                .try_apply_str("col", 0, "foo and foo!")
                .expect("try_apply_str literal"),
            Cow::Owned::<str>("bar-baz and bar-baz!".to_owned())
        );

        let regex =
            CompiledFindAndReplacePlan::compile("col", r"\d+", "#", true).expect("compile regex");
        assert!(
            regex
                .try_apply_into("col", 1, "id=42, ref=99", &mut out)
                .expect("regex match")
        );
        assert_eq!(out, "id=#, ref=#");
        assert_eq!(
            regex
                .try_apply_str("col", 1, "id=42, ref=99")
                .expect("try_apply_str regex"),
            Cow::Owned::<str>("id=#, ref=#".to_owned())
        );
    }

    #[test]
    fn zero_match_leaves_scratch_untouched_and_allows_oversized_input() {
        let literal = CompiledFindAndReplacePlan::compile("col", "needle", "replacement", false)
            .expect("compile literal");
        let regex = CompiledFindAndReplacePlan::compile("col", r"needle-\d+", "replacement", true)
            .expect("compile regex");

        let oversized = "a".repeat(MAX_FIND_REPLACE_OUTPUT_BYTES + 128);

        for plan in [&literal, &regex] {
            let mut out = String::from("preserve-me");
            assert!(
                !plan
                    .try_apply_into("col", 0, "no match here", &mut out)
                    .expect("zero match should succeed")
            );
            assert_eq!(out, "preserve-me");

            assert!(
                !plan
                    .try_apply_into("col", 1, &oversized, &mut out)
                    .expect("oversized unmatched input should not fail")
            );
            assert_eq!(out, "preserve-me");

            let cow = plan
                .try_apply_str("col", 2, &oversized)
                .expect("try_apply_str on oversized unmatched input");
            assert!(matches!(cow, Cow::Borrowed(_)));
        }
    }

    #[test]
    fn zero_length_regex_matches_match_regex_no_expand_semantics() {
        for (pattern, replace, input) in [
            (r"^", "PREFIX:", "hello"),
            (r"$", ":SUFFIX", "hello"),
            (r"\b", "|", "ab cd"),
            (r"a*", "-", "b"),
            (r"a*", "-", ""),
            (r"a*", "-", "aba"),
        ] {
            let plan = CompiledFindAndReplacePlan::compile("col", pattern, replace, true)
                .expect("compile zero-length regex");
            let expected = plan.apply_str(input);

            let mut out = String::from("prior");
            let matched = plan
                .try_apply_into("col", 0, input, &mut out)
                .expect("zero-length regex match");
            assert!(matched, "pattern {pattern:?} on {input:?} should match");
            assert_eq!(out, expected.as_ref());
        }
    }

    #[test]
    fn regex_literal_dollar_signs_stay_literal_in_try_apply_into() {
        let plan = CompiledFindAndReplacePlan::compile(
            "note",
            r"(?P<k>order)-(\d+)",
            "$0:$1:${k}:$$",
            true,
        )
        .expect("compile regex");
        let mut out = String::new();
        assert!(
            plan.try_apply_into("note", 0, "order-123 and order-456", &mut out)
                .expect("regex replace")
        );
        assert_eq!(out, "$0:$1:${k}:$$ and $0:$1:${k}:$$");
    }

    #[test]
    fn exact_max_output_bytes_boundary_literal_and_regex() {
        // 1_024 matches of 1-byte 'x' replaced by 1_024-byte string = exactly 1_048_576 bytes.
        let replacement = "R".repeat(1_024);
        let exact_input = "x".repeat(MAX_FIND_REPLACE_OUTPUT_BYTES / 1_024);
        let overflow_input = format!("{exact_input}y");
        let overflow_match_input = format!("{exact_input}x");

        for use_regex in [false, true] {
            let plan = CompiledFindAndReplacePlan::compile("col", "x", &replacement, use_regex)
                .expect("compile boundary plan");

            let mut out = String::new();
            assert!(
                plan.try_apply_into("col", 3, &exact_input, &mut out)
                    .expect("exact MAX_FIND_REPLACE_OUTPUT_BYTES must succeed")
            );
            assert_eq!(out.len(), MAX_FIND_REPLACE_OUTPUT_BYTES);

            // Trailing unmatched byte pushes output to MAX + 1.
            let err = plan
                .try_apply_into("col", 4, &overflow_input, &mut out)
                .expect_err("MAX + 1 trailing byte must fail");
            assert!(matches!(
                err,
                DeidError::TemplateOutputExceeded {
                    ref column,
                    row_index: 4,
                    max_bytes: MAX_FIND_REPLACE_OUTPUT_BYTES,
                } if column == "col"
            ));

            // Extra match pushes output well past MAX; fails before pushing past the cap.
            let mut bounded_out = String::new();
            let err = plan
                .try_apply_into("col", 5, &overflow_match_input, &mut bounded_out)
                .expect_err("expanding match past MAX must fail");
            assert!(matches!(
                err,
                DeidError::TemplateOutputExceeded {
                    ref column,
                    row_index: 5,
                    max_bytes: MAX_FIND_REPLACE_OUTPUT_BYTES,
                } if column == "col"
            ));
            assert!(bounded_out.len() <= MAX_FIND_REPLACE_OUTPUT_BYTES);
        }
    }

    #[test]
    fn multi_row_scratch_reuse_across_matched_unmatched_and_null_rows() {
        let plan = CompiledFindAndReplacePlan::compile("col", "LONG_TOKEN", "S", false)
            .expect("compile plan");

        let mut scratch = String::new();
        assert!(
            plan.try_apply_into("col", 0, "LONG_TOKEN-LONG_TOKEN-LONG_TOKEN", &mut scratch)
                .expect("row 0")
        );
        assert_eq!(scratch, "S-S-S");
        let cap_after_long = scratch.capacity();

        // Unmatched row leaves scratch untouched.
        assert!(
            !plan
                .try_apply_into("col", 1, "unmatched-row", &mut scratch)
                .expect("row 1")
        );
        assert_eq!(scratch, "S-S-S");

        // Shorter matched row clears and reuses existing capacity without stale tail bytes.
        assert!(
            plan.try_apply_into("col", 2, "LONG_TOKEN", &mut scratch)
                .expect("row 2")
        );
        assert_eq!(scratch, "S");
        assert!(scratch.capacity() >= cap_after_long);

        // Verify array-level batch reuse for both Utf8 and LargeUtf8.
        let rows = vec![
            Some("LONG_TOKEN-alpha-LONG_TOKEN"),
            Some("no-match-here"),
            None,
            Some("LONG_TOKEN"),
            Some("beta-LONG_TOKEN-gamma"),
        ];
        let utf8 = StringArray::from(rows.clone());
        let out_utf8 = find_and_replace_array_compiled("col", &utf8, &plan)
            .expect("Utf8 multi-row replacement");
        let out_utf8 = out_utf8
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("StringArray");
        assert_eq!(out_utf8.value(0), "S-alpha-S");
        assert_eq!(out_utf8.value(1), "no-match-here");
        assert!(out_utf8.is_null(2));
        assert_eq!(out_utf8.value(3), "S");
        assert_eq!(out_utf8.value(4), "beta-S-gamma");

        let large = LargeStringArray::from(rows);
        let out_large = find_and_replace_array_compiled("col", &large, &plan)
            .expect("LargeUtf8 multi-row replacement");
        let out_large = out_large
            .as_any()
            .downcast_ref::<LargeStringArray>()
            .expect("LargeStringArray");
        assert_eq!(out_large.value(0), "S-alpha-S");
        assert_eq!(out_large.value(1), "no-match-here");
        assert!(out_large.is_null(2));
        assert_eq!(out_large.value(3), "S");
        assert_eq!(out_large.value(4), "beta-S-gamma");
    }
}
