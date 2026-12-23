//! Path-targeted semi-structured masking for JSON (`json_mask`) and XML (`xml_mask`) columns.
//!
//! Parses each non-null string cell as JSON (via `serde_json`) or XML (via a clean-room bounded
//! DOM parser), evaluates ordered [`PathMaskRule`] entries, delegates matched leaf values to
//! existing deterministic `unbak-deid` scalar primitives (preserving `EntityBinding` consistency
//! for `tokenize`, `fake`, and `date_shift`), and serializes the result back to valid JSON or XML.
//!
//! Malformed rows never panic or leak raw cell bytes in error messages; they are handled strictly
//! according to [`ParseErrorFallback`].

use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::sync::Arc;

use arrow_array::builder::GenericStringBuilder;
use arrow_array::{Array, ArrayRef, GenericStringArray, OffsetSizeTrait};
use arrow_schema::DataType;
use serde_json::Value;
use unbak_core::{SecretBytes, Sensitive};
use unbak_policy::{
    ColumnRule, EntityType, GeneralizeMode, JsonPath, JsonPathSegment, ParseErrorFallback,
    PathMaskRule, XPath, XPathAxis, XPathNodeTest, XPathPredicate, XPathStep,
};
use unbak_types::LogicalType;

use crate::date_shift::{
    civil_from_days, compute_entity_day_offset_opt, days_from_civil, is_age_over_89,
    safe_harbor_over_89_bucket_day,
};
use crate::downcast;
use crate::entity::{EntityKeyColumn, EntityLinkMap};
use crate::error::{DeidError, Result};
use crate::fake::generate_fake_opt;
use crate::redact::{generalize_zip3_safe_harbor, redact_str};
use crate::tokenize::tokenize_str;

/// Maximum XML element nesting depth permitted by the clean-room DOM parser.
const MAX_XML_NESTING_DEPTH: usize = 128;

/// Maximum number of recursive path-traversal steps permitted per JSON or XML document across all
/// configured path rules before aborting with [`DeidError::TraversalBudgetExceeded`].
pub const MAX_PATH_TRAVERSAL_STEPS: usize = 100_000;

struct TraversalBudget {
    remaining: usize,
    max_steps: usize,
    format: SemiStructuredFormat,
    row_index: usize,
}

impl TraversalBudget {
    const fn new(max_steps: usize, format: SemiStructuredFormat, row_index: usize) -> Self {
        Self {
            remaining: max_steps,
            max_steps,
            format,
            row_index,
        }
    }

    fn consume_step(&mut self, column: &str) -> Result<()> {
        if self.remaining == 0 {
            return Err(DeidError::TraversalBudgetExceeded {
                column: column.to_owned(),
                format: self.format.as_str(),
                row_index: self.row_index,
                max_steps: self.max_steps,
            });
        }
        self.remaining -= 1;
        Ok(())
    }
}

/// Semi-structured document format targeted by [`mask_semi_structured_array`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SemiStructuredFormat {
    /// JSON document masked using `JSONPath` rules.
    Json,
    /// XML document masked using `XPath` rules.
    Xml,
}

impl SemiStructuredFormat {
    /// Static format label used in value-free diagnostics.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Json => "json",
            Self::Xml => "xml",
        }
    }
}

/// Apply path-targeted JSON or XML masking to an Arrow `Utf8` or `LargeUtf8` array.
///
/// # Errors
/// Returns [`DeidError`] if the array type is not `Utf8`/`LargeUtf8`, if a referenced key is
/// missing, if a path expression is invalid, if `entity_keys` length mismatches, or if a row
/// fails to parse with `on_parse_error == ParseErrorFallback::FailRun`.
#[allow(clippy::too_many_arguments)]
pub fn mask_semi_structured_array(
    column: &str,
    array: &dyn Array,
    format: SemiStructuredFormat,
    path_rules: &[PathMaskRule],
    on_parse_error: ParseErrorFallback,
    entity_type: &EntityType,
    entity_keys: Option<&[Option<Sensitive<String>>]>,
    keys: &BTreeMap<String, SecretBytes>,
    date_ref: i32,
    entity_links: Option<&EntityLinkMap>,
) -> Result<ArrayRef> {
    let key_col = entity_keys.map(EntityKeyColumn::from_slice);
    mask_semi_structured_array_with_keys(
        column,
        array,
        format,
        path_rules,
        on_parse_error,
        entity_type,
        key_col.as_ref(),
        None,
        keys,
        date_ref,
        entity_links,
    )
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn mask_semi_structured_array_with_keys(
    column: &str,
    array: &dyn Array,
    format: SemiStructuredFormat,
    path_rules: &[PathMaskRule],
    on_parse_error: ParseErrorFallback,
    entity_type: &EntityType,
    entity_keys: Option<&EntityKeyColumn<'_>>,
    row_indices: Option<&[usize]>,
    keys: &BTreeMap<String, SecretBytes>,
    date_ref: i32,
    entity_links: Option<&EntityLinkMap>,
) -> Result<ArrayRef> {
    let n = array.len();
    if let Some(ek) = entity_keys {
        let actual = row_indices.map_or_else(|| ek.len(), <[usize]>::len);
        if actual != n {
            return Err(DeidError::LengthMismatch {
                column: column.to_owned(),
                expected: n,
                actual,
            });
        }
    }

    let compiled_rules = compile_path_rules(column, format, path_rules)?;

    match array.data_type() {
        DataType::Utf8 => mask_string_array::<i32>(
            column,
            array,
            format,
            &compiled_rules,
            on_parse_error,
            entity_type,
            entity_keys,
            row_indices,
            keys,
            date_ref,
            entity_links,
        ),
        DataType::LargeUtf8 => mask_string_array::<i64>(
            column,
            array,
            format,
            &compiled_rules,
            on_parse_error,
            entity_type,
            entity_keys,
            row_indices,
            keys,
            date_ref,
            entity_links,
        ),
        other => Err(DeidError::UnsupportedType {
            column: column.to_owned(),
            operation: match format {
                SemiStructuredFormat::Json => "json_mask",
                SemiStructuredFormat::Xml => "xml_mask",
            },
            data_type: format!("{other:?}"),
        }),
    }
}

enum CompiledPath<'a> {
    Json(JsonPath, &'a ColumnRule),
    Xml(XPath, &'a ColumnRule),
}

fn compile_path_rules<'a>(
    column: &str,
    format: SemiStructuredFormat,
    path_rules: &'a [PathMaskRule],
) -> Result<Vec<CompiledPath<'a>>> {
    let mut out = Vec::with_capacity(path_rules.len());
    for pr in path_rules {
        match format {
            SemiStructuredFormat::Json => {
                let parsed = JsonPath::parse(&pr.path).map_err(|reason| {
                    unbak_policy::PolicyError::InvalidRule {
                        table: "<runtime>".to_owned(),
                        column: column.to_owned(),
                        reason,
                    }
                })?;
                out.push(CompiledPath::Json(parsed, pr.rule.as_ref()));
            }
            SemiStructuredFormat::Xml => {
                let parsed = XPath::parse(&pr.path).map_err(|reason| {
                    unbak_policy::PolicyError::InvalidRule {
                        table: "<runtime>".to_owned(),
                        column: column.to_owned(),
                        reason,
                    }
                })?;
                out.push(CompiledPath::Xml(parsed, pr.rule.as_ref()));
            }
        }
    }
    Ok(out)
}

struct RowTransformCtx<'a> {
    column: &'a str,
    entity_type: &'a EntityType,
    entity_key: Option<&'a str>,
    keys: &'a BTreeMap<String, SecretBytes>,
    date_ref: i32,
    entity_links: Option<&'a EntityLinkMap>,
}

enum DocumentMaskOutcome {
    Masked(String),
    Dropped,
    ParseError,
}

#[allow(clippy::too_many_arguments)]
fn mask_string_array<O: OffsetSizeTrait>(
    column: &str,
    array: &dyn Array,
    format: SemiStructuredFormat,
    compiled_rules: &[CompiledPath<'_>],
    on_parse_error: ParseErrorFallback,
    entity_type: &EntityType,
    entity_keys: Option<&EntityKeyColumn<'_>>,
    row_indices: Option<&[usize]>,
    keys: &BTreeMap<String, SecretBytes>,
    date_ref: i32,
    entity_links: Option<&EntityLinkMap>,
) -> Result<ArrayRef> {
    let op = match format {
        SemiStructuredFormat::Json => "json_mask",
        SemiStructuredFormat::Xml => "xml_mask",
    };
    let typed = downcast::<GenericStringArray<O>>(array, column, op)?;
    let n = typed.len();
    let mut builder = GenericStringBuilder::<O>::with_capacity(n, n.saturating_mul(64));

    for i in 0..n {
        if typed.is_null(i) {
            builder.append_null();
            continue;
        }
        let raw = typed.value(i);
        let key_row = row_indices
            .and_then(|rows| rows.get(i).copied())
            .unwrap_or(i);
        let entity_key = entity_keys.and_then(|ek| ek.get(key_row));
        let row_ctx = RowTransformCtx {
            column,
            entity_type,
            entity_key,
            keys,
            date_ref,
            entity_links,
        };

        let mut budget = TraversalBudget::new(MAX_PATH_TRAVERSAL_STEPS, format, i);
        let masked = match format {
            SemiStructuredFormat::Json => {
                mask_json_document(raw, compiled_rules, &row_ctx, &mut budget)
            }
            SemiStructuredFormat::Xml => {
                mask_xml_document(raw, compiled_rules, &row_ctx, &mut budget)
            }
        };

        match masked {
            Ok(DocumentMaskOutcome::Masked(serialized)) => builder.append_value(&serialized),
            Ok(DocumentMaskOutcome::Dropped) => builder.append_null(),
            Ok(DocumentMaskOutcome::ParseError) => match on_parse_error {
                ParseErrorFallback::Null => builder.append_null(),
                ParseErrorFallback::Redact => builder.append_value(redact_str(raw, '*', 0)),
                ParseErrorFallback::FailRun => {
                    return Err(DeidError::ParseError {
                        column: column.to_owned(),
                        format: format.as_str(),
                        row_index: i,
                    });
                }
                ParseErrorFallback::Keep => builder.append_value(raw),
            },
            Err(deid_err) => return Err(deid_err),
        }
    }

    Ok(Arc::new(builder.finish()))
}

// ---------------------------------------------------------------------------
// Leaf scalar delegation
// ---------------------------------------------------------------------------

enum LeafActionResult {
    Keep,
    Remove,
    Null,
    Replace(String),
}

fn apply_leaf_rule(
    raw_value: &str,
    rule: &ColumnRule,
    ctx: &RowTransformCtx<'_>,
) -> Result<LeafActionResult> {
    match rule {
        ColumnRule::Keep => Ok(LeafActionResult::Keep),
        ColumnRule::Drop => Ok(LeafActionResult::Remove),
        ColumnRule::Null => Ok(LeafActionResult::Null),
        ColumnRule::Redact {
            mask_char,
            keep_last,
        } => Ok(LeafActionResult::Replace(redact_str(
            raw_value, *mask_char, *keep_last,
        ))),
        ColumnRule::Tokenize {
            key_ref,
            format_preserving,
        } => {
            let key = lookup_key(ctx.keys, key_ref)?;
            Ok(LeafActionResult::Replace(tokenize_str(
                raw_value,
                ctx.entity_type,
                key,
                *format_preserving,
            )))
        }
        ColumnRule::Fake {
            key_ref,
            kind,
            link_group,
        } => {
            let key = lookup_key(ctx.keys, key_ref)?;
            let generated = generate_fake_opt(
                *kind,
                ctx.entity_type,
                ctx.entity_key,
                ctx.column,
                link_group.as_deref(),
                key,
            );
            Ok(LeafActionResult::Replace(generated))
        }
        ColumnRule::DateShift {
            key_ref,
            max_days,
            entity_type,
            generalize_over_89,
        } => {
            let key = lookup_key(ctx.keys, key_ref)?;
            let ent = entity_type.as_ref().unwrap_or(ctx.entity_type);
            let shifted = shift_iso_date_str(
                raw_value,
                ctx.column,
                ent,
                ctx.entity_key,
                key,
                *max_days,
                *generalize_over_89,
                ctx.date_ref,
                ctx.entity_links,
            )?;
            Ok(LeafActionResult::Replace(shifted))
        }
        ColumnRule::Generalize { mode } => Ok(LeafActionResult::Replace(generalize_leaf_str(
            raw_value, *mode,
        ))),
        ColumnRule::Cast(target) => Ok(LeafActionResult::Replace(cast_leaf_str(raw_value, target))),
        ColumnRule::JsonMask { .. } | ColumnRule::XmlMask { .. } => {
            Err(DeidError::Policy(unbak_policy::PolicyError::InvalidRule {
                table: "<runtime>".to_owned(),
                column: ctx.column.to_owned(),
                reason: "nested json_mask/xml_mask is forbidden".to_owned(),
            }))
        }
    }
}

fn lookup_key<'a>(
    keys: &'a BTreeMap<String, SecretBytes>,
    key_ref: &str,
) -> Result<&'a SecretBytes> {
    keys.get(key_ref).ok_or_else(|| DeidError::MissingKey {
        key_ref: key_ref.to_owned(),
    })
}

#[allow(clippy::too_many_arguments)]
fn shift_iso_date_str(
    raw: &str,
    column: &str,
    entity_type: &EntityType,
    entity_key: Option<&str>,
    key: &SecretBytes,
    max_days: u16,
    generalize_over_89: bool,
    date_ref: i32,
    entity_links: Option<&EntityLinkMap>,
) -> Result<String> {
    let trimmed = raw.trim();
    let Some((date_part, suffix)) = split_iso_date_prefix(trimmed) else {
        return Ok(redact_str(raw, '*', 0));
    };
    let Some((year, month, day)) = parse_yyyy_mm_dd(date_part) else {
        return Ok(redact_str(raw, '*', 0));
    };
    let days = days_from_civil(year, month, day);
    let shifted_days = if generalize_over_89 && is_age_over_89(days, date_ref) {
        safe_harbor_over_89_bucket_day(date_ref)
    } else {
        let offset =
            compute_entity_day_offset_opt(entity_type, entity_key, key, max_days, entity_links);
        days.checked_add(offset)
            .ok_or_else(|| DeidError::DateOverflow {
                column: column.to_owned(),
            })?
    };
    let (sy, sm, sd) = civil_from_days(shifted_days);
    let mut out = String::with_capacity(10 + suffix.len());
    let _ = write!(out, "{sy:04}-{sm:02}-{sd:02}{suffix}");
    Ok(out)
}

fn split_iso_date_prefix(s: &str) -> Option<(&str, &str)> {
    if s.len() < 10 {
        return None;
    }
    let prefix = s.get(..10)?;
    let rest = s.get(10..)?;
    if rest.is_empty() || rest.starts_with('T') || rest.starts_with(' ') {
        Some((prefix, rest))
    } else {
        None
    }
}

fn parse_yyyy_mm_dd(s: &str) -> Option<(i32, u32, u32)> {
    let bytes = s.as_bytes();
    if bytes.len() != 10 || bytes.get(4) != Some(&b'-') || bytes.get(7) != Some(&b'-') {
        return None;
    }
    let y: i32 = s.get(0..4)?.parse().ok()?;
    let m: u32 = s.get(5..7)?.parse().ok()?;
    let d: u32 = s.get(8..10)?.parse().ok()?;
    if !(1..=12).contains(&m) || !(1..=31).contains(&d) {
        return None;
    }
    Some((y, m, d))
}

fn generalize_leaf_str(raw: &str, mode: GeneralizeMode) -> String {
    match mode {
        GeneralizeMode::Zip3SafeHarbor => generalize_zip3_safe_harbor(raw),
        GeneralizeMode::YearOnly => {
            if let Some((date_part, _)) = split_iso_date_prefix(raw.trim())
                && let Some((year, _, _)) = parse_yyyy_mm_dd(date_part)
            {
                return format!("{year:04}-01-01");
            }
            redact_str(raw, '*', 0)
        }
        GeneralizeMode::Bucket(width) => {
            let trimmed = raw.trim();
            if let Ok(v) = trimmed.parse::<i64>() {
                v.div_euclid(width).saturating_mul(width).to_string()
            } else if let Ok(f) = trimmed.parse::<f64>() {
                if f.is_finite() {
                    #[allow(clippy::cast_precision_loss)]
                    let w = width as f64;
                    ((f / w).floor() * w).to_string()
                } else {
                    redact_str(raw, '*', 0)
                }
            } else {
                redact_str(raw, '*', 0)
            }
        }
    }
}

fn cast_leaf_str(raw: &str, target: &LogicalType) -> String {
    let trimmed = raw.trim();
    match target {
        LogicalType::Boolean => match trimmed.to_ascii_lowercase().as_str() {
            "true" | "1" | "yes" => "true".to_owned(),
            "false" | "0" | "no" => "false".to_owned(),
            _ => raw.to_owned(),
        },
        LogicalType::Int8
        | LogicalType::Int16
        | LogicalType::Int32
        | LogicalType::Int64
        | LogicalType::UInt8 => trimmed
            .parse::<i64>()
            .map_or_else(|_| raw.to_owned(), |v| v.to_string()),
        LogicalType::Float32 | LogicalType::Float64 => trimmed
            .parse::<f64>()
            .map_or_else(|_| raw.to_owned(), |v| v.to_string()),
        _ => raw.to_owned(),
    }
}

// ---------------------------------------------------------------------------
// JSON masking
// ---------------------------------------------------------------------------

/// Mask a JSON document string. `Err` is a fatal de-id error (e.g. missing key or traversal budget
/// exceeded); `Ok(DocumentMaskOutcome::ParseError)` indicates malformed JSON triggering
/// `on_parse_error`.
fn mask_json_document(
    raw: &str,
    compiled_rules: &[CompiledPath<'_>],
    ctx: &RowTransformCtx<'_>,
    budget: &mut TraversalBudget,
) -> Result<DocumentMaskOutcome> {
    let Ok(mut doc) = serde_json::from_str::<Value>(raw) else {
        return Ok(DocumentMaskOutcome::ParseError);
    };

    for compiled in compiled_rules {
        if let CompiledPath::Json(path, rule) = compiled {
            apply_json_segments(&mut doc, path.segments(), rule, ctx, budget)?;
        }
    }

    match serde_json::to_string(&doc) {
        Ok(serialized) => Ok(DocumentMaskOutcome::Masked(serialized)),
        Err(_) => Ok(DocumentMaskOutcome::ParseError),
    }
}

fn apply_json_segments(
    node: &mut Value,
    segments: &[JsonPathSegment],
    rule: &ColumnRule,
    ctx: &RowTransformCtx<'_>,
    budget: &mut TraversalBudget,
) -> Result<()> {
    budget.consume_step(ctx.column)?;

    let Some((first, rest)) = segments.split_first() else {
        return Ok(());
    };

    if rest.is_empty() {
        return apply_json_terminal(node, first, rule, ctx, budget);
    }

    match first {
        JsonPathSegment::Field(name) => {
            if let Value::Object(map) = node
                && let Some(child) = map.get_mut(name)
            {
                apply_json_segments(child, rest, rule, ctx, budget)?;
            }
        }
        JsonPathSegment::Index(idx) => {
            if let Value::Array(arr) = node
                && let Some(child) = arr.get_mut(*idx)
            {
                apply_json_segments(child, rest, rule, ctx, budget)?;
            }
        }
        JsonPathSegment::Wildcard => match node {
            Value::Object(map) => {
                for child in map.values_mut() {
                    apply_json_segments(child, rest, rule, ctx, budget)?;
                }
            }
            Value::Array(arr) => {
                for child in arr.iter_mut() {
                    apply_json_segments(child, rest, rule, ctx, budget)?;
                }
            }
            _ => {}
        },
        JsonPathSegment::RecursiveField(name) => match node {
            Value::Object(map) => {
                for (k, child) in map.iter_mut() {
                    if k == name {
                        apply_json_segments(child, rest, rule, ctx, budget)?;
                    }
                    apply_json_segments(child, segments, rule, ctx, budget)?;
                }
            }
            Value::Array(arr) => {
                for child in arr.iter_mut() {
                    apply_json_segments(child, segments, rule, ctx, budget)?;
                }
            }
            _ => {}
        },
        JsonPathSegment::RecursiveWildcard => match node {
            Value::Object(map) => {
                for child in map.values_mut() {
                    apply_json_segments(child, rest, rule, ctx, budget)?;
                    apply_json_segments(child, segments, rule, ctx, budget)?;
                }
            }
            Value::Array(arr) => {
                for child in arr.iter_mut() {
                    apply_json_segments(child, rest, rule, ctx, budget)?;
                    apply_json_segments(child, segments, rule, ctx, budget)?;
                }
            }
            _ => {}
        },
    }
    Ok(())
}

fn apply_json_terminal(
    node: &mut Value,
    segment: &JsonPathSegment,
    rule: &ColumnRule,
    ctx: &RowTransformCtx<'_>,
    budget: &mut TraversalBudget,
) -> Result<()> {
    budget.consume_step(ctx.column)?;

    match segment {
        JsonPathSegment::Field(name) => {
            if let Value::Object(map) = node
                && let Some(target) = map.get_mut(name)
                && mutate_json_leaf(target, rule, ctx)?
            {
                map.remove(name);
            }
        }
        JsonPathSegment::Index(idx) => {
            if let Value::Array(arr) = node
                && let Some(target) = arr.get_mut(*idx)
                && mutate_json_leaf(target, rule, ctx)?
            {
                arr.remove(*idx);
            }
        }
        JsonPathSegment::Wildcard => match node {
            Value::Object(map) => {
                let mut to_remove = Vec::new();
                for (k, v) in map.iter_mut() {
                    if mutate_json_leaf(v, rule, ctx)? {
                        to_remove.push(k.clone());
                    }
                }
                for k in to_remove {
                    map.remove(&k);
                }
            }
            Value::Array(arr) => {
                let mut keep = Vec::with_capacity(arr.len());
                for mut item in arr.drain(..) {
                    if !mutate_json_leaf(&mut item, rule, ctx)? {
                        keep.push(item);
                    }
                }
                *arr = keep;
            }
            _ => {}
        },
        JsonPathSegment::RecursiveField(name) => match node {
            Value::Object(map) => {
                let mut to_remove = Vec::new();
                for (k, v) in map.iter_mut() {
                    if k == name && mutate_json_leaf(v, rule, ctx)? {
                        to_remove.push(k.clone());
                        continue;
                    }
                    apply_json_terminal(v, segment, rule, ctx, budget)?;
                }
                for k in to_remove {
                    map.remove(&k);
                }
            }
            Value::Array(arr) => {
                for item in arr.iter_mut() {
                    apply_json_terminal(item, segment, rule, ctx, budget)?;
                }
            }
            _ => {}
        },
        JsonPathSegment::RecursiveWildcard => match node {
            Value::Object(map) => {
                let mut to_remove = Vec::new();
                for (k, v) in map.iter_mut() {
                    if matches!(v, Value::Object(_) | Value::Array(_)) {
                        apply_json_terminal(v, segment, rule, ctx, budget)?;
                    } else if mutate_json_leaf(v, rule, ctx)? {
                        to_remove.push(k.clone());
                    }
                }
                for k in to_remove {
                    map.remove(&k);
                }
            }
            Value::Array(arr) => {
                let mut keep = Vec::with_capacity(arr.len());
                for mut item in arr.drain(..) {
                    if matches!(item, Value::Object(_) | Value::Array(_)) {
                        apply_json_terminal(&mut item, segment, rule, ctx, budget)?;
                        keep.push(item);
                    } else if !mutate_json_leaf(&mut item, rule, ctx)? {
                        keep.push(item);
                    }
                }
                *arr = keep;
            }
            _ => {}
        },
    }
    Ok(())
}

/// Mutate a JSON leaf value in place. Returns `true` if the entry should be removed (`Drop`).
fn mutate_json_leaf(val: &mut Value, rule: &ColumnRule, ctx: &RowTransformCtx<'_>) -> Result<bool> {
    if matches!(rule, ColumnRule::Drop) {
        return Ok(true);
    }
    if matches!(rule, ColumnRule::Null) {
        *val = Value::Null;
        return Ok(false);
    }
    let raw_str = match val {
        Value::String(s) => s.clone(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        Value::Null | Value::Array(_) | Value::Object(_) => return Ok(false),
    };

    match apply_leaf_rule(&raw_str, rule, ctx)? {
        LeafActionResult::Keep => Ok(false),
        LeafActionResult::Remove => Ok(true),
        LeafActionResult::Null => {
            *val = Value::Null;
            Ok(false)
        }
        LeafActionResult::Replace(replaced) => {
            if let ColumnRule::Generalize {
                mode: GeneralizeMode::Bucket(_),
            } = rule
                && matches!(val, Value::Number(_))
                && let Ok(n) = replaced.parse::<i64>()
            {
                *val = Value::Number(n.into());
                return Ok(false);
            }
            *val = Value::String(replaced);
            Ok(false)
        }
    }
}

// ---------------------------------------------------------------------------
// Clean-room bounded XML DOM parser, XPath evaluator, and serializer
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct XmlDocument {
    prolog: Vec<XmlPrologItem>,
    root: XmlElement,
}

#[derive(Debug, Clone)]
enum XmlPrologItem {
    ProcessingInstruction(String),
    Comment(String),
}

#[derive(Debug, Clone)]
struct XmlElement {
    name: String,
    attrs: Vec<(String, String)>,
    children: Vec<XmlNode>,
    self_closing: bool,
}

#[derive(Debug, Clone)]
enum XmlNode {
    Element(XmlElement),
    Text(String),
    CData(String),
    Comment(String),
}

fn mask_xml_document(
    raw: &str,
    compiled_rules: &[CompiledPath<'_>],
    ctx: &RowTransformCtx<'_>,
    budget: &mut TraversalBudget,
) -> Result<DocumentMaskOutcome> {
    let Ok(mut doc) = parse_xml_document(raw) else {
        return Ok(DocumentMaskOutcome::ParseError);
    };

    for compiled in compiled_rules {
        if let CompiledPath::Xml(xpath, rule) = compiled
            && apply_xpath_to_root(&mut doc.root, xpath.steps(), rule, ctx, budget)?
        {
            return Ok(DocumentMaskOutcome::Dropped);
        }
    }

    Ok(DocumentMaskOutcome::Masked(serialize_xml_document(
        &doc,
        raw.len(),
    )))
}

struct XmlParser<'a> {
    input: &'a str,
    pos: usize,
}

impl<'a> XmlParser<'a> {
    const fn new(input: &'a str) -> Self {
        Self { input, pos: 0 }
    }

    fn rest(&self) -> &'a str {
        self.input.get(self.pos..).unwrap_or("")
    }

    fn skip_ws(&mut self) {
        while let Some(b) = self.input.as_bytes().get(self.pos).copied() {
            if matches!(b, b' ' | b'\t' | b'\r' | b'\n') {
                self.pos += 1;
            } else {
                break;
            }
        }
    }

    fn starts_with(&self, prefix: &str) -> bool {
        self.rest().starts_with(prefix)
    }

    fn consume_literal(&mut self, lit: &str) -> bool {
        if self.starts_with(lit) {
            self.pos += lit.len();
            true
        } else {
            false
        }
    }

    fn parse_name_str(&mut self) -> std::result::Result<&'a str, ()> {
        let bytes = self.input.as_bytes();
        let first = bytes.get(self.pos).copied().ok_or(())?;
        if !(first.is_ascii_alphabetic() || first == b'_') {
            return Err(());
        }
        let start = self.pos;
        self.pos += 1;
        while let Some(b) = bytes.get(self.pos).copied() {
            if b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b':') {
                self.pos += 1;
            } else {
                break;
            }
        }
        self.input.get(start..self.pos).ok_or(())
    }

    fn parse_name(&mut self) -> std::result::Result<String, ()> {
        self.parse_name_str().map(str::to_owned)
    }

    fn parse_until(&mut self, delim: &str) -> std::result::Result<String, ()> {
        let idx = self.rest().find(delim).ok_or(())?;
        let content = self.rest().get(..idx).ok_or(())?.to_owned();
        self.pos += idx + delim.len();
        Ok(content)
    }

    fn parse_attr_value(&mut self) -> std::result::Result<String, ()> {
        let quote = self.input.as_bytes().get(self.pos).copied().ok_or(())?;
        if quote != b'"' && quote != b'\'' {
            return Err(());
        }
        self.pos += 1;
        let quote_ch = quote as char;
        let idx = self.rest().find(quote_ch).ok_or(())?;
        let raw_val = self.rest().get(..idx).ok_or(())?;
        if raw_val.contains('<') {
            return Err(());
        }
        let decoded = decode_xml_entities(raw_val)?;
        self.pos += idx + 1;
        Ok(decoded)
    }

    fn parse_element(&mut self, depth: usize) -> std::result::Result<XmlElement, ()> {
        if depth > MAX_XML_NESTING_DEPTH {
            return Err(());
        }
        if !self.consume_literal("<") {
            return Err(());
        }
        let name = self.parse_name()?;
        let mut attrs = Vec::new();
        loop {
            let before_ws = self.pos;
            self.skip_ws();
            if self.consume_literal("/>") {
                return Ok(XmlElement {
                    name,
                    attrs,
                    children: Vec::new(),
                    self_closing: true,
                });
            }
            if self.consume_literal(">") {
                break;
            }
            if self.pos == before_ws {
                return Err(());
            }
            let attr_name = self.parse_name()?;
            self.skip_ws();
            if !self.consume_literal("=") {
                return Err(());
            }
            self.skip_ws();
            let attr_val = self.parse_attr_value()?;
            attrs.push((attr_name, attr_val));
        }

        let mut children = Vec::new();
        loop {
            if self.rest().is_empty() {
                return Err(());
            }
            if self.consume_literal("</") {
                let close_name = self.parse_name_str()?;
                self.skip_ws();
                if close_name != name.as_str() || !self.consume_literal(">") {
                    return Err(());
                }
                return Ok(XmlElement {
                    name,
                    attrs,
                    children,
                    self_closing: false,
                });
            }
            if self.consume_literal("<!--") {
                let comment = self.parse_until("-->")?;
                children.push(XmlNode::Comment(comment));
            } else if self.consume_literal("<![CDATA[") {
                let cdata = self.parse_until("]]>")?;
                children.push(XmlNode::CData(cdata));
            } else if self.starts_with("<") {
                let child = self.parse_element(depth + 1)?;
                children.push(XmlNode::Element(child));
            } else {
                let next_lt = self.rest().find('<').ok_or(())?;
                let raw_text = self.rest().get(..next_lt).ok_or(())?;
                let decoded = decode_xml_entities(raw_text)?;
                self.pos += next_lt;
                children.push(XmlNode::Text(decoded));
            }
        }
    }
}

fn parse_xml_document(raw: &str) -> std::result::Result<XmlDocument, ()> {
    let mut parser = XmlParser::new(raw);
    let mut prolog = Vec::new();

    loop {
        parser.skip_ws();
        if parser.consume_literal("<?") {
            let pi = parser.parse_until("?>")?;
            prolog.push(XmlPrologItem::ProcessingInstruction(pi));
        } else if parser.consume_literal("<!--") {
            let comment = parser.parse_until("-->")?;
            prolog.push(XmlPrologItem::Comment(comment));
        } else {
            break;
        }
    }

    let root = parser.parse_element(0)?;
    loop {
        parser.skip_ws();
        if parser.consume_literal("<!--") {
            let _ = parser.parse_until("-->")?;
        } else {
            break;
        }
    }
    if !parser.rest().is_empty() {
        return Err(());
    }
    Ok(XmlDocument { prolog, root })
}

fn decode_xml_entities(raw: &str) -> std::result::Result<String, ()> {
    if !raw.contains('&') {
        return Ok(raw.to_owned());
    }
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(amp) = rest.find('&') {
        out.push_str(rest.get(..amp).ok_or(())?);
        let after_amp = rest.get(amp + 1..).ok_or(())?;
        let semi = after_amp.find(';').ok_or(())?;
        let entity = after_amp.get(..semi).ok_or(())?;
        match entity {
            "amp" => out.push('&'),
            "lt" => out.push('<'),
            "gt" => out.push('>'),
            "quot" => out.push('"'),
            "apos" => out.push('\''),
            num if num.starts_with("#x") || num.starts_with("#X") => {
                let hex_part = num.get(2..).ok_or(())?;
                let code = u32::from_str_radix(hex_part, 16).map_err(|_| ())?;
                let ch = char::from_u32(code).ok_or(())?;
                out.push(ch);
            }
            num if num.starts_with('#') => {
                let dec_part = num.get(1..).ok_or(())?;
                let code = dec_part.parse::<u32>().map_err(|_| ())?;
                let ch = char::from_u32(code).ok_or(())?;
                out.push(ch);
            }
            _ => return Err(()),
        }
        rest = after_amp.get(semi + 1..).ok_or(())?;
    }
    out.push_str(rest);
    Ok(out)
}

fn escape_xml_text(raw: &str, out: &mut String) {
    for ch in raw.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            other => out.push(other),
        }
    }
}

fn escape_xml_attr(raw: &str, out: &mut String) {
    for ch in raw.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            other => out.push(other),
        }
    }
}

fn serialize_xml_document(doc: &XmlDocument, capacity_hint: usize) -> String {
    let mut out = String::with_capacity(capacity_hint);
    for item in &doc.prolog {
        match item {
            XmlPrologItem::ProcessingInstruction(pi) => {
                out.push_str("<?");
                out.push_str(pi);
                out.push_str("?>");
            }
            XmlPrologItem::Comment(c) => {
                out.push_str("<!--");
                out.push_str(c);
                out.push_str("-->");
            }
        }
    }
    serialize_xml_element(&doc.root, &mut out);
    out
}

fn serialize_xml_element(elem: &XmlElement, out: &mut String) {
    out.push('<');
    out.push_str(&elem.name);
    for (k, v) in &elem.attrs {
        out.push(' ');
        out.push_str(k);
        out.push_str("=\"");
        escape_xml_attr(v, out);
        out.push('"');
    }
    if elem.self_closing && elem.children.is_empty() {
        out.push_str("/>");
        return;
    }
    out.push('>');
    for child in &elem.children {
        match child {
            XmlNode::Element(e) => serialize_xml_element(e, out),
            XmlNode::Text(t) => escape_xml_text(t, out),
            XmlNode::CData(c) => {
                out.push_str("<![CDATA[");
                out.push_str(c);
                out.push_str("]]>");
            }
            XmlNode::Comment(c) => {
                out.push_str("<!--");
                out.push_str(c);
                out.push_str("-->");
            }
        }
    }
    out.push_str("</");
    out.push_str(&elem.name);
    out.push('>');
}

fn element_matches_test(elem: &XmlElement, test: &XPathNodeTest) -> bool {
    match test {
        XPathNodeTest::Element(name) => elem.name == *name,
        XPathNodeTest::AnyElement => true,
        _ => false,
    }
}

fn element_matches_predicate(
    elem: &XmlElement,
    pred: Option<&XPathPredicate>,
    match_ordinal_1based: usize,
) -> bool {
    match pred {
        None => true,
        Some(XPathPredicate::Position(pos)) => match_ordinal_1based == *pos,
        Some(XPathPredicate::AttrEquals { name, value }) => {
            elem.attrs.iter().any(|(k, v)| k == name && v == value)
        }
    }
}

/// Apply an `XPath` rule starting at the XML document root. Returns `true` if the root element
/// itself should be dropped (emitting SQL `NULL` for the document).
fn apply_xpath_to_root(
    root: &mut XmlElement,
    steps: &[XPathStep],
    rule: &ColumnRule,
    ctx: &RowTransformCtx<'_>,
    budget: &mut TraversalBudget,
) -> Result<bool> {
    budget.consume_step(ctx.column)?;

    let Some((first, rest)) = steps.split_first() else {
        return Ok(false);
    };

    match first.axis {
        XPathAxis::Child => {
            if element_matches_test(root, &first.test)
                && element_matches_predicate(root, first.predicate.as_ref(), 1)
            {
                if rest.is_empty() {
                    return mutate_xml_element_leaf(root, rule, ctx);
                }
                apply_xpath_children(root, rest, rule, ctx, budget)?;
            }
        }
        XPathAxis::Descendant => {
            if element_matches_test(root, &first.test)
                && element_matches_predicate(root, first.predicate.as_ref(), 1)
            {
                if rest.is_empty() {
                    if mutate_xml_element_leaf(root, rule, ctx)? {
                        return Ok(true);
                    }
                } else {
                    apply_xpath_children(root, rest, rule, ctx, budget)?;
                }
            }
            apply_xpath_descendants(root, steps, rule, ctx, budget)?;
        }
    }
    Ok(false)
}

fn apply_xpath_children(
    parent: &mut XmlElement,
    steps: &[XPathStep],
    rule: &ColumnRule,
    ctx: &RowTransformCtx<'_>,
    budget: &mut TraversalBudget,
) -> Result<()> {
    budget.consume_step(ctx.column)?;

    let Some((first, rest)) = steps.split_first() else {
        return Ok(());
    };

    match &first.test {
        XPathNodeTest::Attribute(attr_name) => {
            mutate_xml_attributes(parent, Some(attr_name.as_str()), rule, ctx)?;
            if first.axis == XPathAxis::Descendant {
                for child in &mut parent.children {
                    if let XmlNode::Element(elem) = child {
                        apply_xpath_children(elem, steps, rule, ctx, budget)?;
                    }
                }
            }
            return Ok(());
        }
        XPathNodeTest::AnyAttribute => {
            mutate_xml_attributes(parent, None, rule, ctx)?;
            if first.axis == XPathAxis::Descendant {
                for child in &mut parent.children {
                    if let XmlNode::Element(elem) = child {
                        apply_xpath_children(elem, steps, rule, ctx, budget)?;
                    }
                }
            }
            return Ok(());
        }
        XPathNodeTest::Text => {
            if mutate_xml_element_leaf(parent, rule, ctx)? {
                parent
                    .children
                    .retain(|c| !matches!(c, XmlNode::Text(_) | XmlNode::CData(_)));
            }
            if first.axis == XPathAxis::Descendant {
                for child in &mut parent.children {
                    if let XmlNode::Element(elem) = child {
                        apply_xpath_children(elem, steps, rule, ctx, budget)?;
                    }
                }
            }
            return Ok(());
        }
        XPathNodeTest::Element(_) | XPathNodeTest::AnyElement => {}
    }

    match first.axis {
        XPathAxis::Child => {
            let mut ordinal = 0_usize;
            if rest.is_empty() && matches!(rule, ColumnRule::Drop) {
                parent.children.retain_mut(|child| {
                    if let XmlNode::Element(elem) = child
                        && element_matches_test(elem, &first.test)
                    {
                        ordinal += 1;
                        if element_matches_predicate(elem, first.predicate.as_ref(), ordinal) {
                            return false;
                        }
                    }
                    true
                });
            } else {
                for child in &mut parent.children {
                    if let XmlNode::Element(elem) = child
                        && element_matches_test(elem, &first.test)
                    {
                        ordinal += 1;
                        if element_matches_predicate(elem, first.predicate.as_ref(), ordinal) {
                            if rest.is_empty() {
                                let _ = mutate_xml_element_leaf(elem, rule, ctx)?;
                            } else {
                                apply_xpath_children(elem, rest, rule, ctx, budget)?;
                            }
                        }
                    }
                }
            }
        }
        XPathAxis::Descendant => {
            apply_xpath_descendants(parent, steps, rule, ctx, budget)?;
        }
    }
    Ok(())
}

fn apply_xpath_descendants(
    parent: &mut XmlElement,
    steps: &[XPathStep],
    rule: &ColumnRule,
    ctx: &RowTransformCtx<'_>,
    budget: &mut TraversalBudget,
) -> Result<()> {
    budget.consume_step(ctx.column)?;

    let Some((first, rest)) = steps.split_first() else {
        return Ok(());
    };

    let mut ordinal = 0_usize;
    if rest.is_empty() && matches!(rule, ColumnRule::Drop) {
        let mut first_err: Option<DeidError> = None;
        parent.children.retain_mut(|child| {
            if first_err.is_some() {
                return true;
            }
            if let XmlNode::Element(elem) = child {
                if element_matches_test(elem, &first.test) {
                    ordinal += 1;
                    if element_matches_predicate(elem, first.predicate.as_ref(), ordinal) {
                        return false;
                    }
                }
                if let Err(err) = apply_xpath_descendants(elem, steps, rule, ctx, budget) {
                    first_err = Some(err);
                }
            }
            true
        });
        if let Some(err) = first_err {
            return Err(err);
        }
    } else {
        for child in &mut parent.children {
            if let XmlNode::Element(elem) = child {
                if element_matches_test(elem, &first.test) {
                    ordinal += 1;
                    if element_matches_predicate(elem, first.predicate.as_ref(), ordinal) {
                        if rest.is_empty() {
                            let _ = mutate_xml_element_leaf(elem, rule, ctx)?;
                        } else {
                            apply_xpath_children(elem, rest, rule, ctx, budget)?;
                        }
                    }
                }
                apply_xpath_descendants(elem, steps, rule, ctx, budget)?;
            }
        }
    }
    Ok(())
}

fn mutate_xml_attributes(
    elem: &mut XmlElement,
    target_attr: Option<&str>,
    rule: &ColumnRule,
    ctx: &RowTransformCtx<'_>,
) -> Result<()> {
    if matches!(rule, ColumnRule::Drop | ColumnRule::Null) {
        elem.attrs
            .retain(|(k, _)| target_attr.is_some_and(|t| t != k));
        return Ok(());
    }
    for (k, v) in &mut elem.attrs {
        if target_attr.is_none_or(|t| t == k)
            && let LeafActionResult::Replace(replaced) = apply_leaf_rule(v, rule, ctx)?
        {
            *v = replaced;
        }
    }
    Ok(())
}

/// Mutate an XML element's leaf text content. Returns `true` if the element should be dropped.
fn mutate_xml_element_leaf(
    elem: &mut XmlElement,
    rule: &ColumnRule,
    ctx: &RowTransformCtx<'_>,
) -> Result<bool> {
    if matches!(rule, ColumnRule::Drop) {
        return Ok(true);
    }
    if matches!(rule, ColumnRule::Null) {
        elem.children
            .retain(|c| !matches!(c, XmlNode::Text(_) | XmlNode::CData(_)));
        return Ok(false);
    }

    let mut text = String::new();
    for child in &elem.children {
        match child {
            XmlNode::Text(t) | XmlNode::CData(t) => text.push_str(t),
            _ => {}
        }
    }
    if text.is_empty() {
        return Ok(false);
    }

    match apply_leaf_rule(&text, rule, ctx)? {
        LeafActionResult::Keep => Ok(false),
        LeafActionResult::Remove => Ok(true),
        LeafActionResult::Null => {
            elem.children
                .retain(|c| !matches!(c, XmlNode::Text(_) | XmlNode::CData(_)));
            Ok(false)
        }
        LeafActionResult::Replace(replaced) => {
            elem.children
                .retain(|c| !matches!(c, XmlNode::Text(_) | XmlNode::CData(_)));
            elem.children.push(XmlNode::Text(replaced));
            elem.self_closing = false;
            Ok(false)
        }
    }
}

#[cfg(test)]
mod tests {
    use arrow_array::StringArray;
    use unbak_policy::FakeKind;

    use super::*;
    use crate::date_shift::DEFAULT_REFERENCE_DATE_DAYS;

    fn test_keys() -> BTreeMap<String, SecretBytes> {
        let mut map = BTreeMap::new();
        map.insert("k-tok".to_owned(), SecretBytes::new([0x11_u8; 32]));
        map.insert("k-fake".to_owned(), SecretBytes::new([0x22_u8; 32]));
        map.insert("k-shift".to_owned(), SecretBytes::new([0x33_u8; 32]));
        map
    }

    #[test]
    fn json_mask_transforms_nested_leaves_and_preserves_untargeted_fields() {
        let payload = r#"{"patient":{"mrn":"84920194","full_name":"Elena Rostova","dob":"1984-03-19"},"diagnosis_code":"J06.9"}"#;
        let arr = StringArray::from(vec![Some(payload), Some(payload), None]);
        let entity_keys = vec![
            Some(Sensitive::new("P-100".to_owned())),
            Some(Sensitive::new("P-100".to_owned())),
            None,
        ];
        let rules = vec![
            PathMaskRule {
                path: "$.patient.mrn".to_owned(),
                rule: Box::new(ColumnRule::Tokenize {
                    key_ref: "k-tok".to_owned(),
                    format_preserving: true,
                }),
            },
            PathMaskRule {
                path: "$.patient.full_name".to_owned(),
                rule: Box::new(ColumnRule::Fake {
                    key_ref: "k-fake".to_owned(),
                    kind: FakeKind::FullName,
                    link_group: None,
                }),
            },
            PathMaskRule {
                path: "$.patient.dob".to_owned(),
                rule: Box::new(ColumnRule::DateShift {
                    key_ref: "k-shift".to_owned(),
                    max_days: 180,
                    entity_type: None,
                    generalize_over_89: false,
                }),
            },
        ];

        let out = mask_semi_structured_array(
            "payload_json",
            &arr,
            SemiStructuredFormat::Json,
            &rules,
            ParseErrorFallback::Null,
            &EntityType::Patient,
            Some(&entity_keys),
            &test_keys(),
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect("json mask succeeds");

        let out_str = out.as_any().downcast_ref::<StringArray>().expect("utf8");
        assert!(out_str.is_null(2));
        // Deterministic entity-key consistency across rows.
        assert_eq!(out_str.value(0), out_str.value(1));

        let parsed: Value = serde_json::from_str(out_str.value(0)).expect("valid json output");
        assert_eq!(parsed["diagnosis_code"], "J06.9");
        assert_ne!(parsed["patient"]["mrn"], "84920194");
        assert_eq!(parsed["patient"]["mrn"].as_str().expect("str").len(), 8);
        assert_ne!(parsed["patient"]["full_name"], "Elena Rostova");
        assert_ne!(parsed["patient"]["dob"], "1984-03-19");
    }

    #[test]
    fn xml_mask_transforms_elements_and_attributes_and_preserves_structure() {
        let xml = r#"<?xml version="1.0"?><encounter><patient mrn="84920194"><full_name>Elena Rostova</full_name><ssn>123-45-6789</ssn></patient><diagnosis_code>J06.9</diagnosis_code></encounter>"#;
        let arr = StringArray::from(vec![Some(xml)]);
        let entity_keys = vec![Some(Sensitive::new("P-100".to_owned()))];
        let rules = vec![
            PathMaskRule {
                path: "//patient/@mrn".to_owned(),
                rule: Box::new(ColumnRule::Tokenize {
                    key_ref: "k-tok".to_owned(),
                    format_preserving: true,
                }),
            },
            PathMaskRule {
                path: "//patient/full_name".to_owned(),
                rule: Box::new(ColumnRule::Fake {
                    key_ref: "k-fake".to_owned(),
                    kind: FakeKind::FullName,
                    link_group: None,
                }),
            },
            PathMaskRule {
                path: "//patient/ssn".to_owned(),
                rule: Box::new(ColumnRule::Redact {
                    mask_char: '*',
                    keep_last: 4,
                }),
            },
        ];

        let out = mask_semi_structured_array(
            "clinical_xml",
            &arr,
            SemiStructuredFormat::Xml,
            &rules,
            ParseErrorFallback::Null,
            &EntityType::Patient,
            Some(&entity_keys),
            &test_keys(),
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect("xml mask succeeds");

        let out_str = out.as_any().downcast_ref::<StringArray>().expect("utf8");
        let rendered = out_str.value(0);
        assert!(rendered.starts_with(r#"<?xml version="1.0"?>"#));
        assert!(rendered.contains("<diagnosis_code>J06.9</diagnosis_code>"));
        assert!(rendered.contains("<ssn>***-**-6789</ssn>"));
        assert!(!rendered.contains("84920194"));
        assert!(!rendered.contains("Elena Rostova"));
        // Output must re-parse cleanly as valid XML.
        assert!(parse_xml_document(rendered).is_ok());
    }

    #[test]
    fn malformed_payloads_honor_null_redact_and_fail_run_fallbacks() {
        let malformed_json = "{not valid json";
        let malformed_xml = "<patient><mrn>84920194</wrong></patient>";
        let rules_json = vec![PathMaskRule {
            path: "$.mrn".to_owned(),
            rule: Box::new(ColumnRule::Null),
        }];
        let rules_xml = vec![PathMaskRule {
            path: "//mrn".to_owned(),
            rule: Box::new(ColumnRule::Null),
        }];

        // Null fallback
        let arr_j = StringArray::from(vec![Some(malformed_json)]);
        let out_null = mask_semi_structured_array(
            "payload_json",
            &arr_j,
            SemiStructuredFormat::Json,
            &rules_json,
            ParseErrorFallback::Null,
            &EntityType::Patient,
            None,
            &test_keys(),
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect("null fallback");
        assert!(out_null.is_null(0));

        // Redact fallback
        let arr_x = StringArray::from(vec![Some(malformed_xml)]);
        let out_redact = mask_semi_structured_array(
            "clinical_xml",
            &arr_x,
            SemiStructuredFormat::Xml,
            &rules_xml,
            ParseErrorFallback::Redact,
            &EntityType::Patient,
            None,
            &test_keys(),
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect("redact fallback");
        let redacted = out_redact
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("utf8")
            .value(0);
        assert!(!redacted.contains("84920194"));
        assert!(!redacted.chars().any(char::is_alphanumeric));

        // FailRun fallback (must not leak raw payload in error message)
        let err = mask_semi_structured_array(
            "clinical_xml",
            &arr_x,
            SemiStructuredFormat::Xml,
            &rules_xml,
            ParseErrorFallback::FailRun,
            &EntityType::Patient,
            None,
            &test_keys(),
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect_err("fail_run must error");
        let msg = err.to_string();
        assert!(msg.contains("clinical_xml"));
        assert!(!msg.contains("84920194"));
    }

    #[test]
    fn xml_mask_drop_on_child_and_descendant_axes_and_positional_predicates() {
        let xml = concat!(
            "<encounter>",
            "<items>",
            "<!-- keep comment -->",
            "<item>first</item>",
            "<item>second</item>",
            "<item>third-secret</item>",
            "</items>",
            "<section>",
            "<note>drop-me-1</note>",
            "<nested><note>drop-me-2</note><tag>t1</tag><tag>t2</tag><tag>t3</tag></nested>",
            "<keep>safe</keep>",
            "</section>",
            "</encounter>"
        );
        let arr = StringArray::from(vec![Some(xml)]);
        let rules = vec![
            // Positional predicate with in-place mutation before dropping earlier sibling.
            PathMaskRule {
                path: "/encounter/items/item[3]".to_owned(),
                rule: Box::new(ColumnRule::Redact {
                    mask_char: '*',
                    keep_last: 0,
                }),
            },
            // Child-axis positional drop.
            PathMaskRule {
                path: "/encounter/items/item[2]".to_owned(),
                rule: Box::new(ColumnRule::Drop),
            },
            // Descendant-axis drop across multiple depths.
            PathMaskRule {
                path: "//note".to_owned(),
                rule: Box::new(ColumnRule::Drop),
            },
            // Descendant-axis positional drop.
            PathMaskRule {
                path: "//tag[2]".to_owned(),
                rule: Box::new(ColumnRule::Drop),
            },
        ];

        let out = mask_semi_structured_array(
            "clinical_xml",
            &arr,
            SemiStructuredFormat::Xml,
            &rules,
            ParseErrorFallback::FailRun,
            &EntityType::Patient,
            None,
            &test_keys(),
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect("xml drop and positional mask succeeds");

        let rendered = out
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("utf8")
            .value(0);
        assert_eq!(
            rendered,
            concat!(
                "<encounter>",
                "<items>",
                "<!-- keep comment -->",
                "<item>first</item>",
                "<item>*****-******</item>",
                "</items>",
                "<section>",
                "<nested><tag>t1</tag><tag>t3</tag></nested>",
                "<keep>safe</keep>",
                "</section>",
                "</encounter>"
            )
        );
    }

    #[test]
    fn xml_mask_attribute_null_drop_and_in_place_updates() {
        let xml = concat!(
            "<encounter>",
            r#"<patient id="1" mrn="84920194" ssn="123-45-6789" phone="555-0199" region="west">"#,
            r#"<secret a="x" b="y">ok</secret>"#,
            "</patient>",
            "</encounter>"
        );
        let arr = StringArray::from(vec![Some(xml)]);
        let rules = vec![
            PathMaskRule {
                path: "//patient/@mrn".to_owned(),
                rule: Box::new(ColumnRule::Drop),
            },
            PathMaskRule {
                path: "//patient/@ssn".to_owned(),
                rule: Box::new(ColumnRule::Null),
            },
            PathMaskRule {
                path: "//patient/@phone".to_owned(),
                rule: Box::new(ColumnRule::Redact {
                    mask_char: '*',
                    keep_last: 4,
                }),
            },
            PathMaskRule {
                path: "//patient/@region".to_owned(),
                rule: Box::new(ColumnRule::Keep),
            },
            PathMaskRule {
                path: "//secret/@*".to_owned(),
                rule: Box::new(ColumnRule::Drop),
            },
        ];

        let out = mask_semi_structured_array(
            "clinical_xml",
            &arr,
            SemiStructuredFormat::Xml,
            &rules,
            ParseErrorFallback::FailRun,
            &EntityType::Patient,
            None,
            &test_keys(),
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect("xml attribute mask succeeds");

        let rendered = out
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("utf8")
            .value(0);
        assert_eq!(
            rendered,
            concat!(
                "<encounter>",
                r#"<patient id="1" phone="***-0199" region="west">"#,
                "<secret>ok</secret>",
                "</patient>",
                "</encounter>"
            )
        );
    }

    #[test]
    fn xml_parser_validates_closing_tags_without_allocating() {
        assert!(parse_xml_document("<patient><mrn>123</mrn ></patient>").is_ok());
        assert!(parse_xml_document("<patient><mrn>123</wrong></patient>").is_err());
        assert!(parse_xml_document("<patient><mrn>123</></patient>").is_err());
        assert!(parse_xml_document("<patient><mrn>123</mrn></patient").is_err());
    }

    #[test]
    fn xml_mask_propagates_missing_key_error_on_elements_and_attributes() {
        let xml =
            r#"<encounter><patient mrn="84920194"><ssn>123-45-6789</ssn></patient></encounter>"#;
        let arr = StringArray::from(vec![Some(xml)]);

        for path in ["/encounter/patient/ssn", "//ssn", "//patient/@mrn"] {
            let rules = vec![PathMaskRule {
                path: path.to_owned(),
                rule: Box::new(ColumnRule::Tokenize {
                    key_ref: "missing-key".to_owned(),
                    format_preserving: true,
                }),
            }];
            let err = mask_semi_structured_array(
                "clinical_xml",
                &arr,
                SemiStructuredFormat::Xml,
                &rules,
                ParseErrorFallback::Null,
                &EntityType::Patient,
                None,
                &test_keys(),
                DEFAULT_REFERENCE_DATE_DAYS,
                None,
            )
            .expect_err("missing key must propagate immediately");
            assert!(
                matches!(err, DeidError::MissingKey { ref key_ref } if key_ref == "missing-key"),
                "expected MissingKey for path {path}, got {err:?}"
            );
        }
    }

    #[test]
    fn legitimate_recursive_descent_masks_json_and_xml() {
        let json_payload = r#"{"outer":{"inner":{"ssn":"123-45-6789"}},"other":"keep"}"#;
        let arr_j = StringArray::from(vec![Some(json_payload)]);
        let rules_j = vec![PathMaskRule {
            path: "$..ssn".to_owned(),
            rule: Box::new(ColumnRule::Redact {
                mask_char: '*',
                keep_last: 4,
            }),
        }];
        let out_j = mask_semi_structured_array(
            "payload_json",
            &arr_j,
            SemiStructuredFormat::Json,
            &rules_j,
            ParseErrorFallback::FailRun,
            &EntityType::Patient,
            None,
            &test_keys(),
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect("legitimate $..ssn must succeed");
        let rendered_j = out_j
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("utf8")
            .value(0);
        assert!(rendered_j.contains("***-**-6789"));
        assert!(!rendered_j.contains("123-45-6789"));

        let xml_payload = "<root><patient><nested><mrn>84920194</mrn></nested></patient></root>";
        let arr_x = StringArray::from(vec![Some(xml_payload)]);
        let rules_x = vec![PathMaskRule {
            path: "//patient//mrn".to_owned(),
            rule: Box::new(ColumnRule::Redact {
                mask_char: '*',
                keep_last: 4,
            }),
        }];
        let out_x = mask_semi_structured_array(
            "clinical_xml",
            &arr_x,
            SemiStructuredFormat::Xml,
            &rules_x,
            ParseErrorFallback::FailRun,
            &EntityType::Patient,
            None,
            &test_keys(),
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect("legitimate //patient//mrn must succeed");
        let rendered_x = out_x
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("utf8")
            .value(0);
        assert!(rendered_x.contains("<mrn>****0194</mrn>"));
        assert!(!rendered_x.contains("84920194"));
    }

    #[test]
    fn repeated_recursive_paths_rejected_before_evaluation() {
        let nested_json = format!(r#"{}"SECRET_MARKER"{}"#, "[".repeat(26), "]".repeat(26));
        let arr_j = StringArray::from(vec![Some(nested_json.as_str())]);
        for bad_path in [format!("${}", "..*".repeat(14)), "$..a..b..c..d".to_owned()] {
            let rules = vec![PathMaskRule {
                path: bad_path,
                rule: Box::new(ColumnRule::Redact {
                    mask_char: '*',
                    keep_last: 0,
                }),
            }];
            let err = mask_semi_structured_array(
                "payload_json",
                &arr_j,
                SemiStructuredFormat::Json,
                &rules,
                ParseErrorFallback::Null,
                &EntityType::Patient,
                None,
                &test_keys(),
                DEFAULT_REFERENCE_DATE_DAYS,
                None,
            )
            .expect_err("pathological JSONPath must be rejected");
            let msg = err.to_string();
            assert!(!msg.contains("SECRET_MARKER"));
        }

        let nested_xml = format!("{}SECRET_MARKER{}", "<a>".repeat(24), "</a>".repeat(24));
        let arr_x = StringArray::from(vec![Some(nested_xml.as_str())]);
        for bad_path in ["//*".repeat(13), "//a//b//c//d".to_owned()] {
            let rules = vec![PathMaskRule {
                path: bad_path,
                rule: Box::new(ColumnRule::Redact {
                    mask_char: '*',
                    keep_last: 0,
                }),
            }];
            let err = mask_semi_structured_array(
                "clinical_xml",
                &arr_x,
                SemiStructuredFormat::Xml,
                &rules,
                ParseErrorFallback::Null,
                &EntityType::Patient,
                None,
                &test_keys(),
                DEFAULT_REFERENCE_DATE_DAYS,
                None,
            )
            .expect_err("pathological XPath must be rejected");
            let msg = err.to_string();
            assert!(!msg.contains("SECRET_MARKER"));
        }
    }

    #[test]
    fn traversal_budget_exhaustion_returns_value_free_error_for_json_and_xml() {
        // Depth-90 nested JSON with 3 recursive descent segments (valid at parse time,
        // C(90, 3) = 117,480 > MAX_PATH_TRAVERSAL_STEPS = 100,000).
        let depth = 90;
        let nested_json = format!(
            r#"{}"SECRET_JSON_VALUE"{}"#,
            r#"{"a":"#.repeat(depth),
            "}".repeat(depth)
        );
        let arr_j = StringArray::from(vec![Some(nested_json.as_str())]);
        let rules_j = vec![PathMaskRule {
            path: "$..a..a..a".to_owned(),
            rule: Box::new(ColumnRule::Redact {
                mask_char: '*',
                keep_last: 0,
            }),
        }];
        let err_j = mask_semi_structured_array(
            "payload_json",
            &arr_j,
            SemiStructuredFormat::Json,
            &rules_j,
            ParseErrorFallback::Null,
            &EntityType::Patient,
            None,
            &test_keys(),
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect_err("deep JSON traversal must hit step budget");
        assert!(
            matches!(
                err_j,
                DeidError::TraversalBudgetExceeded {
                    format: "json",
                    row_index: 0,
                    max_steps: MAX_PATH_TRAVERSAL_STEPS,
                    ..
                }
            ),
            "expected TraversalBudgetExceeded, got {err_j:?}"
        );
        let msg_j = err_j.to_string();
        assert!(msg_j.contains("payload_json"));
        assert!(!msg_j.contains("SECRET_JSON_VALUE"));

        // Depth-90 nested XML with 3 descendant steps (valid at parse time,
        // exceeds MAX_PATH_TRAVERSAL_STEPS = 100,000).
        let nested_xml = format!(
            "{}SECRET_XML_VALUE{}",
            "<a>".repeat(depth),
            "</a>".repeat(depth)
        );
        let arr_x = StringArray::from(vec![Some(nested_xml.as_str())]);
        let rules_x = vec![PathMaskRule {
            path: "//a//a//a".to_owned(),
            rule: Box::new(ColumnRule::Redact {
                mask_char: '*',
                keep_last: 0,
            }),
        }];
        let err_x = mask_semi_structured_array(
            "clinical_xml",
            &arr_x,
            SemiStructuredFormat::Xml,
            &rules_x,
            ParseErrorFallback::Null,
            &EntityType::Patient,
            None,
            &test_keys(),
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect_err("deep XML traversal must hit step budget");
        assert!(
            matches!(
                err_x,
                DeidError::TraversalBudgetExceeded {
                    format: "xml",
                    row_index: 0,
                    max_steps: MAX_PATH_TRAVERSAL_STEPS,
                    ..
                }
            ),
            "expected TraversalBudgetExceeded, got {err_x:?}"
        );
        let msg_x = err_x.to_string();
        assert!(msg_x.contains("clinical_xml"));
        assert!(!msg_x.contains("SECRET_XML_VALUE"));
    }

    fn mask_xml_single(
        xml: &str,
        rules: &[PathMaskRule],
        fallback: ParseErrorFallback,
    ) -> Option<String> {
        let arr = StringArray::from(vec![Some(xml)]);
        let out = mask_semi_structured_array(
            "clinical_xml",
            &arr,
            SemiStructuredFormat::Xml,
            rules,
            fallback,
            &EntityType::Patient,
            None,
            &test_keys(),
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect("xml_mask succeeds");
        let out_str = out.as_any().downcast_ref::<StringArray>().expect("utf8");
        (!out_str.is_null(0)).then(|| out_str.value(0).to_owned())
    }

    #[test]
    fn xml_mask_drop_text_paths_removes_text_and_cdata_preserving_siblings() {
        let xml = r#"<record><patient id="42"><ssn type="us">123-45-6789</ssn><note kind="mixed">secret-prefix<tag>keep</tag>secret-suffix</note></patient><diagnosis>J06.9</diagnosis></record>"#;

        // Direct child text() path
        let direct_rules = vec![PathMaskRule {
            path: "/record/patient/ssn/text()".to_owned(),
            rule: Box::new(ColumnRule::Drop),
        }];
        let rendered_direct = mask_xml_single(xml, &direct_rules, ParseErrorFallback::Null)
            .expect("direct text() drop produces xml");
        assert!(!rendered_direct.contains("123-45-6789"));
        assert!(rendered_direct.contains(r#"<ssn type="us"></ssn>"#));
        assert!(rendered_direct.contains("<diagnosis>J06.9</diagnosis>"));
        assert!(parse_xml_document(&rendered_direct).is_ok());

        // Descendant //ssn/text() path
        let desc_rules = vec![PathMaskRule {
            path: "//ssn/text()".to_owned(),
            rule: Box::new(ColumnRule::Drop),
        }];
        let rendered_desc = mask_xml_single(xml, &desc_rules, ParseErrorFallback::Null)
            .expect("descendant text() drop produces xml");
        assert!(!rendered_desc.contains("123-45-6789"));
        assert!(rendered_desc.contains(r#"<ssn type="us"></ssn>"#));
        assert!(parse_xml_document(&rendered_desc).is_ok());

        // Mixed-content element: drop text() removes leaf text while preserving attributes and child elements
        let mixed_rules = vec![PathMaskRule {
            path: "/record/patient/note/text()".to_owned(),
            rule: Box::new(ColumnRule::Drop),
        }];
        let rendered_mixed = mask_xml_single(xml, &mixed_rules, ParseErrorFallback::Null)
            .expect("mixed content text() drop produces xml");
        assert!(!rendered_mixed.contains("secret-prefix"));
        assert!(!rendered_mixed.contains("secret-suffix"));
        assert!(rendered_mixed.contains(r#"<note kind="mixed"><tag>keep</tag></note>"#));
        assert!(parse_xml_document(&rendered_mixed).is_ok());

        // CDATA-wrapped text must also be dropped by text() drop rules
        let cdata_xml = "<record><patient><ssn><![CDATA[123-45-6789]]></ssn></patient></record>";
        let rendered_cdata = mask_xml_single(cdata_xml, &direct_rules, ParseErrorFallback::Null)
            .expect("CDATA text() drop produces xml");
        assert!(!rendered_cdata.contains("123-45-6789"));
        assert!(!rendered_cdata.contains("CDATA"));
        assert!(rendered_cdata.contains("<ssn></ssn>"));
        assert!(parse_xml_document(&rendered_cdata).is_ok());
    }

    #[test]
    fn xml_mask_drop_root_path_emits_null_and_short_circuits() {
        let xml = "<record><patient><ssn>123-45-6789</ssn></patient></record>";

        // Direct child root drop: /record
        let root_rules = vec![
            PathMaskRule {
                path: "/record".to_owned(),
                rule: Box::new(ColumnRule::Drop),
            },
            // Subsequent rule references a non-existent key; short-circuiting on root drop must
            // stop before evaluating it.
            PathMaskRule {
                path: "/record/patient/ssn".to_owned(),
                rule: Box::new(ColumnRule::Tokenize {
                    key_ref: "missing-key".to_owned(),
                    format_preserving: false,
                }),
            },
        ];
        assert!(mask_xml_single(xml, &root_rules, ParseErrorFallback::FailRun).is_none());

        // Descendant root drop: //record
        let desc_root_rules = vec![PathMaskRule {
            path: "//record".to_owned(),
            rule: Box::new(ColumnRule::Drop),
        }];
        assert!(mask_xml_single(xml, &desc_root_rules, ParseErrorFallback::Null).is_none());

        // Non-matching root drop leaves document intact
        let non_matching_rules = vec![PathMaskRule {
            path: "/other".to_owned(),
            rule: Box::new(ColumnRule::Drop),
        }];
        let rendered = mask_xml_single(xml, &non_matching_rules, ParseErrorFallback::Null)
            .expect("non-matching root drop preserves xml");
        assert_eq!(rendered, xml);
    }
}
