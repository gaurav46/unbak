//! Bounded in-memory JSON schema inference and leaf-masked document sampling for worker discovery.
//!
//! Parses sampled JSON cells strictly inside `unbak-worker`, infers normalized `JSONPath` trees,
//! value kinds, presence frequencies, heuristic sensitivity hints, and bounded per-row masked
//! document snapshots. Every non-null leaf value is passed through [`SampleMasker`] before leaving
//! the worker so `unbak-server` never receives raw unmasked PHI, PII, or secrets.

use std::collections::{BTreeMap, BTreeSet};

use arrow_array::{Array, LargeStringArray, RecordBatch, StringArray};
use arrow_schema::DataType;
use serde_json::{Map, Value};
use unbak_classify::SampleMasker;
use unbak_core::{ColumnMeta, Sensitive};
use unbak_server::models::{
    ClassificationLabel, JsonColumnSchemaDto, JsonSchemaNodeDto, JsonValueKind,
    MAX_JSON_SCHEMA_COLUMN_BYTES, MAX_JSON_SCHEMA_DEPTH, MAX_JSON_SCHEMA_LEAF_BYTES,
    MAX_JSON_SCHEMA_LEAF_SAMPLES, MAX_JSON_SCHEMA_PATHS_PER_COLUMN, MAX_JSON_SCHEMA_SAMPLE_ROWS,
    bound_json_column_schema, truncate_utf8_bytes,
};

/// Maximum UTF-8 byte length of a single raw JSON cell parsed during discovery schema extraction.
const MAX_RAW_JSON_CELL_BYTES: usize = 64 * 1024;

/// Maximum number of array elements retained per array in a leaf-masked sample document.
const MAX_SAMPLE_ARRAY_ITEMS: usize = 16;

#[derive(Debug, Default)]
struct NodeAccum {
    key: String,
    parent_path: Option<String>,
    depth: u32,
    value_types: BTreeSet<JsonValueKind>,
    present_count: u32,
    is_leaf: bool,
    masked_samples: Vec<String>,
    sensitivity_hint: Option<String>,
}

/// Extract bounded JSON schema metadata and leaf-masked per-row document snapshots for all
/// JSON-bearing string columns in `table_columns`.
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
) -> Vec<JsonColumnSchemaDto> {
    let mut schemas = Vec::new();
    for col in table_columns {
        let column_label = best_label_by_col.get(&col.name).map(|(_, label)| *label);
        if let Some(schema) = extract_column_json_schema(
            table_ref,
            &col.name,
            &col.native_type.name,
            batches,
            column_label,
            masker,
        ) {
            schemas.push(schema);
        }
    }
    schemas
}

fn extract_column_json_schema(
    table_ref: &str,
    column_name: &str,
    native_type: &str,
    batches: &[RecordBatch],
    column_label: Option<ClassificationLabel>,
    masker: &SampleMasker,
) -> Option<JsonColumnSchemaDto> {
    let is_declared_json = matches!(
        native_type.trim().to_ascii_lowercase().as_str(),
        "json" | "jsonb"
    );

    let mut nodes: BTreeMap<String, NodeAccum> = BTreeMap::new();
    let mut sample_documents: Vec<Value> = Vec::new();
    let mut sampled_rows: u32 = 0;
    let mut parse_error_rows: u32 = 0;
    let mut truncated = false;
    let mut non_null_seen: usize = 0;

    for batch in batches {
        let Ok(col_idx) = batch.schema().index_of(column_name) else {
            continue;
        };
        let array = batch.column(col_idx).as_ref();
        if !matches!(array.data_type(), DataType::Utf8 | DataType::LargeUtf8) {
            return None;
        }

        for row_idx in 0..array.len() {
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
            let Ok(parsed) = serde_json::from_str::<Value>(trimmed) else {
                parse_error_rows = parse_error_rows.saturating_add(1);
                continue;
            };
            if !matches!(parsed, Value::Object(_) | Value::Array(_)) {
                parse_error_rows = parse_error_rows.saturating_add(1);
                continue;
            }

            sampled_rows = sampled_rows.saturating_add(1);
            let mut visited_in_row: BTreeSet<String> = BTreeSet::new();
            let capture_doc = sample_documents.len() < MAX_JSON_SCHEMA_SAMPLE_ROWS;
            let masked_doc = visit_json_value(
                &parsed,
                "$",
                "$",
                None,
                0,
                column_label,
                masker,
                &mut nodes,
                &mut visited_in_row,
                &mut truncated,
                capture_doc,
            );
            for path in visited_in_row {
                if let Some(acc) = nodes.get_mut(&path) {
                    acc.present_count = acc.present_count.saturating_add(1);
                }
            }
            if capture_doc && let Some(doc) = masked_doc {
                sample_documents.push(doc);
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

    bound_json_column_schema(schema, MAX_JSON_SCHEMA_COLUMN_BYTES)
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

#[expect(clippy::too_many_arguments)]
fn visit_json_value(
    value: &Value,
    path: &str,
    key: &str,
    parent_path: Option<&str>,
    depth: usize,
    column_label: Option<ClassificationLabel>,
    masker: &SampleMasker,
    nodes: &mut BTreeMap<String, NodeAccum>,
    visited_in_row: &mut BTreeSet<String>,
    truncated: &mut bool,
    capture_doc: bool,
) -> Option<Value> {
    if depth > MAX_JSON_SCHEMA_DEPTH {
        *truncated = true;
        return None;
    }

    let kind = json_value_kind(value);
    let is_primitive_leaf = !matches!(value, Value::Object(_) | Value::Array(_));

    let can_record_node =
        nodes.contains_key(path) || nodes.len() < MAX_JSON_SCHEMA_PATHS_PER_COLUMN;
    if can_record_node {
        let depth_u32 = u32::try_from(depth).unwrap_or(u32::MAX);
        let acc = nodes.entry(path.to_owned()).or_insert_with(|| NodeAccum {
            key: key.to_owned(),
            parent_path: parent_path.map(str::to_owned),
            depth: depth_u32,
            value_types: BTreeSet::new(),
            present_count: 0,
            is_leaf: is_primitive_leaf,
            masked_samples: Vec::new(),
            sensitivity_hint: key_sensitivity_hint(key),
        });
        acc.value_types.insert(kind);
        if is_primitive_leaf {
            acc.is_leaf = true;
        }
        visited_in_row.insert(path.to_owned());
    } else {
        *truncated = true;
    }

    match value {
        Value::Null => capture_doc.then_some(Value::Null),
        Value::String(s) => {
            let masked = mask_json_leaf(s, key, column_label, masker);
            if let Some(acc) = nodes.get_mut(path) {
                if acc.sensitivity_hint.is_none() {
                    acc.sensitivity_hint = masked_pattern_sensitivity_hint(&masked);
                }
                push_unique_sample(&mut acc.masked_samples, &masked);
            }
            capture_doc.then_some(Value::String(masked))
        }
        Value::Number(n) => {
            let raw = n.to_string();
            let masked = mask_json_leaf(&raw, key, column_label, masker);
            if let Some(acc) = nodes.get_mut(path) {
                push_unique_sample(&mut acc.masked_samples, &masked);
            }
            capture_doc.then_some(Value::String(masked))
        }
        Value::Bool(b) => {
            let raw = if *b { "true" } else { "false" };
            let masked = mask_json_leaf(raw, key, column_label, masker);
            if let Some(acc) = nodes.get_mut(path) {
                push_unique_sample(&mut acc.masked_samples, &masked);
            }
            capture_doc.then_some(Value::String(masked))
        }
        Value::Object(map) => {
            if depth >= MAX_JSON_SCHEMA_DEPTH {
                if !map.is_empty() {
                    *truncated = true;
                }
                return capture_doc.then(|| Value::Object(Map::new()));
            }
            let mut masked_map = if capture_doc { Some(Map::new()) } else { None };
            for (child_key, child_val) in map {
                let child_path = format_child_field_path(path, child_key);
                let masked_child = visit_json_value(
                    child_val,
                    &child_path,
                    child_key,
                    Some(path),
                    depth.saturating_add(1),
                    column_label,
                    masker,
                    nodes,
                    visited_in_row,
                    truncated,
                    capture_doc,
                );
                if let (Some(out), Some(val)) = (masked_map.as_mut(), masked_child) {
                    let bounded_key = if child_key.len() <= MAX_JSON_SCHEMA_LEAF_BYTES {
                        child_key.clone()
                    } else {
                        truncate_utf8_bytes(child_key, MAX_JSON_SCHEMA_LEAF_BYTES).to_owned()
                    };
                    out.insert(bounded_key, val);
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
            let mut masked_items = if capture_doc { Some(Vec::new()) } else { None };
            for (idx, item) in items.iter().enumerate() {
                let capture_item = capture_doc && idx < MAX_SAMPLE_ARRAY_ITEMS;
                let masked_elem = visit_json_value(
                    item,
                    &elem_path,
                    "[*]",
                    Some(path),
                    depth.saturating_add(1),
                    column_label,
                    masker,
                    nodes,
                    visited_in_row,
                    truncated,
                    capture_item,
                );
                if let (Some(out), Some(val)) = (masked_items.as_mut(), masked_elem) {
                    out.push(val);
                }
            }
            masked_items.map(Value::Array)
        }
    }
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
    column_label: Option<ClassificationLabel>,
    masker: &SampleMasker,
) -> String {
    let effective_label = resolve_leaf_mask_label(key, column_label);
    let masked = masker.mask_value(&Sensitive::new(raw), effective_label);
    if masked.len() <= MAX_JSON_SCHEMA_LEAF_BYTES {
        masked
    } else {
        truncate_utf8_bytes(&masked, MAX_JSON_SCHEMA_LEAF_BYTES).to_owned()
    }
}

fn resolve_leaf_mask_label(
    key: &str,
    column_label: Option<ClassificationLabel>,
) -> ClassificationLabel {
    if matches!(column_label, Some(ClassificationLabel::Secret)) {
        return ClassificationLabel::Secret;
    }
    match key_sensitivity_hint(key).as_deref() {
        Some("secret") => ClassificationLabel::Secret,
        Some("phi.quasi") => ClassificationLabel::PhiQuasi,
        _ => ClassificationLabel::PhiDirect,
    }
}

fn key_sensitivity_hint(key: &str) -> Option<String> {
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
        return Some("secret".to_owned());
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
        return Some("phi.direct".to_owned());
    }
    if lower.contains("dob")
        || lower.contains("birth")
        || lower.contains("zip")
        || lower.contains("postal")
        || lower.contains("date")
    {
        return Some("phi.quasi".to_owned());
    }
    None
}

fn masked_pattern_sensitivity_hint(masked: &str) -> Option<String> {
    if masked.starts_with("***-**-")
        || masked.starts_with("***-***-")
        || masked.starts_with("****-****-****-")
        || masked.contains("@***.invalid")
    {
        return Some("phi.direct".to_owned());
    }
    if masked.ends_with("-**-**") || (masked.len() == 5 && masked.ends_with("**")) {
        return Some("phi.quasi".to_owned());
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
        let extracted = extract_table_json_schemas(
            "clinical.encounters",
            &cols,
            &[batch],
            &BTreeMap::new(),
            &masker,
        );

        assert_eq!(extracted.len(), 1, "plain text column should be skipped");
        let json_col = &extracted[0];
        assert_eq!(json_col.table_ref, "clinical.encounters");
        assert_eq!(json_col.column_name, "payload_json");
        assert_eq!(json_col.sampled_rows, 2);
        assert_eq!(json_col.parse_error_rows, 0);
        assert!(!json_col.truncated);
        assert_eq!(json_col.sample_documents.len(), 2);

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
        for raw_secret in [
            "900-12-6789",
            "900-48-4312",
            "Maria Ruiz",
            "James Turner",
            "1984-05-19",
            "94107",
            "MBR-592014",
        ] {
            assert!(
                !serialized.contains(raw_secret),
                "raw sensitive value `{raw_secret}` leaked into JSON schema metadata"
            );
        }
    }

    #[test]
    fn enforces_depth_and_sample_row_limits() {
        let mut deep = String::new();
        for i in 0..20 {
            deep.push_str(&format!("{{\"k{i}\":"));
        }
        deep.push_str("\"leaf\"");
        for _ in 0..20 {
            deep.push('}');
        }

        let schema = Arc::new(Schema::new(vec![Field::new("doc", DataType::Utf8, true)]));
        let rows: Vec<Option<&str>> = vec![Some(deep.as_str()); 120];
        let batch = RecordBatch::try_new(schema, vec![Arc::new(StringArray::from(rows))])
            .expect("record batch");

        let cols = vec![col_meta("doc", "jsonb", 0)];
        let extracted = extract_table_json_schemas(
            "dbo.events",
            &cols,
            &[batch],
            &BTreeMap::new(),
            &SampleMasker::new(),
        );
        assert_eq!(extracted.len(), 1);
        let col = &extracted[0];
        assert!(col.truncated);
        assert_eq!(col.sampled_rows, 120);
        assert!(col.sample_documents.len() <= MAX_JSON_SCHEMA_SAMPLE_ROWS);
        assert!(
            col.nodes
                .iter()
                .all(|n| usize::try_from(n.depth).unwrap_or(usize::MAX) <= MAX_JSON_SCHEMA_DEPTH)
        );
    }
}
