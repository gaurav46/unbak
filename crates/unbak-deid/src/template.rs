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
use unbak_policy::{CompiledTemplate, NullReferenceBehavior, TemplateFilter, TemplateSegment};

use crate::error::{DeidError, Result};

/// Intermediate value flowing through a placeholder's filter chain.
enum FilterValue {
    Str(String),
    List(Vec<String>),
}

impl FilterValue {
    fn into_string(self) -> String {
        match self {
            Self::Str(s) => s,
            Self::List(parts) => parts.concat(),
        }
    }
}

/// Apply one compiled [`TemplateFilter`] to `value`.
fn apply_filter(value: FilterValue, filter: &TemplateFilter) -> FilterValue {
    match filter {
        TemplateFilter::Downcase => FilterValue::Str(value.into_string().to_lowercase()),
        TemplateFilter::Upcase => FilterValue::Str(value.into_string().to_uppercase()),
        TemplateFilter::Capitalize => FilterValue::Str(apply_capitalize(&value.into_string())),
        TemplateFilter::Slice { start, length } => {
            let s = value.into_string();
            FilterValue::Str(apply_slice(&s, *start, *length))
        }
        TemplateFilter::Replace {
            target,
            replacement,
        } => {
            let s = value.into_string();
            if target.is_empty() {
                FilterValue::Str(s)
            } else {
                FilterValue::Str(s.replace(target.as_str(), replacement.as_str()))
            }
        }
        TemplateFilter::ReplaceFirst {
            target,
            replacement,
        } => {
            let s = value.into_string();
            if target.is_empty() {
                FilterValue::Str(s)
            } else {
                FilterValue::Str(s.replacen(target.as_str(), replacement.as_str(), 1))
            }
        }
        TemplateFilter::Remove { target } => {
            let s = value.into_string();
            if target.is_empty() {
                FilterValue::Str(s)
            } else {
                FilterValue::Str(s.replace(target.as_str(), ""))
            }
        }
        TemplateFilter::RemoveFirst { target } => {
            let s = value.into_string();
            if target.is_empty() {
                FilterValue::Str(s)
            } else {
                FilterValue::Str(s.replacen(target.as_str(), "", 1))
            }
        }
        TemplateFilter::Strip => FilterValue::Str(value.into_string().trim().to_owned()),
        TemplateFilter::Lstrip => FilterValue::Str(value.into_string().trim_start().to_owned()),
        TemplateFilter::Rstrip => FilterValue::Str(value.into_string().trim_end().to_owned()),
        TemplateFilter::Prepend { prefix } => {
            let s = value.into_string();
            let mut out = String::with_capacity(prefix.len() + s.len());
            out.push_str(prefix);
            out.push_str(&s);
            FilterValue::Str(out)
        }
        TemplateFilter::Append { suffix } => {
            let mut s = value.into_string();
            s.push_str(suffix);
            FilterValue::Str(s)
        }
        TemplateFilter::Truncate { length, ellipsis } => {
            let s = value.into_string();
            FilterValue::Str(apply_truncate(&s, *length, ellipsis))
        }
        TemplateFilter::TruncateWords { words, ellipsis } => {
            let s = value.into_string();
            FilterValue::Str(apply_truncate_words(&s, *words, ellipsis))
        }
        TemplateFilter::Split { delimiter, index } => {
            apply_split(&value.into_string(), delimiter, *index)
        }
        TemplateFilter::Size => match value {
            FilterValue::Str(s) => FilterValue::Str(s.chars().count().to_string()),
            FilterValue::List(parts) => FilterValue::Str(parts.len().to_string()),
        },
        TemplateFilter::Default { fallback } => {
            let s = value.into_string();
            if s.is_empty() {
                FilterValue::Str(fallback.clone())
            } else {
                FilterValue::Str(s)
            }
        }
        TemplateFilter::UrlEncode => {
            let s = value.into_string();
            FilterValue::Str(url_encode_liquid(&s))
        }
    }
}

fn apply_capitalize(s: &str) -> String {
    let mut chars = s.chars();
    let Some(first) = chars.next() else {
        return String::new();
    };
    let mut out = String::with_capacity(s.len());
    for c in first.to_uppercase() {
        out.push(c);
    }
    for c in chars {
        for lc in c.to_lowercase() {
            out.push(lc);
        }
    }
    out
}

fn apply_split(s: &str, delimiter: &str, index: Option<isize>) -> FilterValue {
    let parts: Vec<String> = if delimiter.is_empty() {
        s.chars().map(|c| c.to_string()).collect()
    } else {
        s.split(delimiter).map(str::to_owned).collect()
    };
    if let Some(idx) = index {
        let len_i = isize::try_from(parts.len()).unwrap_or(isize::MAX);
        let resolved = if idx < 0 { len_i + idx } else { idx };
        if resolved >= 0
            && let Ok(u) = usize::try_from(resolved)
            && let Some(part) = parts.get(u)
        {
            FilterValue::Str(part.clone())
        } else {
            FilterValue::Str(String::new())
        }
    } else {
        FilterValue::List(parts)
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
    let resolved_start = if start < 0 { len_i + start } else { start };
    if resolved_start >= len_i {
        return String::new();
    }
    let (clamped_start, effective_len) = if resolved_start < 0 {
        let adjusted = raw_len + resolved_start;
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

fn url_encode_liquid(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for byte in s.as_bytes() {
        match *byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*byte as char);
            }
            b' ' => out.push('+'),
            other => {
                let _ = write!(out, "%{other:02X}");
            }
        }
    }
    out
}

/// Evaluate a precompiled [`CompiledTemplate`] for a single row given a lookup closure for
/// transformed sibling column values.
///
/// Returns `Ok(None)` when `on_null_reference == NullReferenceBehavior::PropagateNull` and any
/// referenced sibling column is `None` on this row.
#[must_use]
pub fn evaluate_template_row<'a, F>(
    compiled: &CompiledTemplate,
    on_null_reference: NullReferenceBehavior,
    mut lookup_sibling: F,
) -> Option<String>
where
    F: FnMut(&str) -> Option<&'a str>,
{
    let mut out = String::new();
    for segment in &compiled.segments {
        match segment {
            TemplateSegment::Literal(lit) => out.push_str(lit),
            TemplateSegment::Placeholder(ph) => {
                let raw_val = match lookup_sibling(&ph.column) {
                    Some(v) => v,
                    None => match on_null_reference {
                        NullReferenceBehavior::Empty => "",
                        NullReferenceBehavior::PropagateNull => return None,
                    },
                };
                if ph.filters.is_empty() {
                    out.push_str(raw_val);
                } else {
                    let mut current = FilterValue::Str(raw_val.to_owned());
                    for filter in &ph.filters {
                        current = apply_filter(current, filter);
                    }
                    out.push_str(&current.into_string());
                }
            }
        }
    }
    Some(out)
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

/// Evaluate a precompiled [`CompiledTemplate`] into a `Utf8` or `LargeUtf8` Arrow [`ArrayRef`]
/// matching `target_arr`'s Arrow [`DataType`].
///
/// `sibling_arrays` maps each referenced sibling column name to its already-transformed full-batch
/// [`ArrayRef`]. When `row_indices` is `Some(rows)` (during conditional row-override execution),
/// `target_arr` contains `rows.len()` rows while `sibling_arrays` are indexed at `rows[i]`.
///
/// # Errors
/// Returns [`DeidError::UnsupportedType`] if `target_arr` is not `Utf8` or `LargeUtf8`,
/// [`DeidError::MissingColumn`] if any referenced sibling array is absent, or [`DeidError::Arrow`]
/// if Arrow formatting fails.
pub fn evaluate_template_array(
    column: &str,
    compiled: &CompiledTemplate,
    target_arr: &dyn Array,
    sibling_arrays: &BTreeMap<&str, &ArrayRef>,
    preserve_nulls: bool,
    on_null_reference: NullReferenceBehavior,
    row_indices: Option<&[usize]>,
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
    let mut scratch = String::new();

    if is_large {
        let mut builder = LargeStringBuilder::with_capacity(n, n.saturating_mul(24));
        for i in 0..n {
            if preserve_nulls && target_arr.is_null(i) {
                builder.append_null();
                continue;
            }
            let batch_row = row_indices.map_or(i, |rows| rows[i]);
            let rendered = evaluate_row_with_views(
                compiled,
                on_null_reference,
                &views,
                batch_row,
                &mut scratch,
            );
            match rendered {
                Some(val) => builder.append_value(val),
                None => builder.append_null(),
            }
        }
        Ok(Arc::new(builder.finish()))
    } else {
        let mut builder = StringBuilder::with_capacity(n, n.saturating_mul(24));
        for i in 0..n {
            if preserve_nulls && target_arr.is_null(i) {
                builder.append_null();
                continue;
            }
            let batch_row = row_indices.map_or(i, |rows| rows[i]);
            let rendered = evaluate_row_with_views(
                compiled,
                on_null_reference,
                &views,
                batch_row,
                &mut scratch,
            );
            match rendered {
                Some(val) => builder.append_value(val),
                None => builder.append_null(),
            }
        }
        Ok(Arc::new(builder.finish()))
    }
}

fn evaluate_row_with_views(
    compiled: &CompiledTemplate,
    on_null_reference: NullReferenceBehavior,
    views: &BTreeMap<&str, SiblingColumnView<'_>>,
    batch_row: usize,
    scratch: &mut String,
) -> Option<String> {
    let mut out = String::new();
    for segment in &compiled.segments {
        match segment {
            TemplateSegment::Literal(lit) => out.push_str(lit),
            TemplateSegment::Placeholder(ph) => {
                let view = views.get(ph.column.as_str())?;
                let raw_opt = view.value_at(batch_row, scratch);
                let raw_val = match raw_opt {
                    Some(v) => v,
                    None => match on_null_reference {
                        NullReferenceBehavior::Empty => "",
                        NullReferenceBehavior::PropagateNull => return None,
                    },
                };
                if ph.filters.is_empty() {
                    out.push_str(raw_val);
                } else {
                    let mut current = FilterValue::Str(raw_val.to_owned());
                    for filter in &ph.filters {
                        current = apply_filter(current, filter);
                    }
                    out.push_str(&current.into_string());
                }
            }
        }
    }
    Some(out)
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
        evaluate_template_row(&compiled, behavior, |_| col_val)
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
        )
        .expect("eval ok");
        let propagated_str = out2.as_any().downcast_ref::<StringArray>().expect("utf8");
        assert_eq!(propagated_str.value(0), "elena.101@staging.example");
        assert!(propagated_str.is_null(1));
        assert_eq!(propagated_str.value(2), "marcus.303@staging.example");
    }
}
