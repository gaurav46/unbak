//! Arrow-native Liquid-subset text template evaluator.
//!
//! Evaluates a precompiled [`CompiledTemplate`] against already-transformed sibling column
//! [`ArrayRef`]s in topological DAG order, with zero runtime template parsing overhead per row.

#[cfg(any(test, feature = "test-support"))]
use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::marker::PhantomData;
use std::sync::Arc;

use arrow_array::builder::GenericStringBuilder;
use arrow_array::{Array, ArrayRef, LargeStringArray, OffsetSizeTrait, StringArray};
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

/// Minimum incremental reservation chunk when amortizing template string data buffer growth.
const TEMPLATE_BUDGET_MIN_GROWTH_BYTES: usize = 4_096;

/// Maximum incremental reservation chunk when amortizing template string data buffer growth.
const TEMPLATE_BUDGET_MAX_GROWTH_BYTES: usize = 64 * 1024;

/// Internal marker returned when a row exceeds [`MAX_RENDERED_TEMPLATE_BYTES`] or
/// [`MAX_SPLIT_PARTS`].
#[derive(Debug, Clone, Copy)]
struct OutputLimitExceeded;

/// Reusable scratch buffers for evaluating one placeholder's filter chain across rows.
#[derive(Default)]
struct FilterScratch {
    cur: String,
    next: String,
    list: Vec<String>,
    is_list: bool,
}

impl FilterScratch {
    fn reset_str(&mut self, value: &str) {
        self.cur.clear();
        self.cur.push_str(value);
        self.is_list = false;
    }

    fn ensure_str_bounded(
        &mut self,
        max_bytes: usize,
    ) -> std::result::Result<(), OutputLimitExceeded> {
        if !self.is_list {
            if self.cur.len() > max_bytes {
                return Err(OutputLimitExceeded);
            }
            return Ok(());
        }
        let mut total = 0_usize;
        for part in &self.list {
            total = total.checked_add(part.len()).ok_or(OutputLimitExceeded)?;
            if total > max_bytes {
                return Err(OutputLimitExceeded);
            }
        }
        self.cur.clear();
        self.cur.reserve(total);
        for part in &self.list {
            self.cur.push_str(part);
        }
        self.is_list = false;
        Ok(())
    }

    fn swap_next(&mut self) {
        std::mem::swap(&mut self.cur, &mut self.next);
    }
}

/// Apply one compiled [`TemplateFilter`] to `scratch`, enforcing `max_bytes` on every allocation
/// and [`MAX_SPLIT_PARTS`] on `split`.
#[expect(clippy::too_many_lines)]
fn apply_filter(
    scratch: &mut FilterScratch,
    filter: &TemplateFilter,
    max_bytes: usize,
) -> std::result::Result<(), OutputLimitExceeded> {
    match filter {
        TemplateFilter::Downcase => {
            scratch.ensure_str_bounded(max_bytes)?;
            apply_downcase_bounded(&scratch.cur, &mut scratch.next, max_bytes)?;
            scratch.swap_next();
            Ok(())
        }
        TemplateFilter::Upcase => {
            scratch.ensure_str_bounded(max_bytes)?;
            apply_upcase_bounded(&scratch.cur, &mut scratch.next, max_bytes)?;
            scratch.swap_next();
            Ok(())
        }
        TemplateFilter::Capitalize => {
            scratch.ensure_str_bounded(max_bytes)?;
            apply_capitalize_bounded(&scratch.cur, &mut scratch.next, max_bytes)?;
            scratch.swap_next();
            Ok(())
        }
        TemplateFilter::Slice { start, length } => {
            scratch.ensure_str_bounded(max_bytes)?;
            apply_slice_into(&scratch.cur, *start, *length, &mut scratch.next);
            scratch.swap_next();
            Ok(())
        }
        TemplateFilter::Replace {
            target,
            replacement,
        } => {
            scratch.ensure_str_bounded(max_bytes)?;
            if !target.is_empty() {
                apply_replace_bounded(
                    &scratch.cur,
                    target.as_str(),
                    replacement.as_str(),
                    &mut scratch.next,
                    max_bytes,
                )?;
                scratch.swap_next();
            }
            Ok(())
        }
        TemplateFilter::ReplaceFirst {
            target,
            replacement,
        } => {
            scratch.ensure_str_bounded(max_bytes)?;
            if !target.is_empty()
                && apply_replace_first_bounded(
                    &scratch.cur,
                    target.as_str(),
                    replacement.as_str(),
                    &mut scratch.next,
                    max_bytes,
                )?
            {
                scratch.swap_next();
            }
            Ok(())
        }
        TemplateFilter::Remove { target } => {
            scratch.ensure_str_bounded(max_bytes)?;
            if !target.is_empty()
                && apply_remove_into(&scratch.cur, target.as_str(), &mut scratch.next)
            {
                scratch.swap_next();
            }
            Ok(())
        }
        TemplateFilter::RemoveFirst { target } => {
            scratch.ensure_str_bounded(max_bytes)?;
            if !target.is_empty()
                && apply_remove_first_into(&scratch.cur, target.as_str(), &mut scratch.next)
            {
                scratch.swap_next();
            }
            Ok(())
        }
        TemplateFilter::Strip => {
            scratch.ensure_str_bounded(max_bytes)?;
            let trimmed = scratch.cur.trim();
            if trimmed.len() != scratch.cur.len() {
                scratch.next.clear();
                scratch.next.push_str(trimmed);
                scratch.swap_next();
            }
            Ok(())
        }
        TemplateFilter::Lstrip => {
            scratch.ensure_str_bounded(max_bytes)?;
            let trimmed = scratch.cur.trim_start();
            if trimmed.len() != scratch.cur.len() {
                scratch.next.clear();
                scratch.next.push_str(trimmed);
                scratch.swap_next();
            }
            Ok(())
        }
        TemplateFilter::Rstrip => {
            scratch.ensure_str_bounded(max_bytes)?;
            let trimmed_len = scratch.cur.trim_end().len();
            scratch.cur.truncate(trimmed_len);
            Ok(())
        }
        TemplateFilter::Prepend { prefix } => {
            scratch.ensure_str_bounded(max_bytes)?;
            let new_len = prefix
                .len()
                .checked_add(scratch.cur.len())
                .ok_or(OutputLimitExceeded)?;
            if new_len > max_bytes {
                return Err(OutputLimitExceeded);
            }
            scratch.next.clear();
            scratch.next.reserve(new_len);
            scratch.next.push_str(prefix);
            scratch.next.push_str(&scratch.cur);
            scratch.swap_next();
            Ok(())
        }
        TemplateFilter::Append { suffix } => {
            scratch.ensure_str_bounded(max_bytes)?;
            let new_len = scratch
                .cur
                .len()
                .checked_add(suffix.len())
                .ok_or(OutputLimitExceeded)?;
            if new_len > max_bytes {
                return Err(OutputLimitExceeded);
            }
            scratch.cur.push_str(suffix);
            Ok(())
        }
        TemplateFilter::Truncate { length, ellipsis } => {
            scratch.ensure_str_bounded(max_bytes)?;
            if apply_truncate_into(
                &scratch.cur,
                *length,
                ellipsis,
                &mut scratch.next,
                max_bytes,
            )? {
                scratch.swap_next();
            }
            Ok(())
        }
        TemplateFilter::TruncateWords { words, ellipsis } => {
            scratch.ensure_str_bounded(max_bytes)?;
            if apply_truncate_words_into(
                &scratch.cur,
                *words,
                ellipsis,
                &mut scratch.next,
                max_bytes,
            )? {
                scratch.swap_next();
            }
            Ok(())
        }
        TemplateFilter::Split { delimiter, index } => {
            scratch.ensure_str_bounded(max_bytes)?;
            apply_split_bounded(scratch, delimiter, *index)
        }
        TemplateFilter::Size => {
            let count = if scratch.is_list {
                scratch.is_list = false;
                scratch.list.len()
            } else {
                scratch.cur.chars().count()
            };
            scratch.cur.clear();
            let _ = write!(scratch.cur, "{count}");
            Ok(())
        }
        TemplateFilter::Default { fallback } => {
            scratch.ensure_str_bounded(max_bytes)?;
            if scratch.cur.is_empty() {
                if fallback.len() > max_bytes {
                    return Err(OutputLimitExceeded);
                }
                scratch.cur.push_str(fallback);
            }
            Ok(())
        }
        TemplateFilter::UrlEncode => {
            scratch.ensure_str_bounded(max_bytes)?;
            url_encode_liquid_bounded(&scratch.cur, &mut scratch.next, max_bytes)?;
            scratch.swap_next();
            Ok(())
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
    out: &mut String,
    max_bytes: usize,
) -> std::result::Result<(), OutputLimitExceeded> {
    out.clear();
    out.reserve(s.len().min(max_bytes));
    for c in s.chars() {
        for lc in c.to_lowercase() {
            push_char_bounded(out, lc, max_bytes)?;
        }
    }
    Ok(())
}

fn apply_upcase_bounded(
    s: &str,
    out: &mut String,
    max_bytes: usize,
) -> std::result::Result<(), OutputLimitExceeded> {
    out.clear();
    out.reserve(s.len().min(max_bytes));
    for c in s.chars() {
        for uc in c.to_uppercase() {
            push_char_bounded(out, uc, max_bytes)?;
        }
    }
    Ok(())
}

fn apply_capitalize_bounded(
    s: &str,
    out: &mut String,
    max_bytes: usize,
) -> std::result::Result<(), OutputLimitExceeded> {
    out.clear();
    let mut chars = s.chars();
    let Some(first) = chars.next() else {
        return Ok(());
    };
    out.reserve(s.len().min(max_bytes));
    for c in first.to_uppercase() {
        push_char_bounded(out, c, max_bytes)?;
    }
    for c in chars {
        for lc in c.to_lowercase() {
            push_char_bounded(out, lc, max_bytes)?;
        }
    }
    Ok(())
}

fn apply_replace_bounded(
    s: &str,
    target: &str,
    replacement: &str,
    out: &mut String,
    max_bytes: usize,
) -> std::result::Result<(), OutputLimitExceeded> {
    out.clear();
    out.reserve(s.len().min(max_bytes));
    let mut last_end = 0_usize;
    for (start, matched) in s.match_indices(target) {
        push_str_bounded(out, &s[last_end..start], max_bytes)?;
        push_str_bounded(out, replacement, max_bytes)?;
        last_end = start + matched.len();
    }
    push_str_bounded(out, &s[last_end..], max_bytes)?;
    Ok(())
}

fn apply_replace_first_bounded(
    s: &str,
    target: &str,
    replacement: &str,
    out: &mut String,
    max_bytes: usize,
) -> std::result::Result<bool, OutputLimitExceeded> {
    let Some((before, after)) = s.split_once(target) else {
        return Ok(false);
    };
    let new_len = before
        .len()
        .checked_add(replacement.len())
        .and_then(|n| n.checked_add(after.len()))
        .ok_or(OutputLimitExceeded)?;
    if new_len > max_bytes {
        return Err(OutputLimitExceeded);
    }
    out.clear();
    out.reserve(new_len);
    out.push_str(before);
    out.push_str(replacement);
    out.push_str(after);
    Ok(true)
}

fn apply_remove_into(s: &str, target: &str, out: &mut String) -> bool {
    let mut matches = s.match_indices(target);
    let Some((first_start, first_matched)) = matches.next() else {
        return false;
    };
    out.clear();
    out.reserve(s.len());
    out.push_str(&s[..first_start]);
    let mut last_end = first_start + first_matched.len();
    for (start, matched) in matches {
        out.push_str(&s[last_end..start]);
        last_end = start + matched.len();
    }
    out.push_str(&s[last_end..]);
    true
}

fn apply_remove_first_into(s: &str, target: &str, out: &mut String) -> bool {
    let Some((before, after)) = s.split_once(target) else {
        return false;
    };
    out.clear();
    out.reserve(before.len() + after.len());
    out.push_str(before);
    out.push_str(after);
    true
}

fn apply_split_bounded(
    scratch: &mut FilterScratch,
    delimiter: &str,
    index: Option<isize>,
) -> std::result::Result<(), OutputLimitExceeded> {
    if let Some(idx) = index {
        let target_pos = usize::try_from(idx).ok();
        if delimiter.is_empty() {
            let mut count = 0_usize;
            let mut found_char = None;
            for ch in scratch.cur.chars() {
                if count >= MAX_SPLIT_PARTS {
                    return Err(OutputLimitExceeded);
                }
                if target_pos == Some(count) {
                    found_char = Some(ch);
                }
                count += 1;
            }
            let selected = if idx >= 0 {
                found_char
            } else {
                let len_i = isize::try_from(count).unwrap_or(isize::MAX);
                len_i
                    .checked_add(idx)
                    .filter(|&r| r >= 0)
                    .and_then(|r| usize::try_from(r).ok())
                    .and_then(|u| scratch.cur.chars().nth(u))
            };
            scratch.next.clear();
            if let Some(ch) = selected {
                scratch.next.push(ch);
            }
        } else {
            let mut count = 0_usize;
            let mut found_part: Option<&str> = None;
            for part in scratch.cur.split(delimiter) {
                if count >= MAX_SPLIT_PARTS {
                    return Err(OutputLimitExceeded);
                }
                if target_pos == Some(count) {
                    found_part = Some(part);
                }
                count += 1;
            }
            let selected = if idx >= 0 {
                found_part
            } else {
                let len_i = isize::try_from(count).unwrap_or(isize::MAX);
                len_i
                    .checked_add(idx)
                    .filter(|&r| r >= 0)
                    .and_then(|r| usize::try_from(r).ok())
                    .and_then(|u| scratch.cur.split(delimiter).nth(u))
            };
            scratch.next.clear();
            if let Some(part) = selected {
                scratch.next.push_str(part);
            }
        }
        scratch.swap_next();
        return Ok(());
    }

    scratch.list.clear();
    if delimiter.is_empty() {
        for c in scratch.cur.chars() {
            if scratch.list.len() >= MAX_SPLIT_PARTS {
                return Err(OutputLimitExceeded);
            }
            scratch.list.push(c.to_string());
        }
    } else {
        for part in scratch.cur.split(delimiter) {
            if scratch.list.len() >= MAX_SPLIT_PARTS {
                return Err(OutputLimitExceeded);
            }
            scratch.list.push(part.to_owned());
        }
    }
    scratch.is_list = true;
    Ok(())
}

fn apply_slice_into(s: &str, start: isize, length: Option<isize>, out: &mut String) {
    out.clear();
    let raw_len = length.unwrap_or(1);
    if raw_len <= 0 || s.is_empty() {
        return;
    }
    let (clamped_start, effective_len) = if start < 0 {
        let len = s.chars().count();
        let len_i = isize::try_from(len).unwrap_or(isize::MAX);
        let Some(resolved_start) = len_i.checked_add(start) else {
            return;
        };
        if resolved_start >= len_i {
            return;
        }
        if resolved_start < 0 {
            let Some(adjusted) = raw_len.checked_add(resolved_start) else {
                return;
            };
            if adjusted <= 0 {
                return;
            }
            (0_usize, usize::try_from(adjusted).unwrap_or(0))
        } else {
            (
                usize::try_from(resolved_start).unwrap_or(0),
                usize::try_from(raw_len).unwrap_or(0),
            )
        }
    } else {
        let start_u = usize::try_from(start).unwrap_or(usize::MAX);
        if start_u >= s.len() {
            return;
        }
        (start_u, usize::try_from(raw_len).unwrap_or(0))
    };
    if effective_len == 0 {
        return;
    }
    let mut iter = s.char_indices().skip(clamped_start);
    let Some((start_byte, _)) = iter.next() else {
        return;
    };
    let end_byte = iter
        .nth(effective_len - 1)
        .map_or(s.len(), |(byte_idx, _)| byte_idx);
    out.push_str(&s[start_byte..end_byte]);
}

fn apply_truncate_into(
    s: &str,
    length: usize,
    ellipsis: &str,
    out: &mut String,
    max_bytes: usize,
) -> std::result::Result<bool, OutputLimitExceeded> {
    let char_count = s.chars().count();
    if char_count <= length {
        return Ok(false);
    }
    out.clear();
    let ellipsis_chars = ellipsis.chars().count();
    if length <= ellipsis_chars {
        for ch in ellipsis.chars().take(length) {
            push_char_bounded(out, ch, max_bytes)?;
        }
        return Ok(true);
    }
    let keep = length - ellipsis_chars;
    let byte_end = s
        .char_indices()
        .nth(keep)
        .map_or(s.len(), |(byte_idx, _)| byte_idx);
    push_str_bounded(out, &s[..byte_end], max_bytes)?;
    push_str_bounded(out, ellipsis, max_bytes)?;
    Ok(true)
}

fn apply_truncate_words_into(
    s: &str,
    words: usize,
    ellipsis: &str,
    out: &mut String,
    max_bytes: usize,
) -> std::result::Result<bool, OutputLimitExceeded> {
    let mut iter = s.split_whitespace();
    if words == 0 {
        if iter.next().is_none() {
            return Ok(false);
        }
        out.clear();
        push_str_bounded(out, ellipsis, max_bytes)?;
        return Ok(true);
    }
    out.clear();
    for i in 0..words {
        let Some(word) = iter.next() else {
            return Ok(false);
        };
        if i > 0 {
            out.push(' ');
        }
        out.push_str(word);
    }
    if iter.next().is_none() {
        return Ok(false);
    }
    push_str_bounded(out, ellipsis, max_bytes)?;
    Ok(true)
}

fn url_encode_liquid_bounded(
    s: &str,
    out: &mut String,
    max_bytes: usize,
) -> std::result::Result<(), OutputLimitExceeded> {
    out.clear();
    out.reserve(s.len().min(max_bytes));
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
    Ok(())
}

/// Source of transformed sibling column values for a single row during template evaluation.
trait SiblingLookup {
    fn lookup(&mut self, placeholder_idx: usize, column: &str) -> Result<Option<&str>>;
}

/// [`SiblingLookup`] adapter for preview closures.
struct ClosureSiblingLookup<'a, F> {
    lookup: F,
    _marker: PhantomData<&'a str>,
}

impl<'a, F> SiblingLookup for ClosureSiblingLookup<'a, F>
where
    F: FnMut(&str) -> Option<&'a str>,
{
    fn lookup(&mut self, _placeholder_idx: usize, column: &str) -> Result<Option<&str>> {
        Ok((self.lookup)(column))
    }
}

/// [`SiblingLookup`] adapter for Arrow batch sibling views indexed densely by placeholder slot.
struct ViewsSiblingLookup<'v, 'p, 'a, 's> {
    views: &'v [SiblingColumnView<'a>],
    placeholder_slots: &'p [usize],
    batch_row: usize,
    scratch: &'s mut String,
}

impl SiblingLookup for ViewsSiblingLookup<'_, '_, '_, '_> {
    fn lookup(&mut self, placeholder_idx: usize, column: &str) -> Result<Option<&str>> {
        let Some(&slot) = self.placeholder_slots.get(placeholder_idx) else {
            return Err(DeidError::MissingColumn {
                column: column.to_owned(),
            });
        };
        let Some(view) = self.views.get(slot) else {
            return Err(DeidError::MissingColumn {
                column: column.to_owned(),
            });
        };
        Ok(view.value_at(self.batch_row, self.scratch))
    }
}

/// Map each placeholder segment in `compiled` to its dense slot in
/// `compiled.referenced_columns_ordered()`.
pub(crate) fn build_placeholder_slots(compiled: &CompiledTemplate) -> Vec<usize> {
    let ordered = compiled.referenced_columns_ordered();
    let mut slots = Vec::new();
    for segment in &compiled.segments {
        if let TemplateSegment::Placeholder(ph) = segment
            && let Some(slot) = ordered.iter().position(|c| c == &ph.column)
        {
            slots.push(slot);
        }
    }
    slots
}

fn evaluate_template_row_with<L: SiblingLookup>(
    column: &str,
    row_index: usize,
    compiled: &CompiledTemplate,
    on_null_reference: NullReferenceBehavior,
    lookup: &mut L,
    out: &mut String,
    filter_scratch: &mut FilterScratch,
) -> Result<bool> {
    let map_limit = |_: OutputLimitExceeded| DeidError::TemplateOutputExceeded {
        column: column.to_owned(),
        row_index,
        max_bytes: MAX_RENDERED_TEMPLATE_BYTES,
    };
    out.clear();
    let mut placeholder_idx = 0_usize;
    for segment in &compiled.segments {
        match segment {
            TemplateSegment::Literal(lit) => {
                push_str_bounded(out, lit, MAX_RENDERED_TEMPLATE_BYTES).map_err(map_limit)?;
            }
            TemplateSegment::Placeholder(ph) => {
                let ph_idx = placeholder_idx;
                placeholder_idx += 1;
                let raw_val = match lookup.lookup(ph_idx, &ph.column)? {
                    Some(v) => v,
                    None => match on_null_reference {
                        NullReferenceBehavior::Empty => "",
                        NullReferenceBehavior::PropagateNull => return Ok(false),
                    },
                };
                if raw_val.len() > MAX_RENDERED_TEMPLATE_BYTES {
                    return Err(map_limit(OutputLimitExceeded));
                }
                if ph.filters.is_empty() {
                    push_str_bounded(out, raw_val, MAX_RENDERED_TEMPLATE_BYTES)
                        .map_err(map_limit)?;
                } else {
                    filter_scratch.reset_str(raw_val);
                    for filter in &ph.filters {
                        apply_filter(filter_scratch, filter, MAX_RENDERED_TEMPLATE_BYTES)
                            .map_err(map_limit)?;
                    }
                    filter_scratch
                        .ensure_str_bounded(MAX_RENDERED_TEMPLATE_BYTES)
                        .map_err(map_limit)?;
                    push_str_bounded(out, &filter_scratch.cur, MAX_RENDERED_TEMPLATE_BYTES)
                        .map_err(map_limit)?;
                }
            }
        }
    }
    Ok(true)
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
    lookup_sibling: F,
) -> Result<Option<String>>
where
    F: FnMut(&str) -> Option<&'a str>,
{
    let mut lookup = ClosureSiblingLookup {
        lookup: lookup_sibling,
        _marker: PhantomData,
    };
    let mut out = String::new();
    let mut filter_scratch = FilterScratch::default();
    if evaluate_template_row_with(
        column,
        row_index,
        compiled,
        on_null_reference,
        &mut lookup,
        &mut out,
        &mut filter_scratch,
    )? {
        Ok(Some(out))
    } else {
        Ok(None)
    }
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

    fn value_at<'b>(&'b self, row_idx: usize, scratch: &'b mut String) -> Option<&'b str> {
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
            TEMPLATE_BUDGET_MIN_GROWTH_BYTES,
            TEMPLATE_BUDGET_MAX_GROWTH_BYTES,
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
#[cfg(any(test, feature = "test-support"))]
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
    let ordered = compiled.referenced_columns_ordered();
    let mut dense_siblings: Vec<&ArrayRef> = Vec::with_capacity(ordered.len());
    for ref_col in ordered {
        let sibling =
            sibling_arrays
                .get(ref_col.as_str())
                .ok_or_else(|| DeidError::MissingColumn {
                    column: ref_col.clone(),
                })?;
        dense_siblings.push(*sibling);
    }
    evaluate_template_array_with_siblings(
        column,
        compiled,
        target_arr,
        &dense_siblings,
        None,
        preserve_nulls,
        on_null_reference,
        row_indices,
        budget,
    )
}

/// Crate-internal batch evaluator accepting sibling arrays already ordered by
/// `compiled.referenced_columns_ordered()`, avoiding per-batch `BTreeMap` allocation.
#[expect(clippy::too_many_arguments)]
pub(crate) fn evaluate_template_array_with_siblings(
    column: &str,
    compiled: &CompiledTemplate,
    target_arr: &dyn Array,
    sibling_arrays: &[&ArrayRef],
    placeholder_slots: Option<&[usize]>,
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

    let ordered = compiled.referenced_columns_ordered();
    let mut views: Vec<SiblingColumnView<'_>> = Vec::with_capacity(ordered.len());
    for (idx, ref_col) in ordered.iter().enumerate() {
        let sibling = sibling_arrays
            .get(idx)
            .ok_or_else(|| DeidError::MissingColumn {
                column: ref_col.clone(),
            })?;
        views.push(SiblingColumnView::new(sibling.as_ref())?);
    }

    let owned_slots;
    let slots = if let Some(precomputed) = placeholder_slots {
        precomputed
    } else {
        owned_slots = build_placeholder_slots(compiled);
        &owned_slots
    };

    if is_large {
        evaluate_template_utf8_array::<i64>(
            column,
            compiled,
            target_arr,
            &views,
            slots,
            preserve_nulls,
            on_null_reference,
            row_indices,
            budget,
        )
    } else {
        evaluate_template_utf8_array::<i32>(
            column,
            compiled,
            target_arr,
            &views,
            slots,
            preserve_nulls,
            on_null_reference,
            row_indices,
            budget,
        )
    }
}

#[expect(clippy::too_many_arguments)]
fn evaluate_template_utf8_array<O: OffsetSizeTrait>(
    column: &str,
    compiled: &CompiledTemplate,
    target_arr: &dyn Array,
    views: &[SiblingColumnView<'_>],
    placeholder_slots: &[usize],
    preserve_nulls: bool,
    on_null_reference: NullReferenceBehavior,
    row_indices: Option<&[usize]>,
    budget: Option<&ByteBudget>,
) -> Result<ArrayRef> {
    let n = target_arr.len();
    let initial_data_cap = n.saturating_mul(24);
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
    let mut scratch = String::new();
    let mut row_out = String::new();
    let mut filter_scratch = FilterScratch::default();
    let mut builder = GenericStringBuilder::<O>::with_capacity(n, initial_data_cap);

    for i in 0..n {
        if preserve_nulls && target_arr.is_null(i) {
            builder.append_null();
            continue;
        }
        let batch_row = row_indices.map_or(i, |rows| rows[i]);
        let mut lookup = ViewsSiblingLookup {
            views,
            placeholder_slots,
            batch_row,
            scratch: &mut scratch,
        };
        let rendered = evaluate_template_row_with(
            column,
            batch_row,
            compiled,
            on_null_reference,
            &mut lookup,
            &mut row_out,
            &mut filter_scratch,
        )?;
        if rendered {
            written_data_bytes = written_data_bytes.saturating_add(row_out.len());
            if written_data_bytes > reserved_data_bytes {
                let extra = written_data_bytes - reserved_data_bytes;
                reserve_budget_bytes_amortized(
                    budget,
                    &mut held_permit,
                    extra,
                    &mut reserved_data_bytes,
                )?;
            }
            builder.append_value(&row_out);
        } else {
            builder.append_null();
        }
    }
    Ok(Arc::new(builder.finish()))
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
        let mut out = String::new();
        apply_slice_into("Elena", isize::MIN, Some(2), &mut out);
        assert_eq!(out, "");
        apply_slice_into("Elena", isize::MIN, Some(isize::MAX), &mut out);
        assert_eq!(out, "Elen");
        apply_slice_into("Elena", isize::MAX, Some(2), &mut out);
        assert_eq!(out, "");
        apply_slice_into("Elena", -2, Some(isize::MAX), &mut out);
        assert_eq!(out, "na");
        apply_slice_into("héllo", 0, Some(3), &mut out);
        assert_eq!(out, "hél");
        apply_slice_into("héllo", -3, Some(2), &mut out);
        assert_eq!(out, "ll");

        let mut scratch = FilterScratch::default();
        scratch.reset_str("a,b,c");
        apply_split_bounded(&mut scratch, ",", Some(isize::MIN)).expect("ok");
        scratch.ensure_str_bounded(64).expect("ok");
        assert_eq!(scratch.cur, "");

        scratch.reset_str("a,b,c");
        apply_split_bounded(&mut scratch, ",", Some(isize::MAX)).expect("ok");
        scratch.ensure_str_bounded(64).expect("ok");
        assert_eq!(scratch.cur, "");

        // MAX_SPLIT_PARTS must still be enforced even when an explicit index is requested.
        let many_chars = "x".repeat(MAX_SPLIT_PARTS + 1);
        scratch.reset_str(&many_chars);
        assert!(apply_split_bounded(&mut scratch, "", Some(0)).is_err());

        let many_commas = ",a".repeat(MAX_SPLIT_PARTS);
        scratch.reset_str(&many_commas);
        assert!(apply_split_bounded(&mut scratch, ",", Some(0)).is_err());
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

    #[test]
    fn evaluates_large_utf8_array_with_incremental_byte_budget() {
        let compiled = CompiledTemplate::parse(
            "prefix-{{ name | downcase }}-0123456789abcdef0123456789abcdef",
        )
        .expect("valid");
        let name_arr: ArrayRef = Arc::new(LargeStringArray::from(vec![
            Some("Elena-Long-Value"),
            Some("Marcus-Long-Value"),
            Some("Ignored"),
        ]));
        let target_arr: ArrayRef = Arc::new(LargeStringArray::from(vec![
            Some("old1"),
            Some("old2"),
            None,
        ]));
        let mut siblings: BTreeMap<&str, &ArrayRef> = BTreeMap::new();
        siblings.insert("name", &name_arr);

        // Initial reservation for n=3 LargeUtf8: (3+1)*8 + ceil(3/8) + 3*24 = 32 + 1 + 72 = 105 bytes.
        // Rendered bytes: "prefix-elena-long-value-0123456789abcdef0123456789abcdef" (56)
        //               + "prefix-marcus-long-value-0123456789abcdef0123456789abcdef" (57) = 113 > 72.
        let initial_reservation =
            (3 + 1) * std::mem::size_of::<i64>() + 3_usize.div_ceil(8) + 3 * 24;
        let expected_peak = (3 + 1) * std::mem::size_of::<i64>() + 3_usize.div_ceil(8) + 56 + 57;

        let generous = ByteBudget::new(1024 * 1024).expect("budget");
        let out = evaluate_template_array(
            "bio",
            &compiled,
            target_arr.as_ref(),
            &siblings,
            true,
            NullReferenceBehavior::Empty,
            None,
            Some(&generous),
        )
        .expect("large utf8 eval ok");
        let out_large = out
            .as_any()
            .downcast_ref::<LargeStringArray>()
            .expect("LargeUtf8 output");
        assert_eq!(
            out_large.value(0),
            "prefix-elena-long-value-0123456789abcdef0123456789abcdef"
        );
        assert_eq!(
            out_large.value(1),
            "prefix-marcus-long-value-0123456789abcdef0123456789abcdef"
        );
        assert!(out_large.is_null(2));

        let stats = generous.stats();
        assert!(
            stats.peak_in_use >= expected_peak,
            "expected incremental reservation at least exact {expected_peak}, got {}",
            stats.peak_in_use
        );
        assert!(
            stats.peak_in_use <= expected_peak + TEMPLATE_BUDGET_MAX_GROWTH_BYTES,
            "expected amortized peak <= {}, got {}",
            expected_peak + TEMPLATE_BUDGET_MAX_GROWTH_BYTES,
            stats.peak_in_use
        );
        assert_eq!(stats.in_use, 0);

        // Budget that fits initial reservation but not incremental growth must reject cleanly.
        let tight = ByteBudget::new(initial_reservation).expect("tight budget");
        let err = evaluate_template_array(
            "bio",
            &compiled,
            target_arr.as_ref(),
            &siblings,
            true,
            NullReferenceBehavior::Empty,
            None,
            Some(&tight),
        )
        .expect_err("tight budget must fail on incremental reservation");
        assert!(matches!(
            err,
            DeidError::Core(unbak_core::Error::BudgetExceeded { .. })
        ));
        assert_eq!(tight.stats().in_use, 0);
    }

    #[test]
    fn amortized_byte_budget_falls_back_to_exact_delta_on_tight_and_contended_budgets() {
        let compiled = CompiledTemplate::parse(
            "prefix-{{ name | downcase }}-0123456789abcdef0123456789abcdef",
        )
        .expect("valid");
        let name_arr: ArrayRef = Arc::new(LargeStringArray::from(vec![
            Some("Elena-Long-Value"),
            Some("Marcus-Long-Value"),
            Some("Ignored"),
        ]));
        let target_arr: ArrayRef = Arc::new(LargeStringArray::from(vec![
            Some("old1"),
            Some("old2"),
            None,
        ]));
        let mut siblings: BTreeMap<&str, &ArrayRef> = BTreeMap::new();
        siblings.insert("name", &name_arr);

        let exact_needed = (3 + 1) * std::mem::size_of::<i64>() + 3_usize.div_ceil(8) + 56 + 57;

        // Case 1: Budget capacity equals exact output bytes (< TEMPLATE_BUDGET_MIN_GROWTH_BYTES).
        let exact_budget = ByteBudget::new(exact_needed).expect("exact budget");
        let out = evaluate_template_array(
            "bio",
            &compiled,
            target_arr.as_ref(),
            &siblings,
            true,
            NullReferenceBehavior::Empty,
            None,
            Some(&exact_budget),
        )
        .expect("exact tight budget must succeed via exact-delta fallback");
        assert_eq!(out.len(), 3);
        assert_eq!(exact_budget.stats().peak_in_use, exact_needed);
        assert_eq!(exact_budget.stats().in_use, 0);

        // Case 2: Capacity exceeds chunk growth, but another permit leaves only exact_needed free,
        // forcing chunked try_acquire to return Ok(None) and fall back to exact extra delta.
        let capacity = TEMPLATE_BUDGET_MIN_GROWTH_BYTES * 2;
        let contended_budget = ByteBudget::new(capacity).expect("contended budget");
        let held = contended_budget
            .try_acquire(capacity - exact_needed)
            .expect("acquire ok")
            .expect("permit available");
        let out2 = evaluate_template_array(
            "bio",
            &compiled,
            target_arr.as_ref(),
            &siblings,
            true,
            NullReferenceBehavior::Empty,
            None,
            Some(&contended_budget),
        )
        .expect("contended tight budget must succeed via exact-delta fallback");
        assert_eq!(out2.len(), 3);
        drop(held);
        assert_eq!(contended_budget.stats().in_use, 0);
    }

    #[test]
    fn evaluates_large_batch_with_amortized_byte_budget() {
        let rows = 4_096_usize;
        let compiled = CompiledTemplate::parse(
            "{{ first | downcase }}.{{ last | upcase }}-0123456789abcdef0123456789abcdef",
        )
        .expect("valid");
        let first_vals: Vec<String> = (0..rows).map(|i| format!("First{i:04}")).collect();
        let last_vals: Vec<String> = (0..rows).map(|i| format!("Last{i:04}")).collect();
        let target_vals: Vec<&str> = vec!["x"; rows];

        let first_arr: ArrayRef = Arc::new(StringArray::from(first_vals));
        let last_arr: ArrayRef = Arc::new(StringArray::from(last_vals));
        let target_arr: ArrayRef = Arc::new(StringArray::from(target_vals));

        let mut siblings: BTreeMap<&str, &ArrayRef> = BTreeMap::new();
        siblings.insert("first", &first_arr);
        siblings.insert("last", &last_arr);

        let budget = ByteBudget::new(2 * 1024 * 1024).expect("budget");
        let out = evaluate_template_array(
            "label",
            &compiled,
            target_arr.as_ref(),
            &siblings,
            true,
            NullReferenceBehavior::Empty,
            None,
            Some(&budget),
        )
        .expect("large batch eval ok");
        let out_str = out.as_any().downcast_ref::<StringArray>().expect("utf8");
        assert_eq!(out_str.len(), rows);
        assert_eq!(
            out_str.value(0),
            "first0000.LAST0000-0123456789abcdef0123456789abcdef"
        );
        assert_eq!(
            out_str.value(rows - 1),
            "first4095.LAST4095-0123456789abcdef0123456789abcdef"
        );

        let exact_data_bytes: usize = (0..rows).map(|i| out_str.value(i).len()).sum();
        let metadata_bytes = (rows + 1) * std::mem::size_of::<i32>() + rows.div_ceil(8);
        let exact_total = metadata_bytes + exact_data_bytes;
        let stats = budget.stats();
        assert!(stats.peak_in_use >= exact_total);
        assert!(stats.peak_in_use <= exact_total + TEMPLATE_BUDGET_MAX_GROWTH_BYTES);
        assert_eq!(stats.in_use, 0);
    }

    #[test]
    fn evaluates_template_array_with_row_indices_remapping_and_error_row_index() {
        let compiled = CompiledTemplate::parse("{{ label | upcase }}-{{ id }}").expect("valid");
        let label_arr: ArrayRef = Arc::new(StringArray::from(vec![
            Some("zero"),
            Some("one"),
            Some("two"),
            Some("three"),
            Some("four"),
        ]));
        let id_arr: ArrayRef = Arc::new(Int64Array::from(vec![
            Some(10),
            Some(11),
            Some(12),
            Some(13),
            Some(14),
        ]));
        let mut siblings: BTreeMap<&str, &ArrayRef> = BTreeMap::new();
        siblings.insert("label", &label_arr);
        siblings.insert("id", &id_arr);

        let row_indices = [1_usize, 4_usize];

        // Utf8 target subset
        let target_utf8: ArrayRef = Arc::new(StringArray::from(vec![Some("a"), Some("b")]));
        let out_utf8 = evaluate_template_array(
            "tag",
            &compiled,
            target_utf8.as_ref(),
            &siblings,
            true,
            NullReferenceBehavior::Empty,
            Some(&row_indices),
            None,
        )
        .expect("utf8 remapped eval ok");
        let utf8_arr = out_utf8
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("utf8");
        assert_eq!(utf8_arr.len(), 2);
        assert_eq!(utf8_arr.value(0), "ONE-11");
        assert_eq!(utf8_arr.value(1), "FOUR-14");

        // LargeUtf8 target subset
        let target_large: ArrayRef = Arc::new(LargeStringArray::from(vec![Some("a"), Some("b")]));
        let out_large = evaluate_template_array(
            "tag",
            &compiled,
            target_large.as_ref(),
            &siblings,
            true,
            NullReferenceBehavior::Empty,
            Some(&row_indices),
            None,
        )
        .expect("large utf8 remapped eval ok");
        let large_arr = out_large
            .as_any()
            .downcast_ref::<LargeStringArray>()
            .expect("large utf8");
        assert_eq!(large_arr.len(), 2);
        assert_eq!(large_arr.value(0), "ONE-11");
        assert_eq!(large_arr.value(1), "FOUR-14");

        // Error reporting preserves the remapped batch row_index (4, not subset index 1).
        let huge = "x".repeat(MAX_RENDERED_TEMPLATE_BYTES + 1);
        let huge_arr: ArrayRef = Arc::new(StringArray::from(vec![
            Some("ok0"),
            Some("ok1"),
            Some("ok2"),
            Some("ok3"),
            Some(huge.as_str()),
        ]));
        let mut huge_siblings: BTreeMap<&str, &ArrayRef> = BTreeMap::new();
        huge_siblings.insert("label", &huge_arr);
        huge_siblings.insert("id", &id_arr);

        let err = evaluate_template_array(
            "tag",
            &compiled,
            target_utf8.as_ref(),
            &huge_siblings,
            true,
            NullReferenceBehavior::Empty,
            Some(&row_indices),
            None,
        )
        .expect_err("oversized remapped row must fail");
        assert!(matches!(
            err,
            DeidError::TemplateOutputExceeded {
                ref column,
                row_index: 4,
                max_bytes: MAX_RENDERED_TEMPLATE_BYTES,
            } if column == "tag"
        ));
    }

    #[test]
    fn evaluate_template_row_and_array_have_parity_on_nulls_and_limit_errors() {
        let compiled =
            CompiledTemplate::parse("{{ first | downcase | default: 'anon' }}:{{ code }}")
                .expect("valid");
        let first_vals = [Some("Elena"), None, Some("Marcus"), None];
        let code_vals = [Some("A1"), Some("B2"), None, None];

        let first_arr: ArrayRef = Arc::new(StringArray::from(first_vals.to_vec()));
        let code_arr: ArrayRef = Arc::new(StringArray::from(code_vals.to_vec()));
        let target_arr: ArrayRef = Arc::new(StringArray::from(vec![Some(""); first_vals.len()]));
        let mut siblings: BTreeMap<&str, &ArrayRef> = BTreeMap::new();
        siblings.insert("first", &first_arr);
        siblings.insert("code", &code_arr);

        for behavior in [
            NullReferenceBehavior::Empty,
            NullReferenceBehavior::PropagateNull,
        ] {
            let batch_out = evaluate_template_array(
                "summary",
                &compiled,
                target_arr.as_ref(),
                &siblings,
                false,
                behavior,
                None,
                None,
            )
            .expect("batch eval ok");
            let batch_str = batch_out
                .as_any()
                .downcast_ref::<StringArray>()
                .expect("utf8");

            for row_idx in 0..first_vals.len() {
                let preview_out = evaluate_template_row(
                    "summary",
                    row_idx,
                    &compiled,
                    behavior,
                    |col| match col {
                        "first" => first_vals[row_idx],
                        "code" => code_vals[row_idx],
                        _ => None,
                    },
                )
                .expect("preview eval ok");
                let batch_row_out =
                    (!batch_str.is_null(row_idx)).then(|| batch_str.value(row_idx).to_owned());
                assert_eq!(
                    preview_out, batch_row_out,
                    "mismatch at row {row_idx} for {behavior:?}"
                );
            }
        }

        // Parity on TemplateOutputExceeded error (column, row_index, max_bytes).
        let big = "%".repeat(30_000);
        let url_tpl = CompiledTemplate::parse("{{ v | url_encode }}").expect("valid");
        let v_arr: ArrayRef = Arc::new(StringArray::from(vec![Some("ok"), Some(big.as_str())]));
        let tgt_arr: ArrayRef = Arc::new(StringArray::from(vec![Some("a"), Some("b")]));
        let mut url_siblings: BTreeMap<&str, &ArrayRef> = BTreeMap::new();
        url_siblings.insert("v", &v_arr);

        let batch_err = evaluate_template_array(
            "encoded",
            &url_tpl,
            tgt_arr.as_ref(),
            &url_siblings,
            true,
            NullReferenceBehavior::Empty,
            None,
            None,
        )
        .expect_err("batch must fail on url_encode overflow");
        let preview_err =
            evaluate_template_row("encoded", 1, &url_tpl, NullReferenceBehavior::Empty, |_| {
                Some(big.as_str())
            })
            .expect_err("preview must fail on url_encode overflow");

        assert!(matches!(
            batch_err,
            DeidError::TemplateOutputExceeded {
                ref column,
                row_index: 1,
                max_bytes: MAX_RENDERED_TEMPLATE_BYTES,
            } if column == "encoded"
        ));
        assert!(matches!(
            preview_err,
            DeidError::TemplateOutputExceeded {
                ref column,
                row_index: 1,
                max_bytes: MAX_RENDERED_TEMPLATE_BYTES,
            } if column == "encoded"
        ));
    }
}
