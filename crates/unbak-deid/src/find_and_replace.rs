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
use unbak_policy::{PolicyError, compile_find_and_replace_regex};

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
            for i in 0..s.len() {
                if s.is_null(i) {
                    builder.append_null();
                } else {
                    let replaced = plan.apply_str(s.value(i));
                    builder.append_value(replaced.as_ref());
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        DataType::LargeUtf8 => {
            let s = downcast::<LargeStringArray>(arr, column, "find_and_replace")?;
            let mut builder = LargeStringBuilder::with_capacity(s.len(), s.values().len());
            for i in 0..s.len() {
                if s.is_null(i) {
                    builder.append_null();
                } else {
                    let replaced = plan.apply_str(s.value(i));
                    builder.append_value(replaced.as_ref());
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
}
