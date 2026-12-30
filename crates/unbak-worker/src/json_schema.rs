//! Bounded in-memory JSON schema inference and leaf-masked document sampling for worker discovery.
//!
//! Parses sampled JSON cells strictly inside `unbak-worker`, infers normalized `JSONPath` trees,
//! value kinds, presence frequencies, heuristic sensitivity hints, and bounded per-row masked
//! document snapshots. Every non-null leaf value and any PHI/PII/secret-shaped object key is
//! passed through [`SampleMasker`] before leaving the worker so `unbak-server` never receives raw
//! unmasked PHI, PII, or secrets.

use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet, HashMap};

use arrow_array::{Array, LargeStringArray, RecordBatch, StringArray};
use arrow_schema::DataType;
use serde_json::{Map, Value};
use unbak_classify::{
    SampleMasker, contains_free_text_phi_token, is_jwt, is_pem_material, is_valid_email,
    is_valid_luhn_card, is_valid_npi, is_valid_ssn, is_valid_us_phone, is_valid_us_zip,
};
use unbak_core::{BudgetPermit, ByteBudget, ColumnMeta, Sensitive};
use unbak_server::models::{
    ClassificationLabel, JsonColumnSchemaDto, JsonSchemaNodeDto, JsonValueKind,
    MAX_JSON_SCHEMA_COLUMN_BYTES, MAX_JSON_SCHEMA_DEPTH, MAX_JSON_SCHEMA_LEAF_BYTES,
    MAX_JSON_SCHEMA_LEAF_SAMPLES, MAX_JSON_SCHEMA_PATHS_PER_COLUMN, MAX_JSON_SCHEMA_SAMPLE_ROWS,
    bound_json_column_schema, truncate_utf8_bytes,
};

/// Maximum UTF-8 byte length of a single raw JSON cell parsed during discovery schema extraction.
const MAX_RAW_JSON_CELL_BYTES: usize = 64 * 1024;

/// Maximum UTF-8 byte length of a recorded normalized `JSONPath` expression.
const MAX_JSON_SCHEMA_PATH_BYTES: usize = 512;

/// Maximum number of array elements scanned and retained per array in a leaf-masked sample
/// document.
const MAX_SAMPLE_ARRAY_ITEMS: usize = 16;

/// Overhead estimate in bytes for a single [`NodeAccum`] entry in the in-memory `BTreeMap`.
const NODE_ACCUM_BASE_BYTES: usize = 128;

/// Maximum number of raw object keys cached per column for key sanitization.
const MAX_KEY_SANITIZATION_CACHE_ENTRIES: usize = MAX_JSON_SCHEMA_PATHS_PER_COLUMN * 4;

/// Overhead estimate in bytes for a single [`SanitizedKeyCache`] entry in the in-memory `HashMap`.
const KEY_CACHE_ENTRY_OVERHEAD_BYTES: usize = 64;

/// Per-column cache mapping raw object key to `(sanitized_override, sensitivity_hint)`.
/// `None` for the first element means the sanitized key equals the raw key.
type SanitizedKeyCache = HashMap<String, (Option<String>, Option<&'static str>)>;

#[derive(Debug, Default)]
struct NodeAccum {
    key: String,
    parent_path: Option<String>,
    depth: u32,
    value_types: BTreeSet<JsonValueKind>,
    present_count: u32,
    last_seen_row: u32,
    is_leaf: bool,
    masked_samples: Vec<String>,
    sensitivity_hint: Option<String>,
}

/// Extract bounded JSON schema metadata and leaf-masked per-row document snapshots for all
/// JSON-bearing string columns in `table_columns`, accounting transient and accumulated buffers
/// against `budget` and staying within `max_total_bytes`.
///
/// A column produces a [`JsonColumnSchemaDto`] if at least one sampled non-null cell parses as a
/// JSON object (`{...}`) or JSON array (`[...]`). Plain text columns are ignored.
#[must_use]
pub fn extract_table_json_schemas(
    table_ref: &str,
    table_columns: &[ColumnMeta],
    batches: &[RecordBatch],
    best_label_by_col: &BTreeMap<String, (f32, ClassificationLabel)>,
    masker: &SampleMasker,
    budget: &ByteBudget,
    max_total_bytes: usize,
) -> Vec<JsonColumnSchemaDto> {
    if max_total_bytes < 64 {
        return Vec::new();
    }
    let mut schemas = Vec::new();
    let mut remaining_bytes = max_total_bytes;
    for col in table_columns {
        if remaining_bytes < 64 {
            break;
        }
        let column_label = best_label_by_col.get(&col.name).map(|(_, label)| *label);
        let col_cap = remaining_bytes.min(MAX_JSON_SCHEMA_COLUMN_BYTES);
        if let Some(schema) = extract_column_json_schema(
            table_ref,
            &col.name,
            &col.native_type.name,
            batches,
            column_label,
            masker,
            budget,
            col_cap,
        ) {
            let entry_bytes = serde_json::to_vec(&schema)
                .map_or(col_cap, |v| v.len())
                .saturating_add(1);
            remaining_bytes = remaining_bytes.saturating_sub(entry_bytes);
            schemas.push(schema);
        }
    }
    schemas
}

#[expect(clippy::too_many_arguments)]
fn extract_column_json_schema(
    table_ref: &str,
    column_name: &str,
    native_type: &str,
    batches: &[RecordBatch],
    column_label: Option<ClassificationLabel>,
    masker: &SampleMasker,
    budget: &ByteBudget,
    max_column_bytes: usize,
) -> Option<JsonColumnSchemaDto> {
    if max_column_bytes < 64 {
        return None;
    }
    let is_declared_json = matches!(
        native_type.trim().to_ascii_lowercase().as_str(),
        "json" | "jsonb"
    );

    let mut nodes: BTreeMap<String, NodeAccum> = BTreeMap::new();
    let mut key_cache: SanitizedKeyCache = HashMap::new();
    let mut sample_documents: Vec<Value> = Vec::new();
    let mut col_permits: Vec<BudgetPermit> = Vec::new();
    let mut sampled_rows: u32 = 0;
    let mut parse_error_rows: u32 = 0;
    let mut truncated = false;
    let mut budget_exhausted = false;
    let mut non_null_seen: usize = 0;

    'batches: for batch in batches {
        let Ok(col_idx) = batch.schema().index_of(column_name) else {
            continue;
        };
        let array = batch.column(col_idx).as_ref();
        if !matches!(array.data_type(), DataType::Utf8 | DataType::LargeUtf8) {
            return None;
        }

        for row_idx in 0..array.len() {
            if budget_exhausted {
                break 'batches;
            }
            let Some(raw) = string_cell(array, row_idx) else {
                continue;
            };
            non_null_seen = non_null_seen.saturating_add(1);
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                if is_declared_json {
                    parse_error_rows = parse_error_rows.saturating_add(1);
                }
                continue;
            }
            let looks_structured = trimmed.starts_with('{') || trimmed.starts_with('[');
            if !looks_structured {
                if is_declared_json {
                    parse_error_rows = parse_error_rows.saturating_add(1);
                } else if sampled_rows == 0 && non_null_seen >= 8 {
                    // Fast exit for ordinary text columns that do not contain JSON documents.
                    return None;
                }
                continue;
            }
            if trimmed.len() > MAX_RAW_JSON_CELL_BYTES {
                parse_error_rows = parse_error_rows.saturating_add(1);
                truncated = true;
                continue;
            }

            // Account transient serde_json DOM scratch allocations in ByteBudget.
            let cell_scratch_bytes = trimmed.len().saturating_mul(4).max(256);
            let Ok(Some(_cell_permit)) = budget.try_acquire(cell_scratch_bytes) else {
                truncated = true;
                break 'batches;
            };

            let Ok(parsed) = serde_json::from_str::<Value>(trimmed) else {
                parse_error_rows = parse_error_rows.saturating_add(1);
                continue;
            };
            if !matches!(parsed, Value::Object(_) | Value::Array(_)) {
                parse_error_rows = parse_error_rows.saturating_add(1);
                continue;
            }

            sampled_rows = sampled_rows.saturating_add(1);
            let capture_doc =
                sample_documents.len() < MAX_JSON_SCHEMA_SAMPLE_ROWS && !budget_exhausted;
            let masked_doc = visit_json_value(
                &parsed,
                "$",
                "$",
                None,
                None,
                0,
                sampled_rows,
                column_label,
                masker,
                budget,
                &mut col_permits,
                &mut nodes,
                &mut key_cache,
                &mut truncated,
                &mut budget_exhausted,
                capture_doc,
            );
            if capture_doc && let Some(doc) = masked_doc {
                let doc_bytes = serde_json::to_vec(&doc)
                    .map_or(MAX_JSON_SCHEMA_COLUMN_BYTES, |v| v.len())
                    .saturating_mul(2)
                    .max(64);
                match budget.try_acquire(doc_bytes) {
                    Ok(Some(permit)) => {
                        col_permits.push(permit);
                        sample_documents.push(doc);
                    }
                    Ok(None) | Err(_) => {
                        truncated = true;
                        budget_exhausted = true;
                    }
                }
            }
        }
    }

    if sampled_rows == 0 {
        return None;
    }

    let denom = f64::from(sampled_rows);
    let node_dtos: Vec<JsonSchemaNodeDto> = nodes
        .into_iter()
        .map(|(path, acc)| JsonSchemaNodeDto {
            path,
            key: acc.key,
            parent_path: acc.parent_path,
            depth: acc.depth,
            value_types: acc.value_types.into_iter().collect(),
            present_count: acc.present_count,
            frequency: (f64::from(acc.present_count) / denom).clamp(0.0, 1.0),
            is_leaf: acc.is_leaf,
            masked_samples: acc.masked_samples,
            sensitivity_hint: acc.sensitivity_hint,
        })
        .collect();

    let schema = JsonColumnSchemaDto {
        table_ref: table_ref.to_owned(),
        column_name: column_name.to_owned(),
        sampled_rows,
        parse_error_rows,
        truncated,
        nodes: node_dtos,
        sample_documents,
    };

    drop(key_cache);
    drop(col_permits);
    bound_json_column_schema(schema, max_column_bytes)
}

fn string_cell(array: &dyn Array, index: usize) -> Option<&str> {
    if index >= array.len() || array.is_null(index) {
        return None;
    }
    match array.data_type() {
        DataType::Utf8 => array
            .as_any()
            .downcast_ref::<StringArray>()
            .map(|a| a.value(index)),
        DataType::LargeUtf8 => array
            .as_any()
            .downcast_ref::<LargeStringArray>()
            .map(|a| a.value(index)),
        _ => None,
    }
}

#[expect(clippy::too_many_arguments, clippy::too_many_lines)]
fn visit_json_value(
    value: &Value,
    path: &str,
    key: &str,
    key_hint: Option<&str>,
    parent_path: Option<&str>,
    depth: usize,
    current_row: u32,
    column_label: Option<ClassificationLabel>,
    masker: &SampleMasker,
    budget: &ByteBudget,
    col_permits: &mut Vec<BudgetPermit>,
    nodes: &mut BTreeMap<String, NodeAccum>,
    key_cache: &mut SanitizedKeyCache,
    truncated: &mut bool,
    budget_exhausted: &mut bool,
    capture_doc: bool,
) -> Option<Value> {
    if depth > MAX_JSON_SCHEMA_DEPTH || path.len() > MAX_JSON_SCHEMA_PATH_BYTES {
        *truncated = true;
        return None;
    }

    let kind = json_value_kind(value);
    let is_primitive_leaf = !matches!(value, Value::Object(_) | Value::Array(_));

    let bounded_key = if key.len() <= MAX_JSON_SCHEMA_LEAF_BYTES {
        key
    } else {
        *truncated = true;
        truncate_utf8_bytes(key, MAX_JSON_SCHEMA_LEAF_BYTES)
    };

    if let Some(acc) = nodes.get_mut(path) {
        update_node_accum(acc, kind, is_primitive_leaf, current_row);
        if is_primitive_leaf {
            return visit_primitive_leaf(
                value,
                bounded_key,
                key_hint,
                column_label,
                masker,
                Some(acc),
                capture_doc,
            );
        }
    } else if nodes.len() < MAX_JSON_SCHEMA_PATHS_PER_COLUMN && !*budget_exhausted {
        let est_bytes = path
            .len()
            .saturating_add(bounded_key.len())
            .saturating_add(parent_path.map_or(0, str::len))
            .saturating_add(NODE_ACCUM_BASE_BYTES);
        match budget.try_acquire(est_bytes) {
            Ok(Some(permit)) => {
                col_permits.push(permit);
                let depth_u32 = u32::try_from(depth).unwrap_or(u32::MAX);
                let acc = nodes.entry(path.to_owned()).or_insert_with(|| NodeAccum {
                    key: bounded_key.to_owned(),
                    parent_path: parent_path.map(str::to_owned),
                    depth: depth_u32,
                    value_types: BTreeSet::new(),
                    present_count: 0,
                    last_seen_row: 0,
                    is_leaf: is_primitive_leaf,
                    masked_samples: Vec::new(),
                    sensitivity_hint: key_hint
                        .or_else(|| key_sensitivity_hint(bounded_key))
                        .map(str::to_owned),
                });
                update_node_accum(acc, kind, is_primitive_leaf, current_row);
                if is_primitive_leaf {
                    return visit_primitive_leaf(
                        value,
                        bounded_key,
                        key_hint,
                        column_label,
                        masker,
                        Some(acc),
                        capture_doc,
                    );
                }
            }
            Ok(None) | Err(_) => {
                *truncated = true;
                *budget_exhausted = true;
                if is_primitive_leaf {
                    return visit_primitive_leaf(
                        value,
                        bounded_key,
                        key_hint,
                        column_label,
                        masker,
                        None,
                        capture_doc,
                    );
                }
            }
        }
    } else {
        *truncated = true;
        if is_primitive_leaf {
            return visit_primitive_leaf(
                value,
                bounded_key,
                key_hint,
                column_label,
                masker,
                None,
                capture_doc,
            );
        }
    }

    match value {
        Value::Object(map) => {
            if depth >= MAX_JSON_SCHEMA_DEPTH {
                if !map.is_empty() {
                    *truncated = true;
                }
                return capture_doc.then(|| Value::Object(Map::new()));
            }
            let mut masked_map = if capture_doc { Some(Map::new()) } else { None };
            for (idx, (raw_child_key, child_val)) in map.iter().enumerate() {
                if idx >= MAX_JSON_SCHEMA_PATHS_PER_COLUMN
                    || (!capture_doc
                        && (nodes.len() >= MAX_JSON_SCHEMA_PATHS_PER_COLUMN || *budget_exhausted))
                {
                    *truncated = true;
                    break;
                }
                let (safe_key, child_key_hint) = sanitize_json_object_key_cached(
                    raw_child_key,
                    column_label,
                    masker,
                    budget,
                    col_permits,
                    key_cache,
                );
                let child_path = format_child_field_path(path, &safe_key);
                if child_path.len() > MAX_JSON_SCHEMA_PATH_BYTES {
                    *truncated = true;
                    continue;
                }
                let masked_child = visit_json_value(
                    child_val,
                    &child_path,
                    &safe_key,
                    child_key_hint,
                    Some(path),
                    depth.saturating_add(1),
                    current_row,
                    column_label,
                    masker,
                    budget,
                    col_permits,
                    nodes,
                    key_cache,
                    truncated,
                    budget_exhausted,
                    capture_doc,
                );
                if let (Some(out), Some(val)) = (masked_map.as_mut(), masked_child) {
                    out.insert(safe_key.into_owned(), val);
                }
            }
            masked_map.map(Value::Object)
        }
        Value::Array(items) => {
            if depth >= MAX_JSON_SCHEMA_DEPTH {
                if !items.is_empty() {
                    *truncated = true;
                }
                return capture_doc.then(|| Value::Array(Vec::new()));
            }
            let elem_path = format!("{path}[*]");
            if elem_path.len() > MAX_JSON_SCHEMA_PATH_BYTES {
                *truncated = true;
                return capture_doc.then(|| Value::Array(Vec::new()));
            }
            let mut masked_items = if capture_doc { Some(Vec::new()) } else { None };
            for (idx, item) in items.iter().enumerate() {
                if idx >= MAX_SAMPLE_ARRAY_ITEMS {
                    *truncated = true;
                    break;
                }
                if !capture_doc
                    && (nodes.len() >= MAX_JSON_SCHEMA_PATHS_PER_COLUMN || *budget_exhausted)
                {
                    *truncated = true;
                    break;
                }
                let masked_elem = visit_json_value(
                    item,
                    &elem_path,
                    "[*]",
                    None,
                    Some(path),
                    depth.saturating_add(1),
                    current_row,
                    column_label,
                    masker,
                    budget,
                    col_permits,
                    nodes,
                    key_cache,
                    truncated,
                    budget_exhausted,
                    capture_doc,
                );
                if let (Some(out), Some(val)) = (masked_items.as_mut(), masked_elem) {
                    out.push(val);
                }
            }
            masked_items.map(Value::Array)
        }
        Value::Null | Value::String(_) | Value::Number(_) | Value::Bool(_) => None,
    }
}

fn update_node_accum(
    acc: &mut NodeAccum,
    kind: JsonValueKind,
    is_primitive_leaf: bool,
    current_row: u32,
) {
    acc.value_types.insert(kind);
    if is_primitive_leaf {
        acc.is_leaf = true;
    }
    if acc.last_seen_row != current_row {
        acc.last_seen_row = current_row;
        acc.present_count = acc.present_count.saturating_add(1);
    }
}

fn visit_primitive_leaf(
    value: &Value,
    bounded_key: &str,
    key_hint: Option<&str>,
    column_label: Option<ClassificationLabel>,
    masker: &SampleMasker,
    acc: Option<&mut NodeAccum>,
    capture_doc: bool,
) -> Option<Value> {
    match value {
        Value::Null => capture_doc.then_some(Value::Null),
        Value::String(s) => {
            let needs_mask = capture_doc
                || acc.as_ref().is_some_and(|node| {
                    node.masked_samples.len() < MAX_JSON_SCHEMA_LEAF_SAMPLES
                        || node.sensitivity_hint.is_none()
                });
            if !needs_mask {
                return None;
            }
            let masked = mask_json_leaf(s, bounded_key, key_hint, column_label, masker);
            if let Some(node) = acc {
                if node.sensitivity_hint.is_none() {
                    node.sensitivity_hint =
                        masked_pattern_sensitivity_hint(&masked).map(str::to_owned);
                }
                push_unique_sample(&mut node.masked_samples, &masked);
            }
            capture_doc.then_some(Value::String(masked))
        }
        Value::Number(n) => {
            let needs_mask = capture_doc
                || acc
                    .as_ref()
                    .is_some_and(|node| node.masked_samples.len() < MAX_JSON_SCHEMA_LEAF_SAMPLES);
            if !needs_mask {
                return None;
            }
            let raw = n.to_string();
            let masked = mask_json_leaf(&raw, bounded_key, key_hint, column_label, masker);
            if let Some(node) = acc {
                push_unique_sample(&mut node.masked_samples, &masked);
            }
            capture_doc.then_some(Value::String(masked))
        }
        Value::Bool(b) => {
            let needs_mask = capture_doc
                || acc
                    .as_ref()
                    .is_some_and(|node| node.masked_samples.len() < MAX_JSON_SCHEMA_LEAF_SAMPLES);
            if !needs_mask {
                return None;
            }
            let raw = if *b { "true" } else { "false" };
            let masked = mask_json_leaf(raw, bounded_key, key_hint, column_label, masker);
            if let Some(node) = acc {
                push_unique_sample(&mut node.masked_samples, &masked);
            }
            capture_doc.then_some(Value::String(masked))
        }
        Value::Object(_) | Value::Array(_) => None,
    }
}

fn sanitize_json_object_key_cached<'a>(
    raw_key: &'a str,
    column_label: Option<ClassificationLabel>,
    masker: &SampleMasker,
    budget: &ByteBudget,
    col_permits: &mut Vec<BudgetPermit>,
    key_cache: &mut SanitizedKeyCache,
) -> (Cow<'a, str>, Option<&'static str>) {
    if let Some((cached_safe, cached_hint)) = key_cache.get(raw_key) {
        let safe_key = match cached_safe {
            Some(sanitized) => Cow::Owned(sanitized.clone()),
            None => Cow::Borrowed(raw_key),
        };
        return (safe_key, *cached_hint);
    }

    let (safe_key, hint) = sanitize_json_object_key(raw_key, column_label, masker);
    if hint != Some("secret")
        && key_cache.len() < MAX_KEY_SANITIZATION_CACHE_ENTRIES
        && raw_key.len() <= MAX_JSON_SCHEMA_PATH_BYTES
    {
        let cached_safe_bytes = if safe_key == raw_key {
            0
        } else {
            safe_key.len()
        };
        let est_bytes = raw_key
            .len()
            .saturating_add(cached_safe_bytes)
            .saturating_add(KEY_CACHE_ENTRY_OVERHEAD_BYTES);
        // Best-effort cache insertion: on budget miss, fall back to uncached sanitization without
        // setting `budget_exhausted` or truncating schema extraction.
        if let Ok(Some(permit)) = budget.try_acquire(est_bytes) {
            col_permits.push(permit);
            let cached_safe = if safe_key == raw_key {
                None
            } else {
                Some(safe_key.clone())
            };
            key_cache.insert(raw_key.to_owned(), (cached_safe, hint));
        }
    }
    (Cow::Owned(safe_key), hint)
}

fn json_value_kind(value: &Value) -> JsonValueKind {
    match value {
        Value::Object(_) => JsonValueKind::Object,
        Value::Array(_) => JsonValueKind::Array,
        Value::String(_) => JsonValueKind::String,
        Value::Number(_) => JsonValueKind::Number,
        Value::Bool(_) => JsonValueKind::Boolean,
        Value::Null => JsonValueKind::Null,
    }
}

fn sanitize_json_object_key(
    raw_key: &str,
    column_label: Option<ClassificationLabel>,
    masker: &SampleMasker,
) -> (String, Option<&'static str>) {
    let trimmed = raw_key.trim();
    let has_direct_phi_token = |token: &str| {
        is_valid_ssn(token, true)
            || is_valid_email(token)
            || is_valid_us_phone(token)
            || is_valid_luhn_card(token)
            || is_valid_npi(token)
    };
    let split_has_direct_phi = trimmed
        .split(|c: char| c.is_whitespace() || matches!(c, ':' | '/' | '|' | ';' | ',' | '='))
        .any(|part| !part.is_empty() && has_direct_phi_token(part));
    let split_has_quasi_phi = trimmed
        .split(|c: char| c.is_whitespace() || matches!(c, ':' | '/' | '|' | ';' | ',' | '='))
        .any(|part| !part.is_empty() && (is_valid_us_zip(part) || looks_like_iso_date_key(part)));

    let (sanitized, hint) = if is_jwt(trimmed) || is_pem_material(trimmed) {
        (
            masker.mask_value(&Sensitive::new(raw_key), ClassificationLabel::Secret),
            Some("secret"),
        )
    } else if has_direct_phi_token(trimmed)
        || contains_free_text_phi_token(trimmed, true)
        || split_has_direct_phi
    {
        let label = if matches!(column_label, Some(ClassificationLabel::Secret)) {
            ClassificationLabel::Secret
        } else {
            ClassificationLabel::PhiDirect
        };
        (
            masker.mask_value(&Sensitive::new(raw_key), label),
            Some("phi.direct"),
        )
    } else if is_valid_us_zip(trimmed) || looks_like_iso_date_key(trimmed) || split_has_quasi_phi {
        // Redact date/zip-shaped map keys completely so raw identifiers never persist in metadata.
        (
            masker.mask_value(&Sensitive::new(raw_key), ClassificationLabel::Secret),
            Some("phi.quasi"),
        )
    } else {
        (raw_key.to_owned(), key_sensitivity_hint(raw_key))
    };

    let bounded = if sanitized.len() <= MAX_JSON_SCHEMA_LEAF_BYTES {
        sanitized
    } else {
        truncate_utf8_bytes(&sanitized, MAX_JSON_SCHEMA_LEAF_BYTES).to_owned()
    };
    (bounded, hint)
}

fn looks_like_iso_date_key(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() >= 10
        && b[4] == b'-'
        && b[7] == b'-'
        && b[0..4].iter().all(u8::is_ascii_digit)
        && b[5..7].iter().all(u8::is_ascii_digit)
        && b[8..10].iter().all(u8::is_ascii_digit)
}

fn format_child_field_path(parent: &str, key: &str) -> String {
    let is_simple_ident = !key.is_empty()
        && key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    if is_simple_ident {
        format!("{parent}.{key}")
    } else {
        let escaped = key.replace('\\', "\\\\").replace('\'', "\\'");
        format!("{parent}['{escaped}']")
    }
}

fn mask_json_leaf(
    raw: &str,
    key: &str,
    key_hint: Option<&str>,
    column_label: Option<ClassificationLabel>,
    masker: &SampleMasker,
) -> String {
    let effective_label = resolve_leaf_mask_label(key, key_hint, column_label);
    let masked = masker.mask_value(&Sensitive::new(raw), effective_label);
    if masked.len() <= MAX_JSON_SCHEMA_LEAF_BYTES {
        masked
    } else {
        truncate_utf8_bytes(&masked, MAX_JSON_SCHEMA_LEAF_BYTES).to_owned()
    }
}

fn resolve_leaf_mask_label(
    key: &str,
    key_hint: Option<&str>,
    column_label: Option<ClassificationLabel>,
) -> ClassificationLabel {
    if matches!(column_label, Some(ClassificationLabel::Secret)) {
        return ClassificationLabel::Secret;
    }
    let resolved_hint = key_hint.or_else(|| key_sensitivity_hint(key));
    match resolved_hint {
        Some("secret") => ClassificationLabel::Secret,
        Some("phi.quasi") if matches!(column_label, None | Some(ClassificationLabel::PhiQuasi)) => {
            ClassificationLabel::PhiQuasi
        }
        _ => ClassificationLabel::PhiDirect,
    }
}

fn key_sensitivity_hint(key: &str) -> Option<&'static str> {
    let lower = key.to_ascii_lowercase();
    if lower == "$" || lower == "[*]" {
        return None;
    }
    if lower.contains("secret")
        || lower.contains("token")
        || lower.contains("password")
        || lower.contains("passwd")
        || lower.contains("api_key")
        || lower.contains("apikey")
        || lower.contains("private_key")
        || lower.contains("credential")
    {
        return Some("secret");
    }
    if lower.contains("ssn")
        || lower.contains("social_security")
        || lower.contains("mrn")
        || lower.contains("medical_record")
        || lower == "name"
        || lower.contains("full_name")
        || lower.contains("first_name")
        || lower.contains("last_name")
        || lower.contains("patient_name")
        || lower.contains("email")
        || lower.contains("phone")
        || lower.contains("mobile")
        || lower.contains("member_id")
        || lower.contains("patient_id")
        || lower.contains("card")
        || lower.contains("account")
        || lower.contains("address")
        || lower.contains("street")
        || lower.contains("npi")
    {
        return Some("phi.direct");
    }
    if lower.contains("dob")
        || lower.contains("birth")
        || lower.contains("zip")
        || lower.contains("postal")
        || lower.contains("date")
    {
        return Some("phi.quasi");
    }
    None
}

fn masked_pattern_sensitivity_hint(masked: &str) -> Option<&'static str> {
    if masked.starts_with("***-**-")
        || masked.starts_with("***-***-")
        || masked.starts_with("****-****-****-")
        || masked.contains("@***.invalid")
    {
        return Some("phi.direct");
    }
    if masked.ends_with("-**-**") || (masked.len() == 5 && masked.ends_with("**")) {
        return Some("phi.quasi");
    }
    None
}

fn push_unique_sample(samples: &mut Vec<String>, candidate: &str) {
    if samples.len() >= MAX_JSON_SCHEMA_LEAF_SAMPLES {
        return;
    }
    if !samples.iter().any(|existing| existing == candidate) {
        samples.push(candidate.to_owned());
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use arrow_array::StringArray;
    use arrow_schema::{DataType, Field, Schema};
    use unbak_server::models::MAX_DISCOVERY_JSON_SCHEMAS_BYTES;
    use unbak_types::{LogicalType, NativeType};

    use super::*;

    fn col_meta(name: &str, native: &str, ordinal: u32) -> ColumnMeta {
        ColumnMeta {
            name: name.to_owned(),
            native_type: NativeType::new(native),
            logical_type: LogicalType::Utf8,
            nullable: true,
            is_primary_key: false,
            ordinal,
        }
    }

    fn test_budget() -> ByteBudget {
        ByteBudget::new(8 * 1024 * 1024).expect("test budget")
    }

    #[test]
    fn extracts_nested_json_schema_frequencies_and_masks_all_leaves() {
        let schema = Arc::new(Schema::new(vec![
            Field::new("payload_json", DataType::Utf8, true),
            Field::new("plain_note", DataType::Utf8, true),
        ]));
        let rows = vec![
            Some(
                r#"{"patient":{"ssn":"900-12-6789","full_name":"Maria Ruiz","dob":"1984-05-19","zip_code":"94107"},"items":[{"code":"A1"},{"code":"B2"}]}"#,
            ),
            Some(
                r#"{"patient":{"ssn":"900-48-4312","full_name":"James Turner","dob":"1979-11-03"},"billing":{"member_id":"MBR-592014"}}"#,
            ),
        ];
        let notes = vec![Some("ordinary clinical note"), Some("another note")];
        let batch = RecordBatch::try_new(
            schema,
            vec![
                Arc::new(StringArray::from(rows)),
                Arc::new(StringArray::from(notes)),
            ],
        )
        .expect("record batch");

        let cols = vec![
            col_meta("payload_json", "jsonb", 0),
            col_meta("plain_note", "varchar(256)", 1),
        ];
        let masker = SampleMasker::new();
        let budget = test_budget();
        let extracted = extract_table_json_schemas(
            "clinical.encounters",
            &cols,
            &[batch],
            &BTreeMap::new(),
            &masker,
            &budget,
            MAX_DISCOVERY_JSON_SCHEMAS_BYTES,
        );

        assert_eq!(extracted.len(), 1, "plain text column should be skipped");
        let json_col = &extracted[0];
        assert_eq!(json_col.table_ref, "clinical.encounters");
        assert_eq!(json_col.column_name, "payload_json");
        assert_eq!(json_col.sampled_rows, 2);
        assert_eq!(json_col.parse_error_rows, 0);
        assert!(!json_col.truncated);
        assert_eq!(json_col.sample_documents.len(), 2);
        assert_eq!(budget.stats().in_use, 0, "all permits released");
        assert!(
            budget.stats().peak_in_use > 0,
            "extraction accounted buffers in ByteBudget"
        );

        let by_path: BTreeMap<&str, &JsonSchemaNodeDto> = json_col
            .nodes
            .iter()
            .map(|n| (n.path.as_str(), n))
            .collect();

        let ssn = by_path.get("$.patient.ssn").expect("ssn path");
        assert_eq!(ssn.present_count, 2);
        assert!((ssn.frequency - 1.0).abs() < f64::EPSILON);
        assert!(ssn.is_leaf);
        assert_eq!(ssn.sensitivity_hint.as_deref(), Some("phi.direct"));
        assert!(ssn.masked_samples.contains(&"***-**-6789".to_owned()));

        // Array elements should count once per row, not twice.
        let item_code = by_path.get("$.items[*].code").expect("array item path");
        assert_eq!(item_code.present_count, 1);
        assert!((item_code.frequency - 0.5).abs() < f64::EPSILON);

        let member_id = by_path.get("$.billing.member_id").expect("billing path");
        assert_eq!(member_id.present_count, 1);
        assert!((member_id.frequency - 0.5).abs() < f64::EPSILON);

        // Security check: zero raw PHI strings anywhere in serialized output.
        let serialized = serde_json::to_string(json_col).expect("serialize");
        let synthetic_fixtures = [
            "900-12-6789",
            "900-48-4312",
            "Maria Ruiz",
            "James Turner",
            "1984-05-19",
            "94107",
            "MBR-592014",
        ];
        for (idx, fixture) in synthetic_fixtures.iter().enumerate() {
            assert!(
                !serialized.contains(fixture),
                "raw synthetic fixture #{idx} leaked into JSON schema metadata"
            );
        }
    }

    #[test]
    fn masks_phi_and_pii_shaped_object_keys_in_paths_keys_and_samples() {
        let schema = Arc::new(Schema::new(vec![Field::new("doc", DataType::Utf8, true)]));
        let rows = vec![Some(
            r#"{"900-12-6789":{"status":"active"},"user@example.org":1,"1984-05-19":"visit","patient:900-48-4312":"note"}"#,
        )];
        let batch = RecordBatch::try_new(schema, vec![Arc::new(StringArray::from(rows))])
            .expect("record batch");

        let cols = vec![col_meta("doc", "jsonb", 0)];
        let extracted = extract_table_json_schemas(
            "clinical.maps",
            &cols,
            &[batch],
            &BTreeMap::new(),
            &SampleMasker::new(),
            &test_budget(),
            MAX_DISCOVERY_JSON_SCHEMAS_BYTES,
        );
        assert_eq!(extracted.len(), 1);
        let serialized = serde_json::to_string(&extracted[0]).expect("serialize");
        for (idx, forbidden) in [
            "900-12-6789",
            "900-48-4312",
            "user@example.org",
            "1984-05-19",
        ]
        .iter()
        .enumerate()
        {
            assert!(
                !serialized.contains(forbidden),
                "raw identifier key #{idx} persisted unmasked in JSON schema metadata"
            );
        }
    }

    #[test]
    fn does_not_downgrade_phi_direct_or_pii_column_to_phi_quasi_for_date_or_zip_keys() {
        let schema = Arc::new(Schema::new(vec![Field::new("doc", DataType::Utf8, true)]));
        let rows = vec![Some(r#"{"dob":"1984-05-19","zip_code":"94107"}"#)];
        let batch = RecordBatch::try_new(schema, vec![Arc::new(StringArray::from(rows))])
            .expect("record batch");

        for col_label in [ClassificationLabel::PhiDirect, ClassificationLabel::Pii] {
            let mut best = BTreeMap::new();
            best.insert("doc".to_owned(), (0.95_f32, col_label));
            let extracted = extract_table_json_schemas(
                "clinical.encounters",
                &[col_meta("doc", "jsonb", 0)],
                std::slice::from_ref(&batch),
                &best,
                &SampleMasker::new(),
                &test_budget(),
                MAX_DISCOVERY_JSON_SCHEMAS_BYTES,
            );
            assert_eq!(extracted.len(), 1);
            let serialized = serde_json::to_string(&extracted[0]).expect("serialize");
            assert!(
                !serialized.contains("1984-**-**"),
                "PhiDirect/Pii column must not expose birth year via PhiQuasi downgrade"
            );
            assert!(
                !serialized.contains("941**"),
                "PhiDirect/Pii column must not expose zip3 via PhiQuasi downgrade"
            );
        }
    }

    #[test]
    fn enforces_depth_sample_row_wide_object_and_wide_array_limits() {
        let mut deep = String::new();
        for i in 0..20 {
            deep.push_str(&format!("{{\"k{i}\":"));
        }
        deep.push_str("\"leaf\"");
        for _ in 0..20 {
            deep.push('}');
        }

        let wide_items: Vec<String> = (0..64).map(|i| format!("{{\"v\":{i}}}")).collect();
        let wide_doc = format!(
            "{{\"arr\":[{}],\"{}\":\"val\"}}",
            wide_items.join(","),
            "k".repeat(256)
        );

        let schema = Arc::new(Schema::new(vec![
            Field::new("doc", DataType::Utf8, true),
            Field::new("wide", DataType::Utf8, true),
        ]));
        let rows: Vec<Option<&str>> = vec![Some(deep.as_str()); 120];
        let wide_rows: Vec<Option<&str>> = vec![Some(wide_doc.as_str()); 120];
        let batch = RecordBatch::try_new(
            schema,
            vec![
                Arc::new(StringArray::from(rows)),
                Arc::new(StringArray::from(wide_rows)),
            ],
        )
        .expect("record batch");

        let cols = vec![col_meta("doc", "jsonb", 0), col_meta("wide", "jsonb", 1)];
        let extracted = extract_table_json_schemas(
            "dbo.events",
            &cols,
            &[batch],
            &BTreeMap::new(),
            &SampleMasker::new(),
            &test_budget(),
            MAX_DISCOVERY_JSON_SCHEMAS_BYTES,
        );
        assert_eq!(extracted.len(), 2);
        let col = &extracted[0];
        assert!(col.truncated);
        assert_eq!(col.sampled_rows, 120);
        assert!(col.sample_documents.len() <= MAX_JSON_SCHEMA_SAMPLE_ROWS);
        assert!(
            col.nodes
                .iter()
                .all(|n| usize::try_from(n.depth).unwrap_or(usize::MAX) <= MAX_JSON_SCHEMA_DEPTH)
        );

        let wide = &extracted[1];
        assert!(wide.truncated);
        assert!(
            wide.nodes
                .iter()
                .all(|n| n.key.len() <= MAX_JSON_SCHEMA_LEAF_BYTES
                    && n.path.len() <= MAX_JSON_SCHEMA_PATH_BYTES)
        );
        if let Some(arr) = wide
            .sample_documents
            .first()
            .and_then(|v| v.get("arr"))
            .and_then(Value::as_array)
        {
            assert!(arr.len() <= MAX_SAMPLE_ARRAY_ITEMS);
        }
    }

    #[test]
    fn stops_gracefully_when_byte_budget_is_exhausted() {
        let tiny_budget = ByteBudget::new(128).expect("tiny budget");
        let schema = Arc::new(Schema::new(vec![Field::new("doc", DataType::Utf8, true)]));
        let rows = vec![Some(r#"{"patient":{"ssn":"900-12-6789"}}"#)];
        let batch = RecordBatch::try_new(schema, vec![Arc::new(StringArray::from(rows))])
            .expect("record batch");

        let extracted = extract_table_json_schemas(
            "clinical.encounters",
            &[col_meta("doc", "jsonb", 0)],
            &[batch],
            &BTreeMap::new(),
            &SampleMasker::new(),
            &tiny_budget,
            MAX_DISCOVERY_JSON_SCHEMAS_BYTES,
        );
        assert!(
            extracted.is_empty(),
            "exhausted ByteBudget should skip parsing without allocating outside budget"
        );
        assert_eq!(tiny_budget.stats().in_use, 0);
    }

    #[test]
    fn rows_beyond_sample_row_cap_still_update_counts_and_respect_caps() {
        let schema = Arc::new(Schema::new(vec![Field::new("doc", DataType::Utf8, true)]));
        let total_rows = MAX_JSON_SCHEMA_SAMPLE_ROWS + 40;
        let rows: Vec<Option<String>> = (0..total_rows)
            .map(|i| {
                Some(format!(
                    r#"{{"patient":{{"ssn":"900-{:02}-{:04}","age":{},"active":{}}}}}"#,
                    (i % 89) + 10,
                    1000 + i,
                    20 + (i % 60),
                    i % 2 == 0,
                ))
            })
            .collect();
        let batch = RecordBatch::try_new(schema, vec![Arc::new(StringArray::from(rows))])
            .expect("record batch");

        let budget = test_budget();
        let extracted = extract_table_json_schemas(
            "clinical.patients",
            &[col_meta("doc", "jsonb", 0)],
            &[batch],
            &BTreeMap::new(),
            &SampleMasker::new(),
            &budget,
            MAX_DISCOVERY_JSON_SCHEMAS_BYTES,
        );
        assert_eq!(extracted.len(), 1);
        let col = &extracted[0];
        let expected_rows = u32::try_from(total_rows).expect("fits u32");
        assert_eq!(col.sampled_rows, expected_rows);
        assert_eq!(col.sample_documents.len(), MAX_JSON_SCHEMA_SAMPLE_ROWS);
        assert_eq!(budget.stats().in_use, 0, "all permits released");

        let by_path: BTreeMap<&str, &JsonSchemaNodeDto> =
            col.nodes.iter().map(|n| (n.path.as_str(), n)).collect();
        for path in ["$.patient.ssn", "$.patient.age", "$.patient.active"] {
            let node = by_path.get(path).expect("expected node");
            assert_eq!(node.present_count, expected_rows);
            assert!((node.frequency - 1.0).abs() < f64::EPSILON);
            assert!(node.masked_samples.len() <= MAX_JSON_SCHEMA_LEAF_SAMPLES);
            assert!(!node.masked_samples.is_empty());
        }
        assert_eq!(
            by_path["$.patient.ssn"].sensitivity_hint.as_deref(),
            Some("phi.direct")
        );

        let serialized = serde_json::to_string(col).expect("serialize");
        assert!(
            !serialized.contains("900-10-1000"),
            "raw synthetic SSN leaked into metadata"
        );
    }

    #[test]
    fn discovers_late_string_sensitivity_after_sample_caps_are_full() {
        let schema = Arc::new(Schema::new(vec![Field::new("doc", DataType::Utf8, true)]));
        let mut rows: Vec<Option<String>> = (0..(MAX_JSON_SCHEMA_SAMPLE_ROWS + 15))
            .map(|i| Some(format!(r#"{{"note":"neutral-entry-{i}"}}"#)))
            .collect();
        // Row beyond MAX_JSON_SCHEMA_SAMPLE_ROWS and MAX_JSON_SCHEMA_LEAF_SAMPLES introduces PHI.
        rows.push(Some(r#"{"note":"900-12-6789"}"#.to_owned()));

        let batch = RecordBatch::try_new(schema, vec![Arc::new(StringArray::from(rows))])
            .expect("record batch");

        let budget = test_budget();
        let extracted = extract_table_json_schemas(
            "clinical.notes",
            &[col_meta("doc", "jsonb", 0)],
            &[batch],
            &BTreeMap::new(),
            &SampleMasker::new(),
            &budget,
            MAX_DISCOVERY_JSON_SCHEMAS_BYTES,
        );
        assert_eq!(extracted.len(), 1);
        let col = &extracted[0];
        let note = col
            .nodes
            .iter()
            .find(|n| n.path == "$.note")
            .expect("note node");
        assert_eq!(
            note.sensitivity_hint.as_deref(),
            Some("phi.direct"),
            "late PHI value must still populate sensitivity_hint after sample caps fill"
        );
        assert_eq!(note.masked_samples.len(), MAX_JSON_SCHEMA_LEAF_SAMPLES);
        assert_eq!(budget.stats().in_use, 0, "all permits released");

        let serialized = serde_json::to_string(col).expect("serialize");
        assert!(
            !serialized.contains("900-12-6789"),
            "raw synthetic SSN leaked into metadata"
        );
    }

    #[test]
    fn deduplicates_array_element_present_count_per_row_beyond_sample_cap() {
        let schema = Arc::new(Schema::new(vec![Field::new("doc", DataType::Utf8, true)]));
        let total_rows = MAX_JSON_SCHEMA_SAMPLE_ROWS + 20;
        let rows: Vec<Option<String>> = (0..total_rows)
            .map(|i| {
                if i % 2 == 0 {
                    Some(format!(
                        r#"{{"items":[{{"code":"A{i}"}},{{"code":"B{i}"}},{{"code":"C{i}"}}]}}"#
                    ))
                } else {
                    Some(r#"{"items":[]}"#.to_owned())
                }
            })
            .collect();
        let batch = RecordBatch::try_new(schema, vec![Arc::new(StringArray::from(rows))])
            .expect("record batch");

        let budget = test_budget();
        let extracted = extract_table_json_schemas(
            "clinical.orders",
            &[col_meta("doc", "jsonb", 0)],
            &[batch],
            &BTreeMap::new(),
            &SampleMasker::new(),
            &budget,
            MAX_DISCOVERY_JSON_SCHEMAS_BYTES,
        );
        assert_eq!(extracted.len(), 1);
        let col = &extracted[0];
        let by_path: BTreeMap<&str, &JsonSchemaNodeDto> =
            col.nodes.iter().map(|n| (n.path.as_str(), n)).collect();

        let expected_present = u32::try_from(total_rows / 2).expect("fits u32");
        let code_node = by_path.get("$.items[*].code").expect("code node");
        assert_eq!(
            code_node.present_count, expected_present,
            "multiple array elements in one row must count once per row"
        );
        assert!((code_node.frequency - 0.5).abs() < f64::EPSILON);
        assert_eq!(budget.stats().in_use, 0, "all permits released");
    }

    #[test]
    fn handles_high_cardinality_object_keys_beyond_cache_cap_and_masks_phi_keys() {
        let schema = Arc::new(Schema::new(vec![Field::new("doc", DataType::Utf8, true)]));
        // Generate more unique keys than MAX_KEY_SANITIZATION_CACHE_ENTRIES across rows within
        // MAX_JSON_SCHEMA_SAMPLE_ROWS so capture_doc remains active when PHI keys arrive after
        // the cache fills.
        let mut rows: Vec<Option<String>> = Vec::new();
        let keys_per_row = 32;
        let filler_rows = (MAX_KEY_SANITIZATION_CACHE_ENTRIES / keys_per_row) + 2;
        for row_idx in 0..filler_rows {
            let pairs: Vec<String> = (0..keys_per_row)
                .map(|k| format!("\"dyn_{row_idx}_{k}\":{k}"))
                .collect();
            rows.push(Some(format!("{{{}}}", pairs.join(","))));
        }
        rows.push(Some(
            r#"{"900-48-4312":"val","late@example.org":"val","1984-05-19":"val"}"#.to_owned(),
        ));

        let batch = RecordBatch::try_new(schema, vec![Arc::new(StringArray::from(rows))])
            .expect("record batch");

        let budget = test_budget();
        let extracted = extract_table_json_schemas(
            "clinical.dynamic_maps",
            &[col_meta("doc", "jsonb", 0)],
            &[batch],
            &BTreeMap::new(),
            &SampleMasker::new(),
            &budget,
            MAX_DISCOVERY_JSON_SCHEMAS_BYTES,
        );
        assert_eq!(extracted.len(), 1);
        let col = &extracted[0];
        assert!(col.truncated);
        assert!(col.nodes.len() <= MAX_JSON_SCHEMA_PATHS_PER_COLUMN);
        assert_eq!(budget.stats().in_use, 0, "all permits released");

        let serialized = serde_json::to_string(col).expect("serialize");
        for forbidden in ["900-48-4312", "late@example.org", "1984-05-19"] {
            assert!(
                !serialized.contains(forbidden),
                "raw PHI-shaped key leaked after key cache cap was reached"
            );
        }
    }

    #[test]
    fn key_cache_accounts_permits_in_byte_budget_and_falls_back_on_budget_miss() {
        let masker = SampleMasker::new();
        let budget = ByteBudget::new(160).expect("small budget");
        let mut permits = Vec::new();
        let mut cache = SanitizedKeyCache::new();

        // First key fits within budget and acquires a permit.
        let (k1, h1) = sanitize_json_object_key_cached(
            "patient_status",
            None,
            &masker,
            &budget,
            &mut permits,
            &mut cache,
        );
        assert_eq!(k1, "patient_status");
        assert_eq!(h1, None);
        assert_eq!(cache.len(), 1);
        assert_eq!(permits.len(), 1);
        let used_after_first = budget.stats().in_use;
        assert!(used_after_first >= "patient_status".len() + KEY_CACHE_ENTRY_OVERHEAD_BYTES);

        // Cache hit does not acquire additional permits.
        let (k1_hit, h1_hit) = sanitize_json_object_key_cached(
            "patient_status",
            None,
            &masker,
            &budget,
            &mut permits,
            &mut cache,
        );
        assert_eq!(k1_hit, "patient_status");
        assert_eq!(h1_hit, None);
        assert_eq!(permits.len(), 1);
        assert_eq!(budget.stats().in_use, used_after_first);

        // Second key exceeds remaining budget: falls back to uncached sanitization without
        // inserting into the cache or leaking raw PHI.
        let (k2, h2) = sanitize_json_object_key_cached(
            "900-12-6789",
            None,
            &masker,
            &budget,
            &mut permits,
            &mut cache,
        );
        assert_ne!(k2, "900-12-6789");
        assert_eq!(h2, Some("phi.direct"));
        assert_eq!(cache.len(), 1, "budget miss must not insert into key_cache");
        assert_eq!(permits.len(), 1);

        drop(cache);
        drop(permits);
        assert_eq!(budget.stats().in_use, 0, "all key cache permits released");
    }

    #[test]
    fn key_cache_skips_secret_hinted_keys() {
        let masker = SampleMasker::new();
        let budget = test_budget();
        let mut permits = Vec::new();
        let mut cache = SanitizedKeyCache::new();

        // Synthetic JWT-shaped key (header.payload.signature) and secret-named key.
        let synthetic_jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJzeW50aGV0aWMifQ.dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
        let (masked_jwt, jwt_hint) = sanitize_json_object_key_cached(
            synthetic_jwt,
            None,
            &masker,
            &budget,
            &mut permits,
            &mut cache,
        );
        assert_eq!(jwt_hint, Some("secret"));
        assert_ne!(masked_jwt, synthetic_jwt);
        assert!(cache.is_empty(), "JWT-shaped secret key must not be cached");
        assert!(permits.is_empty());

        let (api_key_name, api_key_hint) = sanitize_json_object_key_cached(
            "api_key",
            None,
            &masker,
            &budget,
            &mut permits,
            &mut cache,
        );
        assert_eq!(api_key_name, "api_key");
        assert_eq!(api_key_hint, Some("secret"));
        assert!(
            cache.is_empty(),
            "keys with secret sensitivity hint must not be cached"
        );
        assert!(permits.is_empty());
        assert_eq!(budget.stats().in_use, 0);
    }
}
