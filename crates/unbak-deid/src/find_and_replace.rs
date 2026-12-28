//! Substring and linear-time regex find-and-replace on UTF-8 Arrow string arrays.
//!
//! Replaces every non-overlapping match of `find` with `replace` while leaving unmatched cells
//! and `NULL` values untouched. In regex mode, replacement text is always inserted literally
//! (no `$1`/`$name` capture expansion).
//!
//! # Safety & Memory Bounds
//! - `find` and `replace` byte lengths are validated via [`unbak_policy::validate_find_and_replace_params`].
//! - Each modified row's output is streamed incrementally into a reusable buffer capped at
//!   [`MAX_FIND_AND_REPLACE_OUTPUT_BYTES`] to prevent expansion `DoS` (including zero-width regex
//!   matches).
//! - Arrow `DataType::Utf8` (`i32`) offset overflow is checked before appending each row.
//! - When a [`ByteBudget`] is supplied, output buffer metadata and string data allocations are
//!   reserved before appending.

use std::borrow::Cow;
use std::sync::Arc;

use arrow_array::builder::GenericStringBuilder;
use arrow_array::{Array, ArrayRef, GenericStringArray, OffsetSizeTrait};
use arrow_schema::{ArrowError, DataType};
use regex::Regex;
use unbak_core::{BudgetPermit, ByteBudget};
use unbak_policy::{PolicyError, compile_find_and_replace_regex, validate_find_and_replace_params};

use crate::downcast;
use crate::error::{DeidError, Result};

/// Maximum permitted output byte length for a modified cell produced by `find_and_replace`.
///
/// Prevents per-row memory amplification `DoS` when a short or zero-width match expands into a
/// large replacement string across many occurrences.
pub const MAX_FIND_AND_REPLACE_OUTPUT_BYTES: usize = 65_536;

/// Minimum incremental reservation chunk when amortizing `find_and_replace` data buffer growth.
const FIND_AND_REPLACE_BUDGET_MIN_GROWTH_BYTES: usize = 4_096;

/// Maximum incremental reservation chunk when amortizing `find_and_replace` data buffer growth.
const FIND_AND_REPLACE_BUDGET_MAX_GROWTH_BYTES: usize = 64 * 1024;

/// Internal marker returned when a row exceeds `max_bytes` during bounded replacement.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct OutputLimitExceeded;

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
    /// Returns [`DeidError::Policy`] if `find` is empty, `find` exceeds
    /// [`unbak_policy::MAX_FIND_AND_REPLACE_FIND_BYTES`], `replace` exceeds
    /// [`unbak_policy::MAX_FIND_AND_REPLACE_REPLACE_BYTES`], or (when `use_regex` is `true`) if
    /// `find` fails linear-time `regex` compilation or exceeds
    /// [`unbak_policy::MAX_REGEX_COMPILED_SIZE_BYTES`].
    pub fn compile(column: &str, find: &str, replace: &str, use_regex: bool) -> Result<Self> {
        validate_find_and_replace_params(find, replace, use_regex).map_err(|reason| {
            DeidError::Policy(PolicyError::InvalidRule {
                table: "<runtime>".to_owned(),
                column: column.to_owned(),
                reason,
            })
        })?;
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

    /// Stream this plan's replacements for `input` directly into `out`, enforcing a hard output
    /// byte cap of `max_bytes`.
    ///
    /// Returns `Ok(false)` without modifying `out` when `input` has no matches. Returns `Ok(true)`
    /// after clearing `out` and writing the replaced value when at least one match occurs.
    ///
    /// # Errors
    /// Returns [`OutputLimitExceeded`] (and clears `out`) if the replaced output would exceed
    /// `max_bytes`.
    pub(crate) fn apply_str_into(
        &self,
        input: &str,
        out: &mut String,
        max_bytes: usize,
    ) -> std::result::Result<bool, OutputLimitExceeded> {
        let res = match &self.matcher {
            CompiledFindAndReplaceMatcher::Literal { find, replace } => {
                let mut matches = input.match_indices(find.as_str());
                let Some((first_start, first_matched)) = matches.next() else {
                    return Ok(false);
                };
                out.clear();
                push_str_bounded(out, &input[..first_start], max_bytes)?;
                push_str_bounded(out, replace.as_str(), max_bytes)?;
                let mut last_end = first_start + first_matched.len();
                for (start, matched) in matches {
                    push_str_bounded(out, &input[last_end..start], max_bytes)?;
                    push_str_bounded(out, replace.as_str(), max_bytes)?;
                    last_end = start + matched.len();
                }
                push_str_bounded(out, &input[last_end..], max_bytes)?;
                Ok(true)
            }
            CompiledFindAndReplaceMatcher::Regex { regex, replace } => {
                let mut matches = regex.find_iter(input);
                let Some(first) = matches.next() else {
                    return Ok(false);
                };
                out.clear();
                push_str_bounded(out, &input[..first.start()], max_bytes)?;
                push_str_bounded(out, replace.as_str(), max_bytes)?;
                let mut last_end = first.end();
                for m in matches {
                    push_str_bounded(out, &input[last_end..m.start()], max_bytes)?;
                    push_str_bounded(out, replace.as_str(), max_bytes)?;
                    last_end = m.end();
                }
                push_str_bounded(out, &input[last_end..], max_bytes)?;
                Ok(true)
            }
        };
        if res.is_err() {
            out.clear();
        }
        res
    }

    /// Apply this plan to a single UTF-8 string value, bounded by
    /// [`MAX_FIND_AND_REPLACE_OUTPUT_BYTES`].
    ///
    /// Unmatched strings are returned borrowed without allocation.
    ///
    /// # Errors
    /// Returns [`DeidError::FindAndReplaceOutputExceeded`] if the replaced string would exceed
    /// [`MAX_FIND_AND_REPLACE_OUTPUT_BYTES`].
    pub fn apply_str<'a>(
        &self,
        column: &str,
        row_index: usize,
        input: &'a str,
    ) -> Result<Cow<'a, str>> {
        let mut out = String::new();
        let changed = self
            .apply_str_into(input, &mut out, MAX_FIND_AND_REPLACE_OUTPUT_BYTES)
            .map_err(
                |OutputLimitExceeded| DeidError::FindAndReplaceOutputExceeded {
                    column: column.to_owned(),
                    row_index,
                    max_bytes: MAX_FIND_AND_REPLACE_OUTPUT_BYTES,
                },
            )?;
        if changed {
            Ok(Cow::Owned(out))
        } else {
            Ok(Cow::Borrowed(input))
        }
    }
}

fn push_str_bounded(
    out: &mut String,
    piece: &str,
    max_bytes: usize,
) -> std::result::Result<(), OutputLimitExceeded> {
    let next_len = out
        .len()
        .checked_add(piece.len())
        .ok_or(OutputLimitExceeded)?;
    if next_len > max_bytes {
        return Err(OutputLimitExceeded);
    }
    out.push_str(piece);
    Ok(())
}

fn check_string_offset_capacity<O: OffsetSizeTrait>(written: usize, add: usize) -> Result<usize> {
    let next = written.checked_add(add).ok_or_else(|| {
        DeidError::arrow(
            "find_and_replace",
            &ArrowError::OffsetOverflowError(usize::MAX),
        )
    })?;
    if !O::IS_LARGE {
        let max_i32 = usize::try_from(i32::MAX).unwrap_or(usize::MAX);
        if next > max_i32 {
            return Err(DeidError::arrow(
                "find_and_replace",
                &ArrowError::OffsetOverflowError(next),
            ));
        }
    }
    Ok(next)
}

fn reserve_budget_bytes(
    budget: Option<&ByteBudget>,
    held: &mut Option<BudgetPermit>,
    bytes: usize,
) -> Result<()> {
    let Some(b) = budget else {
        return Ok(());
    };
    if bytes == 0 {
        return Ok(());
    }
    let permit = b
        .try_acquire(bytes)?
        .ok_or_else(|| unbak_core::Error::BudgetExceeded {
            requested: bytes,
            capacity: b.capacity(),
        })?;
    if let Some(existing) = held.as_mut() {
        existing.merge(permit)?;
    } else {
        *held = Some(permit);
    }
    Ok(())
}

fn reserve_budget_bytes_amortized(
    budget: Option<&ByteBudget>,
    held: &mut Option<BudgetPermit>,
    extra: usize,
    reserved_data_bytes: &mut usize,
) -> Result<()> {
    let Some(b) = budget else {
        *reserved_data_bytes = reserved_data_bytes.saturating_add(extra);
        return Ok(());
    };
    if extra == 0 {
        return Ok(());
    }
    let target_growth = (*reserved_data_bytes)
        .clamp(
            FIND_AND_REPLACE_BUDGET_MIN_GROWTH_BYTES,
            FIND_AND_REPLACE_BUDGET_MAX_GROWTH_BYTES,
        )
        .max(extra);
    let acquired = if target_growth > extra && target_growth <= b.capacity() {
        b.try_acquire(target_growth)?
            .map(|permit| (permit, target_growth))
    } else {
        None
    };
    let (permit, granted) = if let Some(pair) = acquired {
        pair
    } else {
        let permit = b
            .try_acquire(extra)?
            .ok_or_else(|| unbak_core::Error::BudgetExceeded {
                requested: extra,
                capacity: b.capacity(),
            })?;
        (permit, extra)
    };
    if let Some(existing) = held.as_mut() {
        existing.merge(permit)?;
    } else {
        *held = Some(permit);
    }
    *reserved_data_bytes = reserved_data_bytes.saturating_add(granted);
    Ok(())
}

fn find_and_replace_utf8_array<O: OffsetSizeTrait>(
    column: &str,
    arr: &dyn Array,
    plan: &CompiledFindAndReplacePlan,
    budget: Option<&ByteBudget>,
) -> Result<ArrayRef> {
    let s = downcast::<GenericStringArray<O>>(arr, column, "find_and_replace")?;
    let n = s.len();
    let initial_data_cap = s.values().len();
    let offset_width = std::mem::size_of::<O>();
    let metadata_bytes = n
        .saturating_add(1)
        .saturating_mul(offset_width)
        .saturating_add(n.div_ceil(8));
    let mut held_permit: Option<BudgetPermit> = None;
    reserve_budget_bytes(
        budget,
        &mut held_permit,
        metadata_bytes.saturating_add(initial_data_cap),
    )?;
    let mut reserved_data_bytes = initial_data_cap;
    let mut written_data_bytes = 0_usize;
    let mut row_out = String::new();
    let mut builder = GenericStringBuilder::<O>::with_capacity(n, initial_data_cap);

    for i in 0..n {
        if s.is_null(i) {
            builder.append_null();
            continue;
        }
        let raw = s.value(i);
        let changed = plan
            .apply_str_into(raw, &mut row_out, MAX_FIND_AND_REPLACE_OUTPUT_BYTES)
            .map_err(
                |OutputLimitExceeded| DeidError::FindAndReplaceOutputExceeded {
                    column: column.to_owned(),
                    row_index: i,
                    max_bytes: MAX_FIND_AND_REPLACE_OUTPUT_BYTES,
                },
            )?;
        let out_val = if changed { row_out.as_str() } else { raw };
        let next_written = check_string_offset_capacity::<O>(written_data_bytes, out_val.len())?;
        if next_written > reserved_data_bytes {
            let extra = next_written - reserved_data_bytes;
            reserve_budget_bytes_amortized(
                budget,
                &mut held_permit,
                extra,
                &mut reserved_data_bytes,
            )?;
        }
        written_data_bytes = next_written;
        builder.append_value(out_val);
    }

    Ok(Arc::new(builder.finish()))
}

/// Apply a precompiled [`CompiledFindAndReplacePlan`] to a `Utf8` or `LargeUtf8` Arrow array.
///
/// `NULL` entries and unmatched strings are preserved unchanged. When `budget` is `Some`, output
/// buffer allocations (offsets, null bitmap, and string data) are charged against the
/// [`ByteBudget`] before appending.
///
/// # Errors
/// Returns [`DeidError::UnsupportedType`] if `arr` is not `DataType::Utf8` or
/// `DataType::LargeUtf8`, [`DeidError::FindAndReplaceOutputExceeded`] if any modified row exceeds
/// [`MAX_FIND_AND_REPLACE_OUTPUT_BYTES`], [`DeidError::Arrow`] if `DataType::Utf8` offsets would
/// overflow `i32::MAX`, or [`DeidError::Core`] if `budget` cannot accommodate the output buffers.
pub fn find_and_replace_array_compiled(
    column: &str,
    arr: &dyn Array,
    plan: &CompiledFindAndReplacePlan,
    budget: Option<&ByteBudget>,
) -> Result<ArrayRef> {
    match arr.data_type() {
        DataType::Utf8 => find_and_replace_utf8_array::<i32>(column, arr, plan, budget),
        DataType::LargeUtf8 => find_and_replace_utf8_array::<i64>(column, arr, plan, budget),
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
/// Returns [`DeidError::Policy`] for invalid `find`/`replace` parameters,
/// [`DeidError::UnsupportedType`] for non-UTF-8 arrays,
/// [`DeidError::FindAndReplaceOutputExceeded`] if any modified row exceeds
/// [`MAX_FIND_AND_REPLACE_OUTPUT_BYTES`], [`DeidError::Arrow`] on `DataType::Utf8` `i32` offset
/// overflow, or [`DeidError::Core`] if `budget` is exhausted.
pub fn find_and_replace_array(
    column: &str,
    arr: &dyn Array,
    find: &str,
    replace: &str,
    use_regex: bool,
    budget: Option<&ByteBudget>,
) -> Result<ArrayRef> {
    let plan = CompiledFindAndReplacePlan::compile(column, find, replace, use_regex)?;
    find_and_replace_array_compiled(column, arr, &plan, budget)
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use arrow_array::{Int32Array, LargeStringArray, StringArray};
    use unbak_policy::{
        ColumnRule, EntityType, MAX_FIND_AND_REPLACE_FIND_BYTES,
        MAX_FIND_AND_REPLACE_REPLACE_BYTES, ParseErrorFallback, PathMaskRule,
    };

    use super::*;
    use crate::semi_structured::{SemiStructuredFormat, mask_semi_structured_array};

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
            None,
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
        let out = find_and_replace_array("tag", &input, "prefix-", "", false, None)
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
        let out =
            find_and_replace_array("note", &input, r"order-(\d+)", "$1-REDACTED-$$", true, None)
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
        let out = find_and_replace_array("large_col", &input, "beta", "gamma", false, None)
            .expect("LargeUtf8 should succeed");
        let out = out
            .as_any()
            .downcast_ref::<LargeStringArray>()
            .expect("LargeStringArray output");
        assert_eq!(out.value(0), "alpha-gamma");
        assert!(out.is_null(1));

        let ints = Int32Array::from(vec![Some(1), Some(2)]);
        let err = find_and_replace_array("num_col", &ints, "1", "2", false, None)
            .expect_err("non-UTF-8 array must be rejected");
        assert!(matches!(err, DeidError::UnsupportedType { .. }));
    }

    #[test]
    fn empty_find_oversized_params_and_invalid_regex_are_rejected() {
        let input = StringArray::from(vec![Some("abc")]);
        assert!(find_and_replace_array("c", &input, "", "x", false, None).is_err());
        assert!(find_and_replace_array("c", &input, "[unclosed", "x", true, None).is_err());

        let long_find = "a".repeat(MAX_FIND_AND_REPLACE_FIND_BYTES + 1);
        assert!(find_and_replace_array("c", &input, &long_find, "x", false, None).is_err());

        let long_replace = "b".repeat(MAX_FIND_AND_REPLACE_REPLACE_BYTES + 1);
        assert!(find_and_replace_array("c", &input, "a", &long_replace, false, None).is_err());
    }

    #[test]
    fn per_row_expansion_cap_rejects_literal_and_zero_width_regex_amplification() {
        let expanded_input = StringArray::from(vec![Some("a".repeat(200))]);
        let big_replace = "x".repeat(512);

        // Literal expansion: 200 * 512 = 102_400 > MAX_FIND_AND_REPLACE_OUTPUT_BYTES (65_536)
        let err = find_and_replace_array("col", &expanded_input, "a", &big_replace, false, None)
            .expect_err("literal amplification must fail closed");
        assert!(matches!(
            err,
            DeidError::FindAndReplaceOutputExceeded {
                ref column,
                row_index: 0,
                max_bytes: MAX_FIND_AND_REPLACE_OUTPUT_BYTES,
            } if column == "col"
        ));

        // Zero-width regex expansion: `b*` matches at every character boundary (201 matches)
        let err = find_and_replace_array("col", &expanded_input, "b*", &big_replace, true, None)
            .expect_err("zero-width regex amplification must fail closed");
        assert!(matches!(
            err,
            DeidError::FindAndReplaceOutputExceeded {
                ref column,
                row_index: 0,
                max_bytes: MAX_FIND_AND_REPLACE_OUTPUT_BYTES,
            } if column == "col"
        ));

        // Unmatched large row (> MAX_FIND_AND_REPLACE_OUTPUT_BYTES) passes through unchanged.
        let large_unmatched = "z".repeat(MAX_FIND_AND_REPLACE_OUTPUT_BYTES + 128);
        let input = StringArray::from(vec![Some(large_unmatched.as_str())]);
        let out = find_and_replace_array("col", &input, "prod", "stage", false, None)
            .expect("unmatched large row should pass through unchanged");
        let out = out
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("StringArray output");
        assert_eq!(out.value(0).len(), MAX_FIND_AND_REPLACE_OUTPUT_BYTES + 128);
    }

    #[test]
    fn utf8_i32_offset_overflow_is_guarded_while_large_utf8_succeeds() {
        let max_i32 = usize::try_from(i32::MAX).expect("i32::MAX fits in usize");
        assert_eq!(
            check_string_offset_capacity::<i32>(max_i32 - 4, 4).expect("exact i32::MAX fits"),
            max_i32
        );
        let err = check_string_offset_capacity::<i32>(max_i32 - 4, 5)
            .expect_err("exceeding i32::MAX must return scrubbed offset_overflow error");
        assert!(matches!(
            err,
            DeidError::Arrow {
                context: "find_and_replace",
                kind: "offset_overflow",
            }
        ));
        assert_eq!(
            check_string_offset_capacity::<i64>(max_i32, 1024)
                .expect("LargeUtf8 allows > i32::MAX"),
            max_i32 + 1024
        );
    }

    #[test]
    fn byte_budget_tracks_usage_and_rejects_under_tight_limit() {
        let rows: Vec<Option<String>> = (0..64).map(|_| Some("a".repeat(32))).collect();
        let input = StringArray::from(rows);
        let replace = "x".repeat(64);

        let generous = ByteBudget::new(2 * 1024 * 1024).expect("budget");
        let out = find_and_replace_array("col", &input, "a", &replace, false, Some(&generous))
            .expect("generous budget should succeed");
        assert_eq!(out.len(), 64);
        let stats = generous.stats();
        assert!(stats.peak_in_use > 0, "expected ByteBudget reservation");
        assert_eq!(stats.in_use, 0, "permits must be released after completion");

        // Tight budget that fits metadata + initial input bytes (~2.3 KiB) but not the 128 KiB
        // expanded output must fail closed with BudgetExceeded.
        let tight = ByteBudget::new(4 * 1024).expect("tight budget");
        let err = find_and_replace_array("col", &input, "a", &replace, false, Some(&tight))
            .expect_err("tight budget must reject expanded output");
        assert!(matches!(
            err,
            DeidError::Core(unbak_core::Error::BudgetExceeded { .. })
        ));
        assert_eq!(
            tight.stats().in_use,
            0,
            "permits must be released after failure"
        );
    }

    #[test]
    fn semi_structured_leaf_find_and_replace_enforces_output_cap() {
        let payload = format!(r#"{{"note":"{}"}}"#, "a".repeat(200));
        let input = StringArray::from(vec![Some(payload.as_str())]);
        let path_rules = vec![PathMaskRule {
            path: "$.note".to_owned(),
            rule: Box::new(ColumnRule::FindAndReplace {
                find: "a".to_owned(),
                replace: "x".repeat(512),
                use_regex: false,
            }),
        }];
        let keys = BTreeMap::new();
        let err = mask_semi_structured_array(
            "payload",
            &input,
            SemiStructuredFormat::Json,
            &path_rules,
            ParseErrorFallback::FailRun,
            &EntityType::Patient,
            None,
            &keys,
            0,
            None,
        )
        .expect_err("semi-structured find_and_replace leaf must enforce output cap");
        assert!(matches!(
            err,
            DeidError::FindAndReplaceOutputExceeded {
                ref column,
                row_index: 0,
                max_bytes: MAX_FIND_AND_REPLACE_OUTPUT_BYTES,
            } if column == "payload"
        ));
    }
}
