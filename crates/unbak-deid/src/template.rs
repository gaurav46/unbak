//! Arrow-native Liquid-subset text template evaluator.
//!
//! Evaluates a precompiled [`CompiledTemplate`] against already-transformed sibling column
//! [`ArrayRef`]s in topological DAG order, with zero runtime template parsing overhead per row.

use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::sync::Arc;

use arrow_array::builder::{LargeStringBuilder, StringBuilder};
use arrow_array::{Array, ArrayRef, LargeStringArray, StringArray};
use arrow_cast::display::{ArrayFormatter, FormatOptions};
use arrow_schema::DataType;
use unbak_core::{BudgetPermit, ByteBudget};
use unbak_policy::{CompiledTemplate, NullReferenceBehavior, TemplateFilter, TemplateSegment};

use crate::error::{DeidError, Result};

/// Maximum permitted byte length for any intermediate filter value or final rendered cell.
///
/// Prevents `DoS` amplification via chained `replace`, `url_encode`, `prepend`/`append`, or
/// Unicode case-folding filters.
pub const MAX_RENDERED_TEMPLATE_BYTES: usize = 65_536;

/// Maximum permitted number of elements produced by the `split` filter on a single row.
///
/// Prevents per-character `Vec<String>` allocation amplification (for example `split: ''` on
/// large inputs).
pub const MAX_SPLIT_PARTS: usize = 4_096;

/// Internal marker returned when a row exceeds [`MAX_RENDERED_TEMPLATE_BYTES`] or
/// [`MAX_SPLIT_PARTS`].
#[derive(Debug, Clone, Copy)]
struct OutputLimitExceeded;

/// Intermediate value flowing through a placeholder's filter chain.
enum FilterValue {
    Str(String),
    List(Vec<String>),
}

impl FilterValue {
    fn into_string_bounded(
        self,
        max_bytes: usize,
    ) -> std::result::Result<String, OutputLimitExceeded> {
        match self {
            Self::Str(s) => {
                if s.len() > max_bytes {
                    return Err(OutputLimitExceeded);
                }
                Ok(s)
            }
            Self::List(parts) => {
                let mut total = 0_usize;
                for part in &parts {
                    total = total.checked_add(part.len()).ok_or(OutputLimitExceeded)?;
                    if total > max_bytes {
                        return Err(OutputLimitExceeded);
                    }
                }
                let mut out = String::with_capacity(total);
                for part in parts {
                    out.push_str(&part);
                }
                Ok(out)
            }
        }
    }
}

/// Apply one compiled [`TemplateFilter`] to `value`, enforcing `max_bytes` on every allocation
/// and [`MAX_SPLIT_PARTS`] on `split`.
#[expect(clippy::too_many_lines)]
fn apply_filter(
    value: FilterValue,
    filter: &TemplateFilter,
    max_bytes: usize,
) -> std::result::Result<FilterValue, OutputLimitExceeded> {
    match filter {
        TemplateFilter::Downcase => {
            let s = value.into_string_bounded(max_bytes)?;
            Ok(FilterValue::Str(apply_downcase_bounded(&s, max_bytes)?))
        }
        TemplateFilter::Upcase => {
            let s = value.into_string_bounded(max_bytes)?;
            Ok(FilterValue::Str(apply_upcase_bounded(&s, max_bytes)?))
        }
        TemplateFilter::Capitalize => {
            let s = value.into_string_bounded(max_bytes)?;
            Ok(FilterValue::Str(apply_capitalize_bounded(&s, max_bytes)?))
        }
        TemplateFilter::Slice { start, length } => {
            let s = value.into_string_bounded(max_bytes)?;
            Ok(FilterValue::Str(apply_slice(&s, *start, *length)))
        }
        TemplateFilter::Replace {
            target,
            replacement,
        } => {
            let s = value.into_string_bounded(max_bytes)?;
            if target.is_empty() {
                Ok(FilterValue::Str(s))
            } else {
                Ok(FilterValue::Str(apply_replace_bounded(
                    &s,
                    target.as_str(),
                    replacement.as_str(),
                    max_bytes,
                )?))
            }
        }
        TemplateFilter::ReplaceFirst {
            target,
            replacement,
        } => {
            let s = value.into_string_bounded(max_bytes)?;
            if target.is_empty() {
                Ok(FilterValue::Str(s))
            } else {
                Ok(FilterValue::Str(apply_replace_first_bounded(
                    &s,
                    target.as_str(),
                    replacement.as_str(),
                    max_bytes,
                )?))
            }
        }
        TemplateFilter::Remove { target } => {
            let s = value.into_string_bounded(max_bytes)?;
            if target.is_empty() {
                Ok(FilterValue::Str(s))
            } else {
                Ok(FilterValue::Str(s.replace(target.as_str(), "")))
            }
        }
        TemplateFilter::RemoveFirst { target } => {
            let s = value.into_string_bounded(max_bytes)?;
            if target.is_empty() {
                Ok(FilterValue::Str(s))
            } else {
                Ok(FilterValue::Str(s.replacen(target.as_str(), "", 1)))
            }
        }
        TemplateFilter::Strip => {
            let s = value.into_string_bounded(max_bytes)?;
            Ok(FilterValue::Str(s.trim().to_owned()))
        }
        TemplateFilter::Lstrip => {
            let s = value.into_string_bounded(max_bytes)?;
            Ok(FilterValue::Str(s.trim_start().to_owned()))
        }
        TemplateFilter::Rstrip => {
            let s = value.into_string_bounded(max_bytes)?;
            Ok(FilterValue::Str(s.trim_end().to_owned()))
        }
        TemplateFilter::Prepend { prefix } => {
            let s = value.into_string_bounded(max_bytes)?;
            let new_len = prefix
                .len()
                .checked_add(s.len())
                .ok_or(OutputLimitExceeded)?;
            if new_len > max_bytes {
                return Err(OutputLimitExceeded);
            }
            let mut out = String::with_capacity(new_len);
            out.push_str(prefix);
            out.push_str(&s);
            Ok(FilterValue::Str(out))
        }
        TemplateFilter::Append { suffix } => {
            let mut s = value.into_string_bounded(max_bytes)?;
            let new_len = s
                .len()
                .checked_add(suffix.len())
                .ok_or(OutputLimitExceeded)?;
            if new_len > max_bytes {
                return Err(OutputLimitExceeded);
            }
            s.push_str(suffix);
            Ok(FilterValue::Str(s))
        }
        TemplateFilter::Truncate { length, ellipsis } => {
            let s = value.into_string_bounded(max_bytes)?;
            let out = apply_truncate(&s, *length, ellipsis);
            if out.len() > max_bytes {
                return Err(OutputLimitExceeded);
            }
            Ok(FilterValue::Str(out))
        }
        TemplateFilter::TruncateWords { words, ellipsis } => {
            let s = value.into_string_bounded(max_bytes)?;
            let out = apply_truncate_words(&s, *words, ellipsis);
            if out.len() > max_bytes {
                return Err(OutputLimitExceeded);
            }
            Ok(FilterValue::Str(out))
        }
        TemplateFilter::Split { delimiter, index } => {
            let s = value.into_string_bounded(max_bytes)?;
            apply_split_bounded(&s, delimiter, *index)
        }
        TemplateFilter::Size => match value {
            FilterValue::Str(s) => Ok(FilterValue::Str(s.chars().count().to_string())),
            FilterValue::List(parts) => Ok(FilterValue::Str(parts.len().to_string())),
        },
        TemplateFilter::Default { fallback } => {
            let s = value.into_string_bounded(max_bytes)?;
            if s.is_empty() {
                if fallback.len() > max_bytes {
                    return Err(OutputLimitExceeded);
                }
                Ok(FilterValue::Str(fallback.clone()))
            } else {
                Ok(FilterValue::Str(s))
            }
        }
        TemplateFilter::UrlEncode => {
            let s = value.into_string_bounded(max_bytes)?;
            Ok(FilterValue::Str(url_encode_liquid_bounded(&s, max_bytes)?))
        }
    }
}

fn push_char_bounded(
    out: &mut String,
    ch: char,
    max_bytes: usize,
) -> std::result::Result<(), OutputLimitExceeded> {
    let next = out
        .len()
        .checked_add(ch.len_utf8())
        .ok_or(OutputLimitExceeded)?;
    if next > max_bytes {
        return Err(OutputLimitExceeded);
    }
    out.push(ch);
    Ok(())
}

fn push_str_bounded(
    out: &mut String,
    piece: &str,
    max_bytes: usize,
) -> std::result::Result<(), OutputLimitExceeded> {
    let next = out
        .len()
        .checked_add(piece.len())
        .ok_or(OutputLimitExceeded)?;
    if next > max_bytes {
        return Err(OutputLimitExceeded);
    }
    out.push_str(piece);
    Ok(())
}

fn apply_downcase_bounded(
    s: &str,
    max_bytes: usize,
) -> std::result::Result<String, OutputLimitExceeded> {
    let mut out = String::with_capacity(s.len().min(max_bytes));
    for c in s.chars() {
        for lc in c.to_lowercase() {
            push_char_bounded(&mut out, lc, max_bytes)?;
        }
    }
    Ok(out)
}

fn apply_upcase_bounded(
    s: &str,
    max_bytes: usize,
) -> std::result::Result<String, OutputLimitExceeded> {
    let mut out = String::with_capacity(s.len().min(max_bytes));
    for c in s.chars() {
        for uc in c.to_uppercase() {
            push_char_bounded(&mut out, uc, max_bytes)?;
        }
    }
    Ok(out)
}

fn apply_capitalize_bounded(
    s: &str,
    max_bytes: usize,
) -> std::result::Result<String, OutputLimitExceeded> {
    let mut chars = s.chars();
    let Some(first) = chars.next() else {
        return Ok(String::new());
    };
    let mut out = String::with_capacity(s.len().min(max_bytes));
    for c in first.to_uppercase() {
        push_char_bounded(&mut out, c, max_bytes)?;
    }
    for c in chars {
        for lc in c.to_lowercase() {
            push_char_bounded(&mut out, lc, max_bytes)?;
        }
    }
    Ok(out)
}

fn apply_replace_bounded(
    s: &str,
    target: &str,
    replacement: &str,
    max_bytes: usize,
) -> std::result::Result<String, OutputLimitExceeded> {
    let mut out = String::with_capacity(s.len().min(max_bytes));
    let mut last_end = 0_usize;
    for (start, matched) in s.match_indices(target) {
        push_str_bounded(&mut out, &s[last_end..start], max_bytes)?;
        push_str_bounded(&mut out, replacement, max_bytes)?;
        last_end = start + matched.len();
    }
    push_str_bounded(&mut out, &s[last_end..], max_bytes)?;
    Ok(out)
}

fn apply_replace_first_bounded(
    s: &str,
    target: &str,
    replacement: &str,
    max_bytes: usize,
) -> std::result::Result<String, OutputLimitExceeded> {
    let Some(start) = s.find(target) else {
        return Ok(s.to_owned());
    };
    let end = start + target.len();
    let new_len = s
        .len()
        .checked_sub(target.len())
        .and_then(|n| n.checked_add(replacement.len()))
        .ok_or(OutputLimitExceeded)?;
    if new_len > max_bytes {
        return Err(OutputLimitExceeded);
    }
    let mut out = String::with_capacity(new_len);
    out.push_str(&s[..start]);
    out.push_str(replacement);
    out.push_str(&s[end..]);
    Ok(out)
}

fn apply_split_bounded(
    s: &str,
    delimiter: &str,
    index: Option<isize>,
) -> std::result::Result<FilterValue, OutputLimitExceeded> {
    let mut parts: Vec<String> = Vec::new();
    if delimiter.is_empty() {
        for c in s.chars() {
            if parts.len() >= MAX_SPLIT_PARTS {
                return Err(OutputLimitExceeded);
            }
            parts.push(c.to_string());
        }
    } else {
        for part in s.split(delimiter) {
            if parts.len() >= MAX_SPLIT_PARTS {
                return Err(OutputLimitExceeded);
            }
            parts.push(part.to_owned());
        }
    }
    if let Some(idx) = index {
        let len_i = isize::try_from(parts.len()).unwrap_or(isize::MAX);
        let resolved = if idx < 0 {
            len_i.checked_add(idx)
        } else {
            Some(idx)
        };
        if let Some(r) = resolved
            && r >= 0
            && let Ok(u) = usize::try_from(r)
            && let Some(part) = parts.get(u)
        {
            Ok(FilterValue::Str(part.clone()))
        } else {
            Ok(FilterValue::Str(String::new()))
        }
    } else {
        Ok(FilterValue::List(parts))
    }
}

fn apply_slice(s: &str, start: isize, length: Option<isize>) -> String {
    let chars: Vec<char> = s.chars().collect();
    let len = chars.len();
    let len_i = isize::try_from(len).unwrap_or(isize::MAX);
    let raw_len = length.unwrap_or(1);
    if raw_len <= 0 || len == 0 {
        return String::new();
    }
    let Some(resolved_start) = (if start < 0 {
        len_i.checked_add(start)
    } else {
        Some(start)
    }) else {
        return String::new();
    };
    if resolved_start >= len_i {
        return String::new();
    }
    let (clamped_start, effective_len) = if resolved_start < 0 {
        let Some(adjusted) = raw_len.checked_add(resolved_start) else {
            return String::new();
        };
        if adjusted <= 0 {
            return String::new();
        }
        (0_usize, usize::try_from(adjusted).unwrap_or(0))
    } else {
        (
            usize::try_from(resolved_start).unwrap_or(0),
            usize::try_from(raw_len).unwrap_or(0),
        )
    };
    let end = clamped_start.saturating_add(effective_len).min(len);
    chars[clamped_start..end].iter().collect()
}

fn apply_truncate(s: &str, length: usize, ellipsis: &str) -> String {
    let char_count = s.chars().count();
    if char_count <= length {
        return s.to_owned();
    }
    let ellipsis_chars = ellipsis.chars().count();
    if length <= ellipsis_chars {
        return ellipsis.chars().take(length).collect();
    }
    let keep = length - ellipsis_chars;
    let mut out: String = s.chars().take(keep).collect();
    out.push_str(ellipsis);
    out
}

fn apply_truncate_words(s: &str, words: usize, ellipsis: &str) -> String {
    let split_words: Vec<&str> = s.split_whitespace().collect();
    if split_words.len() <= words {
        return s.to_owned();
    }
    if words == 0 {
        return ellipsis.to_owned();
    }
    let mut out = split_words[..words].join(" ");
    out.push_str(ellipsis);
    out
}

fn url_encode_liquid_bounded(
    s: &str,
    max_bytes: usize,
) -> std::result::Result<String, OutputLimitExceeded> {
    let mut out = String::with_capacity(s.len().min(max_bytes));
    for byte in s.as_bytes() {
        match *byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                if out.len() >= max_bytes {
                    return Err(OutputLimitExceeded);
                }
                out.push(*byte as char);
            }
            b' ' => {
                if out.len() >= max_bytes {
                    return Err(OutputLimitExceeded);
                }
                out.push('+');
            }
            other => {
                if out.len().checked_add(3).is_none_or(|n| n > max_bytes) {
                    return Err(OutputLimitExceeded);
                }
                let _ = write!(out, "%{other:02X}");
            }
        }
    }
    Ok(out)
}

/// Evaluate a precompiled [`CompiledTemplate`] for a single row given a lookup closure for
/// transformed sibling column values.
///
/// Returns `Ok(None)` when `on_null_reference == NullReferenceBehavior::PropagateNull` and any
/// referenced sibling column is `None` on this row.
///
/// # Errors
/// Returns [`DeidError::TemplateOutputExceeded`] if any intermediate filter result or the
/// rendered row exceeds [`MAX_RENDERED_TEMPLATE_BYTES`], or if `split` exceeds
/// [`MAX_SPLIT_PARTS`].
pub fn evaluate_template_row<'a, F>(
    column: &str,
    row_index: usize,
    compiled: &CompiledTemplate,
    on_null_reference: NullReferenceBehavior,
    mut lookup_sibling: F,
) -> Result<Option<String>>
where
    F: FnMut(&str) -> Option<&'a str>,
{
    let map_limit = |_: OutputLimitExceeded| DeidError::TemplateOutputExceeded {
        column: column.to_owned(),
        row_index,
        max_bytes: MAX_RENDERED_TEMPLATE_BYTES,
    };
    let mut out = String::new();
    for segment in &compiled.segments {
        match segment {
            TemplateSegment::Literal(lit) => {
                push_str_bounded(&mut out, lit, MAX_RENDERED_TEMPLATE_BYTES).map_err(map_limit)?;
            }
            TemplateSegment::Placeholder(ph) => {
                let raw_val = match lookup_sibling(&ph.column) {
                    Some(v) => v,
                    None => match on_null_reference {
                        NullReferenceBehavior::Empty => "",
                        NullReferenceBehavior::PropagateNull => return Ok(None),
                    },
                };
                if raw_val.len() > MAX_RENDERED_TEMPLATE_BYTES {
                    return Err(map_limit(OutputLimitExceeded));
                }
                if ph.filters.is_empty() {
                    push_str_bounded(&mut out, raw_val, MAX_RENDERED_TEMPLATE_BYTES)
                        .map_err(map_limit)?;
                } else {
                    let mut current = FilterValue::Str(raw_val.to_owned());
                    for filter in &ph.filters {
                        current = apply_filter(current, filter, MAX_RENDERED_TEMPLATE_BYTES)
                            .map_err(map_limit)?;
                    }
                    let rendered = current
                        .into_string_bounded(MAX_RENDERED_TEMPLATE_BYTES)
                        .map_err(map_limit)?;
                    push_str_bounded(&mut out, &rendered, MAX_RENDERED_TEMPLATE_BYTES)
                        .map_err(map_limit)?;
                }
            }
        }
    }
    Ok(Some(out))
}

/// Borrowed or formatted view of one transformed sibling Arrow array for template evaluation.
enum SiblingColumnView<'a> {
    Utf8(&'a StringArray),
    LargeUtf8(&'a LargeStringArray),
    Formatted {
        array: &'a dyn Array,
        formatter: ArrayFormatter<'a>,
    },
}

impl<'a> SiblingColumnView<'a> {
    fn new(array: &'a dyn Array) -> Result<Self> {
        match array.data_type() {
            DataType::Utf8 => {
                let arr = array
                    .as_any()
                    .downcast_ref::<StringArray>()
                    .ok_or(DeidError::Arrow {
                        context: "template_sibling_utf8",
                        kind: "downcast_failed",
                    })?;
                Ok(Self::Utf8(arr))
            }
            DataType::LargeUtf8 => {
                let arr =
                    array
                        .as_any()
                        .downcast_ref::<LargeStringArray>()
                        .ok_or(DeidError::Arrow {
                            context: "template_sibling_large_utf8",
                            kind: "downcast_failed",
                        })?;
                Ok(Self::LargeUtf8(arr))
            }
            _ => {
                let options = FormatOptions::default();
                let formatter = ArrayFormatter::try_new(array, &options)
                    .map_err(|err| DeidError::arrow("template_sibling_formatter", &err))?;
                Ok(Self::Formatted { array, formatter })
            }
        }
    }

    fn value_at<'b>(&'a self, row_idx: usize, scratch: &'b mut String) -> Option<&'b str>
    where
        'a: 'b,
    {
        match self {
            Self::Utf8(arr) => {
                if arr.is_null(row_idx) {
                    None
                } else {
                    Some(arr.value(row_idx))
                }
            }
            Self::LargeUtf8(arr) => {
                if arr.is_null(row_idx) {
                    None
                } else {
                    Some(arr.value(row_idx))
                }
            }
            Self::Formatted { array, formatter } => {
                if array.is_null(row_idx) {
                    None
                } else {
                    scratch.clear();
                    let _ = write!(scratch, "{}", formatter.value(row_idx));
                    Some(scratch.as_str())
                }
            }
        }
    }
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

/// Evaluate a precompiled [`CompiledTemplate`] into a `Utf8` or `LargeUtf8` Arrow [`ArrayRef`]
/// matching `target_arr`'s Arrow [`DataType`].
///
/// `sibling_arrays` maps each referenced sibling column name to its already-transformed full-batch
/// [`ArrayRef`]. When `row_indices` is `Some(rows)` (during conditional row-override execution),
/// `target_arr` contains `rows.len()` rows while `sibling_arrays` are indexed at `rows[i]`.
/// When `budget` is `Some`, output buffer allocations (offsets, null bitmap, and string data) are
/// charged against the [`ByteBudget`] before appending.
///
/// # Errors
/// Returns [`DeidError::UnsupportedType`] if `target_arr` is not `Utf8` or `LargeUtf8`,
/// [`DeidError::MissingColumn`] if any referenced sibling array is absent,
/// [`DeidError::TemplateOutputExceeded`] if any row exceeds [`MAX_RENDERED_TEMPLATE_BYTES`] or
/// [`MAX_SPLIT_PARTS`], [`DeidError::Core`] if `budget` cannot accommodate the output buffers, or
/// [`DeidError::Arrow`] if Arrow formatting fails.
#[expect(clippy::too_many_arguments)]
pub fn evaluate_template_array(
    column: &str,
    compiled: &CompiledTemplate,
    target_arr: &dyn Array,
    sibling_arrays: &BTreeMap<&str, &ArrayRef>,
    preserve_nulls: bool,
    on_null_reference: NullReferenceBehavior,
    row_indices: Option<&[usize]>,
    budget: Option<&ByteBudget>,
) -> Result<ArrayRef> {
    let is_large = match target_arr.data_type() {
        DataType::Utf8 => false,
        DataType::LargeUtf8 => true,
        other => {
            return Err(DeidError::UnsupportedType {
                column: column.to_owned(),
                operation: "template",
                data_type: format!("{other:?}"),
            });
        }
    };

    let mut views: BTreeMap<&str, SiblingColumnView<'_>> = BTreeMap::new();
    for ref_col in compiled.referenced_columns_ordered() {
        let sibling =
            sibling_arrays
                .get(ref_col.as_str())
                .ok_or_else(|| DeidError::MissingColumn {
                    column: ref_col.clone(),
                })?;
        views.insert(ref_col.as_str(), SiblingColumnView::new(sibling.as_ref())?);
    }

    let n = target_arr.len();
    let initial_data_cap = n.saturating_mul(24);
    let offset_width = if is_large { 8_usize } else { 4_usize };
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
    let mut scratch = String::new();

    if is_large {
        let mut builder = LargeStringBuilder::with_capacity(n, initial_data_cap);
        for i in 0..n {
            if preserve_nulls && target_arr.is_null(i) {
                builder.append_null();
                continue;
            }
            let batch_row = row_indices.map_or(i, |rows| rows[i]);
            let rendered = evaluate_row_with_views(
                column,
                compiled,
                on_null_reference,
                &views,
                batch_row,
                &mut scratch,
            )?;
            match rendered {
                Some(val) => {
                    written_data_bytes = written_data_bytes.saturating_add(val.len());
                    if written_data_bytes > reserved_data_bytes {
                        let extra = written_data_bytes - reserved_data_bytes;
                        reserve_budget_bytes(budget, &mut held_permit, extra)?;
                        reserved_data_bytes = written_data_bytes;
                    }
                    builder.append_value(val);
                }
                None => builder.append_null(),
            }
        }
        Ok(Arc::new(builder.finish()))
    } else {
        let mut builder = StringBuilder::with_capacity(n, initial_data_cap);
        for i in 0..n {
            if preserve_nulls && target_arr.is_null(i) {
                builder.append_null();
                continue;
            }
            let batch_row = row_indices.map_or(i, |rows| rows[i]);
            let rendered = evaluate_row_with_views(
                column,
                compiled,
                on_null_reference,
                &views,
                batch_row,
                &mut scratch,
            )?;
            match rendered {
                Some(val) => {
                    written_data_bytes = written_data_bytes.saturating_add(val.len());
                    if written_data_bytes > reserved_data_bytes {
                        let extra = written_data_bytes - reserved_data_bytes;
                        reserve_budget_bytes(budget, &mut held_permit, extra)?;
                        reserved_data_bytes = written_data_bytes;
                    }
                    builder.append_value(val);
                }
                None => builder.append_null(),
            }
        }
        Ok(Arc::new(builder.finish()))
    }
}

fn evaluate_row_with_views(
    column: &str,
    compiled: &CompiledTemplate,
    on_null_reference: NullReferenceBehavior,
    views: &BTreeMap<&str, SiblingColumnView<'_>>,
    batch_row: usize,
    scratch: &mut String,
) -> Result<Option<String>> {
    let map_limit = |_: OutputLimitExceeded| DeidError::TemplateOutputExceeded {
        column: column.to_owned(),
        row_index: batch_row,
        max_bytes: MAX_RENDERED_TEMPLATE_BYTES,
    };
    let mut out = String::new();
    for segment in &compiled.segments {
        match segment {
            TemplateSegment::Literal(lit) => {
                push_str_bounded(&mut out, lit, MAX_RENDERED_TEMPLATE_BYTES).map_err(map_limit)?;
            }
            TemplateSegment::Placeholder(ph) => {
                let Some(view) = views.get(ph.column.as_str()) else {
                    return Err(DeidError::MissingColumn {
                        column: ph.column.clone(),
                    });
                };
                let raw_opt = view.value_at(batch_row, scratch);
                let raw_val = match raw_opt {
                    Some(v) => v,
                    None => match on_null_reference {
                        NullReferenceBehavior::Empty => "",
                        NullReferenceBehavior::PropagateNull => return Ok(None),
                    },
                };
                if raw_val.len() > MAX_RENDERED_TEMPLATE_BYTES {
                    return Err(map_limit(OutputLimitExceeded));
                }
                if ph.filters.is_empty() {
                    push_str_bounded(&mut out, raw_val, MAX_RENDERED_TEMPLATE_BYTES)
                        .map_err(map_limit)?;
                } else {
                    let mut current = FilterValue::Str(raw_val.to_owned());
                    for filter in &ph.filters {
                        current = apply_filter(current, filter, MAX_RENDERED_TEMPLATE_BYTES)
                            .map_err(map_limit)?;
                    }
                    let rendered = current
                        .into_string_bounded(MAX_RENDERED_TEMPLATE_BYTES)
                        .map_err(map_limit)?;
                    push_str_bounded(&mut out, &rendered, MAX_RENDERED_TEMPLATE_BYTES)
                        .map_err(map_limit)?;
                }
            }
        }
    }
    Ok(Some(out))
}

#[cfg(test)]
mod tests {
    use arrow_array::Int64Array;

    use super::*;

    fn eval_single(
        expr: &str,
        col_val: Option<&str>,
        behavior: NullReferenceBehavior,
    ) -> Option<String> {
        let compiled = CompiledTemplate::parse(expr).expect("valid template");
        evaluate_template_row("v", 0, &compiled, behavior, |_| col_val).expect("eval ok")
    }

    #[test]
    #[expect(clippy::too_many_lines)]
    fn evaluates_all_19_liquid_filters() {
        assert_eq!(
            eval_single(
                "{{ v | downcase }}",
                Some("HeLLo"),
                NullReferenceBehavior::Empty
            ),
            Some("hello".to_owned())
        );
        assert_eq!(
            eval_single(
                "{{ v | upcase }}",
                Some("HeLLo"),
                NullReferenceBehavior::Empty
            ),
            Some("HELLO".to_owned())
        );
        assert_eq!(
            eval_single(
                "{{ v | capitalize }}",
                Some("hELLO WORLD"),
                NullReferenceBehavior::Empty
            ),
            Some("Hello world".to_owned())
        );
        assert_eq!(
            eval_single(
                "{{ v | slice: 0, 3 }}",
                Some("Elena"),
                NullReferenceBehavior::Empty
            ),
            Some("Ele".to_owned())
        );
        assert_eq!(
            eval_single(
                "{{ v | slice: -3, 2 }}",
                Some("Elena"),
                NullReferenceBehavior::Empty
            ),
            Some("en".to_owned())
        );
        assert_eq!(
            eval_single(
                "{{ v | slice: 1 }}",
                Some("Elena"),
                NullReferenceBehavior::Empty
            ),
            Some("l".to_owned())
        );
        assert_eq!(
            eval_single(
                "{{ v | replace: 'a', 'o' }}",
                Some("banana"),
                NullReferenceBehavior::Empty
            ),
            Some("bonono".to_owned())
        );
        assert_eq!(
            eval_single(
                "{{ v | replace_first: 'a', 'o' }}",
                Some("banana"),
                NullReferenceBehavior::Empty
            ),
            Some("bonana".to_owned())
        );
        assert_eq!(
            eval_single(
                "{{ v | remove: 'a' }}",
                Some("banana"),
                NullReferenceBehavior::Empty
            ),
            Some("bnn".to_owned())
        );
        assert_eq!(
            eval_single(
                "{{ v | remove_first: 'a' }}",
                Some("banana"),
                NullReferenceBehavior::Empty
            ),
            Some("bnana".to_owned())
        );
        assert_eq!(
            eval_single(
                "{{ v | strip }}",
                Some("  hi  "),
                NullReferenceBehavior::Empty
            ),
            Some("hi".to_owned())
        );
        assert_eq!(
            eval_single(
                "{{ v | lstrip }}",
                Some("  hi  "),
                NullReferenceBehavior::Empty
            ),
            Some("hi  ".to_owned())
        );
        assert_eq!(
            eval_single(
                "{{ v | rstrip }}",
                Some("  hi  "),
                NullReferenceBehavior::Empty
            ),
            Some("  hi".to_owned())
        );
        assert_eq!(
            eval_single(
                "{{ v | prepend: 'dr.' }}",
                Some("smith"),
                NullReferenceBehavior::Empty
            ),
            Some("dr.smith".to_owned())
        );
        assert_eq!(
            eval_single(
                "{{ v | append: '.md' }}",
                Some("readme"),
                NullReferenceBehavior::Empty
            ),
            Some("readme.md".to_owned())
        );
        assert_eq!(
            eval_single(
                "{{ v | truncate: 8 }}",
                Some("hello world"),
                NullReferenceBehavior::Empty
            ),
            Some("hello...".to_owned())
        );
        assert_eq!(
            eval_single(
                "{{ v | truncate: 8, '!' }}",
                Some("hello world"),
                NullReferenceBehavior::Empty
            ),
            Some("hello w!".to_owned())
        );
        assert_eq!(
            eval_single(
                "{{ v | truncatewords: 2 }}",
                Some("one two three four"),
                NullReferenceBehavior::Empty
            ),
            Some("one two...".to_owned())
        );
        assert_eq!(
            eval_single(
                "{{ v | split: ',' | size }}",
                Some("a,b,c"),
                NullReferenceBehavior::Empty
            ),
            Some("3".to_owned())
        );
        assert_eq!(
            eval_single(
                "{{ v | split: ',', 1 }}",
                Some("a,b,c"),
                NullReferenceBehavior::Empty
            ),
            Some("b".to_owned())
        );
        assert_eq!(
            eval_single(
                "{{ v | size }}",
                Some("héllo"),
                NullReferenceBehavior::Empty
            ),
            Some("5".to_owned())
        );
        assert_eq!(
            eval_single(
                "{{ v | default: 'unknown' }}",
                Some(""),
                NullReferenceBehavior::Empty
            ),
            Some("unknown".to_owned())
        );
        assert_eq!(
            eval_single(
                "{{ v | default: 'unknown' }}",
                None,
                NullReferenceBehavior::Empty
            ),
            Some("unknown".to_owned())
        );
        assert_eq!(
            eval_single(
                "{{ v | url_encode }}",
                Some("a b+c/d"),
                NullReferenceBehavior::Empty
            ),
            Some("a+b%2Bc%2Fd".to_owned())
        );
    }

    #[test]
    fn evaluates_arrow_array_with_null_handling_and_non_string_siblings() {
        let compiled =
            CompiledTemplate::parse("{{ first_name | downcase }}.{{ id }}@staging.example")
                .expect("valid template");
        let first_arr: ArrayRef =
            Arc::new(StringArray::from(vec![Some("Elena"), None, Some("Marcus")]));
        let id_arr: ArrayRef = Arc::new(Int64Array::from(vec![Some(101), Some(202), Some(303)]));
        let target_arr: ArrayRef =
            Arc::new(StringArray::from(vec![Some("old1"), Some("old2"), None]));

        let mut siblings: BTreeMap<&str, &ArrayRef> = BTreeMap::new();
        siblings.insert("first_name", &first_arr);
        siblings.insert("id", &id_arr);

        // preserve_nulls = true, on_null_reference = Empty
        let out = evaluate_template_array(
            "work_email",
            &compiled,
            target_arr.as_ref(),
            &siblings,
            true,
            NullReferenceBehavior::Empty,
            None,
            None,
        )
        .expect("eval ok");
        let out_str = out.as_any().downcast_ref::<StringArray>().expect("utf8");
        assert_eq!(out_str.value(0), "elena.101@staging.example");
        assert_eq!(out_str.value(1), ".202@staging.example");
        assert!(out_str.is_null(2));

        // preserve_nulls = false, on_null_reference = PropagateNull
        let out2 = evaluate_template_array(
            "work_email",
            &compiled,
            target_arr.as_ref(),
            &siblings,
            false,
            NullReferenceBehavior::PropagateNull,
            None,
            None,
        )
        .expect("eval ok");
        let propagated_str = out2.as_any().downcast_ref::<StringArray>().expect("utf8");
        assert_eq!(propagated_str.value(0), "elena.101@staging.example");
        assert!(propagated_str.is_null(1));
        assert_eq!(propagated_str.value(2), "marcus.303@staging.example");
    }

    #[test]
    fn rejects_chained_replace_amplification_dos() {
        // 4 chained replace filters would turn a 1-byte string into 256^4 = 4 GiB without a cap.
        let rep = "a".repeat(256);
        let expr = format!(
            "{{{{ v | replace: 'a', '{rep}' | replace: 'a', '{rep}' | replace: 'a', '{rep}' | replace: 'a', '{rep}' }}}}"
        );
        let compiled = CompiledTemplate::parse(&expr).expect("parses within parser bounds");
        let err = evaluate_template_row("v", 3, &compiled, NullReferenceBehavior::Empty, |_| {
            Some("a")
        })
        .expect_err("must reject amplification beyond MAX_RENDERED_TEMPLATE_BYTES");
        assert!(matches!(
            err,
            DeidError::TemplateOutputExceeded {
                ref column,
                row_index: 3,
                max_bytes: MAX_RENDERED_TEMPLATE_BYTES,
            } if column == "v"
        ));
    }

    #[test]
    fn rejects_url_encode_case_folding_and_split_empty_amplification() {
        // url_encode expands every non-unreserved byte 3x -> 30 KiB * 3 = 90 KiB > 64 KiB.
        let big_percent = "%".repeat(30_000);
        let url_tpl = CompiledTemplate::parse("{{ v | url_encode }}").expect("valid");
        let err = evaluate_template_row("u", 0, &url_tpl, NullReferenceBehavior::Empty, |_| {
            Some(big_percent.as_str())
        })
        .expect_err("url_encode expansion must be capped");
        assert!(matches!(err, DeidError::TemplateOutputExceeded { .. }));

        // Unicode case-folding: 'ß' (2 UTF-8 bytes) -> "SS" (2 bytes), 'İ' (2 bytes) -> "i\u{307}" (3 bytes).
        let big_dotted_i = "\u{0130}".repeat(25_000); // 50_000 bytes -> 75_000 bytes on downcase
        let down_tpl = CompiledTemplate::parse("{{ v | downcase }}").expect("valid");
        let err = evaluate_template_row("d", 1, &down_tpl, NullReferenceBehavior::Empty, |_| {
            Some(big_dotted_i.as_str())
        })
        .expect_err("downcase Unicode expansion must be capped");
        assert!(matches!(err, DeidError::TemplateOutputExceeded { .. }));

        // split: '' on > MAX_SPLIT_PARTS chars must be rejected cleanly.
        let many_chars = "x".repeat(MAX_SPLIT_PARTS + 1);
        let split_tpl = CompiledTemplate::parse("{{ v | split: '' | size }}").expect("valid");
        let err = evaluate_template_row("s", 2, &split_tpl, NullReferenceBehavior::Empty, |_| {
            Some(many_chars.as_str())
        })
        .expect_err("split: '' beyond MAX_SPLIT_PARTS must be rejected");
        assert!(matches!(err, DeidError::TemplateOutputExceeded { .. }));
    }

    #[test]
    fn slice_and_split_handle_extreme_isize_without_overflow() {
        assert_eq!(apply_slice("Elena", isize::MIN, Some(2)), "");
        assert_eq!(apply_slice("Elena", isize::MIN, Some(isize::MAX)), "Elen");
        assert_eq!(apply_slice("Elena", isize::MAX, Some(2)), "");
        assert_eq!(apply_slice("Elena", -2, Some(isize::MAX)), "na");

        let split_min = apply_split_bounded("a,b,c", ",", Some(isize::MIN)).expect("ok");
        assert_eq!(split_min.into_string_bounded(64).expect("ok"), "");
        let split_max = apply_split_bounded("a,b,c", ",", Some(isize::MAX)).expect("ok");
        assert_eq!(split_max.into_string_bounded(64).expect("ok"), "");
    }

    #[test]
    fn evaluate_template_array_charges_byte_budget_and_enforces_limit() {
        let compiled =
            CompiledTemplate::parse("{{ first_name | downcase }}@example.test").expect("valid");
        let first_arr: ArrayRef = Arc::new(StringArray::from(vec![
            Some("Elena"),
            Some("Marcus"),
            Some("Alice"),
        ]));
        let target_arr: ArrayRef =
            Arc::new(StringArray::from(vec![Some("a"), Some("b"), Some("c")]));
        let mut siblings: BTreeMap<&str, &ArrayRef> = BTreeMap::new();
        siblings.insert("first_name", &first_arr);

        // Generous budget records peak usage > 0 and releases permits after finish.
        let budget = ByteBudget::new(1024 * 1024).expect("budget");
        let out = evaluate_template_array(
            "email",
            &compiled,
            target_arr.as_ref(),
            &siblings,
            true,
            NullReferenceBehavior::Empty,
            None,
            Some(&budget),
        )
        .expect("eval ok");
        assert_eq!(out.len(), 3);
        let stats = budget.stats();
        assert!(stats.peak_in_use > 0, "expected ByteBudget reservation");
        assert_eq!(
            stats.in_use, 0,
            "permits must be released after builder finishes"
        );

        // Tiny budget rejects allocation cleanly with BudgetExceeded.
        let tiny_budget = ByteBudget::new(8).expect("tiny budget");
        let err = evaluate_template_array(
            "email",
            &compiled,
            target_arr.as_ref(),
            &siblings,
            true,
            NullReferenceBehavior::Empty,
            None,
            Some(&tiny_budget),
        )
        .expect_err("tiny budget must fail");
        assert!(matches!(
            err,
            DeidError::Core(unbak_core::Error::BudgetExceeded { .. })
        ));
    }
}
