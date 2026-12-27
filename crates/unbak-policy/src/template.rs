//! Compile-time Liquid-subset text template parser and validator.
//!
//! Compiles a template string such as
//! `"{{ first_name | downcase }}.{{ last_name | downcase }}@staging.example"` into a flat,
//! loop-free [`CompiledTemplate`] instruction list at policy compile time so runtime execution
//! incurs zero template parsing overhead per row.
//!
//! Safety invariants:
//! - No loops, conditionals, assignments, or I/O (`{% ... %}` tags are rejected).
//! - Template length is bounded by [`MAX_TEMPLATE_BYTES`].
//! - Segment count is bounded by [`MAX_TEMPLATE_PARTS`].
//! - Per-placeholder filter chain depth is bounded by [`MAX_FILTER_CHAIN_DEPTH`].
//! - Per-filter string argument length is bounded by [`MAX_FILTER_ARG_BYTES`].

use std::collections::BTreeSet;
use std::fmt;
use std::ops::ControlFlow;

/// Maximum permitted UTF-8 byte length of a template string (`4 KiB`).
pub const MAX_TEMPLATE_BYTES: usize = 4096;

/// Maximum permitted number of segments (literals + placeholders) in one compiled template.
pub const MAX_TEMPLATE_PARTS: usize = 256;

/// Maximum permitted number of chained filters on a single placeholder.
pub const MAX_FILTER_CHAIN_DEPTH: usize = 16;

/// Maximum permitted UTF-8 byte length of a single filter string argument.
pub const MAX_FILTER_ARG_BYTES: usize = 256;

/// Canonical list of the 19 supported Liquid string filter names.
pub const SUPPORTED_TEMPLATE_FILTERS: [&str; 19] = [
    "downcase",
    "upcase",
    "capitalize",
    "slice",
    "replace",
    "replace_first",
    "remove",
    "remove_first",
    "strip",
    "lstrip",
    "rstrip",
    "prepend",
    "append",
    "truncate",
    "truncatewords",
    "split",
    "size",
    "default",
    "url_encode",
];

/// Typed parse/validation error returned by [`CompiledTemplate::parse`].
///
/// Messages describe only template syntax and filter metadata — never row cell values.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TemplateParseError {
    /// Template string is empty.
    EmptyTemplate,
    /// Template exceeds [`MAX_TEMPLATE_BYTES`].
    TemplateTooLong {
        /// Actual byte length.
        bytes: usize,
        /// Maximum permitted byte length.
        max: usize,
    },
    /// Template contains too many segments.
    TooManyParts {
        /// Actual segment count.
        parts: usize,
        /// Maximum permitted segment count.
        max: usize,
    },
    /// Template contains a forbidden Liquid control/block tag (`{% ... %}`).
    ControlTagForbidden,
    /// Template contains an unclosed `{{` placeholder.
    UnclosedPlaceholder,
    /// Template contains an unmatched `}}` closing delimiter.
    UnmatchedClosingDelimiter,
    /// Placeholder expression `{{ ... }}` is empty or missing a column identifier.
    EmptyPlaceholder,
    /// Column identifier inside `{{ ... }}` is invalid.
    InvalidColumnName {
        /// Offending token text.
        name: String,
    },
    /// Filter chain on a placeholder exceeds [`MAX_FILTER_CHAIN_DEPTH`].
    FilterChainTooDeep {
        /// Actual filter count.
        depth: usize,
        /// Maximum permitted filter count.
        max: usize,
    },
    /// Filter name is empty or not one of the 19 supported Liquid string filters.
    UnknownFilter {
        /// Unknown filter name.
        name: String,
    },
    /// Filter arguments are malformed, wrong count, wrong type, or oversized.
    InvalidFilterArgs {
        /// Filter name.
        filter: String,
        /// Actionable error detail.
        reason: String,
    },
}

impl fmt::Display for TemplateParseError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::EmptyTemplate => f.write_str("template expression must not be empty"),
            Self::TemplateTooLong { bytes, max } => {
                write!(
                    f,
                    "template expression exceeds maximum length of {max} bytes (got {bytes})"
                )
            }
            Self::TooManyParts { parts, max } => {
                write!(
                    f,
                    "template expression exceeds maximum of {max} segments (got {parts})"
                )
            }
            Self::ControlTagForbidden => {
                f.write_str("Liquid control tags (`{% ... %}`), loops, and conditionals are forbidden in templates")
            }
            Self::UnclosedPlaceholder => {
                f.write_str("unclosed `{{` placeholder in template expression")
            }
            Self::UnmatchedClosingDelimiter => {
                f.write_str("unmatched `}}` delimiter in template expression")
            }
            Self::EmptyPlaceholder => {
                f.write_str("empty `{{ }}` placeholder; expected a sibling column name")
            }
            Self::InvalidColumnName { name } => {
                write!(
                    f,
                    "invalid column reference `{name}` in template placeholder"
                )
            }
            Self::FilterChainTooDeep { depth, max } => {
                write!(
                    f,
                    "placeholder filter chain exceeds maximum depth of {max} (got {depth})"
                )
            }
            Self::UnknownFilter { name } => {
                write!(
                    f,
                    "unknown Liquid filter `{name}`; supported filters are: {}",
                    SUPPORTED_TEMPLATE_FILTERS.join(", ")
                )
            }
            Self::InvalidFilterArgs { filter, reason } => {
                write!(f, "invalid arguments for filter `{filter}`: {reason}")
            }
        }
    }
}

impl std::error::Error for TemplateParseError {}

/// One of the 19 supported Liquid string filters compiled into typed arguments.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TemplateFilter {
    /// Convert string to lowercase.
    Downcase,
    /// Convert string to uppercase.
    Upcase,
    /// Uppercase the first character and lowercase the remaining characters.
    Capitalize,
    /// Character-indexed substring slice (`start`, optional `length` defaulting to `1`).
    Slice {
        /// Starting character index (negative counts from the end of the string).
        start: isize,
        /// Optional character length (defaults to `1` when `None`).
        length: Option<isize>,
    },
    /// Replace all occurrences of `target` with `replacement`.
    Replace {
        /// Substring to find.
        target: String,
        /// Replacement string.
        replacement: String,
    },
    /// Replace only the first occurrence of `target` with `replacement`.
    ReplaceFirst {
        /// Substring to find.
        target: String,
        /// Replacement string.
        replacement: String,
    },
    /// Remove all occurrences of `target`.
    Remove {
        /// Substring to remove.
        target: String,
    },
    /// Remove only the first occurrence of `target`.
    RemoveFirst {
        /// Substring to remove.
        target: String,
    },
    /// Trim leading and trailing whitespace.
    Strip,
    /// Trim leading whitespace.
    Lstrip,
    /// Trim trailing whitespace.
    Rstrip,
    /// Prepend `prefix` to the string.
    Prepend {
        /// Prefix string.
        prefix: String,
    },
    /// Append `suffix` to the string.
    Append {
        /// Suffix string.
        suffix: String,
    },
    /// Truncate string to at most `length` characters, appending `ellipsis` (default `"..."`).
    Truncate {
        /// Maximum output character length.
        length: usize,
        /// Ellipsis suffix appended when truncated (default `"..."`).
        ellipsis: String,
    },
    /// Truncate string to at most `words` whitespace-delimited words, appending `ellipsis`.
    TruncateWords {
        /// Maximum number of words.
        words: usize,
        /// Ellipsis suffix appended when truncated (default `"..."`).
        ellipsis: String,
    },
    /// Split string by `delimiter`, optionally selecting a single part by `index`.
    Split {
        /// Delimiter string.
        delimiter: String,
        /// Optional 0-based (or negative from end) part index.
        index: Option<isize>,
    },
    /// Return the character length of a string (or element count after `split`) as a decimal string.
    Size,
    /// Substitute `fallback` when the current value is empty.
    Default {
        /// Fallback string.
        fallback: String,
    },
    /// Percent-encode a string for URLs (`application/x-www-form-urlencoded` / Liquid `url_encode`).
    UrlEncode,
}

/// A compiled placeholder referencing one sibling column and an ordered filter pipeline.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TemplatePlaceholder {
    /// Referenced sibling column name.
    pub column: String,
    /// Ordered list of filters applied left-to-right.
    pub filters: Vec<TemplateFilter>,
}

/// A single instruction in a compiled template.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TemplateSegment {
    /// Static literal text emitted verbatim.
    Literal(String),
    /// Dynamic sibling column placeholder with optional filter chain.
    Placeholder(TemplatePlaceholder),
}

/// Flat, loop-free compiled representation of a Liquid-subset text template.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompiledTemplate {
    /// Ordered sequence of literal and placeholder instructions.
    pub segments: Vec<TemplateSegment>,
    /// Distinct sibling column names referenced in first-encounter order.
    referenced_ordered: Vec<String>,
    /// Distinct sibling column names referenced as a sorted set.
    referenced_set: BTreeSet<String>,
}

impl CompiledTemplate {
    /// Parse and validate a Liquid-subset template string into a flat instruction list.
    ///
    /// # Errors
    /// Returns [`TemplateParseError`] if the template is empty, exceeds compile-time bounds,
    /// contains forbidden control tags (`{% ... %}`), has invalid syntax, or references an
    /// unsupported filter.
    pub fn parse(input: &str) -> std::result::Result<Self, TemplateParseError> {
        if input.is_empty() {
            return Err(TemplateParseError::EmptyTemplate);
        }
        if input.len() > MAX_TEMPLATE_BYTES {
            return Err(TemplateParseError::TemplateTooLong {
                bytes: input.len(),
                max: MAX_TEMPLATE_BYTES,
            });
        }

        let bytes = input.as_bytes();
        let len = bytes.len();
        let mut pos = 0;
        let mut segments: Vec<TemplateSegment> = Vec::new();
        let mut referenced_ordered: Vec<String> = Vec::new();
        let mut referenced_set: BTreeSet<String> = BTreeSet::new();
        let mut literal_start = 0;

        while pos < len {
            if pos + 1 < len && bytes[pos] == b'{' && bytes[pos + 1] == b'%' {
                return Err(TemplateParseError::ControlTagForbidden);
            }
            if pos + 1 < len && bytes[pos] == b'}' && bytes[pos + 1] == b'}' {
                return Err(TemplateParseError::UnmatchedClosingDelimiter);
            }
            if pos + 1 < len && bytes[pos] == b'{' && bytes[pos + 1] == b'{' {
                if pos > literal_start {
                    push_segment(
                        &mut segments,
                        TemplateSegment::Literal(input[literal_start..pos].to_owned()),
                    )?;
                }
                let expr_start = pos + 2;
                let expr_end = find_placeholder_close(input, expr_start)?;
                let placeholder = parse_placeholder(&input[expr_start..expr_end])?;
                if referenced_set.insert(placeholder.column.clone()) {
                    referenced_ordered.push(placeholder.column.clone());
                }
                push_segment(&mut segments, TemplateSegment::Placeholder(placeholder))?;
                pos = expr_end + 2;
                literal_start = pos;
                continue;
            }
            pos += 1;
        }

        if literal_start < len {
            push_segment(
                &mut segments,
                TemplateSegment::Literal(input[literal_start..len].to_owned()),
            )?;
        }

        Ok(Self {
            segments,
            referenced_ordered,
            referenced_set,
        })
    }

    /// Distinct sibling column names referenced by this template in first-encounter order.
    #[must_use]
    pub fn referenced_columns_ordered(&self) -> &[String] {
        &self.referenced_ordered
    }

    /// Distinct sibling column names referenced by this template.
    #[must_use]
    pub const fn referenced_columns(&self) -> &BTreeSet<String> {
        &self.referenced_set
    }
}

fn push_segment(
    segments: &mut Vec<TemplateSegment>,
    seg: TemplateSegment,
) -> std::result::Result<(), TemplateParseError> {
    if segments.len() >= MAX_TEMPLATE_PARTS {
        return Err(TemplateParseError::TooManyParts {
            parts: segments.len() + 1,
            max: MAX_TEMPLATE_PARTS,
        });
    }
    segments.push(seg);
    Ok(())
}

/// Scan `bytes` starting at `start`, tracking single- and double-quoted regions
/// (skipping `\` escape pairs inside quotes) and invoking `visit` with each unquoted
/// byte index.
///
/// Returns `ControlFlow::Break(value)` when `visit` exits early, or
/// `ControlFlow::Continue(has_unclosed_quote)` upon reaching the end of `bytes`.
fn scan_unquoted_bytes<B>(
    bytes: &[u8],
    start: usize,
    mut visit: impl FnMut(usize) -> ControlFlow<B>,
) -> ControlFlow<B, bool> {
    let len = bytes.len();
    let mut i = start;
    let mut quote: Option<u8> = None;

    while i < len {
        let b = bytes[i];
        if let Some(q) = quote {
            if b == b'\\' && i + 1 < len {
                i += 2;
                continue;
            }
            if b == q {
                quote = None;
            }
            i += 1;
            continue;
        }
        if b == b'\'' || b == b'"' {
            quote = Some(b);
            i += 1;
            continue;
        }
        if let ControlFlow::Break(value) = visit(i) {
            return ControlFlow::Break(value);
        }
        i += 1;
    }

    ControlFlow::Continue(quote.is_some())
}

/// Find the matching `}}` closing delimiter starting at `start`, ignoring `}}` inside
/// single- or double-quoted filter arguments.
fn find_placeholder_close(
    input: &str,
    start: usize,
) -> std::result::Result<usize, TemplateParseError> {
    let bytes = input.as_bytes();
    let len = bytes.len();
    match scan_unquoted_bytes(bytes, start, |i| {
        let b = bytes[i];
        if i + 1 < len && b == b'{' && bytes[i + 1] == b'%' {
            return ControlFlow::Break(Err(TemplateParseError::ControlTagForbidden));
        }
        if i + 1 < len && b == b'}' && bytes[i + 1] == b'}' {
            return ControlFlow::Break(Ok(i));
        }
        ControlFlow::Continue(())
    }) {
        ControlFlow::Break(result) => result,
        ControlFlow::Continue(_) => Err(TemplateParseError::UnclosedPlaceholder),
    }
}

fn parse_placeholder(expr: &str) -> std::result::Result<TemplatePlaceholder, TemplateParseError> {
    let parts = split_unquoted(expr, b'|')?;
    let first = parts
        .first()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .ok_or(TemplateParseError::EmptyPlaceholder)?;

    if !is_valid_column_ident(first) {
        return Err(TemplateParseError::InvalidColumnName {
            name: first.to_owned(),
        });
    }

    let filter_slices = &parts[1..];
    if filter_slices.len() > MAX_FILTER_CHAIN_DEPTH {
        return Err(TemplateParseError::FilterChainTooDeep {
            depth: filter_slices.len(),
            max: MAX_FILTER_CHAIN_DEPTH,
        });
    }

    let mut filters = Vec::with_capacity(filter_slices.len());
    for raw_filter in filter_slices {
        filters.push(parse_filter(raw_filter)?);
    }

    Ok(TemplatePlaceholder {
        column: first.to_owned(),
        filters,
    })
}

fn is_valid_column_ident(name: &str) -> bool {
    let mut chars = name.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !(first.is_ascii_alphabetic() || first == '_') {
        return false;
    }
    chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

fn split_unquoted(
    input: &str,
    delimiter: u8,
) -> std::result::Result<Vec<&str>, TemplateParseError> {
    let bytes = input.as_bytes();
    let mut parts = Vec::new();
    let mut start = 0;

    let scan_result = scan_unquoted_bytes(bytes, 0, |i| {
        if bytes[i] == delimiter {
            parts.push(&input[start..i]);
            start = i + 1;
        }
        ControlFlow::<()>::Continue(())
    });

    if matches!(scan_result, ControlFlow::Continue(true)) {
        return Err(TemplateParseError::InvalidFilterArgs {
            filter: String::from("expression"),
            reason: String::from("unterminated quoted string literal"),
        });
    }

    parts.push(&input[start..bytes.len()]);
    Ok(parts)
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum FilterArg {
    Str(String),
    Int(isize),
}

fn parse_filter(raw: &str) -> std::result::Result<TemplateFilter, TemplateParseError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(TemplateParseError::UnknownFilter {
            name: String::new(),
        });
    }

    let (name, args_str) = match find_unquoted_byte(trimmed, b':') {
        Some(colon_idx) => (
            trimmed[..colon_idx].trim(),
            Some(trimmed[colon_idx + 1..].trim()),
        ),
        None => (trimmed, None),
    };

    if name.is_empty() {
        return Err(TemplateParseError::UnknownFilter {
            name: String::new(),
        });
    }

    let args: Vec<FilterArg> = match args_str {
        Some(raw_args) => parse_filter_args(name, raw_args)?,
        None => Vec::new(),
    };

    match name {
        "downcase" | "upcase" | "capitalize" | "strip" | "lstrip" | "rstrip" | "size"
        | "url_encode" => parse_zero_arg_filter(name, &args),
        _ => parse_parameterized_filter(name, &args),
    }
}

fn parse_zero_arg_filter(
    name: &str,
    args: &[FilterArg],
) -> std::result::Result<TemplateFilter, TemplateParseError> {
    expect_arg_count(name, args, 0, 0)?;
    match name {
        "downcase" => Ok(TemplateFilter::Downcase),
        "upcase" => Ok(TemplateFilter::Upcase),
        "capitalize" => Ok(TemplateFilter::Capitalize),
        "strip" => Ok(TemplateFilter::Strip),
        "lstrip" => Ok(TemplateFilter::Lstrip),
        "rstrip" => Ok(TemplateFilter::Rstrip),
        "size" => Ok(TemplateFilter::Size),
        "url_encode" => Ok(TemplateFilter::UrlEncode),
        other => Err(TemplateParseError::UnknownFilter {
            name: other.to_owned(),
        }),
    }
}

fn parse_parameterized_filter(
    name: &str,
    args: &[FilterArg],
) -> std::result::Result<TemplateFilter, TemplateParseError> {
    match name {
        "slice" => {
            expect_arg_count(name, args, 1, 2)?;
            let start = expect_int_arg(name, &args[0], 1)?;
            let length = if args.len() == 2 {
                Some(expect_int_arg(name, &args[1], 2)?)
            } else {
                None
            };
            Ok(TemplateFilter::Slice { start, length })
        }
        "replace" | "replace_first" => {
            expect_arg_count(name, args, 2, 2)?;
            let target = as_str_arg(&args[0]);
            let replacement = as_str_arg(&args[1]);
            Ok(if name == "replace" {
                TemplateFilter::Replace {
                    target,
                    replacement,
                }
            } else {
                TemplateFilter::ReplaceFirst {
                    target,
                    replacement,
                }
            })
        }
        "remove" => {
            expect_arg_count(name, args, 1, 1)?;
            Ok(TemplateFilter::Remove {
                target: as_str_arg(&args[0]),
            })
        }
        "remove_first" => {
            expect_arg_count(name, args, 1, 1)?;
            Ok(TemplateFilter::RemoveFirst {
                target: as_str_arg(&args[0]),
            })
        }
        "prepend" => {
            expect_arg_count(name, args, 1, 1)?;
            Ok(TemplateFilter::Prepend {
                prefix: as_str_arg(&args[0]),
            })
        }
        "append" => {
            expect_arg_count(name, args, 1, 1)?;
            Ok(TemplateFilter::Append {
                suffix: as_str_arg(&args[0]),
            })
        }
        "truncate" | "truncatewords" => parse_truncate_filter(name, args),
        "split" => {
            expect_arg_count(name, args, 1, 2)?;
            let delimiter = as_str_arg(&args[0]);
            let index = if args.len() == 2 {
                Some(expect_int_arg(name, &args[1], 2)?)
            } else {
                None
            };
            Ok(TemplateFilter::Split { delimiter, index })
        }
        "default" => {
            expect_arg_count(name, args, 1, 1)?;
            Ok(TemplateFilter::Default {
                fallback: as_str_arg(&args[0]),
            })
        }
        other => Err(TemplateParseError::UnknownFilter {
            name: other.to_owned(),
        }),
    }
}

fn parse_truncate_filter(
    name: &str,
    args: &[FilterArg],
) -> std::result::Result<TemplateFilter, TemplateParseError> {
    expect_arg_count(name, args, 1, 2)?;
    let raw_count = expect_int_arg(name, &args[0], 1)?;
    let count = usize::try_from(raw_count).map_err(|_| TemplateParseError::InvalidFilterArgs {
        filter: name.to_owned(),
        reason: if name == "truncate" {
            String::from("length argument must be a non-negative integer")
        } else {
            String::from("word count argument must be a non-negative integer")
        },
    })?;
    let ellipsis = if args.len() == 2 {
        as_str_arg(&args[1])
    } else {
        String::from("...")
    };
    if name == "truncate" {
        Ok(TemplateFilter::Truncate {
            length: count,
            ellipsis,
        })
    } else {
        Ok(TemplateFilter::TruncateWords {
            words: count,
            ellipsis,
        })
    }
}

fn find_unquoted_byte(input: &str, target: u8) -> Option<usize> {
    let bytes = input.as_bytes();
    scan_unquoted_bytes(bytes, 0, |i| {
        if bytes[i] == target {
            ControlFlow::Break(i)
        } else {
            ControlFlow::Continue(())
        }
    })
    .break_value()
}

fn parse_filter_args(
    filter: &str,
    raw_args: &str,
) -> std::result::Result<Vec<FilterArg>, TemplateParseError> {
    if raw_args.is_empty() {
        return Err(TemplateParseError::InvalidFilterArgs {
            filter: filter.to_owned(),
            reason: String::from("expected at least one argument after `:`"),
        });
    }
    let tokens =
        split_unquoted(raw_args, b',').map_err(|_| TemplateParseError::InvalidFilterArgs {
            filter: filter.to_owned(),
            reason: String::from("unterminated quoted string argument"),
        })?;
    let mut parsed = Vec::with_capacity(tokens.len());
    for tok in tokens {
        let trimmed = tok.trim();
        if trimmed.is_empty() {
            return Err(TemplateParseError::InvalidFilterArgs {
                filter: filter.to_owned(),
                reason: String::from("empty argument in comma-separated argument list"),
            });
        }
        if (trimmed.starts_with('\'') && trimmed.ends_with('\'') && trimmed.len() >= 2)
            || (trimmed.starts_with('"') && trimmed.ends_with('"') && trimmed.len() >= 2)
        {
            let unescaped = unescape_quoted(filter, trimmed)?;
            if unescaped.len() > MAX_FILTER_ARG_BYTES {
                return Err(TemplateParseError::InvalidFilterArgs {
                    filter: filter.to_owned(),
                    reason: format!(
                        "string argument exceeds maximum length of {MAX_FILTER_ARG_BYTES} bytes"
                    ),
                });
            }
            parsed.push(FilterArg::Str(unescaped));
        } else if let Ok(n) = trimmed.parse::<isize>() {
            parsed.push(FilterArg::Int(n));
        } else {
            return Err(TemplateParseError::InvalidFilterArgs {
                filter: filter.to_owned(),
                reason: format!("expected a quoted string or integer argument, got `{trimmed}`"),
            });
        }
    }
    Ok(parsed)
}

fn unescape_quoted(filter: &str, quoted: &str) -> std::result::Result<String, TemplateParseError> {
    let inner = &quoted[1..quoted.len() - 1];
    let mut out = String::with_capacity(inner.len());
    let mut chars = inner.chars();
    while let Some(c) = chars.next() {
        if c == '\\' {
            match chars.next() {
                Some('\\') => out.push('\\'),
                Some('\'') => out.push('\''),
                Some('"') => out.push('"'),
                Some('n') => out.push('\n'),
                Some('r') => out.push('\r'),
                Some('t') => out.push('\t'),
                Some(other) => {
                    out.push('\\');
                    out.push(other);
                }
                None => {
                    return Err(TemplateParseError::InvalidFilterArgs {
                        filter: filter.to_owned(),
                        reason: String::from("trailing backslash in quoted string argument"),
                    });
                }
            }
        } else {
            out.push(c);
        }
    }
    Ok(out)
}

fn expect_arg_count(
    filter: &str,
    args: &[FilterArg],
    min: usize,
    max: usize,
) -> std::result::Result<(), TemplateParseError> {
    if args.len() < min || args.len() > max {
        let expected = if min == max {
            format!("{min}")
        } else {
            format!("{min}..={max}")
        };
        return Err(TemplateParseError::InvalidFilterArgs {
            filter: filter.to_owned(),
            reason: format!("expected {expected} argument(s), got {}", args.len()),
        });
    }
    Ok(())
}

fn as_str_arg(arg: &FilterArg) -> String {
    match arg {
        FilterArg::Str(s) => s.clone(),
        FilterArg::Int(n) => n.to_string(),
    }
}

fn expect_int_arg(
    filter: &str,
    arg: &FilterArg,
    position: usize,
) -> std::result::Result<isize, TemplateParseError> {
    match arg {
        FilterArg::Int(n) => Ok(*n),
        FilterArg::Str(_) => Err(TemplateParseError::InvalidFilterArgs {
            filter: filter.to_owned(),
            reason: format!("argument {position} must be an integer"),
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_email_template_with_filters() {
        let tpl = CompiledTemplate::parse(
            "{{ first_name | downcase }}.{{ last_name | downcase }}@staging.example",
        )
        .expect("valid template");
        assert_eq!(
            tpl.referenced_columns_ordered(),
            &["first_name".to_owned(), "last_name".to_owned()]
        );
        assert_eq!(tpl.segments.len(), 4);
        assert_eq!(
            tpl.segments[0],
            TemplateSegment::Placeholder(TemplatePlaceholder {
                column: "first_name".to_owned(),
                filters: vec![TemplateFilter::Downcase],
            })
        );
        assert_eq!(tpl.segments[1], TemplateSegment::Literal(".".to_owned()));
        assert_eq!(
            tpl.segments[3],
            TemplateSegment::Literal("@staging.example".to_owned())
        );
    }

    #[test]
    fn parses_all_19_filters() {
        let expr = concat!(
            "{{ a | downcase | upcase | capitalize | strip | lstrip | rstrip | size | url_encode }}",
            "{{ b | slice: 0, 3 | replace: 'a', 'b' | replace_first: 'c', 'd' | remove: 'e' | remove_first: 'f' }}",
            "{{ c | prepend: 'pre_' | append: '_suf' | truncate: 10, '..' | truncatewords: 2, '…' | split: ',' | default: 'n/a' }}"
        );
        let tpl = CompiledTemplate::parse(expr).expect("all 19 filters should parse");
        assert_eq!(tpl.referenced_columns_ordered(), &["a", "b", "c"]);
    }

    #[test]
    fn pipe_inside_quoted_arg_does_not_split_filter() {
        let tpl = CompiledTemplate::parse("{{ col | replace: 'a|b', 'c|d' | downcase }}")
            .expect("pipe inside quotes");
        assert_eq!(
            tpl.segments,
            vec![TemplateSegment::Placeholder(TemplatePlaceholder {
                column: "col".to_owned(),
                filters: vec![
                    TemplateFilter::Replace {
                        target: "a|b".to_owned(),
                        replacement: "c|d".to_owned(),
                    },
                    TemplateFilter::Downcase,
                ],
            })]
        );
    }

    #[test]
    fn rejects_control_tags_and_syntax_errors() {
        assert_eq!(
            CompiledTemplate::parse("{% if true %}x{% endif %}"),
            Err(TemplateParseError::ControlTagForbidden)
        );
        assert_eq!(
            CompiledTemplate::parse("{{ first_name"),
            Err(TemplateParseError::UnclosedPlaceholder)
        );
        assert_eq!(
            CompiledTemplate::parse("first_name }}"),
            Err(TemplateParseError::UnmatchedClosingDelimiter)
        );
        assert_eq!(
            CompiledTemplate::parse("{{ }}"),
            Err(TemplateParseError::EmptyPlaceholder)
        );
        assert_eq!(
            CompiledTemplate::parse(""),
            Err(TemplateParseError::EmptyTemplate)
        );
        assert!(matches!(
            CompiledTemplate::parse("{{ col | bogus_filter }}"),
            Err(TemplateParseError::UnknownFilter { .. })
        ));
    }

    #[test]
    fn enforces_max_length_and_filter_depth() {
        let long = "a".repeat(MAX_TEMPLATE_BYTES + 1);
        assert!(matches!(
            CompiledTemplate::parse(&long),
            Err(TemplateParseError::TemplateTooLong { .. })
        ));

        let deep_filters = vec!["downcase"; MAX_FILTER_CHAIN_DEPTH + 1].join(" | ");
        let expr = format!("{{{{ col | {deep_filters} }}}}");
        assert!(matches!(
            CompiledTemplate::parse(&expr),
            Err(TemplateParseError::FilterChainTooDeep { .. })
        ));
    }

    #[test]
    fn handles_escaped_quotes_and_escaped_backslashes_in_filter_args() {
        let tpl =
            CompiledTemplate::parse(r#"{{ col | replace: 'a\'b', "c\"d" | append: 'tail\\' }}"#)
                .expect("escaped quotes and backslashes should parse");
        assert_eq!(
            tpl.segments,
            vec![TemplateSegment::Placeholder(TemplatePlaceholder {
                column: "col".to_owned(),
                filters: vec![
                    TemplateFilter::Replace {
                        target: "a'b".to_owned(),
                        replacement: "c\"d".to_owned(),
                    },
                    TemplateFilter::Append {
                        suffix: r"tail\".to_owned(),
                    },
                ],
            })]
        );
    }

    #[test]
    fn ignores_quoted_delimiters_and_rejects_unquoted_control_tag_in_placeholder() {
        let tpl = CompiledTemplate::parse("{{ col | replace: '}}', '{%' }}")
            .expect("quoted delimiters should parse");
        assert_eq!(
            tpl.segments,
            vec![TemplateSegment::Placeholder(TemplatePlaceholder {
                column: "col".to_owned(),
                filters: vec![TemplateFilter::Replace {
                    target: "}}".to_owned(),
                    replacement: "{%".to_owned(),
                }],
            })]
        );

        assert_eq!(
            CompiledTemplate::parse("{{ col {% if true %} }}"),
            Err(TemplateParseError::ControlTagForbidden)
        );
    }

    #[test]
    fn handles_quoted_colons_and_commas() {
        let tpl = CompiledTemplate::parse("{{ col | replace: 'a:b,c', \"d,e:f\" }}")
            .expect("quoted colons and commas should parse");
        assert_eq!(
            tpl.segments,
            vec![TemplateSegment::Placeholder(TemplatePlaceholder {
                column: "col".to_owned(),
                filters: vec![TemplateFilter::Replace {
                    target: "a:b,c".to_owned(),
                    replacement: "d,e:f".to_owned(),
                }],
            })]
        );

        assert_eq!(find_unquoted_byte("'a:b':c", b':'), Some(5));
        assert_eq!(find_unquoted_byte(r#""a\":b":c"#, b':'), Some(7));
        assert_eq!(find_unquoted_byte("'a:b'", b':'), None);
    }

    #[test]
    fn handles_unterminated_quotes_and_trailing_backslash() {
        assert_eq!(
            CompiledTemplate::parse("{{ col | append: 'unterminated }}"),
            Err(TemplateParseError::UnclosedPlaceholder)
        );
        assert_eq!(
            CompiledTemplate::parse(r"{{ col | append: 'trailing\"),
            Err(TemplateParseError::UnclosedPlaceholder)
        );

        assert_eq!(
            split_unquoted("col | append: 'unterminated", b'|'),
            Err(TemplateParseError::InvalidFilterArgs {
                filter: String::from("expression"),
                reason: String::from("unterminated quoted string literal"),
            })
        );
        assert_eq!(
            split_unquoted(r"'trailing\", b','),
            Err(TemplateParseError::InvalidFilterArgs {
                filter: String::from("expression"),
                reason: String::from("unterminated quoted string literal"),
            })
        );

        assert_eq!(
            parse_filter_args("append", "'unterminated"),
            Err(TemplateParseError::InvalidFilterArgs {
                filter: String::from("append"),
                reason: String::from("unterminated quoted string argument"),
            })
        );

        assert_eq!(find_unquoted_byte(r"'a:\", b':'), None);
    }
}
