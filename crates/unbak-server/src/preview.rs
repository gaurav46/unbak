//! Stateless control-plane column transform preview engine powered by `unbak-deid`,
//! `unbak-policy` (`PolicyCompiler`), and ephemeral preview keys derived via `unbak-keys`.
//!
//! Previews never read production key material, never mutate saved `PolicyVersion` records,
//! never open source database connections, and cap sample evaluation at [`MAX_PREVIEW_SAMPLES`].

use std::collections::btree_map::Entry;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::Arc;

use arrow_array::{
    Array, ArrayRef, BooleanArray, Date32Array, Decimal128Array, Float32Array, Float64Array,
    Int8Array, Int16Array, Int32Array, Int64Array, RecordBatch, StringArray,
    TimestampMicrosecondArray, UInt8Array,
};
use arrow_schema::{DataType, Field, Schema};
use sha2::{Digest, Sha256};
use unbak_core::{ColumnMeta, SecretBytes, Sensitive, TableId, TableMeta, Zeroizing};
use unbak_deid::{
    CategoricalDpConfig, CategoricalDpStats, CategoricalProfiler, ContinuousProfiler,
    ContinuousProfilerConfig, DEFAULT_REFERENCE_DATE_DAYS, DeidError, GeoProfiler, MICROS_PER_DAY,
    SemiStructuredFormat, cast_array, categorical_array, categorical_array_partitioned,
    character_scramble_array, character_substitution_array, civil_from_days, constant_array,
    continuous_arrays_partitioned, custom_categorical_array, date_shift_array, days_from_civil,
    evaluate_template_row, event_timestamps_sequence_arrays, fake_array_with_options,
    generalize_array, geo_pair_arrays, mask_csv_array, mask_semi_structured_array, noise_array,
    null_array, random_boolean_array, random_number_array, random_timestamp_array, redact_array,
    regex_mask_array, sequential_integer_array, tokenize_array,
};
use unbak_keys::derive_hybrid_kek;
use unbak_policy::{
    ColumnPolicy, ColumnRule, CsvIndexMaskRule, DEFAULT_CATEGORICAL_DP_EPSILON,
    DEFAULT_CATEGORICAL_DP_MIN_CATEGORY_COUNT, DEFAULT_CONTINUOUS_EPSILON,
    DEFAULT_CONTINUOUS_MIN_PARTITION_SIZE, DEFAULT_GEO_GRID_SIZE_KM, DEFAULT_GEO_MIN_CELL_COUNT,
    DEFAULT_MAX_CATEGORICAL_DISTINCT, DEFAULT_MAX_CATEGORICAL_PARTITIONS, EntityBinding,
    EntityType, EnvironmentTag, FakeKind, FiniteF64, GeneralizeMode, GeoRole, NoMatchFallback,
    NoiseMode, ParseErrorFallback, ParsedConstant, PathMaskRule, PolicyCompiler, PolicySpec,
    PolicyState, RegexMaskRule, RowPredicate, RowRule, TablePolicy, parse_constant_literal,
};
use unbak_types::LogicalType;
use uuid::Uuid;

use crate::error::{Result, ServerError};
use crate::models::{
    CatalogColumnDto, CategoricalDpPreviewSummary, CategoricalPartitionPreviewSummary,
    ClassificationLabel, ColumnAction, ColumnPreviewResult, ContinuousCorrelationSummary,
    ContinuousDistributionPreviewSummary, CsvDefaultRuleParam, CsvIndexRuleParam, GeoPreviewRow,
    MAX_PREVIEW_COLUMNS, MAX_PREVIEW_IDENTIFIER_BYTES, MAX_PREVIEW_REASON_BYTES,
    MAX_PREVIEW_ROW_FILTER_BYTES, MAX_PREVIEW_ROWS, MAX_PREVIEW_SAMPLES, PathRuleParam,
    PolicyColumnRule, PolicyEnvironment, PolicyPreviewRequest, PolicyPreviewResponse,
    PolicyTableRule, PreviewRow, PreviewRowCell, PreviewSamplePair, PreviewSampleSource,
    RegexRuleParam, RowColumnOverride, TransformParams,
};

/// Default ephemeral key reference name when a keyed action has no explicit `key_name`.
pub const DEFAULT_PREVIEW_KEY_NAME: &str = "ephemeral-preview-key";

/// Default maximum day shift for `date_shift` previews (matches policy default).
pub const DEFAULT_PREVIEW_DATE_SHIFT_MAX_DAYS: u16 = 180;

/// Default trailing characters preserved by `redact` previews (within `MAX_LOWER_ENV_PHI_DIRECT_KEEP_LAST`).
pub const DEFAULT_PREVIEW_REDACT_KEEP_LAST: usize = 4;

/// Default numeric bucket width for `generalize` previews on numeric columns.
pub const DEFAULT_PREVIEW_BUCKET_WIDTH: i64 = 10;

fn is_redacted_placeholder(value: &str) -> bool {
    if matches!(
        value,
        "<redacted:date>" | "<redacted:timestamp>" | "<redacted:scalar>"
    ) {
        return true;
    }
    let Some(inner) = value.strip_prefix("<redacted:") else {
        return false;
    };
    let Some(digits) = inner
        .strip_suffix(" chars>")
        .or_else(|| inner.strip_suffix(" bytes>"))
    else {
        return false;
    };
    !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit())
}

/// Mask a cached preview cell fail-closed using [`unbak_classify::SampleMasker::mask_value`]
/// unless it is already an exact `<redacted:...>` placeholder.
pub(crate) fn mask_cached_cell_if_needed(
    masker: &unbak_classify::SampleMasker,
    value: &str,
    label: ClassificationLabel,
) -> String {
    if is_redacted_placeholder(value) {
        return value.to_owned();
    }
    masker.mask_value(&Sensitive::new(value), label)
}

/// Mask every non-null cell in `rows` (bounded by [`MAX_PREVIEW_ROWS`]) for any column whose
/// effective classification in `classifications` is missing or non-`Public`.
pub(crate) fn mask_table_rows_for_classifications(
    columns: &[String],
    rows: &mut [Vec<Option<String>>],
    classifications: &BTreeMap<String, ClassificationLabel>,
) {
    let masker = unbak_classify::SampleMasker::new();
    let col_mask_labels: Vec<Option<ClassificationLabel>> = columns
        .iter()
        .map(|col_name| match classifications.get(col_name).copied() {
            Some(ClassificationLabel::Public) => None,
            Some(label) => Some(label),
            None => Some(ClassificationLabel::Confidential),
        })
        .collect();

    if col_mask_labels.iter().all(Option::is_none) {
        return;
    }

    for row in rows.iter_mut().take(MAX_PREVIEW_ROWS) {
        for (ci, mask_label) in col_mask_labels.iter().enumerate() {
            if let Some(label) = mask_label
                && let Some(Some(cell)) = row.get_mut(ci)
            {
                *cell = mask_cached_cell_if_needed(&masker, cell, *label);
            }
        }
    }
}

/// Catalog metadata and cached samples loaded from [`crate::store::MetadataStore`] for a preview.
#[derive(Debug)]
pub struct PolicyPreviewContext {
    /// Policy identifier.
    pub policy_id: Uuid,
    /// Policy environment governing lower-env validation warnings.
    pub environment: PolicyEnvironment,
    /// Resolved snapshot ID (explicit or latest discovered snapshot for the policy connection).
    pub snapshot_id: Option<Uuid>,
    /// Catalog column metadata keyed by column name, if a matching catalog table was found.
    pub catalog_columns: BTreeMap<String, CatalogColumnDto>,
    /// Reviewed/approved catalog classifications keyed by column name.
    pub catalog_classifications: BTreeMap<String, ClassificationLabel>,
    /// Cached samples keyed by column name (masked by default; unmasked only when authorized & audited).
    pub column_samples: BTreeMap<String, ColumnCachedSamples>,
    /// Optional row-aligned cached table samples (masked by default; unmasked only when authorized & audited).
    pub table_rows: Option<TableCachedRows>,
    /// Hash-chained audit entry ID recorded when `use_unmasked` accessed stored unmasked samples.
    pub audit_entry_id: Option<Uuid>,
}

/// Immutable row-aligned sample tuples stored in the control plane and shared via [`Arc`].
///
/// Row contents are zeroized on drop when the final [`Arc`] reference is released and are
/// redacted from [`std::fmt::Debug`].
pub struct StoredTableSampleRows {
    /// Ordered column names corresponding to each tuple position in `rows`.
    pub columns: Vec<String>,
    /// Up to [`MAX_PREVIEW_ROWS`] row-aligned tuples, zeroized on drop and redacted from `Debug`.
    pub rows: Sensitive<Zeroizing<Vec<Vec<Option<String>>>>>,
}

impl std::fmt::Debug for StoredTableSampleRows {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StoredTableSampleRows")
            .field("columns", &self.columns)
            .field("row_count", &self.rows.expose_secret().len())
            .finish()
    }
}

/// Row-aligned cached sample tuples resolved from the control-plane store for a table.
pub struct TableCachedRows {
    /// Whether these row tuples are masked or audited unmasked values.
    pub source: PreviewSampleSource,
    /// Shared handle to the stored column names and row-aligned sample tuples.
    pub data: Arc<StoredTableSampleRows>,
}

impl TableCachedRows {
    /// Construct a [`TableCachedRows`] sharing an existing [`Arc<StoredTableSampleRows>`].
    #[must_use]
    pub fn from_shared(source: PreviewSampleSource, data: Arc<StoredTableSampleRows>) -> Self {
        Self { source, data }
    }

    /// Borrow the ordered column names.
    #[must_use]
    pub fn columns(&self) -> &[String] {
        &self.data.columns
    }

    /// Borrow the row-aligned sample tuples.
    #[must_use]
    pub fn rows(&self) -> &[Vec<Option<String>>] {
        self.data.rows.expose_secret().as_slice()
    }
}

impl std::fmt::Debug for TableCachedRows {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TableCachedRows")
            .field("source", &self.source)
            .field("columns", &self.data.columns)
            .field("row_count", &self.data.rows.expose_secret().len())
            .finish()
    }
}

/// Cached samples resolved from the control-plane store for a single column.
pub struct ColumnCachedSamples {
    /// Whether these samples are masked or audited unmasked values.
    pub source: PreviewSampleSource,
    /// Up to [`MAX_PREVIEW_SAMPLES`] sample strings, zeroized on drop and redacted from `Debug`.
    pub values: Sensitive<Zeroizing<Vec<String>>>,
}

impl std::fmt::Debug for ColumnCachedSamples {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ColumnCachedSamples")
            .field("source", &self.source)
            .field("count", &self.values.expose_secret().len())
            .finish()
    }
}

/// Derive a deterministic 32-byte ephemeral preview key via `unbak-keys` (`derive_hybrid_kek`).
///
/// Production KEK/DEK material is never accessed. Changing `key_name` produces a distinct
/// derived key so tokenization, fake, and date-shift previews visibly respond to key edits.
///
/// # Errors
/// Returns [`ServerError::Crypto`] if HKDF key derivation fails.
pub fn derive_ephemeral_preview_key(
    policy_id: Uuid,
    table_ref: &str,
    column: &str,
    key_name: &str,
) -> Result<SecretBytes> {
    let mut seed_hasher = Sha256::new();
    seed_hasher.update(b"unbak-preview-ephemeral-seed-v1|");
    seed_hasher.update(policy_id.as_bytes());
    seed_hasher.update(b"|");
    seed_hasher.update(key_name.as_bytes());
    let classical_seed: [u8; 32] = seed_hasher.finalize().into();

    let mut shared_hasher = Sha256::new();
    shared_hasher.update(b"unbak-preview-ephemeral-domain-v1|");
    shared_hasher.update(table_ref.as_bytes());
    shared_hasher.update(b"|");
    shared_hasher.update(column.as_bytes());
    let shared_seed: [u8; 32] = shared_hasher.finalize().into();

    let salt_input = format!("preview:{policy_id}:{table_ref}:{column}:{key_name}");
    let derived = derive_hybrid_kek(
        &classical_seed,
        &shared_seed,
        salt_input.as_bytes(),
        key_name,
        "ephemeral-preview-kek",
        "ephemeral-preview-pqc",
    )
    .map_err(|err| {
        ServerError::Crypto(format!("ephemeral preview key derivation failed: {err}"))
    })?;

    Ok(SecretBytes::new(derived.as_slice()))
}

fn derive_optional_preview_key(
    policy_id: Uuid,
    table_ref: &str,
    column: &str,
    key_ref: Option<&str>,
) -> Result<Option<SecretBytes>> {
    key_ref
        .map(|kr| derive_ephemeral_preview_key(policy_id, table_ref, column, kr))
        .transpose()
}

fn derive_sub_rule_preview_keys<'a>(
    policy_id: Uuid,
    table_ref: &str,
    column: &str,
    sub_rules: impl IntoIterator<Item = &'a ColumnRule>,
) -> Result<BTreeMap<String, SecretBytes>> {
    let mut keys = BTreeMap::new();
    for sub in sub_rules {
        let maybe_key = match sub {
            ColumnRule::Tokenize { key_ref, .. }
            | ColumnRule::IntegerKey { key_ref, .. }
            | ColumnRule::Fake { key_ref, .. }
            | ColumnRule::DateShift { key_ref, .. }
            | ColumnRule::CharacterSubstitution { key_ref, .. } => Some(key_ref.as_str()),
            ColumnRule::CharacterScramble {
                key_ref: Some(key_ref),
                ..
            }
            | ColumnRule::Noise {
                key_ref: Some(key_ref),
                ..
            }
            | ColumnRule::CustomCategorical {
                key_ref: Some(key_ref),
                ..
            }
            | ColumnRule::RandomNumber {
                key_ref: Some(key_ref),
                ..
            }
            | ColumnRule::RandomTimestamp {
                key_ref: Some(key_ref),
                ..
            } => Some(key_ref.as_str()),
            _ => None,
        };
        if let Some(key_ref) = maybe_key
            && let Entry::Vacant(entry) = keys.entry(key_ref.to_owned())
        {
            let derived = derive_ephemeral_preview_key(policy_id, table_ref, column, key_ref)?;
            entry.insert(derived);
        }
    }
    Ok(keys)
}

fn check_identifier_len(field: &str, value: &str) -> Result<()> {
    if value.len() > MAX_PREVIEW_IDENTIFIER_BYTES {
        return Err(ServerError::Validation(format!(
            "{field} exceeds maximum length of {MAX_PREVIEW_IDENTIFIER_BYTES} bytes"
        )));
    }
    Ok(())
}

/// Validate structure and DoS bounds of a [`PolicyPreviewRequest`] prior to any sample access or
/// audit log write.
///
/// # Errors
/// Returns [`ServerError::Validation`] if:
/// - `schema_name` or `table_name` is empty or exceeds [`MAX_PREVIEW_IDENTIFIER_BYTES`],
/// - `table_rule.columns` is empty, exceeds [`MAX_PREVIEW_COLUMNS`], or contains empty or
///   duplicate column names,
/// - any identifier or key reference field exceeds [`MAX_PREVIEW_IDENTIFIER_BYTES`],
/// - an explicit `req.column` filter is empty, too long, or absent from `table_rule.columns`,
/// - `req.reason` exceeds [`MAX_PREVIEW_REASON_BYTES`], or
/// - `req.use_unmasked` is `true` without a non-empty `req.reason`.
///
/// Returns [`ServerError::InvalidRowFilter`] if `req.row_filter` exceeds
/// [`MAX_PREVIEW_ROW_FILTER_BYTES`] or fails [`RowPredicate::parse`].
pub fn validate_preview_request(req: &PolicyPreviewRequest) -> Result<()> {
    if let Some(ref reason) = req.reason
        && reason.len() > MAX_PREVIEW_REASON_BYTES
    {
        return Err(ServerError::Validation(format!(
            "reason exceeds maximum length of {MAX_PREVIEW_REASON_BYTES} bytes"
        )));
    }
    if req.use_unmasked
        && req
            .reason
            .as_deref()
            .map(str::trim)
            .is_none_or(str::is_empty)
    {
        return Err(ServerError::Validation(
            "unmasked preview requires a non-empty business reason".to_owned(),
        ));
    }

    let table_rule = &req.table_rule;
    if table_rule.schema_name.trim().is_empty() || table_rule.table_name.trim().is_empty() {
        return Err(ServerError::Validation(
            "table_rule schema_name and table_name must be non-empty".to_owned(),
        ));
    }
    check_identifier_len("table_rule.schema_name", &table_rule.schema_name)?;
    check_identifier_len("table_rule.table_name", &table_rule.table_name)?;
    if let Some(ref et) = table_rule.entity_type {
        check_identifier_len("table_rule.entity_type", et)?;
    }
    if let Some(ref ek) = table_rule.entity_key_column {
        check_identifier_len("table_rule.entity_key_column", ek)?;
    }

    if table_rule.columns.is_empty() {
        return Err(ServerError::Validation(
            "table_rule must include at least one column to preview".to_owned(),
        ));
    }
    if table_rule.columns.len() > MAX_PREVIEW_COLUMNS {
        return Err(ServerError::Validation(format!(
            "table_rule.columns exceeds maximum of {MAX_PREVIEW_COLUMNS} columns per preview request"
        )));
    }

    let mut seen_columns: BTreeSet<&str> = BTreeSet::new();
    for col in &table_rule.columns {
        if col.column.trim().is_empty() {
            return Err(ServerError::Validation(
                "table_rule.columns entries must have non-empty column names".to_owned(),
            ));
        }
        check_identifier_len("column name", &col.column)?;
        if !seen_columns.insert(col.column.as_str()) {
            return Err(ServerError::Validation(format!(
                "duplicate column `{}` in table_rule.columns",
                col.column
            )));
        }
        if let Some(ref kn) = col.key_name {
            check_identifier_len("key_name", kn)?;
        }
        if let Some(ref et) = col.entity_type {
            check_identifier_len("entity_type", et)?;
        }
        if let Some(ref params) = col.transform_params {
            crate::store::validate_transform_params(
                col.action,
                params,
                None,
                col.classification,
                &format!("column `{}`", col.column),
            )?;
        } else if matches!(
            col.action,
            ColumnAction::JsonMask
                | ColumnAction::XmlMask
                | ColumnAction::HtmlMask
                | ColumnAction::CsvMask
                | ColumnAction::RegexMask
                | ColumnAction::Template
                | ColumnAction::Algebraic
                | ColumnAction::CrossTableSum
        ) {
            crate::store::validate_transform_params(
                col.action,
                &TransformParams::default(),
                None,
                col.classification,
                &format!("column `{}`", col.column),
            )?;
        }
    }

    if let Some(ref filter_col) = req.column {
        if filter_col.trim().is_empty() {
            return Err(ServerError::Validation(
                "column filter must be non-empty when specified".to_owned(),
            ));
        }
        check_identifier_len("column", filter_col)?;
        if !seen_columns.contains(filter_col.as_str()) {
            return Err(ServerError::Validation(format!(
                "column `{filter_col}` is not in table_rule.columns"
            )));
        }
    }

    if let Some(ref filter_expr) = req.row_filter {
        if filter_expr.len() > MAX_PREVIEW_ROW_FILTER_BYTES {
            return Err(ServerError::InvalidRowFilter(format!(
                "row_filter exceeds maximum length of {MAX_PREVIEW_ROW_FILTER_BYTES} bytes"
            )));
        }
        let trimmed = filter_expr.trim();
        if !trimmed.is_empty() {
            RowPredicate::parse(trimmed).map_err(|err| {
                ServerError::InvalidRowFilter(format!("invalid row_filter predicate: {err}"))
            })?;
        }
    }

    if let Some(idx) = req.row_rule_index
        && idx >= table_rule.rows.len()
    {
        return Err(ServerError::Validation(format!(
            "row_rule_index {idx} is out of bounds for table_rule.rows (len {})",
            table_rule.rows.len()
        )));
    }

    for (row_idx, row_rule) in table_rule.rows.iter().enumerate() {
        for (col_name, override_spec) in &row_rule.column_overrides {
            check_identifier_len("row override column", col_name)?;
            if let Some(kn) = override_spec.key_name() {
                check_identifier_len("row override key_name", kn)?;
            }
            if let Some(params) = override_spec.transform_params() {
                crate::store::validate_transform_params(
                    override_spec.action(),
                    params,
                    None,
                    None,
                    &format!("row rule #{row_idx} override `{col_name}`"),
                )?;
            } else if matches!(
                override_spec.action(),
                ColumnAction::JsonMask
                    | ColumnAction::XmlMask
                    | ColumnAction::HtmlMask
                    | ColumnAction::CsvMask
                    | ColumnAction::RegexMask
                    | ColumnAction::Template
                    | ColumnAction::Algebraic
            ) {
                crate::store::validate_transform_params(
                    override_spec.action(),
                    &TransformParams::default(),
                    None,
                    None,
                    &format!("row rule #{row_idx} override `{col_name}`"),
                )?;
            }
        }
    }

    Ok(())
}

/// Collect the exact set of table column names that [`execute_policy_preview`] may read for `req`.
///
/// Includes the targeted preview columns (`req.column` or all `table_rule.columns`), columns
/// referenced by `req.row_filter`, columns referenced by parseable `table_rule.rows[].exclude_when`
/// predicates, columns referenced by parseable `table_rule.rows[].when` predicates (unless bypassed
/// by `req.row_rule_index` or having no `column_overrides`), and `table_rule.entity_key_column`.
///
/// # Errors
/// Returns [`ServerError::Validation`] if `req.row_filter` is non-empty and fails to parse.
pub(crate) fn collect_preview_accessed_columns(
    req: &PolicyPreviewRequest,
) -> Result<BTreeSet<String>> {
    let mut columns: BTreeSet<String> = if let Some(ref col) = req.column {
        BTreeSet::from([col.clone()])
    } else {
        req.table_rule
            .columns
            .iter()
            .map(|c| c.column.clone())
            .collect()
    };

    if let Some(filter_expr) = req
        .row_filter
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let pred = RowPredicate::parse(filter_expr).map_err(|err| {
            ServerError::Validation(format!("invalid row_filter predicate: {err}"))
        })?;
        columns.extend(pred.referenced_columns());
    }

    if let Some(wf) = req
        .table_rule
        .where_filter
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        && let Ok(pred) = RowPredicate::parse(wf)
    {
        columns.extend(pred.referenced_columns());
    }

    for (rule_idx, rr) in req.table_rule.rows.iter().enumerate() {
        if let Some(excl) = rr
            .exclude_when
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            && let Ok(pred) = RowPredicate::parse(excl)
        {
            columns.extend(pred.referenced_columns());
        }

        if !rr.column_overrides.is_empty()
            && req.row_rule_index != Some(rule_idx)
            && let Some(when_str) = rr.when.as_deref().map(str::trim).filter(|s| !s.is_empty())
            && let Ok(pred) = RowPredicate::parse(when_str)
        {
            columns.extend(pred.referenced_columns());
        }
    }

    if let Some(entity_key_col) = req
        .table_rule
        .entity_key_column
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        columns.insert(entity_key_col.to_owned());
    }

    for col in &req.table_rule.columns {
        if let Some(ref_col) = col
            .transform_params
            .as_ref()
            .and_then(|p| p.consistent_with.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            columns.insert(ref_col.to_owned());
        }
        if let Some(part_cols) = col
            .transform_params
            .as_ref()
            .and_then(|p| p.partition_by.as_ref())
        {
            for part_col in part_cols {
                let trimmed = part_col.trim();
                if !trimmed.is_empty() {
                    columns.insert(trimmed.to_owned());
                }
            }
        }
        if col.action == ColumnAction::Template
            && let Some(raw_tpl) = col
                .transform_params
                .as_ref()
                .and_then(|p| p.template.as_deref())
            && let Ok(compiled) = unbak_policy::template::CompiledTemplate::parse(raw_tpl)
        {
            for dep in compiled.referenced_columns() {
                columns.insert(dep.to_owned());
            }
        }
        if col.action == ColumnAction::Algebraic
            && let Some(raw_expr) = col
                .transform_params
                .as_ref()
                .and_then(|p| p.expression.as_deref())
            && let Ok(compiled) = unbak_policy::CompiledAlgebraicExpr::parse(raw_expr)
        {
            for dep in compiled.referenced_columns_ordered() {
                columns.insert(dep.clone());
            }
        }
    }

    for rr in &req.table_rule.rows {
        for override_spec in rr.column_overrides.values() {
            if let Some(ref_col) = override_spec
                .transform_params()
                .and_then(|p| p.consistent_with.as_deref())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                columns.insert(ref_col.to_owned());
            }
            if let Some(part_cols) = override_spec
                .transform_params()
                .and_then(|p| p.partition_by.as_ref())
            {
                for part_col in part_cols {
                    let trimmed = part_col.trim();
                    if !trimmed.is_empty() {
                        columns.insert(trimmed.to_owned());
                    }
                }
            }
            if override_spec.action() == ColumnAction::Template
                && let Some(raw_tpl) = override_spec
                    .transform_params()
                    .and_then(|p| p.template.as_deref())
                && let Ok(compiled) = unbak_policy::template::CompiledTemplate::parse(raw_tpl)
            {
                for dep in compiled.referenced_columns() {
                    columns.insert(dep.to_owned());
                }
            }
            if override_spec.action() == ColumnAction::Algebraic
                && let Some(raw_expr) = override_spec
                    .transform_params()
                    .and_then(|p| p.expression.as_deref())
                && let Ok(compiled) = unbak_policy::CompiledAlgebraicExpr::parse(raw_expr)
            {
                for dep in compiled.referenced_columns_ordered() {
                    columns.insert(dep.clone());
                }
            }
        }
    }

    Ok(columns)
}

/// Execute a stateless column/table preview for `req` against pre-loaded `ctx`.
///
/// # Errors
/// Returns [`ServerError::Validation`] if `req` fails non-filter validation in
/// [`validate_preview_request`], or [`ServerError::InvalidRowFilter`] if `req.row_filter` fails
/// length/parse validation or cannot be evaluated against the table's cached/synthetic row schema.
pub fn execute_policy_preview(
    req: &PolicyPreviewRequest,
    ctx: &PolicyPreviewContext,
) -> Result<PolicyPreviewResponse> {
    validate_preview_request(req)?;

    let table_rule = &req.table_rule;
    let target_columns: Vec<&PolicyColumnRule> = if let Some(ref filter_col) = req.column {
        table_rule
            .columns
            .iter()
            .filter(|c| c.column == *filter_col)
            .collect()
    } else {
        table_rule.columns.iter().collect()
    };

    let table_ref = format!("{}.{}", table_rule.schema_name, table_rule.table_name);
    let row_filter_trimmed = req
        .row_filter
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let target_has_partition_by = target_columns.iter().any(|c| {
        c.transform_params
            .as_ref()
            .and_then(|p| p.partition_by.as_ref())
            .is_some_and(|cols| cols.iter().any(|name| !name.trim().is_empty()))
    });
    let has_template_target = target_columns.iter().any(|c| {
        matches!(c.action, ColumnAction::Template | ColumnAction::Algebraic)
            || table_rule.rows.iter().any(|rr| {
                rr.column_overrides.get(&c.column).is_some_and(|ov| {
                    matches!(
                        ov.action(),
                        ColumnAction::Template | ColumnAction::Algebraic
                    )
                })
            })
    });
    let has_event_sequence_target = target_columns.iter().any(|c| {
        c.action == ColumnAction::EventTimestamps
            && c.transform_params
                .as_ref()
                .and_then(|p| p.sequence_group.as_deref())
                .map(str::trim)
                .is_some_and(|s| !s.is_empty())
    });
    let has_geo_target = target_columns.iter().any(|c| c.action == ColumnAction::Geo);

    // Preserve legacy single-column behavior when `req.column` is set, no `row_filter` is active,
    // no `partition_by` sibling columns are required, no row-aligned `table_rows` are cached,
    // per-column `column_samples` are available, and no target column uses `template`, `geo`, or a
    // linked `event_timestamps` sequence group.
    if let Some(filter_col) = req.column.as_deref()
        && !target_has_partition_by
        && !has_template_target
        && !has_event_sequence_target
        && !has_geo_target
        && row_filter_trimmed.is_none()
        && ctx.table_rows.as_ref().is_none_or(|t| t.rows().is_empty())
        && ctx.column_samples.contains_key(filter_col)
    {
        let mut results = Vec::with_capacity(target_columns.len());
        for col_rule in &target_columns {
            results.push(preview_single_column(
                ctx,
                table_rule,
                &table_ref,
                col_rule,
                req.row_rule_index,
            )?);
        }
        let sample_source = results
            .first()
            .map_or(PreviewSampleSource::Synthetic, |c| c.sample_source);
        let row_count = results.first().map_or(0, |c| c.samples.len());
        let rows = (0..row_count)
            .map(|row_index| {
                let mut cells = BTreeMap::new();
                for col_res in &results {
                    if let Some(pair) = col_res.samples.get(row_index) {
                        cells.insert(
                            col_res.column.clone(),
                            PreviewRowCell {
                                input: Some(pair.input.clone()),
                                output: pair.output.clone(),
                                overridden: req.row_rule_index.is_some(),
                                dropped: col_res.dropped,
                            },
                        );
                    }
                }
                PreviewRow {
                    row_index,
                    excluded: false,
                    cells,
                }
            })
            .collect();
        return Ok(PolicyPreviewResponse {
            policy_id: ctx.policy_id,
            snapshot_id: ctx.snapshot_id,
            schema_name: table_rule.schema_name.clone(),
            table_name: table_rule.table_name.clone(),
            sample_source,
            total_cached_rows: row_count,
            matched_rows: row_count,
            rows,
            columns: results,
            geo_previews: Vec::new(),
            audit_entry_id: ctx.audit_entry_id,
        });
    }

    execute_row_aligned_preview(
        req,
        ctx,
        table_rule,
        &table_ref,
        &target_columns,
        row_filter_trimmed,
    )
}

fn execute_row_aligned_preview(
    req: &PolicyPreviewRequest,
    ctx: &PolicyPreviewContext,
    table_rule: &PolicyTableRule,
    table_ref: &str,
    target_columns: &[&PolicyColumnRule],
    row_filter_trimmed: Option<&str>,
) -> Result<PolicyPreviewResponse> {
    let resolved = resolve_source_table_rows(ctx, table_rule, req.use_unmasked);
    let sample_source = resolved.source();
    let source_col_names = resolved.columns();
    let source_rows = resolved.rows();
    let total_cached_rows = source_rows.len();

    let source_col_index: BTreeMap<&str, usize> = source_col_names
        .iter()
        .enumerate()
        .map(|(i, name)| (name.as_str(), i))
        .collect();

    let source_batch = if total_cached_rows > 0 && !source_col_names.is_empty() {
        Some(build_source_record_batch(
            ctx,
            source_col_names,
            source_rows,
        )?)
    } else {
        None
    };

    // Apply optional `row_filter` predicate against source rows BEFORE transformation.
    let filtered_indices: Vec<usize> = if let Some(filter_expr) = row_filter_trimmed {
        let predicate = RowPredicate::parse(filter_expr).map_err(|err| {
            ServerError::InvalidRowFilter(format!("invalid row_filter predicate: {err}"))
        })?;
        if let Some(ref batch) = source_batch {
            let mask = predicate.evaluate_mask(batch).map_err(|err| {
                ServerError::InvalidRowFilter(format!("row_filter evaluation failed: {err}"))
            })?;
            (0..batch.num_rows())
                .filter(|&i| !mask.is_null(i) && mask.value(i))
                .collect()
        } else {
            Vec::new()
        }
    } else {
        (0..total_cached_rows).collect()
    };
    let matched_rows = filtered_indices.len();

    let filtered_rows: Vec<&Vec<Option<String>>> =
        filtered_indices.iter().map(|&i| &source_rows[i]).collect();

    let filtered_batch = if matched_rows > 0 && !source_col_names.is_empty() {
        Some(build_source_record_batch_refs(
            ctx,
            source_col_names,
            &filtered_rows,
        )?)
    } else {
        None
    };

    // Evaluate `table_rule.rows` (`exclude_when` and `when` conditional overrides) on filtered source rows.
    let mut excluded_flags = vec![false; matched_rows];
    let mut per_row_overrides: Vec<BTreeMap<String, RowColumnOverride>> =
        vec![BTreeMap::new(); matched_rows];

    if let Some(ref batch) = filtered_batch {
        if let Some(wf) = table_rule
            .where_filter
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            && let Ok(pred) = RowPredicate::parse(wf)
            && let Ok(mask) = pred.evaluate_mask(batch)
        {
            for (r, flag) in excluded_flags.iter_mut().enumerate() {
                if mask.is_null(r) || !mask.value(r) {
                    *flag = true;
                }
            }
        }

        for (rule_idx, rr) in table_rule.rows.iter().enumerate() {
            if let Some(excl) = rr
                .exclude_when
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                && let Ok(pred) = RowPredicate::parse(excl)
                && let Ok(mask) = pred.evaluate_mask(batch)
            {
                for (r, flag) in excluded_flags.iter_mut().enumerate() {
                    if !mask.is_null(r) && mask.value(r) {
                        *flag = true;
                    }
                }
            }

            if !rr.column_overrides.is_empty() {
                if req.row_rule_index == Some(rule_idx) {
                    // Explicit single-row-rule preview applies override to all matched rows.
                    for row_ovs in &mut per_row_overrides {
                        for (col_name, ov) in &rr.column_overrides {
                            row_ovs.insert(col_name.clone(), ov.clone());
                        }
                    }
                } else if let Some(when_str) =
                    rr.when.as_deref().map(str::trim).filter(|s| !s.is_empty())
                    && let Ok(pred) = RowPredicate::parse(when_str)
                    && let Ok(mask) = pred.evaluate_mask(batch)
                {
                    for (r, row_ovs) in per_row_overrides.iter_mut().enumerate() {
                        if !mask.is_null(r) && mask.value(r) {
                            for (col_name, ov) in &rr.column_overrides {
                                row_ovs.insert(col_name.clone(), ov.clone());
                            }
                        }
                    }
                }
            }
        }
    }

    // Derive consistent row-level entity keys so sibling columns in the same `link_group`
    // (and `date_shift` columns) share identical entity context on each aligned row.
    let entity_key_col_idx = table_rule
        .entity_key_column
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|name| source_col_index.get(name).copied());

    let row_entity_keys: Vec<Option<Sensitive<String>>> = filtered_indices
        .iter()
        .enumerate()
        .map(|(r, &orig_idx)| {
            let from_col = entity_key_col_idx
                .and_then(|ci| filtered_rows[r].get(ci))
                .and_then(|v| v.as_deref())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            match from_col {
                Some(v) => Some(Sensitive::new(v.to_owned())),
                None => Some(Sensitive::new(format!("preview-entity-{orig_idx}"))),
            }
        })
        .collect();

    let mut preview_rows: Vec<PreviewRow> = filtered_indices
        .iter()
        .enumerate()
        .map(|(r, &orig_idx)| PreviewRow {
            row_index: orig_idx,
            excluded: excluded_flags[r],
            cells: BTreeMap::new(),
        })
        .collect();

    let prepared_compiler = PreparedTableCompilerInput::new(ctx, table_rule, req.row_rule_index);
    let full_table_compile_ok = if target_columns.len() > 1 {
        prepared_compiler.try_compile_full_table(target_columns)
    } else {
        false
    };

    let (eval_columns, template_cycle_cols) =
        resolve_preview_eval_order(table_rule, target_columns);
    let target_col_set: BTreeSet<&str> = target_columns.iter().map(|c| c.column.as_str()).collect();
    let mut precomputed_event_sequences = precompute_event_timestamp_sequences(
        ctx,
        table_rule,
        table_ref,
        &eval_columns,
        matched_rows,
        &filtered_rows,
        &source_col_index,
        &row_entity_keys,
        req.row_rule_index,
    )?;
    let (mut precomputed_geo_cols, geo_previews) = precompute_geo_groups(
        ctx,
        table_rule,
        table_ref,
        &eval_columns,
        matched_rows,
        &filtered_rows,
        &source_col_index,
        &row_entity_keys,
        req.row_rule_index,
    )?;
    #[cfg(test)]
    reset_continuous_group_compute_count();
    let mut continuous_group_cache = ContinuousLinkGroupCache::default();
    let mut evaluated_outputs: BTreeMap<String, Vec<Option<String>>> = BTreeMap::new();
    let mut results_by_col: BTreeMap<String, ColumnPreviewResult> = BTreeMap::new();

    for col_rule in eval_columns {
        let mut resolved =
            resolve_preview_column(ctx, table_rule, table_ref, col_rule, req.row_rule_index);

        if full_table_compile_ok {
            prepared_compiler.append_row_rule_warnings(&col_rule.column, &mut resolved.warnings);
        } else {
            prepared_compiler.collect_warnings_for_column(&col_rule.column, &mut resolved.warnings);
        }

        append_link_group_warnings(table_rule, &col_rule.column, &mut resolved);

        if template_cycle_cols.contains(&col_rule.column) {
            resolved.warnings.push(format!(
                "column `{}` is part of a cyclic template dependency",
                col_rule.column
            ));
        }

        // Gather raw optional cell inputs for this column across all filtered rows.
        let col_idx_opt = source_col_index.get(col_rule.column.as_str()).copied();

        if let Some(precomputed) = precomputed_geo_cols
            .remove(&col_rule.column)
            .or_else(|| precomputed_event_sequences.remove(&col_rule.column))
        {
            resolved.warnings.extend(precomputed.warnings);
            let raw_opt_inputs = precomputed.raw_inputs;
            let cell_outputs = precomputed.outputs;
            let partition_summary = precomputed.partition_summary;

            evaluated_outputs.insert(col_rule.column.clone(), cell_outputs.clone());

            let mut col_samples = Vec::with_capacity(matched_rows);
            for (r, preview_row) in preview_rows.iter_mut().enumerate().take(matched_rows) {
                let input_opt = raw_opt_inputs.get(r).cloned().flatten();
                let output_opt = cell_outputs.get(r).cloned().flatten();
                preview_row.cells.insert(
                    col_rule.column.clone(),
                    PreviewRowCell {
                        input: input_opt.clone(),
                        output: output_opt.clone(),
                        overridden: false,
                        dropped: false,
                    },
                );
                col_samples.push(PreviewSamplePair {
                    input: input_opt.unwrap_or_else(|| "NULL".to_owned()),
                    output: output_opt,
                });
            }

            if target_col_set.contains(col_rule.column.as_str()) {
                let col_sample_source = if ctx.table_rows.is_some() && col_idx_opt.is_some() {
                    sample_source
                } else {
                    PreviewSampleSource::Synthetic
                };
                results_by_col.insert(
                    col_rule.column.clone(),
                    ColumnPreviewResult {
                        column: col_rule.column.clone(),
                        action: resolved.action,
                        classification: resolved.effective_classification,
                        logical_type: resolved.raw_logical_type.to_owned(),
                        key_name: resolved.key_name,
                        sample_source: col_sample_source,
                        samples: col_samples,
                        dropped: false,
                        warnings: resolved.warnings,
                        partition_summary,
                        dp_summary: None,
                        continuous_summary: None,
                    },
                );
            }
            continue;
        }
        let fallback_synth: Vec<String> = if col_idx_opt.is_none() {
            match resolved.action {
                ColumnAction::JsonMask => synthesize_json_preview_samples(),
                ColumnAction::XmlMask => synthesize_xml_preview_samples(),
                ColumnAction::HtmlMask => synthesize_html_preview_samples(),
                ColumnAction::CsvMask => synthesize_csv_preview_samples(),
                ColumnAction::RegexMask => synthesize_regex_preview_samples(),
                _ => synthesize_preview_samples(
                    &col_rule.column,
                    &resolved.logical_type,
                    resolved.effective_classification,
                ),
            }
        } else {
            Vec::new()
        };

        let raw_opt_inputs: Vec<Option<String>> = (0..matched_rows)
            .map(|r| {
                if let Some(ci) = col_idx_opt {
                    filtered_rows[r].get(ci).cloned().flatten()
                } else if !fallback_synth.is_empty() {
                    Some(fallback_synth[r % fallback_synth.len()].clone())
                } else {
                    None
                }
            })
            .collect();

        // Evaluate base rows and any per-row conditional overrides.
        let mut cell_outputs: Vec<Option<String>> = vec![None; matched_rows];
        let mut cell_overridden: Vec<bool> = vec![false; matched_rows];
        let mut cell_dropped: Vec<bool> = vec![false; matched_rows];

        // Partition non-null rows into base-rule rows vs overridden rows.
        let mut base_row_positions: Vec<usize> = Vec::new();
        let mut base_inputs: Vec<String> = Vec::new();
        let mut base_entity_keys: Vec<Option<Sensitive<String>>> = Vec::new();

        let base_compiled_template = if let ColumnRule::Template {
            ref template,
            preserve_nulls,
            on_null_reference,
        } = resolved.rule
        {
            match unbak_policy::template::CompiledTemplate::parse(template) {
                Ok(compiled) => Some((compiled, preserve_nulls, on_null_reference)),
                Err(err) => {
                    resolved
                        .warnings
                        .push(format!("invalid template expression: {err}"));
                    None
                }
            }
        } else {
            None
        };

        let base_compiled_algebraic = if let ColumnRule::Algebraic {
            ref expression,
            preserve_nulls,
            on_null_reference,
            on_divide_by_zero,
        } = resolved.rule
        {
            match unbak_policy::CompiledAlgebraicExpr::parse(expression) {
                Ok(compiled) => Some((
                    compiled,
                    preserve_nulls,
                    on_null_reference,
                    on_divide_by_zero,
                )),
                Err(err) => {
                    resolved
                        .warnings
                        .push(format!("invalid algebraic expression: {err}"));
                    None
                }
            }
        } else {
            None
        };

        for r in 0..matched_rows {
            if let Some(ov) = per_row_overrides[r].get(&col_rule.column) {
                cell_overridden[r] = true;
                if ov.action() == ColumnAction::Drop {
                    cell_dropped[r] = true;
                    continue;
                }
                if ov.action() == ColumnAction::Template {
                    let ov_params = ov.transform_params();
                    let raw_tpl = ov_params
                        .and_then(|p| p.template.as_deref())
                        .unwrap_or_default();
                    let preserve_nulls = ov_params.and_then(|p| p.preserve_nulls).unwrap_or(true);
                    let on_null_ref = ov_params
                        .and_then(|p| p.on_null_reference)
                        .unwrap_or_default();
                    if raw_opt_inputs[r].is_none() && preserve_nulls {
                        cell_outputs[r] = None;
                    } else if let Ok(compiled) =
                        unbak_policy::template::CompiledTemplate::parse(raw_tpl)
                    {
                        cell_outputs[r] = evaluate_template_row(
                            &col_rule.column,
                            r,
                            &compiled,
                            on_null_ref,
                            |dep| {
                                evaluated_outputs
                                    .get(dep)
                                    .and_then(|vals| vals.get(r))
                                    .and_then(Option::as_deref)
                            },
                        )
                        .map_err(|err| ServerError::Validation(err.to_string()))?;
                    }
                    continue;
                }
                if ov.action() == ColumnAction::Algebraic {
                    let ov_params = ov.transform_params();
                    let raw_expr = ov_params
                        .and_then(|p| p.expression.as_deref())
                        .unwrap_or_default();
                    let preserve_nulls = ov_params.and_then(|p| p.preserve_nulls).unwrap_or(true);
                    let on_null_ref = ov_params
                        .and_then(|p| p.algebraic_on_null)
                        .unwrap_or_default();
                    let on_div_zero = ov_params
                        .and_then(|p| p.on_divide_by_zero)
                        .unwrap_or_default();
                    if raw_opt_inputs[r].is_none() && preserve_nulls {
                        cell_outputs[r] = None;
                    } else if let Ok(compiled) =
                        unbak_policy::CompiledAlgebraicExpr::parse(raw_expr)
                    {
                        cell_outputs[r] = evaluate_algebraic_preview_row(
                            &col_rule.column,
                            r,
                            &compiled,
                            &resolved.logical_type,
                            on_null_ref,
                            on_div_zero,
                            |dep| {
                                evaluated_outputs
                                    .get(dep)
                                    .and_then(|vals| vals.get(r))
                                    .and_then(Option::as_deref)
                            },
                        )?;
                    }
                    continue;
                }
                if let Some(ref val) = raw_opt_inputs[r] {
                    let (ov_key_name, _) = effective_key_name_for_parts(
                        ov.action(),
                        ov.key_name(),
                        ov.transform_params(),
                    );
                    let ov_rule = to_policy_rule_from_parts(
                        ov.action(),
                        ov.transform_params(),
                        &col_rule.column,
                        &resolved.logical_type,
                        &resolved.entity_type,
                        ov_key_name.as_deref(),
                    );
                    let one_input = [val.clone()];
                    let one_ek = [row_entity_keys[r]
                        .as_ref()
                        .map(|s| Sensitive::new(s.expose_secret().clone()))];
                    let pairs = apply_preview_transform_with_entity_keys(
                        ctx.policy_id,
                        table_ref,
                        &col_rule.column,
                        &resolved.logical_type,
                        &resolved.entity_type,
                        &ov_rule,
                        ov_key_name.as_deref(),
                        &one_input,
                        &one_ek,
                        &mut resolved.warnings,
                        None,
                    )?;
                    if let Some(pair) = pairs.into_iter().next() {
                        cell_outputs[r] = pair.output;
                    }
                }
            } else if resolved.action == ColumnAction::Drop {
                cell_dropped[r] = true;
            } else if resolved.action == ColumnAction::Template {
                if let Some((ref compiled, preserve_nulls, on_null_ref)) = base_compiled_template {
                    if raw_opt_inputs[r].is_none() && preserve_nulls {
                        cell_outputs[r] = None;
                    } else {
                        cell_outputs[r] = evaluate_template_row(
                            &col_rule.column,
                            r,
                            compiled,
                            on_null_ref,
                            |dep| {
                                evaluated_outputs
                                    .get(dep)
                                    .and_then(|vals| vals.get(r))
                                    .and_then(Option::as_deref)
                            },
                        )
                        .map_err(|err| ServerError::Validation(err.to_string()))?;
                    }
                }
            } else if resolved.action == ColumnAction::Algebraic {
                if let Some((ref compiled, preserve_nulls, on_null_ref, on_div_zero)) =
                    base_compiled_algebraic
                {
                    if raw_opt_inputs[r].is_none() && preserve_nulls {
                        cell_outputs[r] = None;
                    } else {
                        cell_outputs[r] = evaluate_algebraic_preview_row(
                            &col_rule.column,
                            r,
                            compiled,
                            &resolved.logical_type,
                            on_null_ref,
                            on_div_zero,
                            |dep| {
                                evaluated_outputs
                                    .get(dep)
                                    .and_then(|vals| vals.get(r))
                                    .and_then(Option::as_deref)
                            },
                        )?;
                    }
                }
            } else if let Some(ref val) = raw_opt_inputs[r] {
                base_row_positions.push(r);
                base_inputs.push(val.clone());
                base_entity_keys.push(
                    row_entity_keys[r]
                        .as_ref()
                        .map(|s| Sensitive::new(s.expose_secret().clone())),
                );
            }
        }

        let mut partition_summary: Option<CategoricalPartitionPreviewSummary> = None;
        let mut continuous_summary: Option<ContinuousDistributionPreviewSummary> = None;
        let mut dp_summary: Option<CategoricalDpPreviewSummary> = None;

        if !base_inputs.is_empty() {
            let pairs = if let ColumnRule::Categorical {
                key_ref,
                max_categories,
                partition_by,
                max_partitions,
                differential_privacy,
                dp_epsilon,
                dp_min_category_count,
                ..
            } = &resolved.rule
                && (!partition_by.is_empty() || *differential_privacy)
            {
                let (pairs, p_summary, d_summary) = apply_categorical_preview(
                    ctx.policy_id,
                    table_ref,
                    &col_rule.column,
                    &resolved.entity_type,
                    key_ref.as_deref(),
                    *max_categories,
                    partition_by,
                    *max_partitions,
                    *differential_privacy,
                    *dp_epsilon,
                    *dp_min_category_count,
                    &base_inputs,
                    &base_entity_keys,
                    &base_row_positions,
                    &filtered_rows,
                    &source_col_index,
                    &mut resolved.warnings,
                )?;
                partition_summary = p_summary;
                dp_summary = d_summary;
                pairs
            } else if let ColumnRule::EventTimestamps {
                key_ref,
                partition_by,
                max_partitions,
                preserve_nulls,
                ..
            } = &resolved.rule
                && !partition_by.is_empty()
            {
                let (pairs, summary) = apply_partitioned_event_timestamps_preview(
                    ctx.policy_id,
                    table_ref,
                    &col_rule.column,
                    &resolved.logical_type,
                    &resolved.entity_type,
                    key_ref.as_deref(),
                    partition_by,
                    *max_partitions,
                    *preserve_nulls,
                    &base_inputs,
                    &base_entity_keys,
                    &base_row_positions,
                    &filtered_rows,
                    &source_col_index,
                    &mut resolved.warnings,
                )?;
                partition_summary = summary;
                pairs
            } else if let ColumnRule::Continuous {
                link_group,
                partition_by,
                max_partitions,
                min,
                max,
                differential_privacy,
                epsilon,
                min_partition_size,
                key_ref,
                preserve_nulls,
                ..
            } = &resolved.rule
            {
                let params = ContinuousPreviewParams {
                    policy_id: ctx.policy_id,
                    table_ref,
                    column: &col_rule.column,
                    logical_type: &resolved.logical_type,
                    entity_type: &resolved.entity_type,
                    link_group: link_group.as_deref(),
                    partition_by,
                    max_partitions: *max_partitions,
                    bounds: (*min, *max),
                    differential_privacy: *differential_privacy,
                    epsilon: *epsilon,
                    min_partition_size: *min_partition_size,
                    key_ref: key_ref.as_deref(),
                    preserve_nulls: *preserve_nulls,
                    table_rule,
                    catalog_columns: &ctx.catalog_columns,
                    row_rule_index: req.row_rule_index,
                    inputs: &base_inputs,
                    entity_keys: &base_entity_keys,
                    row_positions: &base_row_positions,
                    filtered_rows: &filtered_rows,
                    source_col_index: &source_col_index,
                };
                let (pairs, summary) = apply_continuous_preview(
                    &params,
                    &mut continuous_group_cache,
                    &mut resolved.warnings,
                )?;
                continuous_summary = summary;
                pairs
            } else {
                apply_preview_transform_with_entity_keys(
                    ctx.policy_id,
                    table_ref,
                    &col_rule.column,
                    &resolved.logical_type,
                    &resolved.entity_type,
                    &resolved.rule,
                    resolved.key_name.as_deref(),
                    &base_inputs,
                    &base_entity_keys,
                    &mut resolved.warnings,
                    None,
                )?
            };
            for (pos, pair) in base_row_positions.into_iter().zip(pairs) {
                cell_outputs[pos] = pair.output;
            }
        }

        evaluated_outputs.insert(col_rule.column.clone(), cell_outputs.clone());

        let mut col_samples = Vec::with_capacity(matched_rows);
        for r in 0..matched_rows {
            let input_opt = raw_opt_inputs[r].clone();
            let output_opt = cell_outputs[r].clone();
            preview_rows[r].cells.insert(
                col_rule.column.clone(),
                PreviewRowCell {
                    input: input_opt.clone(),
                    output: output_opt.clone(),
                    overridden: cell_overridden[r],
                    dropped: cell_dropped[r],
                },
            );
            col_samples.push(PreviewSamplePair {
                input: input_opt.unwrap_or_else(|| "NULL".to_owned()),
                output: output_opt,
            });
        }

        if target_col_set.contains(col_rule.column.as_str()) {
            let col_sample_source = if ctx.table_rows.is_some() && col_idx_opt.is_some() {
                sample_source
            } else if !matches!(
                resolved.action,
                ColumnAction::JsonMask
                    | ColumnAction::XmlMask
                    | ColumnAction::HtmlMask
                    | ColumnAction::CsvMask
                    | ColumnAction::RegexMask
            ) {
                ctx.column_samples
                    .get(&col_rule.column)
                    .filter(|c| !c.values.expose_secret().is_empty())
                    .map_or(PreviewSampleSource::Synthetic, |c| c.source)
            } else {
                PreviewSampleSource::Synthetic
            };

            results_by_col.insert(
                col_rule.column.clone(),
                ColumnPreviewResult {
                    column: col_rule.column.clone(),
                    action: resolved.action,
                    classification: resolved.effective_classification,
                    logical_type: resolved.raw_logical_type.to_owned(),
                    key_name: resolved.key_name,
                    sample_source: col_sample_source,
                    samples: col_samples,
                    dropped: resolved.action == ColumnAction::Drop,
                    warnings: resolved.warnings,
                    partition_summary,
                    continuous_summary,
                    dp_summary,
                },
            );
        }
    }

    let column_results: Vec<ColumnPreviewResult> = target_columns
        .iter()
        .filter_map(|c| results_by_col.remove(&c.column))
        .collect();

    Ok(PolicyPreviewResponse {
        policy_id: ctx.policy_id,
        snapshot_id: ctx.snapshot_id,
        schema_name: table_rule.schema_name.clone(),
        table_name: table_rule.table_name.clone(),
        sample_source,
        total_cached_rows,
        matched_rows,
        rows: preview_rows,
        columns: column_results,
        geo_previews,
        audit_entry_id: ctx.audit_entry_id,
    })
}

struct PrecomputedPreviewCol {
    raw_inputs: Vec<Option<String>>,
    outputs: Vec<Option<String>>,
    partition_summary: Option<CategoricalPartitionPreviewSummary>,
    warnings: Vec<String>,
}

/// Synthesize realistic clustered + sparse `(lat, lon)` coordinate pairs for previewing `geo`
/// rules when cached table samples are unavailable.
///
/// Guarantees at least one dense qualifying cell (`>= min_cell_count` rows in San Francisco)
/// plus a secondary dense cluster (Oakland) and a sparse rural outlier (~14 km south) so the
/// preview demonstrates both in-cell resampling and nearest-grid fallback.
fn synthesize_geo_preview_pairs(min_cell_count: usize) -> (Vec<Option<f64>>, Vec<Option<f64>>) {
    const MAX_SYNTHETIC_CLUSTER: usize = 256;
    let effective_min = min_cell_count.clamp(15, MAX_SYNTHETIC_CLUSTER);
    let dense_sf = effective_min + 5;
    let dense_oak = effective_min + 3;
    let mut lats = Vec::with_capacity(dense_sf + dense_oak + 5);
    let mut lons = Vec::with_capacity(dense_sf + dense_oak + 5);

    // Put a representative mix in the first rows so preview rows immediately show both dense and sparse.
    // Row 0: Dense SF point
    lats.push(Some(37.7749));
    lons.push(Some(-122.4194));
    // Row 1: Sparse rural outlier (~14 km south of SF)
    lats.push(Some(37.6512));
    lons.push(Some(-122.4705));
    // Row 2: Dense Oakland point
    lats.push(Some(37.8044));
    lons.push(Some(-122.2712));
    // Row 3: Second dense SF point
    lats.push(Some(37.7792));
    lons.push(Some(-122.4148));
    // Row 4: Paired NULL example
    lats.push(None);
    lons.push(Some(-122.4194));

    for i in 0..dense_sf {
        #[expect(clippy::cast_precision_loss)]
        let offset = ((i % 20) as f64) * 0.0002;
        lats.push(Some(37.7740 + offset));
        lons.push(Some(-122.4200 + offset));
    }
    for i in 0..dense_oak {
        #[expect(clippy::cast_precision_loss)]
        let offset = ((i % 20) as f64) * 0.0002;
        lats.push(Some(37.8035 + offset));
        lons.push(Some(-122.2720 + offset));
    }

    (lats, lons)
}

#[expect(clippy::too_many_arguments, clippy::too_many_lines)]
fn precompute_geo_groups(
    ctx: &PolicyPreviewContext,
    table_rule: &PolicyTableRule,
    table_ref: &str,
    eval_columns: &[&PolicyColumnRule],
    matched_rows: usize,
    filtered_rows: &[&Vec<Option<String>>],
    source_col_index: &BTreeMap<&str, usize>,
    row_entity_keys: &[Option<Sensitive<String>>],
    row_rule_index: Option<usize>,
) -> Result<(BTreeMap<String, PrecomputedPreviewCol>, Vec<GeoPreviewRow>)> {
    let mut result = BTreeMap::new();
    let mut geo_previews = Vec::new();
    if matched_rows == 0 {
        return Ok((result, geo_previews));
    }

    let mut active_groups: BTreeSet<String> = BTreeSet::new();
    for col in eval_columns {
        if col.action == ColumnAction::Geo
            && let Some(group) = col
                .transform_params
                .as_ref()
                .and_then(|p| p.geo_group.as_deref())
                .map(str::trim)
                .filter(|s| !s.is_empty())
        {
            active_groups.insert(group.to_owned());
        }
    }

    for group_name in active_groups {
        let mut lat_col_rule: Option<&PolicyColumnRule> = None;
        let mut lon_col_rule: Option<&PolicyColumnRule> = None;
        for col in &table_rule.columns {
            if col.action != ColumnAction::Geo {
                continue;
            }
            let Some(params) = col.transform_params.as_ref() else {
                continue;
            };
            if params.geo_group.as_deref().map(str::trim) != Some(group_name.as_str()) {
                continue;
            }
            match params.role {
                Some(GeoRole::Latitude) => lat_col_rule = Some(col),
                Some(GeoRole::Longitude) => lon_col_rule = Some(col),
                None => {}
            }
        }

        let (Some(lat_col), Some(lon_col)) = (lat_col_rule, lon_col_rule) else {
            continue;
        };

        let lat_resolved =
            resolve_preview_column(ctx, table_rule, table_ref, lat_col, row_rule_index);
        let (grid_size_km, min_cell_count, consistent, key_ref, preserve_nulls) =
            match &lat_resolved.rule {
                ColumnRule::Geo {
                    grid_size_km,
                    min_cell_count,
                    consistent,
                    key_ref,
                    preserve_nulls,
                    ..
                } => (
                    grid_size_km.get(),
                    *min_cell_count,
                    *consistent,
                    key_ref.clone(),
                    *preserve_nulls,
                ),
                _ => (
                    DEFAULT_GEO_GRID_SIZE_KM,
                    DEFAULT_GEO_MIN_CELL_COUNT,
                    false,
                    None,
                    true,
                ),
            };

        let lat_ci = source_col_index.get(lat_col.column.as_str()).copied();
        let lon_ci = source_col_index.get(lon_col.column.as_str()).copied();

        let cached_pairs = if ctx.table_rows.is_some()
            && let (Some(lci), Some(nci)) = (lat_ci, lon_ci)
        {
            let lats: Vec<Option<f64>> = (0..matched_rows)
                .map(|r| {
                    filtered_rows[r]
                        .get(lci)
                        .and_then(|v| v.as_deref())
                        .and_then(|s| s.trim().parse::<f64>().ok())
                })
                .collect();
            let lons: Vec<Option<f64>> = (0..matched_rows)
                .map(|r| {
                    filtered_rows[r]
                        .get(nci)
                        .and_then(|v| v.as_deref())
                        .and_then(|s| s.trim().parse::<f64>().ok())
                })
                .collect();
            let has_numeric_pair = lats
                .iter()
                .zip(lons.iter())
                .any(|(la, lo)| la.is_some() && lo.is_some());
            has_numeric_pair.then_some((lats, lons))
        } else {
            None
        };

        let use_cached = cached_pairs.is_some();
        let (profile_lats, profile_lons, display_len) = if let Some((lats, lons)) = cached_pairs {
            (lats, lons, matched_rows)
        } else {
            let (lats, lons) = synthesize_geo_preview_pairs(min_cell_count);
            let disp = matched_rows.min(lats.len());
            (lats, lons, disp)
        };

        let lat_arr = Float64Array::from(profile_lats.clone());
        let lon_arr = Float64Array::from(profile_lons.clone());

        let mut profiler = GeoProfiler::new(group_name.clone(), grid_size_km, min_cell_count);
        let mut group_warnings = Vec::new();
        if let Err(err) =
            profiler.observe_pair_arrays(&lat_col.column, &lat_arr, &lon_col.column, &lon_arr)
        {
            group_warnings.push(format!("preview geo profiling failed: {err}"));
        }
        let profile = profiler.finish();

        let key = if consistent {
            derive_optional_preview_key(ctx.policy_id, table_ref, &group_name, key_ref.as_deref())?
        } else {
            None
        };
        let entity_keys_vec: Vec<Option<String>> = (0..profile_lats.len())
            .map(|i| {
                row_entity_keys
                    .get(i)
                    .and_then(|opt| opt.as_ref().map(|s| s.expose_secret().to_owned()))
                    .or_else(|| Some(format!("preview-geo-{i}")))
            })
            .collect();
        let entity_keys_arr = StringArray::from(entity_keys_vec);

        let (out_lat_opt, out_lon_opt) = match geo_pair_arrays(
            &lat_col.column,
            &lat_arr,
            &lon_col.column,
            &lon_arr,
            &profile,
            preserve_nulls,
            consistent,
            Some(&lat_resolved.entity_type),
            key.as_ref(),
            Some(&entity_keys_arr),
        ) {
            Ok((out_lat, out_lon)) => {
                let lat_f = out_lat.as_any().downcast_ref::<Float64Array>().cloned();
                let lon_f = out_lon.as_any().downcast_ref::<Float64Array>().cloned();
                (lat_f, lon_f)
            }
            Err(err) => {
                group_warnings.push(format!("preview geo failed: {err}"));
                (None, None)
            }
        };

        let fmt_coord = |v: Option<f64>| v.map(|x| format!("{x:.6}"));
        let mut lat_raw_inputs = Vec::with_capacity(matched_rows);
        let mut lon_raw_inputs = Vec::with_capacity(matched_rows);
        let mut lat_outputs = Vec::with_capacity(matched_rows);
        let mut lon_outputs = Vec::with_capacity(matched_rows);

        for r in 0..matched_rows {
            let idx = if use_cached {
                r
            } else {
                r % display_len.max(1)
            };
            let in_lat = profile_lats.get(idx).copied().flatten();
            let in_lon = profile_lons.get(idx).copied().flatten();
            let o_lat = out_lat_opt
                .as_ref()
                .and_then(|a| (!a.is_null(idx)).then(|| a.value(idx)));
            let o_lon = out_lon_opt
                .as_ref()
                .and_then(|a| (!a.is_null(idx)).then(|| a.value(idx)));

            lat_raw_inputs.push(fmt_coord(in_lat));
            lon_raw_inputs.push(fmt_coord(in_lon));
            lat_outputs.push(fmt_coord(o_lat));
            lon_outputs.push(fmt_coord(o_lon));

            if r < MAX_PREVIEW_SAMPLES {
                let (source_cell_count, target_cell_count, is_fallback, cell_status) =
                    match (in_lat, in_lon) {
                        (Some(lat), Some(lon)) => match profile.resolve_point(lat, lon) {
                            Ok(res) if res.is_fallback => (
                                res.source_cell_count,
                                res.target_cell_count,
                                true,
                                format!(
                                    "Nearest grid fallback ({} rows → {} rows)",
                                    res.source_cell_count, res.target_cell_count
                                ),
                            ),
                            Ok(res) => (
                                res.source_cell_count,
                                res.target_cell_count,
                                false,
                                format!("Qualifying cell ({} rows)", res.target_cell_count),
                            ),
                            Err(_) => (
                                0,
                                0,
                                true,
                                format!("No qualifying cell (< {min_cell_count} rows)"),
                            ),
                        },
                        _ => (0, 0, false, "Null preserved".to_owned()),
                    };

                geo_previews.push(GeoPreviewRow {
                    geo_group: group_name.clone(),
                    lat_column: lat_col.column.clone(),
                    lon_column: lon_col.column.clone(),
                    original_lat: fmt_coord(in_lat),
                    original_lon: fmt_coord(in_lon),
                    masked_lat: fmt_coord(o_lat),
                    masked_lon: fmt_coord(o_lon),
                    source_cell_count: usize::try_from(source_cell_count).unwrap_or(usize::MAX),
                    target_cell_count: usize::try_from(target_cell_count).unwrap_or(usize::MAX),
                    is_fallback,
                    cell_status,
                });
            }
        }

        result.insert(
            lat_col.column.clone(),
            PrecomputedPreviewCol {
                raw_inputs: lat_raw_inputs,
                outputs: lat_outputs,
                partition_summary: None,
                warnings: group_warnings.clone(),
            },
        );
        result.insert(
            lon_col.column.clone(),
            PrecomputedPreviewCol {
                raw_inputs: lon_raw_inputs,
                outputs: lon_outputs,
                partition_summary: None,
                warnings: group_warnings,
            },
        );
    }

    Ok((result, geo_previews))
}

fn synthesize_event_sequence_stage_samples(
    stage_index: usize,
    row_count: usize,
    logical_type: &LogicalType,
) -> Vec<Option<String>> {
    // Realistic monotonically ordered synthetic timestamps for preview when cached rows lack
    // the column (e.g., stage 0 = admit, stage 1 = triage, stage 2 = discharge).
    let base_day = days_from_civil(2025, 2, 14);
    let is_date = matches!(logical_type, LogicalType::Date32);
    let stage_step_mins: i64 = match stage_index {
        0 => 0,
        1 => 25,
        2 => 390,
        n => i64::try_from(n).unwrap_or(3) * 180,
    };
    (0..row_count)
        .map(|r| {
            let row_i = i64::try_from(r).unwrap_or(0);
            if is_date {
                let day = base_day
                    + i32::try_from(row_i * 3 + i64::try_from(stage_index).unwrap_or(0))
                        .unwrap_or(0);
                let (y, m, d) = civil_from_days(day);
                Some(format!("{y:04}-{m:02}-{d:02}"))
            } else {
                let total_mins = 8 * 60 + 12 + row_i * 95 + stage_step_mins + (row_i % 3) * 17;
                let extra_days = total_mins.div_euclid(24 * 60);
                let mins_in_day = total_mins.rem_euclid(24 * 60);
                let day = base_day + i32::try_from(extra_days).unwrap_or(0);
                let (y, m, d) = civil_from_days(day);
                let hh = mins_in_day / 60;
                let mm = mins_in_day % 60;
                Some(format!("{y:04}-{m:02}-{d:02}T{hh:02}:{mm:02}:00Z"))
            }
        })
        .collect()
}

fn build_temporal_array_opt(
    inputs: &[Option<String>],
    logical_type: &LogicalType,
) -> Option<ArrayRef> {
    let want_timestamp = matches!(
        logical_type,
        LogicalType::TimestampMicrosecond | LogicalType::TimestampNanosecond
    ) || inputs
        .iter()
        .flatten()
        .any(|s| s.contains('T') || s.contains(' '));

    if want_timestamp {
        let mut micros = Vec::with_capacity(inputs.len());
        for opt in inputs {
            match opt {
                Some(s) => micros.push(Some(parse_iso_timestamp_micros(s)?)),
                None => micros.push(None),
            }
        }
        Some(Arc::new(TimestampMicrosecondArray::from(micros)))
    } else {
        let mut days = Vec::with_capacity(inputs.len());
        for opt in inputs {
            match opt {
                Some(s) => days.push(Some(parse_iso_date_days(s)?)),
                None => days.push(None),
            }
        }
        Some(Arc::new(Date32Array::from(days)))
    }
}

#[expect(clippy::too_many_arguments)]
fn precompute_event_timestamp_sequences(
    ctx: &PolicyPreviewContext,
    table_rule: &PolicyTableRule,
    table_ref: &str,
    eval_columns: &[&PolicyColumnRule],
    matched_rows: usize,
    filtered_rows: &[&Vec<Option<String>>],
    source_col_index: &BTreeMap<&str, usize>,
    row_entity_keys: &[Option<Sensitive<String>>],
    row_rule_index: Option<usize>,
) -> Result<BTreeMap<String, PrecomputedPreviewCol>> {
    let mut result = BTreeMap::new();
    if matched_rows == 0 {
        return Ok(result);
    }

    // Collect sequence groups present among evaluated columns, pulling in all sibling stages
    // from `table_rule.columns` in the same sequence group so chronological ordering is preserved.
    let mut active_groups: BTreeSet<String> = BTreeSet::new();
    for col in eval_columns {
        if col.action == ColumnAction::EventTimestamps
            && let Some(group) = col
                .transform_params
                .as_ref()
                .and_then(|p| p.sequence_group.as_deref())
                .map(str::trim)
                .filter(|s| !s.is_empty())
        {
            active_groups.insert(group.to_owned());
        }
    }

    for group_name in active_groups {
        let mut stages: Vec<(u16, &PolicyColumnRule)> = table_rule
            .columns
            .iter()
            .filter_map(|col| {
                if col.action != ColumnAction::EventTimestamps {
                    return None;
                }
                let params = col.transform_params.as_ref()?;
                let g = params.sequence_group.as_deref()?.trim();
                if g != group_name {
                    return None;
                }
                let order = params.sequence_order.unwrap_or(1);
                Some((order, col))
            })
            .collect();
        stages.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.column.cmp(&b.1.column)));
        if stages.is_empty() {
            continue;
        }

        let first_col = stages[0].1;
        let first_resolved =
            resolve_preview_column(ctx, table_rule, table_ref, first_col, row_rule_index);
        let (partition_by, max_partitions, key_ref, preserve_nulls) = match &first_resolved.rule {
            ColumnRule::EventTimestamps {
                partition_by,
                max_partitions,
                key_ref,
                preserve_nulls,
                ..
            } => (
                partition_by.clone(),
                *max_partitions,
                key_ref.clone(),
                *preserve_nulls,
            ),
            _ => (Vec::new(), None, None, true),
        };

        let mut group_warnings: Vec<String> = Vec::new();
        let mut raw_stage_inputs: Vec<Vec<Option<String>>> = Vec::with_capacity(stages.len());
        let mut stage_arrays: Vec<ArrayRef> = Vec::with_capacity(stages.len());
        let mut parse_failed = false;

        for (stage_idx, (_, stage_col)) in stages.iter().enumerate() {
            let resolved =
                resolve_preview_column(ctx, table_rule, table_ref, stage_col, row_rule_index);
            let col_inputs: Vec<Option<String>> =
                if let Some(&ci) = source_col_index.get(stage_col.column.as_str()) {
                    (0..matched_rows)
                        .map(|r| filtered_rows[r].get(ci).cloned().flatten())
                        .collect()
                } else {
                    synthesize_event_sequence_stage_samples(
                        stage_idx,
                        matched_rows,
                        &resolved.logical_type,
                    )
                };
            match build_temporal_array_opt(&col_inputs, &resolved.logical_type) {
                Some(arr) => {
                    stage_arrays.push(arr);
                    raw_stage_inputs.push(col_inputs);
                }
                None => {
                    group_warnings.push(format!(
                        "event_timestamps sequence `{group_name}` column `{}` inputs could not be parsed as dates/timestamps",
                        stage_col.column
                    ));
                    raw_stage_inputs.push(col_inputs);
                    parse_failed = true;
                }
            }
        }

        if parse_failed {
            for (idx, (_, stage_col)) in stages.iter().enumerate() {
                result.insert(
                    stage_col.column.clone(),
                    PrecomputedPreviewCol {
                        raw_inputs: raw_stage_inputs[idx].clone(),
                        outputs: vec![None; matched_rows],
                        partition_summary: None,
                        warnings: group_warnings.clone(),
                    },
                );
            }
            continue;
        }

        let partition_arrays = build_preview_partition_arrays(
            &partition_by,
            0..matched_rows,
            filtered_rows,
            source_col_index,
            &mut group_warnings,
        );

        let stage_refs: Vec<&dyn Array> = stage_arrays.iter().map(Arc::as_ref).collect();
        let partition_refs: Vec<&dyn Array> = partition_arrays.iter().map(Arc::as_ref).collect();
        let effective_max_partitions = max_partitions.unwrap_or(DEFAULT_MAX_CATEGORICAL_PARTITIONS);

        let col_names: Vec<&str> = stages.iter().map(|(_, c)| c.column.as_str()).collect();
        let preserve_flags: Vec<bool> = stages
            .iter()
            .map(|(_, c)| {
                c.transform_params
                    .as_ref()
                    .and_then(|p| p.preserve_nulls)
                    .unwrap_or(preserve_nulls)
            })
            .collect();
        let key_scope = format!("sequence_group:{group_name}");
        let key =
            derive_optional_preview_key(ctx.policy_id, table_ref, &key_scope, key_ref.as_deref())?;
        let stage_keys: Vec<Option<&SecretBytes>> = vec![key.as_ref(); stages.len()];

        match event_timestamps_sequence_arrays(
            &col_names,
            &stage_refs,
            &partition_refs,
            Some(effective_max_partitions),
            &preserve_flags,
            &first_resolved.entity_type,
            Some(row_entity_keys),
            &stage_keys,
        ) {
            Ok((out_arrays, stats)) => {
                let partition_summary = if partition_by.is_empty() {
                    None
                } else {
                    if stats.observed_partitions.saturating_mul(10)
                        >= effective_max_partitions.saturating_mul(8)
                    {
                        group_warnings.push(format!(
                            "preview observed {} of {} max_partitions on sequence `{group_name}`; consider reducing partition columns or increasing max_partitions",
                            stats.observed_partitions, effective_max_partitions
                        ));
                    }
                    Some(CategoricalPartitionPreviewSummary {
                        observed_partitions: stats.observed_partitions,
                        max_partitions: effective_max_partitions,
                        largest_group_size: usize::try_from(stats.largest_group_size)
                            .unwrap_or(usize::MAX),
                        smallest_group_size: usize::try_from(stats.smallest_group_size)
                            .unwrap_or(usize::MAX),
                    })
                };
                for (idx, (_, stage_col)) in stages.iter().enumerate() {
                    let out_arr = out_arrays[idx].as_ref();
                    let outputs: Vec<Option<String>> = (0..matched_rows)
                        .map(|r| format_array_value(out_arr, r))
                        .collect();
                    result.insert(
                        stage_col.column.clone(),
                        PrecomputedPreviewCol {
                            raw_inputs: raw_stage_inputs[idx].clone(),
                            outputs,
                            partition_summary,
                            warnings: group_warnings.clone(),
                        },
                    );
                }
            }
            Err(err) => {
                group_warnings.push(format!(
                    "preview event_timestamps failed for sequence `{group_name}`: {err}"
                ));
                for (idx, (_, stage_col)) in stages.iter().enumerate() {
                    result.insert(
                        stage_col.column.clone(),
                        PrecomputedPreviewCol {
                            raw_inputs: raw_stage_inputs[idx].clone(),
                            outputs: vec![None; matched_rows],
                            partition_summary: None,
                            warnings: group_warnings.clone(),
                        },
                    );
                }
            }
        }
    }

    Ok(result)
}

#[expect(clippy::too_many_arguments)]
fn apply_partitioned_event_timestamps_preview(
    policy_id: Uuid,
    table_ref: &str,
    column: &str,
    logical_type: &LogicalType,
    entity_type: &EntityType,
    key_ref: Option<&str>,
    partition_by: &[String],
    max_partitions: Option<usize>,
    preserve_nulls: bool,
    inputs: &[String],
    entity_keys: &[Option<Sensitive<String>>],
    row_positions: &[usize],
    filtered_rows: &[&Vec<Option<String>>],
    source_col_index: &BTreeMap<&str, usize>,
    warnings: &mut Vec<String>,
) -> Result<(
    Vec<PreviewSamplePair>,
    Option<CategoricalPartitionPreviewSummary>,
)> {
    let key = derive_optional_preview_key(policy_id, table_ref, column, key_ref)?;
    let Some(arr) = build_temporal_array(inputs, logical_type) else {
        warnings.push(format!(
            "event_timestamps expects date or timestamp values; `{column}` inputs could not be parsed as dates"
        ));
        return Ok((pair_inputs_with_null_outputs(inputs), None));
    };

    let partition_arrays = build_preview_partition_arrays(
        partition_by,
        row_positions.iter().copied(),
        filtered_rows,
        source_col_index,
        warnings,
    );

    let partition_refs: Vec<&dyn Array> = partition_arrays.iter().map(Arc::as_ref).collect();
    let effective_max_partitions = max_partitions.unwrap_or(DEFAULT_MAX_CATEGORICAL_PARTITIONS);

    match event_timestamps_sequence_arrays(
        &[column],
        &[arr.as_ref()],
        &partition_refs,
        Some(effective_max_partitions),
        &[preserve_nulls],
        entity_type,
        Some(entity_keys),
        &[key.as_ref()],
    ) {
        Ok((mut outs, stats)) => {
            let summary = CategoricalPartitionPreviewSummary {
                observed_partitions: stats.observed_partitions,
                max_partitions: effective_max_partitions,
                largest_group_size: usize::try_from(stats.largest_group_size).unwrap_or(usize::MAX),
                smallest_group_size: usize::try_from(stats.smallest_group_size)
                    .unwrap_or(usize::MAX),
            };
            if stats.observed_partitions.saturating_mul(10)
                >= effective_max_partitions.saturating_mul(8)
            {
                warnings.push(format!(
                    "preview observed {} of {} max_partitions on column `{column}`; consider reducing partition columns or increasing max_partitions",
                    stats.observed_partitions, effective_max_partitions
                ));
            }
            let out = outs.pop().unwrap_or_else(|| Arc::clone(&arr));
            Ok((pair_inputs_and_outputs(inputs, out.as_ref()), Some(summary)))
        }
        Err(err) => {
            warnings.push(format!("preview event_timestamps failed: {err}"));
            Ok((pair_inputs_with_null_outputs(inputs), None))
        }
    }
}

fn push_categorical_dp_warnings(
    column: &str,
    stats: CategoricalDpStats,
    warnings: &mut Vec<String>,
) {
    if stats.surviving_categories == 0 {
        warnings.push(format!(
            "differential privacy suppressed all categories on column `{column}` (effective_threshold={}); output will be NULL — consider using `tokenize`, `fake`, or `custom_categorical` instead",
            stats.effective_threshold
        ));
    } else if stats.surviving_categories == 1 {
        warnings.push(format!(
            "differential privacy left only 1 surviving category on column `{column}` (effective_threshold={}); resampled output collapses to a single value — consider using `tokenize`, `fake`, or `custom_categorical` instead",
            stats.effective_threshold
        ));
    }
}

fn build_categorical_dp_summary(
    column: &str,
    stats: CategoricalDpStats,
    min_category_count: usize,
    warnings: &mut Vec<String>,
) -> CategoricalDpPreviewSummary {
    push_categorical_dp_warnings(column, stats, warnings);
    CategoricalDpPreviewSummary {
        surviving_categories: stats.surviving_categories,
        min_category_count,
        effective_threshold: stats.effective_threshold,
        unsuitable: stats.surviving_categories <= 1,
    }
}

#[expect(clippy::too_many_arguments, clippy::too_many_lines)]
fn apply_categorical_preview(
    policy_id: Uuid,
    table_ref: &str,
    column: &str,
    entity_type: &EntityType,
    key_ref: Option<&str>,
    max_categories: Option<usize>,
    partition_by: &[String],
    max_partitions: Option<usize>,
    differential_privacy: bool,
    dp_epsilon: Option<FiniteF64>,
    dp_min_category_count: Option<usize>,
    inputs: &[String],
    entity_keys: &[Option<Sensitive<String>>],
    row_positions: &[usize],
    filtered_rows: &[&Vec<Option<String>>],
    source_col_index: &BTreeMap<&str, usize>,
    warnings: &mut Vec<String>,
) -> Result<(
    Vec<PreviewSamplePair>,
    Option<CategoricalPartitionPreviewSummary>,
    Option<CategoricalDpPreviewSummary>,
)> {
    let key = match key_ref {
        Some(kr) => Some(derive_ephemeral_preview_key(
            policy_id, table_ref, column, kr,
        )?),
        None => None,
    };

    let partition_arrays = build_preview_partition_arrays(
        partition_by,
        row_positions.iter().copied(),
        filtered_rows,
        source_col_index,
        warnings,
    );

    let partition_refs: Vec<&dyn Array> = partition_arrays.iter().map(Arc::as_ref).collect();
    let arr: ArrayRef = Arc::new(StringArray::from(inputs.to_vec()));
    let effective_max_categories = max_categories.unwrap_or(DEFAULT_MAX_CATEGORICAL_DISTINCT);
    let effective_max_partitions = max_partitions.unwrap_or(DEFAULT_MAX_CATEGORICAL_PARTITIONS);

    let mut profiler =
        CategoricalProfiler::new_partitioned(effective_max_categories, effective_max_partitions);
    if let Err(err) = profiler.observe_array_with_partitions(column, arr.as_ref(), &partition_refs)
    {
        warnings.push(format!("preview categorical profiling failed: {err}"));
        let empty_pairs = inputs
            .iter()
            .map(|input| PreviewSamplePair {
                input: input.clone(),
                output: None,
            })
            .collect();
        return Ok((empty_pairs, None, None));
    }

    let effective_min_count =
        dp_min_category_count.unwrap_or(DEFAULT_CATEGORICAL_DP_MIN_CATEGORY_COUNT);
    let profile = if differential_privacy {
        let dp_cfg = CategoricalDpConfig {
            epsilon: dp_epsilon.map_or(DEFAULT_CATEGORICAL_DP_EPSILON, FiniteF64::get),
            min_category_count: effective_min_count,
        };
        match profiler.finish_with_dp(column, dp_cfg, Some(entity_type), key.as_ref()) {
            Ok(p) => p,
            Err(err) => {
                warnings.push(format!("preview categorical DP profiling failed: {err}"));
                let empty_pairs = inputs
                    .iter()
                    .map(|input| PreviewSamplePair {
                        input: input.clone(),
                        output: None,
                    })
                    .collect();
                return Ok((empty_pairs, None, None));
            }
        }
    } else {
        profiler.finish()
    };

    let partition_summary = if partition_by.is_empty() || differential_privacy {
        None
    } else {
        let stats = profile.partition_stats();
        if stats.observed_partitions.saturating_mul(10)
            >= effective_max_partitions.saturating_mul(8)
        {
            warnings.push(format!(
                "preview observed {} of {} max_partitions on column `{column}`; consider reducing partition columns or increasing max_partitions",
                stats.observed_partitions, effective_max_partitions
            ));
        }
        Some(CategoricalPartitionPreviewSummary {
            observed_partitions: stats.observed_partitions,
            max_partitions: effective_max_partitions,
            largest_group_size: usize::try_from(stats.largest_group_size).unwrap_or(usize::MAX),
            smallest_group_size: usize::try_from(stats.smallest_group_size).unwrap_or(usize::MAX),
        })
    };

    let dp_summary = profile.dp_stats().map(|dp_stats| {
        build_categorical_dp_summary(column, dp_stats, effective_min_count, warnings)
    });

    match categorical_array_partitioned(
        column,
        arr.as_ref(),
        &profile,
        &partition_refs,
        entity_type,
        Some(entity_keys),
        key.as_ref(),
    ) {
        Ok(out) => Ok((
            pair_inputs_and_outputs(inputs, out.as_ref()),
            partition_summary,
            dp_summary,
        )),
        Err(err) => {
            warnings.push(format!("preview categorical failed: {err}"));
            let empty_pairs = inputs
                .iter()
                .map(|input| PreviewSamplePair {
                    input: input.clone(),
                    output: None,
                })
                .collect();
            Ok((empty_pairs, partition_summary, dp_summary))
        }
    }
}

#[cfg(test)]
thread_local! {
    static LAST_CONTINUOUS_GROUP_COMPUTATIONS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
fn reset_continuous_group_compute_count() {
    LAST_CONTINUOUS_GROUP_COMPUTATIONS.with(|c| c.set(0));
}

#[cfg(test)]
fn record_continuous_group_compute() {
    LAST_CONTINUOUS_GROUP_COMPUTATIONS.with(|c| c.set(c.get() + 1));
}

#[cfg(test)]
fn last_continuous_group_computations() -> usize {
    LAST_CONTINUOUS_GROUP_COMPUTATIONS.with(std::cell::Cell::get)
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct ContinuousLinkGroupCacheKey {
    link_group: String,
    partition_by: Vec<String>,
    max_partitions: Option<usize>,
    differential_privacy: bool,
    epsilon: Option<FiniteF64>,
    min_partition_size: Option<usize>,
    key_ref: Option<String>,
    entity_type: EntityType,
    base_row_positions: Vec<usize>,
}

struct CachedContinuousSummaryBase {
    observed_partitions: usize,
    max_partitions: usize,
    suppressed_partitions: usize,
    differential_privacy: bool,
    epsilon: Option<FiniteF64>,
    correlations: Vec<ContinuousCorrelationSummary>,
    fitted_means: Vec<Option<FiniteF64>>,
    fitted_std_devs: Vec<Option<FiniteF64>>,
}

struct CachedContinuousLinkGroup {
    columns: Vec<String>,
    outputs: Option<Vec<ArrayRef>>,
    summary_base: Option<CachedContinuousSummaryBase>,
    warnings: Vec<String>,
}

const MAX_CONTINUOUS_LINK_GROUP_CACHE_ENTRIES: usize = 64;

#[derive(Default)]
struct ContinuousLinkGroupCache {
    entries: HashMap<ContinuousLinkGroupCacheKey, CachedContinuousLinkGroup>,
}

struct ContinuousPreviewParams<'a> {
    policy_id: Uuid,
    table_ref: &'a str,
    column: &'a str,
    logical_type: &'a LogicalType,
    entity_type: &'a EntityType,
    link_group: Option<&'a str>,
    partition_by: &'a [String],
    max_partitions: Option<usize>,
    bounds: (Option<FiniteF64>, Option<FiniteF64>),
    differential_privacy: bool,
    epsilon: Option<FiniteF64>,
    min_partition_size: Option<usize>,
    key_ref: Option<&'a str>,
    preserve_nulls: bool,
    table_rule: &'a PolicyTableRule,
    catalog_columns: &'a BTreeMap<String, CatalogColumnDto>,
    row_rule_index: Option<usize>,
    inputs: &'a [String],
    entity_keys: &'a [Option<Sensitive<String>>],
    row_positions: &'a [usize],
    filtered_rows: &'a [&'a Vec<Option<String>>],
    source_col_index: &'a BTreeMap<&'a str, usize>,
}

struct ContinuousGroupInputs {
    columns: Vec<String>,
    bounds: Vec<(Option<f64>, Option<f64>)>,
    preserve_nulls: Vec<bool>,
    arrays: Vec<ArrayRef>,
}

fn build_preview_partition_arrays(
    partition_by: &[String],
    row_positions: impl Iterator<Item = usize> + Clone,
    filtered_rows: &[&Vec<Option<String>>],
    source_col_index: &BTreeMap<&str, usize>,
    warnings: &mut Vec<String>,
) -> Vec<ArrayRef> {
    let mut partition_arrays: Vec<ArrayRef> = Vec::with_capacity(partition_by.len());
    for part_col in partition_by {
        let Some(&ci) = source_col_index.get(part_col.as_str()) else {
            warnings.push(format!(
                "preview partition column `{part_col}` is not available in cached sample rows; using synthetic partition values"
            ));
            let synth: Vec<Option<String>> = row_positions
                .clone()
                .map(|r| Some(format!("group_{}", r % 3)))
                .collect();
            partition_arrays.push(Arc::new(StringArray::from(synth)));
            continue;
        };
        let values: Vec<Option<String>> = row_positions
            .clone()
            .map(|r| filtered_rows[r].get(ci).cloned().flatten())
            .collect();
        partition_arrays.push(Arc::new(StringArray::from(values)));
    }
    partition_arrays
}

fn parse_nullable_f64_array(
    filtered_rows: &[&Vec<Option<String>>],
    row_positions: &[usize],
    ci: usize,
) -> ArrayRef {
    let vals: Vec<Option<f64>> = row_positions
        .iter()
        .map(|&r| {
            filtered_rows[r]
                .get(ci)
                .and_then(|opt| opt.as_deref())
                .and_then(|s| s.trim().parse::<f64>().ok())
                .filter(|v| v.is_finite())
        })
        .collect();
    Arc::new(Float64Array::from(vals))
}

fn parse_nullable_int_array<T: std::str::FromStr>(
    filtered_rows: &[&Vec<Option<String>>],
    row_positions: &[usize],
    ci: usize,
) -> Option<Vec<Option<T>>> {
    row_positions
        .iter()
        .map(
            |&r| match filtered_rows[r].get(ci).and_then(Option::as_deref) {
                None => Some(None),
                Some(s) => s.trim().parse::<T>().ok().map(Some),
            },
        )
        .collect()
}

fn build_nullable_numeric_array_for_continuous(
    filtered_rows: &[&Vec<Option<String>>],
    row_positions: &[usize],
    ci: usize,
    logical_type: &LogicalType,
) -> ArrayRef {
    match logical_type {
        LogicalType::Int64 => parse_nullable_int_array::<i64>(filtered_rows, row_positions, ci)
            .map_or_else(
                || parse_nullable_f64_array(filtered_rows, row_positions, ci),
                |vals| Arc::new(Int64Array::from(vals)),
            ),
        LogicalType::Int32 => parse_nullable_int_array::<i32>(filtered_rows, row_positions, ci)
            .map_or_else(
                || parse_nullable_f64_array(filtered_rows, row_positions, ci),
                |vals| Arc::new(Int32Array::from(vals)),
            ),
        LogicalType::Int16 => parse_nullable_int_array::<i16>(filtered_rows, row_positions, ci)
            .map_or_else(
                || parse_nullable_f64_array(filtered_rows, row_positions, ci),
                |vals| Arc::new(Int16Array::from(vals)),
            ),
        LogicalType::Int8 => parse_nullable_int_array::<i8>(filtered_rows, row_positions, ci)
            .map_or_else(
                || parse_nullable_f64_array(filtered_rows, row_positions, ci),
                |vals| Arc::new(Int8Array::from(vals)),
            ),
        LogicalType::UInt8 => parse_nullable_int_array::<u8>(filtered_rows, row_positions, ci)
            .map_or_else(
                || parse_nullable_f64_array(filtered_rows, row_positions, ci),
                |vals| Arc::new(UInt8Array::from(vals)),
            ),
        LogicalType::Float32 => {
            let parsed: Option<Vec<Option<f32>>> = row_positions
                .iter()
                .map(
                    |&r| match filtered_rows[r].get(ci).and_then(Option::as_deref) {
                        None => Some(None),
                        Some(s) => s
                            .trim()
                            .parse::<f32>()
                            .ok()
                            .filter(|v| v.is_finite())
                            .map(Some),
                    },
                )
                .collect();
            parsed.map_or_else(
                || parse_nullable_f64_array(filtered_rows, row_positions, ci),
                |vals| Arc::new(Float32Array::from(vals)),
            )
        }
        LogicalType::Decimal { precision, scale } => {
            let parsed: Option<Vec<Option<i128>>> = row_positions
                .iter()
                .map(
                    |&r| match filtered_rows[r].get(ci).and_then(Option::as_deref) {
                        None => Some(None),
                        Some(s) => match parse_constant_literal(logical_type, s.trim()) {
                            Ok(ParsedConstant::Decimal128 { value, .. }) => Some(Some(value)),
                            _ => None,
                        },
                    },
                )
                .collect();
            parsed
                .and_then(|vals| {
                    Decimal128Array::from(vals)
                        .with_precision_and_scale(*precision, *scale)
                        .ok()
                })
                .map_or_else(
                    || parse_nullable_f64_array(filtered_rows, row_positions, ci),
                    |arr| Arc::new(arr),
                )
        }
        _ => parse_nullable_f64_array(filtered_rows, row_positions, ci),
    }
}

fn collect_continuous_group_inputs(
    params: &ContinuousPreviewParams<'_>,
    normalized_group: Option<&str>,
) -> ContinuousGroupInputs {
    let build_trigger_array = || {
        params.source_col_index.get(params.column).map_or_else(
            || build_typed_array_best_effort(params.inputs, params.logical_type),
            |&ci| {
                build_nullable_numeric_array_for_continuous(
                    params.filtered_rows,
                    params.row_positions,
                    ci,
                    params.logical_type,
                )
            },
        )
    };
    let Some(group_name) = normalized_group else {
        return ContinuousGroupInputs {
            columns: vec![params.column.to_owned()],
            bounds: vec![(
                params.bounds.0.map(FiniteF64::get),
                params.bounds.1.map(FiniteF64::get),
            )],
            preserve_nulls: vec![params.preserve_nulls],
            arrays: vec![build_trigger_array()],
        };
    };

    let mut columns = Vec::new();
    let mut bounds = Vec::new();
    let mut preserve_nulls = Vec::new();
    let mut arrays = Vec::new();
    let mut included_current = false;

    for col in &params.table_rule.columns {
        if col.column == params.column {
            included_current = true;
            columns.push(params.column.to_owned());
            bounds.push((
                params.bounds.0.map(FiniteF64::get),
                params.bounds.1.map(FiniteF64::get),
            ));
            preserve_nulls.push(params.preserve_nulls);
            arrays.push(build_trigger_array());
            continue;
        }
        let active_override = params
            .row_rule_index
            .and_then(|idx| params.table_rule.rows.get(idx))
            .and_then(|rr| rr.column_overrides.get(&col.column));
        let eff_action = active_override.map_or(col.action, RowColumnOverride::action);
        if eff_action != ColumnAction::Continuous {
            continue;
        }
        let eff_params = active_override
            .map(RowColumnOverride::transform_params)
            .unwrap_or(col.transform_params.as_ref());
        let sib_group = eff_params
            .and_then(|p| p.link_group.as_deref())
            .map(str::trim);
        if sib_group != Some(group_name) {
            continue;
        }
        if let Some(&ci) = params.source_col_index.get(col.column.as_str()) {
            let sib_logical_type = params
                .catalog_columns
                .get(&col.column)
                .map(|c| parse_logical_type(&c.logical_type).0)
                .unwrap_or(LogicalType::Utf8);
            columns.push(col.column.clone());
            bounds.push((
                eff_params.and_then(|p| p.min).map(FiniteF64::get),
                eff_params.and_then(|p| p.max).map(FiniteF64::get),
            ));
            preserve_nulls.push(eff_params.and_then(|p| p.preserve_nulls).unwrap_or(true));
            arrays.push(build_nullable_numeric_array_for_continuous(
                params.filtered_rows,
                params.row_positions,
                ci,
                &sib_logical_type,
            ));
        }
    }

    if !included_current {
        columns.insert(0, params.column.to_owned());
        bounds.insert(
            0,
            (
                params.bounds.0.map(FiniteF64::get),
                params.bounds.1.map(FiniteF64::get),
            ),
        );
        preserve_nulls.insert(0, params.preserve_nulls);
        arrays.insert(
            0,
            build_typed_array_best_effort(params.inputs, params.logical_type),
        );
    }

    ContinuousGroupInputs {
        columns,
        bounds,
        preserve_nulls,
        arrays,
    }
}

fn compute_continuous_group(
    params: &ContinuousPreviewParams<'_>,
    normalized_group: Option<&str>,
) -> Result<CachedContinuousLinkGroup> {
    #[cfg(test)]
    record_continuous_group_compute();

    let group_label = normalized_group.unwrap_or(params.column);
    let key = match params.key_ref {
        Some(kr) => Some(derive_ephemeral_preview_key(
            params.policy_id,
            params.table_ref,
            group_label,
            kr,
        )?),
        None => None,
    };

    let mut warnings = Vec::new();
    let partition_arrays = build_preview_partition_arrays(
        params.partition_by,
        params.row_positions.iter().copied(),
        params.filtered_rows,
        params.source_col_index,
        &mut warnings,
    );
    let partition_refs: Vec<&dyn Array> = partition_arrays.iter().map(Arc::as_ref).collect();
    let group_inputs = collect_continuous_group_inputs(params, normalized_group);

    let effective_max_partitions = params
        .max_partitions
        .unwrap_or(DEFAULT_MAX_CATEGORICAL_PARTITIONS);
    let effective_epsilon = params
        .epsilon
        .map_or(DEFAULT_CONTINUOUS_EPSILON, FiniteF64::get);
    let effective_min_partition = params
        .min_partition_size
        .unwrap_or(DEFAULT_CONTINUOUS_MIN_PARTITION_SIZE);
    let mut profiler = ContinuousProfiler::new(ContinuousProfilerConfig {
        columns: group_inputs.columns.clone(),
        bounds: group_inputs.bounds.clone(),
        max_partitions: effective_max_partitions,
        differential_privacy: params.differential_privacy,
        epsilon: effective_epsilon,
        min_partition_size: effective_min_partition,
    });
    let array_refs: Vec<&dyn Array> = group_inputs.arrays.iter().map(Arc::as_ref).collect();
    if let Err(err) = profiler.observe_arrays_with_partitions(&array_refs, &partition_refs) {
        warnings.push(format!("preview continuous profiling failed: {err}"));
        return Ok(CachedContinuousLinkGroup {
            columns: group_inputs.columns,
            outputs: None,
            summary_base: None,
            warnings,
        });
    }
    let profile = match profiler.finish() {
        Ok(p) => p,
        Err(err) => {
            warnings.push(format!(
                "preview continuous profile finalization failed: {err}"
            ));
            return Ok(CachedContinuousLinkGroup {
                columns: group_inputs.columns,
                outputs: None,
                summary_base: None,
                warnings,
            });
        }
    };
    let stats = profile.stats();
    let (fitted_means, fitted_std_devs, correlations) = if params.differential_privacy {
        let correlations: Vec<ContinuousCorrelationSummary> = stats
            .correlations
            .iter()
            .filter_map(|c| {
                FiniteF64::new(c.correlation).map(|corr| ContinuousCorrelationSummary {
                    column_a: c.column_a.clone(),
                    column_b: c.column_b.clone(),
                    correlation: corr,
                })
            })
            .collect();
        let means = stats
            .fitted_means
            .iter()
            .map(|m| m.and_then(FiniteF64::new))
            .collect();
        let std_devs = stats
            .fitted_std_devs
            .iter()
            .map(|s| s.and_then(FiniteF64::new))
            .collect();
        (means, std_devs, correlations)
    } else {
        (Vec::new(), Vec::new(), Vec::new())
    };
    let summary_base = CachedContinuousSummaryBase {
        observed_partitions: stats.observed_partitions,
        max_partitions: effective_max_partitions,
        suppressed_partitions: stats.suppressed_partitions,
        differential_privacy: params.differential_privacy,
        epsilon: params.differential_privacy.then(|| {
            params.epsilon.unwrap_or_else(|| {
                FiniteF64::new(DEFAULT_CONTINUOUS_EPSILON).unwrap_or_else(|| unreachable!())
            })
        }),
        correlations,
        fitted_means,
        fitted_std_devs,
    };

    let outputs = match continuous_arrays_partitioned(
        group_label,
        &array_refs,
        &profile,
        &partition_refs,
        &group_inputs.bounds,
        &group_inputs.preserve_nulls,
        params.entity_type,
        Some(params.entity_keys),
        key.as_ref(),
    ) {
        Ok(outs) => Some(outs),
        Err(err) => {
            warnings.push(format!("preview continuous failed: {err}"));
            None
        }
    };

    Ok(CachedContinuousLinkGroup {
        columns: profile.columns().to_vec(),
        outputs,
        summary_base: Some(summary_base),
        warnings,
    })
}

fn extract_continuous_column_result(
    entry: &CachedContinuousLinkGroup,
    column: &str,
    inputs: &[String],
    warnings: &mut Vec<String>,
) -> (
    Vec<PreviewSamplePair>,
    Option<ContinuousDistributionPreviewSummary>,
) {
    warnings.extend(entry.warnings.iter().cloned());
    let col_idx = entry.columns.iter().position(|c| c == column).unwrap_or(0);
    let summary = entry.summary_base.as_ref().map(|base| {
        let (mean, std_dev) = if base.differential_privacy {
            (
                base.fitted_means.get(col_idx).copied().flatten(),
                base.fitted_std_devs.get(col_idx).copied().flatten(),
            )
        } else {
            (None, None)
        };
        ContinuousDistributionPreviewSummary {
            observed_partitions: base.observed_partitions,
            max_partitions: base.max_partitions,
            suppressed_partitions: base.suppressed_partitions,
            mean,
            std_dev,
            differential_privacy: base.differential_privacy,
            epsilon: base.epsilon,
            correlations: base.correlations.clone(),
        }
    });
    let pairs = match entry.outputs.as_ref() {
        Some(outs) => {
            let out_arr = outs.get(col_idx).unwrap_or(&outs[0]);
            pair_inputs_and_outputs(inputs, out_arr.as_ref())
        }
        None => pair_inputs_with_null_outputs(inputs),
    };
    (pairs, summary)
}

fn apply_continuous_preview(
    params: &ContinuousPreviewParams<'_>,
    cache: &mut ContinuousLinkGroupCache,
    warnings: &mut Vec<String>,
) -> Result<(
    Vec<PreviewSamplePair>,
    Option<ContinuousDistributionPreviewSummary>,
)> {
    let normalized_group = params.link_group.map(str::trim).filter(|g| !g.is_empty());

    let Some(group_name) =
        normalized_group.filter(|_| params.source_col_index.contains_key(params.column))
    else {
        let entry = compute_continuous_group(params, normalized_group)?;
        return Ok(extract_continuous_column_result(
            &entry,
            params.column,
            params.inputs,
            warnings,
        ));
    };

    let cache_key = ContinuousLinkGroupCacheKey {
        link_group: group_name.to_owned(),
        partition_by: params.partition_by.to_vec(),
        max_partitions: params.max_partitions,
        differential_privacy: params.differential_privacy,
        epsilon: params.epsilon,
        min_partition_size: params.min_partition_size,
        key_ref: params.key_ref.map(str::to_owned),
        entity_type: params.entity_type.clone(),
        base_row_positions: params.row_positions.to_vec(),
    };

    if !cache.entries.contains_key(&cache_key) {
        let computed = compute_continuous_group(params, Some(group_name))?;
        if cache.entries.len() >= MAX_CONTINUOUS_LINK_GROUP_CACHE_ENTRIES {
            return Ok(extract_continuous_column_result(
                &computed,
                params.column,
                params.inputs,
                warnings,
            ));
        }
        cache.entries.insert(cache_key.clone(), computed);
    }

    let entry = &cache.entries[&cache_key];
    Ok(extract_continuous_column_result(
        entry,
        params.column,
        params.inputs,
        warnings,
    ))
}

/// Compute the transitive sibling closure for `target_columns` and return them in deterministic
/// topological evaluation order so every sibling referenced by a `template` rule (or conditional
/// row override) is evaluated before its dependents.
///
/// Any columns involved in a dependency cycle are returned in the second tuple element and
/// appended in their original table order so preview can surface a clear warning.
fn resolve_preview_eval_order<'a>(
    table_rule: &'a PolicyTableRule,
    target_columns: &[&'a PolicyColumnRule],
) -> (Vec<&'a PolicyColumnRule>, BTreeSet<String>) {
    let by_name: BTreeMap<&str, (usize, &'a PolicyColumnRule)> = table_rule
        .columns
        .iter()
        .enumerate()
        .map(|(i, c)| (c.column.as_str(), (i, c)))
        .collect();

    let extract_deps = |col: &'a PolicyColumnRule| -> BTreeSet<&'a str> {
        let mut deps = BTreeSet::new();
        if col.action == ColumnAction::Template
            && let Some(raw_tpl) = col
                .transform_params
                .as_ref()
                .and_then(|p| p.template.as_deref())
            && let Ok(compiled) = unbak_policy::template::CompiledTemplate::parse(raw_tpl)
        {
            for dep in compiled.referenced_columns() {
                if let Some(&(_, dep_col)) = by_name.get(dep.as_str()) {
                    deps.insert(dep_col.column.as_str());
                }
            }
        }
        if col.action == ColumnAction::Algebraic
            && let Some(raw_expr) = col
                .transform_params
                .as_ref()
                .and_then(|p| p.expression.as_deref())
            && let Ok(compiled) = unbak_policy::CompiledAlgebraicExpr::parse(raw_expr)
        {
            for dep in compiled.referenced_columns_ordered() {
                if let Some(&(_, dep_col)) = by_name.get(dep.as_str()) {
                    deps.insert(dep_col.column.as_str());
                }
            }
        }
        for rr in &table_rule.rows {
            if let Some(ov) = rr.column_overrides.get(&col.column) {
                if ov.action() == ColumnAction::Template
                    && let Some(raw_tpl) = ov.transform_params().and_then(|p| p.template.as_deref())
                    && let Ok(compiled) = unbak_policy::template::CompiledTemplate::parse(raw_tpl)
                {
                    for dep in compiled.referenced_columns() {
                        if let Some(&(_, dep_col)) = by_name.get(dep.as_str()) {
                            deps.insert(dep_col.column.as_str());
                        }
                    }
                }
                if ov.action() == ColumnAction::Algebraic
                    && let Some(raw_expr) =
                        ov.transform_params().and_then(|p| p.expression.as_deref())
                    && let Ok(compiled) = unbak_policy::CompiledAlgebraicExpr::parse(raw_expr)
                {
                    for dep in compiled.referenced_columns_ordered() {
                        if let Some(&(_, dep_col)) = by_name.get(dep.as_str()) {
                            deps.insert(dep_col.column.as_str());
                        }
                    }
                }
            }
        }
        deps
    };

    // Transitive closure starting from `target_columns`.
    let mut included: BTreeSet<&'a str> = BTreeSet::new();
    let mut queue: Vec<&'a PolicyColumnRule> = Vec::new();
    for &c in target_columns {
        if included.insert(c.column.as_str()) {
            queue.push(c);
        }
    }
    let mut deps_map: BTreeMap<&'a str, BTreeSet<&'a str>> = BTreeMap::new();
    while let Some(col) = queue.pop() {
        let deps = extract_deps(col);
        for &dep_name in &deps {
            if included.insert(dep_name)
                && let Some(&(_, dep_col)) = by_name.get(dep_name)
            {
                queue.push(dep_col);
            }
        }
        deps_map.insert(col.column.as_str(), deps);
    }

    // Kahn's topological sort keyed by original table column index for determinism.
    let mut in_degree: BTreeMap<&'a str, usize> = included.iter().map(|&n| (n, 0)).collect();
    let mut dependents: BTreeMap<&'a str, Vec<&'a str>> = BTreeMap::new();
    for (&col, deps) in &deps_map {
        for &dep in deps {
            if dep == col {
                *in_degree.entry(col).or_insert(0) += 1;
                continue;
            }
            if included.contains(dep) {
                *in_degree.entry(col).or_insert(0) += 1;
                dependents.entry(dep).or_default().push(col);
            }
        }
    }

    let mut ready: BTreeSet<(usize, &'a str)> = in_degree
        .iter()
        .filter(|&(_, &deg)| deg == 0)
        .map(|(&name, _)| (by_name.get(name).map_or(usize::MAX, |&(i, _)| i), name))
        .collect();

    let mut ordered: Vec<&'a PolicyColumnRule> = Vec::with_capacity(included.len());
    while let Some((_, name)) = ready.pop_first() {
        if let Some(&(_, col)) = by_name.get(name) {
            ordered.push(col);
        }
        if let Some(children) = dependents.get(name) {
            for &child in children {
                if let Some(deg) = in_degree.get_mut(child) {
                    *deg = deg.saturating_sub(1);
                    if *deg == 0 {
                        let idx = by_name.get(child).map_or(usize::MAX, |&(i, _)| i);
                        ready.insert((idx, child));
                    }
                }
            }
        }
    }

    let mut cycle_cols = BTreeSet::new();
    if ordered.len() < included.len() {
        let mut remaining: Vec<(usize, &'a PolicyColumnRule)> = in_degree
            .into_iter()
            .filter_map(|(name, deg)| {
                if deg > 0 {
                    cycle_cols.insert(name.to_owned());
                    by_name.get(name).copied()
                } else {
                    None
                }
            })
            .collect();
        remaining.sort_by_key(|&(i, _)| i);
        for (_, col) in remaining {
            ordered.push(col);
        }
    }

    (ordered, cycle_cols)
}

fn table_rows_need_masking(
    columns: &[String],
    rows: &[Vec<Option<String>>],
    classifications: &BTreeMap<String, ClassificationLabel>,
) -> bool {
    let col_needs_mask: Vec<bool> = columns
        .iter()
        .map(|col_name| {
            !matches!(
                classifications.get(col_name).copied(),
                Some(ClassificationLabel::Public)
            )
        })
        .collect();
    if col_needs_mask.iter().all(|&needs| !needs) {
        return false;
    }
    rows.iter().take(MAX_PREVIEW_ROWS).any(|row| {
        col_needs_mask.iter().enumerate().any(|(ci, &needs)| {
            needs && matches!(row.get(ci), Some(Some(cell)) if !is_redacted_placeholder(cell))
        })
    })
}

enum ResolvedSourceRows<'a> {
    Borrowed {
        source: PreviewSampleSource,
        columns: &'a [String],
        rows: &'a [Vec<Option<String>>],
    },
    Owned {
        source: PreviewSampleSource,
        columns: &'a [String],
        rows: Zeroizing<Vec<Vec<Option<String>>>>,
    },
    Synthetic {
        columns: Vec<String>,
        rows: Vec<Vec<Option<String>>>,
    },
}

impl ResolvedSourceRows<'_> {
    fn source(&self) -> PreviewSampleSource {
        match self {
            Self::Borrowed { source, .. } | Self::Owned { source, .. } => *source,
            Self::Synthetic { .. } => PreviewSampleSource::Synthetic,
        }
    }

    fn columns(&self) -> &[String] {
        match self {
            Self::Borrowed { columns, .. } | Self::Owned { columns, .. } => columns,
            Self::Synthetic { columns, .. } => columns.as_slice(),
        }
    }

    fn rows(&self) -> &[Vec<Option<String>>] {
        match self {
            Self::Borrowed { rows, .. } => rows,
            Self::Owned { rows, .. } => rows.as_slice(),
            Self::Synthetic { rows, .. } => rows.as_slice(),
        }
    }
}

fn resolve_source_table_rows<'a>(
    ctx: &'a PolicyPreviewContext,
    table_rule: &PolicyTableRule,
    use_unmasked: bool,
) -> ResolvedSourceRows<'a> {
    if let Some(ref cached) = ctx.table_rows {
        let rows_ref = cached.rows();
        let cols_ref = cached.columns();
        if !rows_ref.is_empty() && !cols_ref.is_empty() {
            let capped_len = rows_ref.len().min(MAX_PREVIEW_ROWS);
            let slice = &rows_ref[..capped_len];
            let skip_remask = use_unmasked && cached.source == PreviewSampleSource::CatalogUnmasked;
            if skip_remask
                || !table_rows_need_masking(cols_ref, slice, &ctx.catalog_classifications)
            {
                return ResolvedSourceRows::Borrowed {
                    source: cached.source,
                    columns: cols_ref,
                    rows: slice,
                };
            }
            let mut capped = Zeroizing::new(slice.to_vec());
            mask_table_rows_for_classifications(
                cols_ref,
                capped.as_mut_slice(),
                &ctx.catalog_classifications,
            );
            return ResolvedSourceRows::Owned {
                source: cached.source,
                columns: cols_ref,
                rows: capped,
            };
        }
    }

    // Fallback: synthesize deterministic row-aligned tuples across all allow-listed & catalog columns.
    let mut col_names: Vec<String> = Vec::new();
    let mut seen = BTreeSet::new();
    for col in &table_rule.columns {
        if seen.insert(col.column.clone()) {
            col_names.push(col.column.clone());
        }
    }
    if let Some(ek) = table_rule
        .entity_key_column
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        && seen.insert(ek.to_owned())
    {
        col_names.push(ek.to_owned());
    }
    for cat_name in ctx.catalog_columns.keys() {
        if seen.insert(cat_name.clone()) {
            col_names.push(cat_name.clone());
        }
    }

    let target_col_set: BTreeSet<&str> = table_rule
        .columns
        .iter()
        .map(|c| c.column.as_str())
        .collect();
    let mut per_col_vals: Vec<Vec<String>> = Vec::with_capacity(col_names.len());
    let mut row_count = 0usize;
    for name in &col_names {
        let col_rule = table_rule.columns.iter().find(|c| c.column == *name);
        let raw_type = ctx
            .catalog_columns
            .get(name)
            .map_or("utf8", |c| c.logical_type.as_str());
        let (logical_type, _) = parse_logical_type(raw_type);
        let label = ctx
            .catalog_classifications
            .get(name)
            .copied()
            .or_else(|| col_rule.and_then(|c| c.classification));
        let vals = match col_rule.map(|c| c.action) {
            Some(ColumnAction::JsonMask) => synthesize_json_preview_samples(),
            Some(ColumnAction::XmlMask) => synthesize_xml_preview_samples(),
            Some(ColumnAction::HtmlMask) => synthesize_html_preview_samples(),
            Some(ColumnAction::CsvMask) => synthesize_csv_preview_samples(),
            Some(ColumnAction::RegexMask) => synthesize_regex_preview_samples(),
            _ => {
                if let Some(cached_col) = ctx.column_samples.get(name) {
                    let cached_vals = cached_col.values.expose_secret();
                    if !cached_vals.is_empty() {
                        cached_vals
                            .iter()
                            .take(MAX_PREVIEW_SAMPLES)
                            .cloned()
                            .collect()
                    } else {
                        synthesize_preview_samples(name, &logical_type, label)
                    }
                } else {
                    synthesize_preview_samples(name, &logical_type, label)
                }
            }
        };
        if target_col_set.contains(name.as_str()) {
            row_count = row_count.max(vals.len());
        }
        per_col_vals.push(vals);
    }

    let synth_count = row_count.clamp(1, MAX_PREVIEW_SAMPLES);
    let mut rows = Vec::with_capacity(synth_count);
    for r in 0..synth_count {
        let mut tuple = Vec::with_capacity(col_names.len());
        for col_vals in &per_col_vals {
            let val = if col_vals.is_empty() {
                None
            } else {
                Some(col_vals[r % col_vals.len()].clone())
            };
            tuple.push(val);
        }
        rows.push(tuple);
    }

    ResolvedSourceRows::Synthetic {
        columns: col_names,
        rows,
    }
}

fn build_source_record_batch(
    ctx: &PolicyPreviewContext,
    col_names: &[String],
    rows: &[Vec<Option<String>>],
) -> Result<RecordBatch> {
    let refs: Vec<&Vec<Option<String>>> = rows.iter().collect();
    build_source_record_batch_refs(ctx, col_names, &refs)
}

fn build_source_record_batch_refs(
    ctx: &PolicyPreviewContext,
    col_names: &[String],
    rows: &[&Vec<Option<String>>],
) -> Result<RecordBatch> {
    let mut fields = Vec::with_capacity(col_names.len());
    let mut arrays: Vec<ArrayRef> = Vec::with_capacity(col_names.len());

    for (ci, col_name) in col_names.iter().enumerate() {
        let raw_type = ctx
            .catalog_columns
            .get(col_name)
            .map_or("utf8", |c| c.logical_type.as_str());
        let (logical_type, _) = parse_logical_type(raw_type);
        let col_vals: Vec<Option<&str>> = rows
            .iter()
            .map(|r| r.get(ci).and_then(|v| v.as_deref()))
            .collect();
        let array = build_nullable_typed_array(&col_vals, &logical_type);
        fields.push(Field::new(col_name, array.data_type().clone(), true));
        arrays.push(array);
    }

    let schema = Arc::new(Schema::new(fields));
    RecordBatch::try_new(schema, arrays)
        .map_err(|err| ServerError::Internal(format!("preview batch construction failed: {err}")))
}

fn build_nullable_typed_array(values: &[Option<&str>], logical_type: &LogicalType) -> ArrayRef {
    let all_non_null_parse =
        |pred: fn(&str) -> bool| -> bool { values.iter().all(|v| v.is_none_or(pred)) };
    match logical_type {
        LogicalType::Boolean if all_non_null_parse(|s| s.parse::<bool>().is_ok()) => {
            let vals: Vec<Option<bool>> = values
                .iter()
                .map(|v| v.and_then(|s| s.parse::<bool>().ok()))
                .collect();
            Arc::new(BooleanArray::from(vals))
        }
        LogicalType::Int64 if all_non_null_parse(|s| s.parse::<i64>().is_ok()) => {
            let vals: Vec<Option<i64>> = values
                .iter()
                .map(|v| v.and_then(|s| s.parse::<i64>().ok()))
                .collect();
            Arc::new(Int64Array::from(vals))
        }
        LogicalType::Int32 if all_non_null_parse(|s| s.parse::<i32>().is_ok()) => {
            let vals: Vec<Option<i32>> = values
                .iter()
                .map(|v| v.and_then(|s| s.parse::<i32>().ok()))
                .collect();
            Arc::new(Int32Array::from(vals))
        }
        LogicalType::Int16 if all_non_null_parse(|s| s.parse::<i16>().is_ok()) => {
            let vals: Vec<Option<i16>> = values
                .iter()
                .map(|v| v.and_then(|s| s.parse::<i16>().ok()))
                .collect();
            Arc::new(Int16Array::from(vals))
        }
        LogicalType::Int8 if all_non_null_parse(|s| s.parse::<i8>().is_ok()) => {
            let vals: Vec<Option<i8>> = values
                .iter()
                .map(|v| v.and_then(|s| s.parse::<i8>().ok()))
                .collect();
            Arc::new(Int8Array::from(vals))
        }
        LogicalType::UInt8 if all_non_null_parse(|s| s.parse::<u8>().is_ok()) => {
            let vals: Vec<Option<u8>> = values
                .iter()
                .map(|v| v.and_then(|s| s.parse::<u8>().ok()))
                .collect();
            Arc::new(UInt8Array::from(vals))
        }
        LogicalType::Float64 if all_non_null_parse(|s| s.parse::<f64>().is_ok()) => {
            let vals: Vec<Option<f64>> = values
                .iter()
                .map(|v| v.and_then(|s| s.parse::<f64>().ok()))
                .collect();
            Arc::new(Float64Array::from(vals))
        }
        LogicalType::Float32 if all_non_null_parse(|s| s.parse::<f32>().is_ok()) => {
            let vals: Vec<Option<f32>> = values
                .iter()
                .map(|v| v.and_then(|s| s.parse::<f32>().ok()))
                .collect();
            Arc::new(Float32Array::from(vals))
        }
        LogicalType::Date32 if all_non_null_parse(|s| parse_iso_date_days(s).is_some()) => {
            let vals: Vec<Option<i32>> = values
                .iter()
                .map(|v| v.and_then(parse_iso_date_days))
                .collect();
            Arc::new(Date32Array::from(vals))
        }
        LogicalType::TimestampMicrosecond | LogicalType::TimestampNanosecond
            if all_non_null_parse(|s| parse_iso_timestamp_micros(s).is_some()) =>
        {
            let vals: Vec<Option<i64>> = values
                .iter()
                .map(|v| v.and_then(parse_iso_timestamp_micros))
                .collect();
            Arc::new(TimestampMicrosecondArray::from(vals))
        }
        _ => Arc::new(StringArray::from(values.to_vec())),
    }
}

struct ResolvedPreviewColumn<'a> {
    raw_logical_type: &'a str,
    logical_type: LogicalType,
    effective_classification: Option<ClassificationLabel>,
    entity_type: EntityType,
    action: ColumnAction,
    key_name: Option<String>,
    rule: ColumnRule,
    warnings: Vec<String>,
}

fn resolve_preview_column<'a>(
    ctx: &'a PolicyPreviewContext,
    table_rule: &PolicyTableRule,
    table_ref: &str,
    col_rule: &PolicyColumnRule,
    row_rule_index: Option<usize>,
) -> ResolvedPreviewColumn<'a> {
    let catalog_col = ctx.catalog_columns.get(&col_rule.column);
    let raw_logical_type = catalog_col
        .map(|c| c.logical_type.as_str())
        .unwrap_or("utf8");
    let (logical_type, type_warning) = parse_logical_type(raw_logical_type);

    let catalog_label = ctx.catalog_classifications.get(&col_rule.column).copied();
    // In `lower-env`, reviewed catalog classifications are authoritative (matching
    // `validate_policy_definition_with_lookup` in `store.rs`) so overriding `phi.direct` to
    // `public` cannot suppress `PolicyCompiler` forbidden-action warnings.
    let effective_classification = if ctx.environment == PolicyEnvironment::LowerEnv {
        catalog_label.or(col_rule.classification)
    } else {
        col_rule.classification.or(catalog_label)
    };

    let mut warnings = Vec::new();
    if let Some(w) = type_warning {
        warnings.push(w);
    }
    if let Some(reason) = catalog_col.and_then(|c| c.unsupported_reason.as_ref()) {
        warnings.push(format!("Source column type is unsupported: {reason}"));
    }
    if ctx.environment == PolicyEnvironment::LowerEnv
        && let (Some(supplied), Some(expected)) = (col_rule.classification, catalog_label)
        && supplied != expected
    {
        warnings.push(format!(
            "lower-env classification `{}` conflicts with reviewed catalog classification `{}`",
            supplied.as_str(),
            expected.as_str()
        ));
    }

    let active_override: Option<&RowColumnOverride> = row_rule_index
        .and_then(|idx| table_rule.rows.get(idx))
        .and_then(|rr| rr.column_overrides.get(&col_rule.column));

    let (base_key_name, used_fallback_key) = effective_key_name_for_action(col_rule);
    if used_fallback_key && active_override.is_none() {
        warnings.push(format!(
            "Action `{}` on `{table_ref}.{}` has no `key_name`; previewing with ephemeral fallback key `{DEFAULT_PREVIEW_KEY_NAME}`",
            col_rule.action.as_str(),
            col_rule.column,
        ));
    }
    let entity_type = resolve_entity_type(col_rule, table_rule);

    let (action, key_name, rule) = if let Some(ov) = active_override {
        let (ov_key_name, ov_used_fallback) =
            effective_key_name_for_parts(ov.action(), ov.key_name(), ov.transform_params());
        if ov_used_fallback {
            warnings.push(format!(
                "Conditional override `{}` on `{table_ref}.{}` has no `key_name`; previewing with ephemeral fallback key `{DEFAULT_PREVIEW_KEY_NAME}`",
                ov.action().as_str(),
                col_rule.column,
            ));
        }
        let ov_rule = to_policy_rule_from_parts(
            ov.action(),
            ov.transform_params(),
            &col_rule.column,
            &logical_type,
            &entity_type,
            ov_key_name.as_deref(),
        );
        (ov.action(), ov_key_name, ov_rule)
    } else {
        let compiler_rule = to_policy_column_rule(
            col_rule,
            &logical_type,
            &entity_type,
            base_key_name.as_deref(),
        );
        (col_rule.action, base_key_name, compiler_rule)
    };

    ResolvedPreviewColumn {
        raw_logical_type,
        logical_type,
        effective_classification,
        entity_type,
        action,
        key_name,
        rule,
        warnings,
    }
}

fn append_link_group_warnings(
    table_rule: &PolicyTableRule,
    column_name: &str,
    resolved: &mut ResolvedPreviewColumn<'_>,
) {
    let ColumnRule::Fake {
        link_group: Some(ref group),
        ..
    } = resolved.rule
    else {
        return;
    };

    for sibling in &table_rule.columns {
        if sibling.column == column_name || sibling.action != ColumnAction::Fake {
            continue;
        }
        let sibling_group = sibling
            .transform_params
            .as_ref()
            .and_then(|p| p.link_group.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if sibling_group != Some(group.as_str()) {
            continue;
        }
        let (sibling_key, _) = effective_key_name_for_action(sibling);
        if sibling_key != resolved.key_name {
            resolved.warnings.push(format!(
                "Link group `{group}` has mismatched `key_name` with sibling column `{}`",
                sibling.column
            ));
            break;
        }
        let sibling_entity = resolve_entity_type(sibling, table_rule);
        if sibling_entity != resolved.entity_type {
            resolved.warnings.push(format!(
                "Link group `{group}` has mismatched `entity_type` with sibling column `{}`",
                sibling.column
            ));
            break;
        }
    }
}

fn preview_single_column(
    ctx: &PolicyPreviewContext,
    table_rule: &PolicyTableRule,
    table_ref: &str,
    col_rule: &PolicyColumnRule,
    row_rule_index: Option<usize>,
) -> Result<ColumnPreviewResult> {
    let mut resolved = resolve_preview_column(ctx, table_rule, table_ref, col_rule, row_rule_index);

    // Run PolicyCompiler::compile_preview to surface real compiler validation warnings.
    let prepared_compiler = PreparedTableCompilerInput::new(ctx, table_rule, row_rule_index);
    prepared_compiler.collect_warnings_for_column(&col_rule.column, &mut resolved.warnings);

    append_link_group_warnings(table_rule, &col_rule.column, &mut resolved);

    let (sample_source, raw_inputs) = match ctx.column_samples.get(&col_rule.column) {
        Some(cached) if !cached.values.expose_secret().is_empty() => (
            cached.source,
            cached
                .values
                .expose_secret()
                .iter()
                .take(MAX_PREVIEW_SAMPLES)
                .cloned()
                .collect::<Vec<_>>(),
        ),
        _ => (
            PreviewSampleSource::Synthetic,
            match resolved.action {
                ColumnAction::JsonMask => synthesize_json_preview_samples(),
                ColumnAction::XmlMask => synthesize_xml_preview_samples(),
                ColumnAction::HtmlMask => synthesize_html_preview_samples(),
                ColumnAction::CsvMask => synthesize_csv_preview_samples(),
                ColumnAction::RegexMask => synthesize_regex_preview_samples(),
                _ => synthesize_preview_samples(
                    &col_rule.column,
                    &resolved.logical_type,
                    resolved.effective_classification,
                ),
            },
        ),
    };

    let mut dp_summary: Option<CategoricalDpPreviewSummary> = None;
    let samples = if resolved.action == ColumnAction::Drop {
        raw_inputs
            .into_iter()
            .map(|input| PreviewSamplePair {
                input,
                output: None,
            })
            .collect()
    } else {
        apply_preview_transform(
            ctx.policy_id,
            table_ref,
            &col_rule.column,
            &resolved.logical_type,
            &resolved.entity_type,
            &resolved.rule,
            resolved.key_name.as_deref(),
            &raw_inputs,
            &mut resolved.warnings,
            Some(&mut dp_summary),
        )?
    };

    Ok(ColumnPreviewResult {
        column: col_rule.column.clone(),
        action: resolved.action,
        classification: resolved.effective_classification,
        logical_type: resolved.raw_logical_type.to_owned(),
        key_name: resolved.key_name,
        sample_source,
        samples,
        dropped: resolved.action == ColumnAction::Drop,
        warnings: resolved.warnings,
        partition_summary: None,
        continuous_summary: None,
        dp_summary,
    })
}

fn effective_key_name_for_parts(
    action: ColumnAction,
    key_name: Option<&str>,
    params: Option<&TransformParams>,
) -> (Option<String>, bool) {
    let keyed = match action {
        ColumnAction::Tokenize
        | ColumnAction::IntegerKey
        | ColumnAction::Fake
        | ColumnAction::DateShift
        | ColumnAction::CharacterSubstitution => true,
        ColumnAction::CharacterScramble
        | ColumnAction::Noise
        | ColumnAction::Categorical
        | ColumnAction::CustomCategorical
        | ColumnAction::RandomNumber
        | ColumnAction::RandomBoolean
        | ColumnAction::RandomTimestamp
        | ColumnAction::Continuous
        | ColumnAction::EventTimestamps
        | ColumnAction::Geo => params.and_then(|p| p.consistent).unwrap_or(false),
        _ => false,
    };
    if keyed {
        let trimmed = key_name.map(str::trim).filter(|s| !s.is_empty());
        match trimmed {
            Some(name) => (Some(name.to_owned()), false),
            None => (Some(DEFAULT_PREVIEW_KEY_NAME.to_owned()), true),
        }
    } else {
        (None, false)
    }
}

fn effective_key_name_for_action(col_rule: &PolicyColumnRule) -> (Option<String>, bool) {
    effective_key_name_for_parts(
        col_rule.action,
        col_rule.key_name.as_deref(),
        col_rule.transform_params.as_ref(),
    )
}

fn resolve_entity_type(col_rule: &PolicyColumnRule, table_rule: &PolicyTableRule) -> EntityType {
    let raw = col_rule
        .entity_type
        .as_deref()
        .or(table_rule.entity_type.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("patient");
    EntityType::custom(raw).unwrap_or(EntityType::Patient)
}

fn has_column_token(lower: &str, token: &str) -> bool {
    lower
        .split(|c: char| !c.is_ascii_alphanumeric())
        .any(|part| part == token)
}

fn infer_fake_kind(column: &str) -> FakeKind {
    let lower = column.to_ascii_lowercase();
    if lower.contains("first_name") || lower == "fname" || lower.contains("given_name") {
        FakeKind::FirstName
    } else if lower.contains("last_name") || lower == "lname" || lower.contains("surname") {
        FakeKind::LastName
    } else if lower.contains("email") {
        FakeKind::Email
    } else if lower.contains("phone") || lower.contains("tel") || lower.contains("mobile") {
        FakeKind::Phone
    } else if lower.contains("mrn") {
        FakeKind::Mrn
    } else if lower.contains("ssn") || lower.contains("social_security") {
        FakeKind::Ssn
    } else if lower.contains("social_insurance") || has_column_token(&lower, "sin") {
        FakeKind::Sin
    } else if lower.contains("credit_card")
        || lower.contains("card_number")
        || lower.contains("card_num")
        || lower.contains("cc_num")
        || lower.contains("cc_number")
    {
        FakeKind::CreditCard
    } else if lower.contains("iban") {
        FakeKind::Iban
    } else if lower == "ip"
        || lower.contains("ip_addr")
        || lower.contains("ip_address")
        || lower.contains("ipv4")
        || lower.contains("ipv6")
        || lower.contains("client_ip")
        || lower.contains("remote_ip")
        || lower.contains("source_ip")
        || lower.contains("host_ip")
    {
        FakeKind::IpAddress
    } else if lower.contains("mac_address")
        || lower.contains("mac_addr")
        || lower == "macaddress"
        || has_column_token(&lower, "mac")
    {
        FakeKind::MacAddress
    } else if lower.contains("webhook_url")
        || has_column_token(&lower, "url")
        || has_column_token(&lower, "uri")
        || has_column_token(&lower, "endpoint")
    {
        FakeKind::Url
    } else if lower.contains("hostname")
        || lower.contains("host_name")
        || has_column_token(&lower, "fqdn")
        || has_column_token(&lower, "domain")
    {
        FakeKind::Hostname
    } else if lower.contains("uuid") || lower.contains("guid") {
        FakeKind::Uuid
    } else if lower.contains("zip") || lower.contains("postal") {
        FakeKind::Zip
    } else if lower.contains("country") {
        FakeKind::Country
    } else if lower == "state"
        || lower.ends_with("_state")
        || lower.starts_with("state_")
        || lower.contains("state_code")
        || lower.contains("state_abbr")
        || lower.contains("province")
    {
        FakeKind::State
    } else if lower.contains("city") {
        FakeKind::City
    } else if lower.contains("addr") || lower.contains("street") {
        FakeKind::Address
    } else if lower.contains("company") || lower.contains("org") || lower.contains("employer") {
        FakeKind::Company
    } else {
        FakeKind::FullName
    }
}

fn infer_generalize_mode(column: &str, logical_type: &LogicalType) -> GeneralizeMode {
    let lower = column.to_ascii_lowercase();
    if lower.contains("zip") || lower.contains("postal") {
        GeneralizeMode::Zip3SafeHarbor
    } else if matches!(
        logical_type,
        LogicalType::Date32 | LogicalType::TimestampMicrosecond | LogicalType::TimestampNanosecond
    ) || lower.contains("date")
        || lower.contains("dob")
        || lower.contains("birth")
    {
        GeneralizeMode::YearOnly
    } else if matches!(
        logical_type,
        LogicalType::Int8
            | LogicalType::Int16
            | LogicalType::Int32
            | LogicalType::Int64
            | LogicalType::UInt8
            | LogicalType::Float32
            | LogicalType::Float64
    ) {
        GeneralizeMode::Bucket(DEFAULT_PREVIEW_BUCKET_WIDTH)
    } else {
        GeneralizeMode::Zip3SafeHarbor
    }
}

fn infer_cast_target(logical_type: &LogicalType) -> LogicalType {
    match logical_type {
        LogicalType::Int8 | LogicalType::Int16 | LogicalType::Int32 => LogicalType::Int64,
        LogicalType::Float32 => LogicalType::Float64,
        LogicalType::Utf8 => LogicalType::LargeUtf8,
        _ => LogicalType::Utf8,
    }
}

fn is_dob_column(column: &str) -> bool {
    let lower = column.to_ascii_lowercase();
    lower.contains("dob") || lower.contains("birth")
}

fn to_policy_scalar_rule(
    action: ColumnAction,
    params: Option<&TransformParams>,
    hint_name: &str,
    logical_type: &LogicalType,
    entity_type: &EntityType,
    key_ref: String,
) -> ColumnRule {
    let consistent_with = params
        .and_then(|p| p.consistent_with.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    match action {
        ColumnAction::Keep => ColumnRule::Keep,
        ColumnAction::Drop => ColumnRule::Drop,
        ColumnAction::Null => ColumnRule::Null,
        ColumnAction::Redact => {
            let mask_char = params
                .and_then(|p| p.mask_char.as_deref())
                .and_then(|s| s.chars().next())
                .unwrap_or('*');
            let keep_last = params
                .and_then(|p| p.keep_last)
                .unwrap_or(DEFAULT_PREVIEW_REDACT_KEEP_LAST);
            ColumnRule::Redact {
                mask_char,
                keep_last,
            }
        }
        ColumnAction::Tokenize => ColumnRule::Tokenize {
            key_ref,
            format_preserving: params.and_then(|p| p.format_preserving).unwrap_or(false),
        },
        ColumnAction::IntegerKey => ColumnRule::IntegerKey {
            key_ref,
            min: params.and_then(|p| p.min_int),
            max: params.and_then(|p| p.max_int),
        },
        ColumnAction::Fake => ColumnRule::Fake {
            key_ref,
            kind: params
                .and_then(|p| p.kind)
                .unwrap_or_else(|| infer_fake_kind(hint_name)),
            link_group: params
                .and_then(|p| p.link_group.as_deref())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned),
            consistent_with,
            email_domain: params
                .and_then(|p| p.email_domain.as_deref())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_ascii_lowercase),
        },
        ColumnAction::DateShift => ColumnRule::DateShift {
            key_ref,
            max_days: params
                .and_then(|p| p.max_days)
                .unwrap_or(DEFAULT_PREVIEW_DATE_SHIFT_MAX_DAYS),
            entity_type: Some(entity_type.clone()),
            generalize_over_89: params
                .and_then(|p| p.generalize_over_89)
                .unwrap_or_else(|| is_dob_column(hint_name)),
            consistent_with,
        },
        ColumnAction::Generalize => ColumnRule::Generalize {
            mode: params
                .and_then(|p| p.mode)
                .unwrap_or_else(|| infer_generalize_mode(hint_name, logical_type)),
        },
        ColumnAction::Cast => ColumnRule::Cast(
            params
                .and_then(|p| p.target_type.as_ref())
                .and_then(|t| t.to_logical_type().ok())
                .unwrap_or_else(|| infer_cast_target(logical_type)),
        ),
        ColumnAction::CharacterScramble => {
            let consistent = params.and_then(|p| p.consistent).unwrap_or(false);
            ColumnRule::CharacterScramble {
                preserve_case: params.and_then(|p| p.preserve_case).unwrap_or(true),
                consistent,
                key_ref: consistent.then_some(key_ref),
                consistent_with: if consistent { consistent_with } else { None },
            }
        }
        ColumnAction::CharacterSubstitution => ColumnRule::CharacterSubstitution {
            key_ref,
            preserve_case: params.and_then(|p| p.preserve_case).unwrap_or(true),
        },
        ColumnAction::Noise => {
            let consistent = params.and_then(|p| p.consistent).unwrap_or(false);
            let mode = params.and_then(|p| p.noise_mode).unwrap_or_default();
            let default_scale = match mode {
                NoiseMode::Additive => FiniteF64::new(1.0).unwrap_or_else(|| unreachable!()),
                NoiseMode::Multiplicative => FiniteF64::new(0.05).unwrap_or_else(|| unreachable!()),
            };
            ColumnRule::Noise {
                mode,
                scale: params.and_then(|p| p.scale).unwrap_or(default_scale),
                min: params.and_then(|p| p.min),
                max: params.and_then(|p| p.max),
                consistent,
                key_ref: consistent.then_some(key_ref),
                consistent_with: if consistent { consistent_with } else { None },
                preserve_nulls: params.and_then(|p| p.preserve_nulls).unwrap_or(true),
            }
        }
        ColumnAction::Constant => ColumnRule::Constant {
            value: params
                .and_then(|p| p.value.as_deref())
                .unwrap_or("")
                .to_owned(),
            preserve_nulls: params.and_then(|p| p.preserve_nulls).unwrap_or(true),
        },
        ColumnAction::Categorical => {
            let consistent = params.and_then(|p| p.consistent).unwrap_or(false);
            let partition_by = params
                .and_then(|p| p.partition_by.as_ref())
                .map(|cols| {
                    cols.iter()
                        .map(|c| c.trim().to_owned())
                        .filter(|c| !c.is_empty())
                        .collect()
                })
                .unwrap_or_default();
            ColumnRule::Categorical {
                consistent,
                key_ref: consistent.then_some(key_ref),
                consistent_with: if consistent { consistent_with } else { None },
                max_categories: params.and_then(|p| p.max_categories),
                partition_by,
                max_partitions: params.and_then(|p| p.max_partitions),
                differential_privacy: params.and_then(|p| p.differential_privacy).unwrap_or(false),
                dp_epsilon: params.and_then(|p| p.dp_epsilon),
                dp_min_category_count: params.and_then(|p| p.dp_min_category_count),
            }
        }
        ColumnAction::CustomCategorical => {
            let consistent = params.and_then(|p| p.consistent).unwrap_or(false);
            ColumnRule::CustomCategorical {
                values: params.and_then(|p| p.values.clone()).unwrap_or_default(),
                consistent,
                key_ref: consistent.then_some(key_ref),
                consistent_with: if consistent { consistent_with } else { None },
            }
        }
        ColumnAction::SequentialInteger => ColumnRule::SequentialInteger {
            start: params.and_then(|p| p.start).unwrap_or(0),
            step: params.and_then(|p| p.step).unwrap_or(1),
            preserve_nulls: params.and_then(|p| p.preserve_nulls).unwrap_or(true),
        },
        ColumnAction::RandomNumber => {
            let consistent = params.and_then(|p| p.consistent).unwrap_or(false);
            let default_min = FiniteF64::new(0.0).unwrap_or_else(|| unreachable!());
            let default_max = FiniteF64::new(100.0).unwrap_or_else(|| unreachable!());
            ColumnRule::RandomNumber {
                min: params.and_then(|p| p.min).unwrap_or(default_min),
                max: params.and_then(|p| p.max).unwrap_or(default_max),
                consistent,
                key_ref: consistent.then_some(key_ref),
                preserve_nulls: params.and_then(|p| p.preserve_nulls).unwrap_or(true),
                consistent_with: if consistent { consistent_with } else { None },
            }
        }
        ColumnAction::RandomBoolean => {
            let consistent = params.and_then(|p| p.consistent).unwrap_or(false);
            let default_pct = FiniteF64::new(50.0).unwrap_or_else(|| unreachable!());
            ColumnRule::RandomBoolean {
                percent_true: params.and_then(|p| p.percent_true).unwrap_or(default_pct),
                consistent,
                key_ref: consistent.then_some(key_ref),
                preserve_nulls: params.and_then(|p| p.preserve_nulls).unwrap_or(true),
                consistent_with: if consistent { consistent_with } else { None },
            }
        }
        ColumnAction::RandomTimestamp => {
            let consistent = params.and_then(|p| p.consistent).unwrap_or(false);
            ColumnRule::RandomTimestamp {
                start_timestamp: params
                    .and_then(|p| p.start_timestamp.clone())
                    .unwrap_or_else(|| "2024-01-01T00:00:00Z".to_owned()),
                end_timestamp: params
                    .and_then(|p| p.end_timestamp.clone())
                    .unwrap_or_else(|| "2026-01-01T00:00:00Z".to_owned()),
                consistent,
                key_ref: consistent.then_some(key_ref),
                preserve_nulls: params.and_then(|p| p.preserve_nulls).unwrap_or(true),
                consistent_with: if consistent { consistent_with } else { None },
            }
        }
        ColumnAction::Template => ColumnRule::Template {
            template: params.and_then(|p| p.template.clone()).unwrap_or_default(),
            preserve_nulls: params.and_then(|p| p.preserve_nulls).unwrap_or(true),
            on_null_reference: params.and_then(|p| p.on_null_reference).unwrap_or_default(),
        },
        ColumnAction::Continuous => {
            let consistent = params.and_then(|p| p.consistent).unwrap_or(false);
            let partition_by = params
                .and_then(|p| p.partition_by.as_ref())
                .map(|cols| {
                    cols.iter()
                        .map(|c| c.trim().to_owned())
                        .filter(|c| !c.is_empty())
                        .collect()
                })
                .unwrap_or_default();
            ColumnRule::Continuous {
                link_group: params
                    .and_then(|p| p.link_group.as_deref())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned),
                partition_by,
                max_partitions: params.and_then(|p| p.max_partitions),
                min: params.and_then(|p| p.min),
                max: params.and_then(|p| p.max),
                differential_privacy: params.and_then(|p| p.differential_privacy).unwrap_or(false),
                epsilon: params.and_then(|p| p.epsilon),
                min_partition_size: params.and_then(|p| p.min_partition_size),
                consistent,
                key_ref: consistent.then_some(key_ref),
                consistent_with: if consistent { consistent_with } else { None },
                preserve_nulls: params.and_then(|p| p.preserve_nulls).unwrap_or(true),
            }
        }
        ColumnAction::FindAndReplace => ColumnRule::FindAndReplace {
            find: params.and_then(|p| p.find.clone()).unwrap_or_default(),
            replace: params.and_then(|p| p.replace.clone()).unwrap_or_default(),
            use_regex: params.and_then(|p| p.use_regex).unwrap_or(false),
        },
        ColumnAction::Algebraic => ColumnRule::Algebraic {
            expression: params
                .and_then(|p| p.expression.clone())
                .unwrap_or_default(),
            preserve_nulls: params.and_then(|p| p.preserve_nulls).unwrap_or(true),
            on_null_reference: params.and_then(|p| p.algebraic_on_null).unwrap_or_default(),
            on_divide_by_zero: params.and_then(|p| p.on_divide_by_zero).unwrap_or_default(),
        },
        ColumnAction::CrossTableSum => {
            let raw_child = params
                .and_then(|p| p.child_table.as_deref())
                .unwrap_or_default()
                .trim();
            let child_table = if let Some((s, t)) = raw_child.split_once('.') {
                unbak_core::TableId::new(s.trim(), t.trim())
            } else {
                unbak_core::TableId::new("dbo", raw_child)
            };
            ColumnRule::CrossTableSum {
                child_table,
                child_column: params
                    .and_then(|p| p.child_column.clone())
                    .unwrap_or_default(),
                child_key_columns: params
                    .and_then(|p| p.child_key_columns.clone())
                    .unwrap_or_default(),
                parent_key_columns: params
                    .and_then(|p| p.parent_key_columns.clone())
                    .unwrap_or_default(),
                foreign_key_name: params.and_then(|p| p.foreign_key_name.clone()),
                on_empty_group: params.and_then(|p| p.on_empty_group).unwrap_or_default(),
                preserve_nulls: params.and_then(|p| p.preserve_nulls).unwrap_or(true),
            }
        }
        ColumnAction::EventTimestamps => {
            let consistent = params.and_then(|p| p.consistent).unwrap_or(false);
            let partition_by = params
                .and_then(|p| p.partition_by.as_ref())
                .map(|cols| {
                    cols.iter()
                        .map(|c| c.trim().to_owned())
                        .filter(|c| !c.is_empty())
                        .collect()
                })
                .unwrap_or_default();
            ColumnRule::EventTimestamps {
                sequence_group: params
                    .and_then(|p| p.sequence_group.as_deref())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned),
                sequence_order: params.and_then(|p| p.sequence_order),
                partition_by,
                max_partitions: params.and_then(|p| p.max_partitions),
                consistent,
                key_ref: consistent.then_some(key_ref),
                consistent_with: if consistent { consistent_with } else { None },
                preserve_nulls: params.and_then(|p| p.preserve_nulls).unwrap_or(true),
            }
        }
        ColumnAction::Geo => {
            let consistent = params.and_then(|p| p.consistent).unwrap_or(false);
            ColumnRule::Geo {
                role: params.and_then(|p| p.role).unwrap_or(GeoRole::Latitude),
                geo_group: params
                    .and_then(|p| p.geo_group.as_deref())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("geo_group")
                    .to_owned(),
                grid_size_km: params.and_then(|p| p.grid_size_km).unwrap_or_else(|| {
                    FiniteF64::new(DEFAULT_GEO_GRID_SIZE_KM).unwrap_or_else(|| unreachable!())
                }),
                min_cell_count: params
                    .and_then(|p| p.min_cell_count)
                    .unwrap_or(DEFAULT_GEO_MIN_CELL_COUNT),
                consistent,
                key_ref: consistent.then_some(key_ref),
                consistent_with: if consistent { consistent_with } else { None },
                preserve_nulls: params.and_then(|p| p.preserve_nulls).unwrap_or(true),
            }
        }
        ColumnAction::JsonMask
        | ColumnAction::XmlMask
        | ColumnAction::HtmlMask
        | ColumnAction::CsvMask
        | ColumnAction::RegexMask
        | ColumnAction::ArrayMap => ColumnRule::Null,
    }
}

fn to_policy_regex_rule(sub: &RegexRuleParam, entity_type: &EntityType) -> RegexMaskRule {
    let group_rules = sub
        .groups
        .iter()
        .map(|g| {
            let key_ref = g
                .key_name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(DEFAULT_PREVIEW_KEY_NAME)
                .to_owned();
            to_policy_scalar_rule(
                g.action,
                g.transform_params.as_deref(),
                &sub.pattern,
                &LogicalType::Utf8,
                entity_type,
                key_ref,
            )
        })
        .collect();
    RegexMaskRule {
        pattern: sub.pattern.clone(),
        group_rules,
    }
}

fn to_policy_path_rule(sub: &PathRuleParam, entity_type: &EntityType) -> PathMaskRule {
    let key_ref = sub
        .key_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_PREVIEW_KEY_NAME)
        .to_owned();
    let rule = to_policy_scalar_rule(
        sub.action,
        sub.transform_params.as_deref(),
        &sub.path,
        &LogicalType::Utf8,
        entity_type,
        key_ref,
    );
    PathMaskRule {
        path: sub.path.clone(),
        rule: Box::new(rule),
    }
}

fn to_policy_csv_index_rule(sub: &CsvIndexRuleParam, entity_type: &EntityType) -> CsvIndexMaskRule {
    let key_ref = sub
        .key_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_PREVIEW_KEY_NAME)
        .to_owned();
    let rule = to_policy_scalar_rule(
        sub.action,
        sub.transform_params.as_deref(),
        &format!("csv_field_{}", sub.index),
        &LogicalType::Utf8,
        entity_type,
        key_ref,
    );
    CsvIndexMaskRule {
        index: sub.index,
        rule: Box::new(rule),
    }
}

fn to_policy_csv_default_rule(sub: &CsvDefaultRuleParam, entity_type: &EntityType) -> ColumnRule {
    let key_ref = sub
        .key_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_PREVIEW_KEY_NAME)
        .to_owned();
    to_policy_scalar_rule(
        sub.action,
        sub.transform_params.as_deref(),
        "csv_default",
        &LogicalType::Utf8,
        entity_type,
        key_ref,
    )
}

fn to_policy_rule_from_parts(
    action: ColumnAction,
    params: Option<&TransformParams>,
    column: &str,
    logical_type: &LogicalType,
    entity_type: &EntityType,
    effective_key_name: Option<&str>,
) -> ColumnRule {
    let key_ref = effective_key_name
        .unwrap_or(DEFAULT_PREVIEW_KEY_NAME)
        .to_owned();
    match action {
        ColumnAction::JsonMask => ColumnRule::JsonMask {
            path_rules: params
                .and_then(|p| p.path_rules.as_ref())
                .map(|rules| {
                    rules
                        .iter()
                        .map(|sub| to_policy_path_rule(sub, entity_type))
                        .collect()
                })
                .unwrap_or_default(),
            on_parse_error: params
                .and_then(|p| p.on_parse_error)
                .unwrap_or(ParseErrorFallback::Null),
        },
        ColumnAction::XmlMask => ColumnRule::XmlMask {
            path_rules: params
                .and_then(|p| p.path_rules.as_ref())
                .map(|rules| {
                    rules
                        .iter()
                        .map(|sub| to_policy_path_rule(sub, entity_type))
                        .collect()
                })
                .unwrap_or_default(),
            on_parse_error: params
                .and_then(|p| p.on_parse_error)
                .unwrap_or(ParseErrorFallback::Null),
        },
        ColumnAction::HtmlMask => ColumnRule::HtmlMask {
            path_rules: params
                .and_then(|p| p.path_rules.as_ref())
                .map(|rules| {
                    rules
                        .iter()
                        .map(|sub| to_policy_path_rule(sub, entity_type))
                        .collect()
                })
                .unwrap_or_default(),
            on_parse_error: params
                .and_then(|p| p.on_parse_error)
                .unwrap_or(ParseErrorFallback::Null),
        },
        ColumnAction::CsvMask => {
            let delimiter = params
                .and_then(|p| p.delimiter.as_deref())
                .and_then(|s| s.chars().next())
                .unwrap_or(',');
            let quote_char = match params.and_then(|p| p.quote_char.as_deref()) {
                None => Some('"'),
                Some("") => None,
                Some(s) => s.chars().next(),
            };
            ColumnRule::CsvMask {
                delimiter,
                quote_char,
                preserve_quotes: params.and_then(|p| p.preserve_quotes).unwrap_or(true),
                index_rules: params
                    .and_then(|p| p.index_rules.as_ref())
                    .map(|rules| {
                        rules
                            .iter()
                            .map(|sub| to_policy_csv_index_rule(sub, entity_type))
                            .collect()
                    })
                    .unwrap_or_default(),
                default_rule: params
                    .and_then(|p| p.default_rule.as_deref())
                    .map(|sub| Box::new(to_policy_csv_default_rule(sub, entity_type))),
                on_parse_error: params
                    .and_then(|p| p.on_parse_error)
                    .unwrap_or(ParseErrorFallback::Null),
            }
        }
        ColumnAction::RegexMask => ColumnRule::RegexMask {
            regex_rules: params
                .and_then(|p| p.regex_rules.as_ref())
                .map(|rules| {
                    rules
                        .iter()
                        .map(|sub| to_policy_regex_rule(sub, entity_type))
                        .collect()
                })
                .unwrap_or_default(),
            replace_all: params.and_then(|p| p.replace_all).unwrap_or(true),
            on_no_match: params
                .and_then(|p| p.on_no_match)
                .unwrap_or(NoMatchFallback::Null),
        },
        ColumnAction::ArrayMap => {
            let elem_logical = match logical_type {
                LogicalType::List(inner) => inner.as_ref(),
                other => other,
            };
            let element_rule =
                params
                    .and_then(|p| p.element_rule.as_deref())
                    .map_or(ColumnRule::Null, |sub| {
                        let sub_key = sub
                            .key_name
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty());
                        to_policy_rule_from_parts(
                            sub.action,
                            sub.transform_params.as_deref(),
                            column,
                            elem_logical,
                            entity_type,
                            sub_key,
                        )
                    });
            ColumnRule::ArrayMap {
                element_rule: Box::new(element_rule),
                preserve_null_elements: params
                    .and_then(|p| p.preserve_null_elements)
                    .unwrap_or(true),
                on_element_error: params
                    .and_then(|p| p.on_element_error)
                    .unwrap_or(ParseErrorFallback::Null),
            }
        }
        scalar => to_policy_scalar_rule(scalar, params, column, logical_type, entity_type, key_ref),
    }
}

fn to_policy_column_rule(
    col_rule: &PolicyColumnRule,
    logical_type: &LogicalType,
    entity_type: &EntityType,
    effective_key_name: Option<&str>,
) -> ColumnRule {
    to_policy_rule_from_parts(
        col_rule.action,
        col_rule.transform_params.as_ref(),
        &col_rule.column,
        logical_type,
        entity_type,
        effective_key_name,
    )
}

#[cfg(test)]
thread_local! {
    static PREVIEW_COMPILE_CALLS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

fn compile_preview_policy(
    spec: &PolicySpec,
    table_meta: &TableMeta,
    classifications: &BTreeMap<String, ClassificationLabel>,
) -> std::result::Result<unbak_policy::CompiledTablePlan, unbak_policy::PolicyError> {
    #[cfg(test)]
    PREVIEW_COMPILE_CALLS.with(|calls| calls.set(calls.get() + 1));
    PolicyCompiler::compile_preview(spec, table_meta, classifications)
}

struct PreparedRowRule {
    is_selected_row: bool,
    exclude_when_rule: Option<RowRule>,
    exclude_when_warning: Option<String>,
    when_warning: Option<String>,
    override_columns: BTreeSet<String>,
    conditional_rules: Vec<(String, RowRule)>,
}

struct PreparedTableCompilerInput {
    policy_id: String,
    environment: EnvironmentTag,
    table_mode: unbak_policy::TableMode,
    table_id: TableId,
    table_meta: TableMeta,
    entity_binding: Option<EntityBinding>,
    classifications: BTreeMap<String, ClassificationLabel>,
    policy_columns: Vec<ColumnPolicy>,
    row_rules: Vec<PreparedRowRule>,
}

impl PreparedTableCompilerInput {
    fn new(
        ctx: &PolicyPreviewContext,
        table_rule: &PolicyTableRule,
        row_rule_index: Option<usize>,
    ) -> Self {
        let table_id = TableId::new(&table_rule.schema_name, &table_rule.table_name);
        let mut seen_meta = BTreeSet::new();
        let mut columns_meta = Vec::with_capacity(
            ctx.catalog_columns
                .len()
                .saturating_add(table_rule.columns.len())
                .saturating_add(1),
        );

        for (cat_name, cat_col) in &ctx.catalog_columns {
            if seen_meta.insert(cat_name.clone()) {
                let (cat_type, _) = parse_logical_type(&cat_col.logical_type);
                let ordinal = u32::try_from(columns_meta.len()).unwrap_or(u32::MAX);
                columns_meta.push(ColumnMeta {
                    name: cat_name.clone(),
                    logical_type: cat_type,
                    native_type: unbak_types::NativeType::new(cat_col.native_type.as_str()),
                    nullable: cat_col.nullable,
                    is_primary_key: cat_col.is_primary_key,
                    ordinal,
                });
            }
        }

        for col_rule in &table_rule.columns {
            if seen_meta.insert(col_rule.column.clone()) {
                let ordinal = u32::try_from(columns_meta.len()).unwrap_or(u32::MAX);
                columns_meta.push(ColumnMeta {
                    name: col_rule.column.clone(),
                    logical_type: LogicalType::Utf8,
                    native_type: unbak_types::NativeType::new("varchar"),
                    nullable: true,
                    is_primary_key: false,
                    ordinal,
                });
            }
        }

        // Include entity_key_column in synthetic TableMeta when configured so PolicyCompiler can resolve it.
        let entity_binding = match (
            table_rule
                .entity_type
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty()),
            table_rule
                .entity_key_column
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty()),
        ) {
            (Some(etype), Some(ekey)) => {
                if seen_meta.insert(ekey.to_owned()) {
                    let (ekey_type, _) = ctx
                        .catalog_columns
                        .get(ekey)
                        .map(|c| parse_logical_type(&c.logical_type))
                        .unwrap_or((LogicalType::Utf8, None));
                    let ordinal = u32::try_from(columns_meta.len()).unwrap_or(u32::MAX);
                    columns_meta.push(ColumnMeta {
                        name: ekey.to_owned(),
                        logical_type: ekey_type,
                        native_type: unbak_types::NativeType::new(
                            ctx.catalog_columns
                                .get(ekey)
                                .map(|c| c.native_type.as_str())
                                .unwrap_or("bigint"),
                        ),
                        nullable: false,
                        is_primary_key: true,
                        ordinal,
                    });
                }
                EntityType::custom(etype)
                    .ok()
                    .map(|primary_entity| EntityBinding {
                        table: table_id.clone(),
                        primary_entity,
                        key_column: ekey.to_owned(),
                        link_entity: None,
                    })
            }
            _ => None,
        };

        let table_meta = TableMeta {
            id: table_id.clone(),
            columns: columns_meta,
            primary_key: Vec::new(),
            foreign_keys: Vec::new(),
            estimated_rows: None,
            estimated_bytes: None,
        };

        let mut classifications = BTreeMap::new();
        let mut policy_columns = Vec::new();
        let mut included_policy_cols = BTreeSet::new();
        let mut col_rule_by_name: BTreeMap<&str, &PolicyColumnRule> = BTreeMap::new();

        for col_rule in &table_rule.columns {
            if !included_policy_cols.insert(col_rule.column.as_str()) {
                continue;
            }
            col_rule_by_name.insert(col_rule.column.as_str(), col_rule);
            let col_type = ctx
                .catalog_columns
                .get(&col_rule.column)
                .map(|c| parse_logical_type(&c.logical_type).0)
                .unwrap_or(LogicalType::Utf8);
            let col_entity = resolve_entity_type(col_rule, table_rule);
            let (col_key, _) = effective_key_name_for_action(col_rule);
            let rule = to_policy_column_rule(col_rule, &col_type, &col_entity, col_key.as_deref());
            let cat_label = ctx.catalog_classifications.get(&col_rule.column).copied();
            let eff_label = if ctx.environment == PolicyEnvironment::LowerEnv {
                cat_label.or(col_rule.classification)
            } else {
                col_rule.classification.or(cat_label)
            };
            if let Some(label) = eff_label {
                classifications.insert(col_rule.column.clone(), label);
            }
            policy_columns.push(ColumnPolicy {
                name: col_rule.column.clone(),
                output_name: if col_rule.action == ColumnAction::Drop {
                    None
                } else {
                    col_rule.output_name.as_deref().and_then(|raw| {
                        let trimmed = raw.trim();
                        if trimmed == col_rule.column {
                            None
                        } else {
                            Some(trimmed.to_owned())
                        }
                    })
                },
                rule,
                entity_override: col_rule
                    .entity_type
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .and_then(|s| EntityType::custom(s).ok()),
                comment: crate::store::normalize_policy_column_comment(col_rule.comment.as_deref()),
                fk_override: false,
            });
        }

        let table_default_entity = table_rule
            .entity_type
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .and_then(|raw| EntityType::custom(raw).ok())
            .unwrap_or(EntityType::Patient);

        let mut row_rules = Vec::new();
        for (idx, rr) in table_rule.rows.iter().enumerate() {
            let is_selected_row = row_rule_index == Some(idx);
            let mut exclude_when_rule = None;
            let mut exclude_when_warning = None;
            if let Some(excl) = rr
                .exclude_when
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                && (is_selected_row || !ctx.catalog_columns.is_empty())
            {
                match RowPredicate::parse(excl) {
                    Ok(pred) => exclude_when_rule = Some(RowRule::ExcludeWhen(pred)),
                    Err(err) => {
                        exclude_when_warning = Some(format!(
                            "Row rule #{} invalid `exclude_when` predicate: {err}",
                            idx + 1
                        ));
                    }
                }
            }

            let override_columns: BTreeSet<String> = rr.column_overrides.keys().cloned().collect();
            let mut when_warning = None;
            let mut conditional_rules = Vec::new();
            let trimmed_when = rr.when.as_deref().map(str::trim).filter(|s| !s.is_empty());
            let has_when = trimmed_when.is_some();
            if (is_selected_row || !override_columns.is_empty())
                && (has_when || !rr.column_overrides.is_empty())
            {
                if let Some(when_str) = trimmed_when {
                    match RowPredicate::parse(when_str) {
                        Ok(pred) => {
                            conditional_rules.reserve(rr.column_overrides.len());
                            for (ov_col, ov_spec) in &rr.column_overrides {
                                let ov_type = ctx
                                    .catalog_columns
                                    .get(ov_col)
                                    .map(|c| parse_logical_type(&c.logical_type).0)
                                    .unwrap_or(LogicalType::Utf8);
                                let ov_entity = col_rule_by_name
                                    .get(ov_col.as_str())
                                    .map(|c| resolve_entity_type(c, table_rule))
                                    .unwrap_or_else(|| table_default_entity.clone());
                                let (ov_key, _) = effective_key_name_for_parts(
                                    ov_spec.action(),
                                    ov_spec.key_name(),
                                    ov_spec.transform_params(),
                                );
                                let ov_rule = to_policy_rule_from_parts(
                                    ov_spec.action(),
                                    ov_spec.transform_params(),
                                    ov_col,
                                    &ov_type,
                                    &ov_entity,
                                    ov_key.as_deref(),
                                );
                                conditional_rules.push((
                                    ov_col.clone(),
                                    RowRule::ConditionalColumn {
                                        when: pred.clone(),
                                        column: ov_col.clone(),
                                        rule: ov_rule,
                                    },
                                ));
                            }
                        }
                        Err(err) => {
                            when_warning = Some(format!(
                                "Row rule #{} invalid `when` predicate: {err}",
                                idx + 1
                            ));
                        }
                    }
                } else {
                    when_warning = Some(format!(
                        "Row rule #{} conditional override is missing a `when` predicate",
                        idx + 1
                    ));
                }
            }

            row_rules.push(PreparedRowRule {
                is_selected_row,
                exclude_when_rule,
                exclude_when_warning,
                when_warning,
                override_columns,
                conditional_rules,
            });
        }

        let environment = match ctx.environment {
            PolicyEnvironment::LowerEnv => EnvironmentTag::LowerEnv,
            PolicyEnvironment::ProdAnalytics => EnvironmentTag::ProdAnalytics,
        };
        let table_mode = match table_rule.mode {
            crate::models::TableMode::DeIdentify => unbak_policy::TableMode::DeIdentify,
            crate::models::TableMode::FullRefreshAppend => {
                unbak_policy::TableMode::FullRefreshAppend
            }
            crate::models::TableMode::Truncate => unbak_policy::TableMode::Truncate,
            crate::models::TableMode::PreserveDestination => {
                unbak_policy::TableMode::PreserveDestination
            }
            crate::models::TableMode::Incremental => unbak_policy::TableMode::Incremental,
        };

        Self {
            policy_id: ctx.policy_id.to_string(),
            environment,
            table_mode,
            table_id,
            table_meta,
            entity_binding,
            classifications,
            policy_columns,
            row_rules,
        }
    }

    fn build_policy_spec(
        &self,
        columns: Vec<ColumnPolicy>,
        compiled_row_rules: Vec<RowRule>,
    ) -> PolicySpec {
        PolicySpec {
            subsetting: None,
            id: self.policy_id.clone(),
            version: 0,
            state: PolicyState::Draft,
            environment: self.environment,
            tables: vec![TablePolicy {
                mode: self.table_mode,
                table: self.table_id.clone(),
                entity_binding: self.entity_binding.clone(),
                extra_entity_keys: BTreeMap::new(),
                columns,
                row_rules: compiled_row_rules,
                incremental: None,
                where_filter: None,
            }],
            virtual_foreign_keys: Vec::new(),
        }
    }

    fn try_compile_full_table(&self, target_columns: &[&PolicyColumnRule]) -> bool {
        let target_col_names: BTreeSet<&str> =
            target_columns.iter().map(|c| c.column.as_str()).collect();
        let mut compiled_row_rules = Vec::new();
        for rr in &self.row_rules {
            if let Some(ref excl) = rr.exclude_when_rule {
                compiled_row_rules.push(excl.clone());
            }
            for (ov_col, cond_rule) in &rr.conditional_rules {
                if rr.is_selected_row || target_col_names.contains(ov_col.as_str()) {
                    compiled_row_rules.push(cond_rule.clone());
                }
            }
        }
        let spec = self.build_policy_spec(self.policy_columns.clone(), compiled_row_rules);
        compile_preview_policy(&spec, &self.table_meta, &self.classifications).is_ok()
    }

    fn append_row_rule_warnings(&self, col_name: &str, warnings: &mut Vec<String>) {
        for rr in &self.row_rules {
            if let Some(ref w) = rr.exclude_when_warning {
                warnings.push(w.clone());
            }
            if (rr.is_selected_row || rr.override_columns.contains(col_name))
                && let Some(ref w) = rr.when_warning
            {
                warnings.push(w.clone());
            }
        }
    }

    fn collect_warnings_for_column(&self, col_name: &str, warnings: &mut Vec<String>) {
        self.append_row_rule_warnings(col_name, warnings);

        let mut ordered_columns = Vec::with_capacity(self.policy_columns.len());
        if let Some(pos) = self.policy_columns.iter().position(|c| c.name == col_name) {
            ordered_columns.push(self.policy_columns[pos].clone());
            for (idx, col) in self.policy_columns.iter().enumerate() {
                if idx != pos {
                    ordered_columns.push(col.clone());
                }
            }
        } else {
            ordered_columns.clone_from(&self.policy_columns);
        }

        let mut compiled_row_rules = Vec::new();
        for rr in &self.row_rules {
            if let Some(ref excl) = rr.exclude_when_rule {
                compiled_row_rules.push(excl.clone());
            }
            for (ov_col, cond_rule) in &rr.conditional_rules {
                if rr.is_selected_row || ov_col == col_name {
                    compiled_row_rules.push(cond_rule.clone());
                }
            }
        }

        let spec = self.build_policy_spec(ordered_columns, compiled_row_rules);
        if let Err(err) = compile_preview_policy(&spec, &self.table_meta, &self.classifications) {
            warnings.push(err.to_string());
        }
    }
}

#[expect(clippy::too_many_arguments)]
fn apply_preview_transform(
    policy_id: Uuid,
    table_ref: &str,
    column: &str,
    logical_type: &LogicalType,
    entity_type: &EntityType,
    rule: &ColumnRule,
    effective_key_name: Option<&str>,
    inputs: &[String],
    warnings: &mut Vec<String>,
    dp_summary_out: Option<&mut Option<CategoricalDpPreviewSummary>>,
) -> Result<Vec<PreviewSamplePair>> {
    let entity_keys = preview_entity_keys(inputs);
    apply_preview_transform_with_entity_keys(
        policy_id,
        table_ref,
        column,
        logical_type,
        entity_type,
        rule,
        effective_key_name,
        inputs,
        &entity_keys,
        warnings,
        dp_summary_out,
    )
}

#[expect(clippy::too_many_arguments)]
fn apply_preview_transform_with_entity_keys(
    policy_id: Uuid,
    table_ref: &str,
    column: &str,
    logical_type: &LogicalType,
    entity_type: &EntityType,
    rule: &ColumnRule,
    effective_key_name: Option<&str>,
    inputs: &[String],
    entity_keys: &[Option<Sensitive<String>>],
    warnings: &mut Vec<String>,
    dp_summary_out: Option<&mut Option<CategoricalDpPreviewSummary>>,
) -> Result<Vec<PreviewSamplePair>> {
    if inputs.is_empty() {
        return Ok(Vec::new());
    }

    match rule {
        ColumnRule::Keep => Ok(inputs
            .iter()
            .map(|input| PreviewSamplePair {
                input: input.clone(),
                output: Some(input.clone()),
            })
            .collect()),
        ColumnRule::Drop => Ok(pair_inputs_with_null_outputs(inputs)),
        ColumnRule::Null => {
            let arr: ArrayRef = Arc::new(StringArray::from(inputs.to_vec()));
            let out = null_array(arr.as_ref());
            Ok(pair_inputs_and_outputs(inputs, out.as_ref()))
        }
        ColumnRule::Redact {
            mask_char,
            keep_last,
        } => {
            let arr: ArrayRef = Arc::new(StringArray::from(inputs.to_vec()));
            let out = redact_array(column, arr.as_ref(), *mask_char, *keep_last).map_err(|e| {
                ServerError::Internal(format!("preview redact failed for `{column}`: {e}"))
            })?;
            Ok(pair_inputs_and_outputs(inputs, out.as_ref()))
        }
        ColumnRule::Tokenize {
            format_preserving, ..
        } => {
            let key_name = effective_key_name.unwrap_or(DEFAULT_PREVIEW_KEY_NAME);
            let key = derive_ephemeral_preview_key(policy_id, table_ref, column, key_name)?;
            let (arr, eff_type) = build_typed_array_for_tokenize(inputs, logical_type);
            let out = tokenize_array(
                column,
                arr.as_ref(),
                &eff_type,
                entity_type,
                &key,
                *format_preserving,
            )
            .map_err(|e| {
                ServerError::Internal(format!("preview tokenize failed for `{column}`: {e}"))
            })?;
            Ok(pair_inputs_and_outputs(inputs, out.as_ref()))
        }
        ColumnRule::IntegerKey { min, max, .. } => {
            let key_name = effective_key_name.unwrap_or(DEFAULT_PREVIEW_KEY_NAME);
            let key = derive_ephemeral_preview_key(policy_id, table_ref, column, key_name)?;
            let (arr, eff_type) = build_typed_array_for_tokenize(inputs, logical_type);
            let out = unbak_deid::integer_key_array(
                column,
                arr.as_ref(),
                &eff_type,
                entity_type,
                &key,
                *min,
                *max,
            )
            .map_err(|e| match e {
                unbak_deid::DeidError::ValueOutOfRange { .. }
                | unbak_deid::DeidError::UnsupportedType { .. }
                | unbak_deid::DeidError::Policy(_) => ServerError::Validation(format!(
                    "preview integer_key failed for `{column}`: {e}"
                )),
                other => ServerError::Internal(format!(
                    "preview integer_key failed for `{column}`: {other}"
                )),
            })?;
            Ok(pair_inputs_and_outputs(inputs, out.as_ref()))
        }
        ColumnRule::Fake {
            kind,
            link_group,
            email_domain,
            ..
        } => {
            let key_name = effective_key_name.unwrap_or(DEFAULT_PREVIEW_KEY_NAME);
            let key_scope = link_group.as_deref().map(|g| format!("link_group:{g}"));
            let key = derive_ephemeral_preview_key(
                policy_id,
                table_ref,
                key_scope.as_deref().unwrap_or(column),
                key_name,
            )?;
            let arr: ArrayRef = Arc::new(StringArray::from(inputs.to_vec()));
            let out = fake_array_with_options(
                column,
                arr.as_ref(),
                *kind,
                entity_type,
                entity_keys,
                link_group.as_deref(),
                email_domain.as_deref(),
                &key,
            )
            .map_err(|e| {
                ServerError::Internal(format!("preview fake failed for `{column}`: {e}"))
            })?;
            Ok(pair_inputs_and_outputs(inputs, out.as_ref()))
        }
        ColumnRule::DateShift {
            max_days,
            generalize_over_89,
            ..
        } => {
            let key_name = effective_key_name.unwrap_or(DEFAULT_PREVIEW_KEY_NAME);
            let key = derive_ephemeral_preview_key(policy_id, table_ref, column, key_name)?;
            match build_temporal_array(inputs, logical_type) {
                Some(arr) => {
                    let out = date_shift_array(
                        column,
                        arr.as_ref(),
                        entity_type,
                        entity_keys,
                        &key,
                        *max_days,
                        *generalize_over_89,
                        DEFAULT_REFERENCE_DATE_DAYS,
                        None,
                    )
                    .map_err(|e| {
                        ServerError::Internal(format!(
                            "preview date_shift failed for `{column}`: {e}"
                        ))
                    })?;
                    Ok(pair_inputs_and_outputs(inputs, out.as_ref()))
                }
                None => {
                    warnings.push(format!(
                        "date_shift expects date or timestamp values; `{column}` inputs could not be parsed as dates"
                    ));
                    Ok(pair_inputs_with_null_outputs(inputs))
                }
            }
        }
        ColumnRule::Generalize { mode } => {
            let arr = build_array_for_generalize(inputs, logical_type, *mode);
            match arr {
                Some(typed_arr) => {
                    let out = generalize_array(column, typed_arr.as_ref(), *mode).map_err(|e| {
                        ServerError::Internal(format!(
                            "preview generalize failed for `{column}`: {e}"
                        ))
                    })?;
                    Ok(pair_inputs_and_outputs(inputs, out.as_ref()))
                }
                None => {
                    warnings.push(format!(
                        "generalize ({mode:?}) could not parse `{column}` sample values into the required type"
                    ));
                    Ok(pair_inputs_with_null_outputs(inputs))
                }
            }
        }
        ColumnRule::Cast(target_type) => {
            let arr = build_typed_array_best_effort(inputs, logical_type);
            match cast_array(arr.as_ref(), target_type) {
                Ok(out) => Ok(pair_inputs_and_outputs(inputs, out.as_ref())),
                Err(err) => {
                    warnings.push(format!("cast to `{target_type}` failed: {err}"));
                    Ok(pair_inputs_with_null_outputs(inputs))
                }
            }
        }
        ColumnRule::JsonMask {
            path_rules,
            on_parse_error,
        }
        | ColumnRule::XmlMask {
            path_rules,
            on_parse_error,
        }
        | ColumnRule::HtmlMask {
            path_rules,
            on_parse_error,
        } => {
            let format = match rule {
                ColumnRule::JsonMask { .. } => SemiStructuredFormat::Json,
                ColumnRule::HtmlMask { .. } => SemiStructuredFormat::Html,
                _ => SemiStructuredFormat::Xml,
            };
            let keys = derive_sub_rule_preview_keys(
                policy_id,
                table_ref,
                column,
                path_rules.iter().map(|sub| sub.rule.as_ref()),
            )?;
            let arr: ArrayRef = Arc::new(StringArray::from(inputs.to_vec()));
            match mask_semi_structured_array(
                column,
                arr.as_ref(),
                format,
                path_rules,
                *on_parse_error,
                entity_type,
                Some(entity_keys),
                &keys,
                DEFAULT_REFERENCE_DATE_DAYS,
                None,
            ) {
                Ok(out) => Ok(pair_inputs_and_outputs(inputs, out.as_ref())),
                Err(DeidError::ParseError {
                    format: fmt_name,
                    row_index,
                    ..
                }) => {
                    warnings.push(format!(
                        "{fmt_name} parse error at sample row {row_index} triggered `on_parse_error: fail_run`"
                    ));
                    Ok(pair_inputs_with_null_outputs(inputs))
                }
                Err(err) => {
                    warnings.push(format!("preview {}_mask failed: {err}", format.as_str()));
                    Ok(pair_inputs_with_null_outputs(inputs))
                }
            }
        }
        ColumnRule::CsvMask {
            delimiter,
            quote_char,
            preserve_quotes,
            index_rules,
            default_rule,
            on_parse_error,
        } => {
            let keys = derive_sub_rule_preview_keys(
                policy_id,
                table_ref,
                column,
                index_rules
                    .iter()
                    .map(|sub| sub.rule.as_ref())
                    .chain(default_rule.as_deref()),
            )?;
            let arr: ArrayRef = Arc::new(StringArray::from(inputs.to_vec()));
            match mask_csv_array(
                column,
                arr.as_ref(),
                *delimiter,
                *quote_char,
                *preserve_quotes,
                index_rules,
                default_rule.as_deref(),
                *on_parse_error,
                entity_type,
                Some(entity_keys),
                &keys,
                DEFAULT_REFERENCE_DATE_DAYS,
                None,
            ) {
                Ok(out) => Ok(pair_inputs_and_outputs(inputs, out.as_ref())),
                Err(DeidError::ParseError {
                    format: fmt_name,
                    row_index,
                    ..
                }) => {
                    warnings.push(format!(
                        "{fmt_name} parse error at sample row {row_index} triggered `on_parse_error: fail_run`"
                    ));
                    Ok(pair_inputs_with_null_outputs(inputs))
                }
                Err(err) => {
                    warnings.push(format!("preview csv_mask failed: {err}"));
                    Ok(pair_inputs_with_null_outputs(inputs))
                }
            }
        }
        ColumnRule::CharacterScramble {
            preserve_case,
            consistent: _,
            key_ref,
            ..
        } => {
            let key =
                derive_optional_preview_key(policy_id, table_ref, column, key_ref.as_deref())?;
            let arr: ArrayRef = Arc::new(StringArray::from(inputs.to_vec()));
            match character_scramble_array(
                column,
                arr.as_ref(),
                *preserve_case,
                entity_type,
                key.as_ref(),
                None,
            ) {
                Ok(out) => Ok(pair_inputs_and_outputs(inputs, out.as_ref())),
                Err(err) => {
                    warnings.push(format!("preview character_scramble failed: {err}"));
                    Ok(pair_inputs_with_null_outputs(inputs))
                }
            }
        }
        ColumnRule::CharacterSubstitution {
            key_ref,
            preserve_case,
        } => {
            let key_name = if key_ref.trim().is_empty() {
                effective_key_name.unwrap_or(DEFAULT_PREVIEW_KEY_NAME)
            } else {
                key_ref.as_str()
            };
            let key = derive_ephemeral_preview_key(policy_id, table_ref, column, key_name)?;
            let arr: ArrayRef = Arc::new(StringArray::from(inputs.to_vec()));
            match character_substitution_array(
                column,
                arr.as_ref(),
                *preserve_case,
                entity_type,
                &key,
            ) {
                Ok(out) => Ok(pair_inputs_and_outputs(inputs, out.as_ref())),
                Err(err) => {
                    warnings.push(format!("preview character_substitution failed: {err}"));
                    Ok(pair_inputs_with_null_outputs(inputs))
                }
            }
        }
        ColumnRule::RegexMask {
            regex_rules,
            replace_all,
            on_no_match,
        } => {
            let keys = derive_sub_rule_preview_keys(
                policy_id,
                table_ref,
                column,
                regex_rules
                    .iter()
                    .flat_map(|regex_rule| regex_rule.group_rules.iter()),
            )?;
            let arr: ArrayRef = Arc::new(StringArray::from(inputs.to_vec()));
            let entity_keys = preview_entity_keys(inputs);
            match regex_mask_array(
                column,
                arr.as_ref(),
                regex_rules,
                *replace_all,
                *on_no_match,
                entity_type,
                Some(&entity_keys),
                &keys,
                DEFAULT_REFERENCE_DATE_DAYS,
                None,
            ) {
                Ok(out) => Ok(pair_inputs_and_outputs(inputs, out.as_ref())),
                Err(DeidError::RegexNoMatch { row_index, .. }) => {
                    warnings.push(format!(
                        "regex_mask did not match at sample row {row_index} and triggered `on_no_match: fail_run`"
                    ));
                    Ok(pair_inputs_with_null_outputs(inputs))
                }
                Err(err) => {
                    warnings.push(format!("preview regex_mask failed: {err}"));
                    Ok(pair_inputs_with_null_outputs(inputs))
                }
            }
        }
        ColumnRule::FindAndReplace {
            find,
            replace,
            use_regex,
        } => {
            let arr: ArrayRef = Arc::new(StringArray::from(inputs.to_vec()));
            match unbak_deid::find_and_replace_array(
                column,
                arr.as_ref(),
                find,
                replace,
                *use_regex,
            ) {
                Ok(out) => Ok(pair_inputs_and_outputs(inputs, out.as_ref())),
                Err(err) => {
                    warnings.push(format!("preview find_and_replace failed: {err}"));
                    Ok(pair_inputs_with_null_outputs(inputs))
                }
            }
        }
        ColumnRule::Noise {
            mode,
            scale,
            min,
            max,
            consistent: _,
            key_ref,
            preserve_nulls,
            ..
        } => {
            let key =
                derive_optional_preview_key(policy_id, table_ref, column, key_ref.as_deref())?;
            let arr = build_typed_array_best_effort(inputs, logical_type);
            match noise_array(
                column,
                arr.as_ref(),
                *mode,
                *scale,
                *min,
                *max,
                *preserve_nulls,
                entity_type,
                key.as_ref(),
                None,
            ) {
                Ok(out) => Ok(pair_inputs_and_outputs(inputs, out.as_ref())),
                Err(err) => {
                    warnings.push(format!("preview noise failed: {err}"));
                    Ok(pair_inputs_with_null_outputs(inputs))
                }
            }
        }
        ColumnRule::Constant {
            value,
            preserve_nulls,
        } => {
            let arr = build_typed_array_best_effort(inputs, logical_type);
            match constant_array(column, arr.as_ref(), logical_type, value, *preserve_nulls) {
                Ok(out) => Ok(pair_inputs_and_outputs(inputs, out.as_ref())),
                Err(err) => {
                    warnings.push(format!("preview constant failed: {err}"));
                    Ok(pair_inputs_with_null_outputs(inputs))
                }
            }
        }
        ColumnRule::Categorical {
            consistent: _,
            key_ref,
            max_categories,
            differential_privacy,
            dp_epsilon,
            dp_min_category_count,
            ..
        } => {
            let key =
                derive_optional_preview_key(policy_id, table_ref, column, key_ref.as_deref())?;
            let arr: ArrayRef = Arc::new(StringArray::from(inputs.to_vec()));
            let mut profiler = CategoricalProfiler::new(
                max_categories.unwrap_or(DEFAULT_MAX_CATEGORICAL_DISTINCT),
            );
            if let Err(err) = profiler.observe_array(column, arr.as_ref()) {
                warnings.push(format!("preview categorical profiling failed: {err}"));
                return Ok(pair_inputs_with_null_outputs(inputs));
            }
            let profile = if *differential_privacy {
                let min_count =
                    dp_min_category_count.unwrap_or(DEFAULT_CATEGORICAL_DP_MIN_CATEGORY_COUNT);
                let dp_cfg = CategoricalDpConfig {
                    epsilon: dp_epsilon.map_or(DEFAULT_CATEGORICAL_DP_EPSILON, FiniteF64::get),
                    min_category_count: min_count,
                };
                match profiler.finish_with_dp(column, dp_cfg, Some(entity_type), key.as_ref()) {
                    Ok(p) => {
                        if let Some(dp_stats) = p.dp_stats() {
                            if let Some(slot) = dp_summary_out {
                                *slot = Some(build_categorical_dp_summary(
                                    column, dp_stats, min_count, warnings,
                                ));
                            } else {
                                push_categorical_dp_warnings(column, dp_stats, warnings);
                            }
                        }
                        p
                    }
                    Err(err) => {
                        warnings.push(format!("preview categorical DP profiling failed: {err}"));
                        return Ok(pair_inputs_with_null_outputs(inputs));
                    }
                }
            } else {
                profiler.finish()
            };
            match categorical_array(
                column,
                arr.as_ref(),
                &profile,
                entity_type,
                Some(entity_keys),
                key.as_ref(),
            ) {
                Ok(out) => Ok(pair_inputs_and_outputs(inputs, out.as_ref())),
                Err(err) => {
                    warnings.push(format!("preview categorical failed: {err}"));
                    Ok(pair_inputs_with_null_outputs(inputs))
                }
            }
        }
        ColumnRule::Continuous {
            link_group,
            max_partitions,
            min,
            max,
            differential_privacy,
            epsilon,
            min_partition_size,
            key_ref,
            preserve_nulls,
            ..
        } => {
            let key =
                derive_optional_preview_key(policy_id, table_ref, column, key_ref.as_deref())?;
            let arr = build_typed_array_best_effort(inputs, logical_type);
            let bounds = vec![(min.map(FiniteF64::get), max.map(FiniteF64::get))];
            let mut profiler = ContinuousProfiler::new(ContinuousProfilerConfig {
                columns: vec![column.to_owned()],
                bounds: bounds.clone(),
                max_partitions: max_partitions.unwrap_or(DEFAULT_MAX_CATEGORICAL_PARTITIONS),
                differential_privacy: *differential_privacy,
                epsilon: epsilon.map_or(DEFAULT_CONTINUOUS_EPSILON, FiniteF64::get),
                min_partition_size: min_partition_size
                    .unwrap_or(DEFAULT_CONTINUOUS_MIN_PARTITION_SIZE),
            });
            let arr_refs: [&dyn Array; 1] = [arr.as_ref()];
            if let Err(err) = profiler.observe_arrays_with_partitions(&arr_refs, &[]) {
                warnings.push(format!("preview continuous profiling failed: {err}"));
                return Ok(pair_inputs_with_null_outputs(inputs));
            }
            let profile = match profiler.finish() {
                Ok(p) => p,
                Err(err) => {
                    warnings.push(format!("preview continuous profile failed: {err}"));
                    return Ok(pair_inputs_with_null_outputs(inputs));
                }
            };
            let label = link_group.as_deref().unwrap_or(column);
            match continuous_arrays_partitioned(
                label,
                &arr_refs,
                &profile,
                &[],
                &bounds,
                &[*preserve_nulls],
                entity_type,
                Some(entity_keys),
                key.as_ref(),
            ) {
                Ok(outs) => Ok(pair_inputs_and_outputs(inputs, outs[0].as_ref())),
                Err(err) => {
                    warnings.push(format!("preview continuous failed: {err}"));
                    Ok(pair_inputs_with_null_outputs(inputs))
                }
            }
        }
        ColumnRule::CustomCategorical {
            values,
            consistent: _,
            key_ref,
            ..
        } => {
            let key =
                derive_optional_preview_key(policy_id, table_ref, column, key_ref.as_deref())?;
            let arr: ArrayRef = Arc::new(StringArray::from(inputs.to_vec()));
            match custom_categorical_array(
                column,
                arr.as_ref(),
                values,
                entity_type,
                Some(entity_keys),
                key.as_ref(),
            ) {
                Ok(out) => Ok(pair_inputs_and_outputs(inputs, out.as_ref())),
                Err(err) => {
                    warnings.push(format!("preview custom_categorical failed: {err}"));
                    Ok(pair_inputs_with_null_outputs(inputs))
                }
            }
        }
        ColumnRule::SequentialInteger {
            start,
            step,
            preserve_nulls,
        } => {
            let arr = build_typed_array_best_effort(inputs, logical_type);
            match sequential_integer_array(column, arr.as_ref(), *start, *step, *preserve_nulls) {
                Ok(out) => Ok(pair_inputs_and_outputs(inputs, out.as_ref())),
                Err(err) => {
                    warnings.push(format!("preview sequential_integer failed: {err}"));
                    Ok(pair_inputs_with_null_outputs(inputs))
                }
            }
        }
        ColumnRule::RandomNumber {
            min,
            max,
            consistent: _,
            key_ref,
            preserve_nulls,
            ..
        } => {
            let key =
                derive_optional_preview_key(policy_id, table_ref, column, key_ref.as_deref())?;
            let arr = build_typed_array_best_effort(inputs, logical_type);
            match random_number_array(
                column,
                arr.as_ref(),
                *min,
                *max,
                *preserve_nulls,
                entity_type,
                key.as_ref(),
                None,
            ) {
                Ok(out) => Ok(pair_inputs_and_outputs(inputs, out.as_ref())),
                Err(err) => {
                    warnings.push(format!("preview random_number failed: {err}"));
                    Ok(pair_inputs_with_null_outputs(inputs))
                }
            }
        }
        ColumnRule::RandomBoolean {
            percent_true,
            consistent: _,
            key_ref,
            preserve_nulls,
            ..
        } => {
            let key =
                derive_optional_preview_key(policy_id, table_ref, column, key_ref.as_deref())?;
            let arr = build_typed_array_best_effort(inputs, logical_type);
            match random_boolean_array(
                column,
                arr.as_ref(),
                *percent_true,
                *preserve_nulls,
                entity_type,
                key.as_ref(),
                None,
            ) {
                Ok(out) => Ok(pair_inputs_and_outputs(inputs, out.as_ref())),
                Err(err) => {
                    warnings.push(format!("preview random_boolean failed: {err}"));
                    Ok(pair_inputs_with_null_outputs(inputs))
                }
            }
        }
        ColumnRule::RandomTimestamp {
            start_timestamp,
            end_timestamp,
            consistent: _,
            key_ref,
            preserve_nulls,
            ..
        } => {
            let key =
                derive_optional_preview_key(policy_id, table_ref, column, key_ref.as_deref())?;
            let arr = build_typed_array_best_effort(inputs, logical_type);
            match random_timestamp_array(
                column,
                arr.as_ref(),
                start_timestamp,
                end_timestamp,
                *preserve_nulls,
                entity_type,
                key.as_ref(),
                None,
            ) {
                Ok(out) => Ok(pair_inputs_and_outputs(inputs, out.as_ref())),
                Err(err) => {
                    warnings.push(format!("preview random_timestamp failed: {err}"));
                    Ok(pair_inputs_with_null_outputs(inputs))
                }
            }
        }
        ColumnRule::Template { .. } => {
            warnings.push("template preview requires row-aligned table evaluation".to_owned());
            Ok(inputs
                .iter()
                .map(|input| PreviewSamplePair {
                    input: input.clone(),
                    output: None,
                })
                .collect())
        }
        ColumnRule::Algebraic { .. } => {
            warnings.push("algebraic preview requires row-aligned table evaluation".to_owned());
            Ok(inputs
                .iter()
                .map(|input| PreviewSamplePair {
                    input: input.clone(),
                    output: None,
                })
                .collect())
        }
        ColumnRule::CrossTableSum { .. } => {
            warnings.push(
                "cross_table_sum aggregates child table rows at pipeline execution time; preview output omitted"
                    .to_owned(),
            );
            Ok(inputs
                .iter()
                .map(|input| PreviewSamplePair {
                    input: input.clone(),
                    output: None,
                })
                .collect())
        }
        ColumnRule::Geo { .. } => {
            warnings.push(
                "preview `geo` requires paired latitude and longitude columns in the same table"
                    .to_owned(),
            );
            Ok(pair_inputs_with_null_outputs(inputs))
        }
        ColumnRule::EventTimestamps {
            key_ref,
            preserve_nulls,
            ..
        } => {
            let key =
                derive_optional_preview_key(policy_id, table_ref, column, key_ref.as_deref())?;
            match build_temporal_array(inputs, logical_type) {
                Some(arr) => match event_timestamps_sequence_arrays(
                    &[column],
                    &[arr.as_ref()],
                    &[],
                    None,
                    &[*preserve_nulls],
                    entity_type,
                    Some(entity_keys),
                    &[key.as_ref()],
                ) {
                    Ok((mut outs, _)) => {
                        let out = outs.pop().unwrap_or_else(|| Arc::clone(&arr));
                        Ok(pair_inputs_and_outputs(inputs, out.as_ref()))
                    }
                    Err(err) => {
                        warnings.push(format!("preview event_timestamps failed: {err}"));
                        Ok(pair_inputs_with_null_outputs(inputs))
                    }
                },
                None => {
                    warnings.push(format!(
                        "event_timestamps expects date or timestamp values; `{column}` inputs could not be parsed as dates"
                    ));
                    Ok(pair_inputs_with_null_outputs(inputs))
                }
            }
        }
        ColumnRule::ArrayMap {
            element_rule,
            preserve_null_elements,
            on_element_error,
        } => {
            let inner_type = match logical_type {
                LogicalType::List(inner) => inner.as_ref(),
                other => other,
            };
            let mut flat_inputs: Vec<String> = Vec::new();
            let mut flat_entity_keys: Vec<Option<Sensitive<String>>> = Vec::new();
            let mut row_slots: Vec<Option<Vec<Option<usize>>>> = Vec::with_capacity(inputs.len());

            for (row_idx, input) in inputs.iter().enumerate() {
                match serde_json::from_str::<serde_json::Value>(input) {
                    Ok(serde_json::Value::Array(elems)) => {
                        let mut slots = Vec::with_capacity(elems.len());
                        let row_entity_key = entity_keys.get(row_idx).and_then(|opt| opt.as_ref());
                        let clone_key =
                            || row_entity_key.map(|s| Sensitive::new(s.expose_secret().clone()));
                        for elem in elems {
                            match elem {
                                serde_json::Value::Null => {
                                    if !*preserve_null_elements
                                        && matches!(
                                            element_rule.as_ref(),
                                            ColumnRule::Constant { .. }
                                        )
                                    {
                                        let idx = flat_inputs.len();
                                        flat_inputs.push(String::new());
                                        flat_entity_keys.push(clone_key());
                                        slots.push(Some(idx));
                                    } else {
                                        slots.push(None);
                                    }
                                }
                                serde_json::Value::String(s) => {
                                    let idx = flat_inputs.len();
                                    flat_inputs.push(s);
                                    flat_entity_keys.push(clone_key());
                                    slots.push(Some(idx));
                                }
                                other => {
                                    let idx = flat_inputs.len();
                                    flat_inputs.push(other.to_string());
                                    flat_entity_keys.push(clone_key());
                                    slots.push(Some(idx));
                                }
                            }
                        }
                        row_slots.push(Some(slots));
                    }
                    _ => {
                        warnings.push(format!(
                            "array_map expects JSON array preview inputs for `{column}`"
                        ));
                        row_slots.push(None);
                    }
                }
            }

            let flat_outputs = if flat_inputs.is_empty() {
                Vec::new()
            } else {
                let mut batch_warnings = Vec::new();
                let batch_res = apply_preview_transform_with_entity_keys(
                    policy_id,
                    table_ref,
                    column,
                    inner_type,
                    entity_type,
                    element_rule.as_ref(),
                    effective_key_name,
                    &flat_inputs,
                    &flat_entity_keys,
                    &mut batch_warnings,
                    None,
                );
                match batch_res {
                    Ok(outputs) if batch_warnings.is_empty() => outputs,
                    _ => {
                        // Re-evaluate element-by-element so `on_element_error` applies only to
                        // failing elements and never leaks raw values for other elements.
                        let mut per_elem_outputs = Vec::with_capacity(flat_inputs.len());
                        for idx in 0..flat_inputs.len() {
                            let single_in = std::slice::from_ref(&flat_inputs[idx]);
                            let single_key = std::slice::from_ref(&flat_entity_keys[idx]);
                            let mut elem_warnings = Vec::new();
                            let elem_res = apply_preview_transform_with_entity_keys(
                                policy_id,
                                table_ref,
                                column,
                                inner_type,
                                entity_type,
                                element_rule.as_ref(),
                                effective_key_name,
                                single_in,
                                single_key,
                                &mut elem_warnings,
                                None,
                            );
                            match elem_res {
                                Ok(mut pairs) if elem_warnings.is_empty() => {
                                    if let Some(pair) = pairs.pop() {
                                        per_elem_outputs.push(pair);
                                    } else {
                                        per_elem_outputs.push(PreviewSamplePair {
                                            input: flat_inputs[idx].clone(),
                                            output: None,
                                        });
                                    }
                                }
                                Ok(_) | Err(_) => match on_element_error {
                                    unbak_policy::ParseErrorFallback::FailRun => {
                                        warnings.extend(elem_warnings);
                                        warnings.push(format!(
                                            "array_map element error at element {idx} triggered `on_element_error: fail_run`"
                                        ));
                                        return Ok(pair_inputs_with_null_outputs(inputs));
                                    }
                                    unbak_policy::ParseErrorFallback::Null => {
                                        per_elem_outputs.push(PreviewSamplePair {
                                            input: flat_inputs[idx].clone(),
                                            output: None,
                                        });
                                    }
                                    unbak_policy::ParseErrorFallback::Keep => {
                                        per_elem_outputs.push(PreviewSamplePair {
                                            input: flat_inputs[idx].clone(),
                                            output: Some(flat_inputs[idx].clone()),
                                        });
                                    }
                                    unbak_policy::ParseErrorFallback::Redact => {
                                        per_elem_outputs.push(PreviewSamplePair {
                                            input: flat_inputs[idx].clone(),
                                            output: Some(unbak_deid::redact_str(
                                                &flat_inputs[idx],
                                                '*',
                                                0,
                                            )),
                                        });
                                    }
                                },
                            }
                        }
                        per_elem_outputs
                    }
                }
            };

            let mut pairs = Vec::with_capacity(inputs.len());
            for (input, slots_opt) in inputs.iter().zip(row_slots) {
                let output = match slots_opt {
                    None => None,
                    Some(slots) => {
                        let mut out_elems = Vec::with_capacity(slots.len());
                        for slot in slots {
                            match slot {
                                None => out_elems.push(serde_json::Value::Null),
                                Some(idx) => {
                                    let val = flat_outputs.get(idx).and_then(|p| p.output.clone());
                                    match val {
                                        None => out_elems.push(serde_json::Value::Null),
                                        Some(s) => {
                                            let json_val = match inner_type {
                                                LogicalType::Boolean => match s.as_str() {
                                                    "true" => serde_json::Value::Bool(true),
                                                    "false" => serde_json::Value::Bool(false),
                                                    _ => serde_json::Value::String(s),
                                                },
                                                LogicalType::Int16
                                                | LogicalType::Int32
                                                | LogicalType::Int64 => s
                                                    .parse::<i64>()
                                                    .map(serde_json::Value::from)
                                                    .unwrap_or(serde_json::Value::String(s)),
                                                LogicalType::Float32 | LogicalType::Float64 => s
                                                    .parse::<f64>()
                                                    .ok()
                                                    .and_then(serde_json::Number::from_f64)
                                                    .map(serde_json::Value::Number)
                                                    .unwrap_or(serde_json::Value::String(s)),
                                                _ => serde_json::Value::String(s),
                                            };
                                            out_elems.push(json_val);
                                        }
                                    }
                                }
                            }
                        }
                        serde_json::to_string(&serde_json::Value::Array(out_elems)).ok()
                    }
                };
                pairs.push(PreviewSamplePair {
                    input: input.clone(),
                    output,
                });
            }
            Ok(pairs)
        }
    }
}

fn evaluate_algebraic_preview_row<'a, F>(
    column: &str,
    row_index: usize,
    compiled: &unbak_policy::CompiledAlgebraicExpr,
    logical_type: &LogicalType,
    on_null: unbak_policy::AlgebraicNullPolicy,
    on_divide_by_zero: unbak_policy::DivisionByZeroBehavior,
    get_sibling: F,
) -> Result<Option<String>>
where
    F: Fn(&str) -> Option<&'a str>,
{
    fn eval_node<'a, F>(
        expr: &unbak_policy::AlgebraicExpr,
        column: &str,
        row_index: usize,
        on_null: unbak_policy::AlgebraicNullPolicy,
        on_divide_by_zero: unbak_policy::DivisionByZeroBehavior,
        get_sibling: &F,
    ) -> Result<Option<f64>>
    where
        F: Fn(&str) -> Option<&'a str>,
    {
        match expr {
            unbak_policy::AlgebraicExpr::Literal(lit) => Ok(Some(lit.to_f64())),
            unbak_policy::AlgebraicExpr::Column(name) => match get_sibling(name) {
                Some(raw) => {
                    let parsed = raw.trim().parse::<f64>().map_err(|_| {
                        ServerError::Validation(format!(
                            "algebraic preview on `{column}` row {row_index}: non-numeric sibling `{name}`"
                        ))
                    })?;
                    Ok(Some(parsed))
                }
                None => match on_null {
                    unbak_policy::AlgebraicNullPolicy::PropagateNull => Ok(None),
                    unbak_policy::AlgebraicNullPolicy::Zero => Ok(Some(0.0)),
                },
            },
            unbak_policy::AlgebraicExpr::UnaryNeg(inner) => Ok(eval_node(
                inner,
                column,
                row_index,
                on_null,
                on_divide_by_zero,
                get_sibling,
            )?
            .map(|v| -v)),
            unbak_policy::AlgebraicExpr::Binary { op, left, right } => {
                let Some(lhs) = eval_node(
                    left,
                    column,
                    row_index,
                    on_null,
                    on_divide_by_zero,
                    get_sibling,
                )?
                else {
                    return Ok(None);
                };
                let Some(rhs) = eval_node(
                    right,
                    column,
                    row_index,
                    on_null,
                    on_divide_by_zero,
                    get_sibling,
                )?
                else {
                    return Ok(None);
                };
                let val = match op {
                    unbak_policy::AlgebraicOp::Add => lhs + rhs,
                    unbak_policy::AlgebraicOp::Sub => lhs - rhs,
                    unbak_policy::AlgebraicOp::Mul => lhs * rhs,
                    unbak_policy::AlgebraicOp::Div => {
                        if rhs == 0.0 {
                            return match on_divide_by_zero {
                                unbak_policy::DivisionByZeroBehavior::Null => Ok(None),
                                unbak_policy::DivisionByZeroBehavior::Error => {
                                    Err(ServerError::Validation(format!(
                                        "division by zero during `algebraic` on column `{column}` at row {row_index}"
                                    )))
                                }
                            };
                        }
                        lhs / rhs
                    }
                };
                if !val.is_finite() {
                    return Err(ServerError::Validation(format!(
                        "numeric overflow during `algebraic` on column `{column}` at row {row_index}"
                    )));
                }
                Ok(Some(val))
            }
        }
    }

    let Some(val) = eval_node(
        compiled.expr(),
        column,
        row_index,
        on_null,
        on_divide_by_zero,
        &get_sibling,
    )?
    else {
        return Ok(None);
    };

    let formatted = match logical_type {
        LogicalType::Int8
        | LogicalType::Int16
        | LogicalType::Int32
        | LogicalType::Int64
        | LogicalType::UInt8 => {
            #[expect(clippy::cast_possible_truncation)]
            let rounded = val.round() as i64;
            rounded.to_string()
        }
        LogicalType::Decimal { scale, .. } if *scale >= 0 => {
            let prec = usize::try_from(*scale).unwrap_or(2);
            format!("{val:.prec$}")
        }
        _ => format!("{val}"),
    };
    Ok(Some(formatted))
}

fn format_decimal128(unscaled: i128, scale: i8) -> String {
    if scale <= 0 {
        return unscaled.to_string();
    }
    let scale_u = usize::try_from(scale).unwrap_or(0);
    let sign = if unscaled < 0 { "-" } else { "" };
    let abs = unscaled.unsigned_abs();
    let divisor = 10_u128.pow(u32::try_from(scale_u).unwrap_or(0));
    let int_part = abs / divisor;
    let frac_part = abs % divisor;
    format!("{sign}{int_part}.{frac_part:0>scale_u$}")
}

fn preview_entity_keys(inputs: &[String]) -> Vec<Option<Sensitive<String>>> {
    (0..inputs.len())
        .map(|idx| Some(Sensitive::new(format!("preview-entity-{idx}"))))
        .collect()
}

fn build_typed_array_for_tokenize(
    inputs: &[String],
    logical_type: &LogicalType,
) -> (ArrayRef, LogicalType) {
    match logical_type {
        LogicalType::Int64 if inputs.iter().all(|s| s.parse::<i64>().is_ok()) => {
            let vals: Vec<i64> = inputs
                .iter()
                .filter_map(|s| s.parse::<i64>().ok())
                .collect();
            (Arc::new(Int64Array::from(vals)), LogicalType::Int64)
        }
        LogicalType::Int32 if inputs.iter().all(|s| s.parse::<i32>().is_ok()) => {
            let vals: Vec<i32> = inputs
                .iter()
                .filter_map(|s| s.parse::<i32>().ok())
                .collect();
            (Arc::new(Int32Array::from(vals)), LogicalType::Int32)
        }
        LogicalType::Int16 if inputs.iter().all(|s| s.parse::<i16>().is_ok()) => {
            let vals: Vec<i16> = inputs
                .iter()
                .filter_map(|s| s.parse::<i16>().ok())
                .collect();
            (Arc::new(Int16Array::from(vals)), LogicalType::Int16)
        }
        LogicalType::Int8 if inputs.iter().all(|s| s.parse::<i8>().is_ok()) => {
            let vals: Vec<i8> = inputs.iter().filter_map(|s| s.parse::<i8>().ok()).collect();
            (Arc::new(Int8Array::from(vals)), LogicalType::Int8)
        }
        LogicalType::UInt8 if inputs.iter().all(|s| s.parse::<u8>().is_ok()) => {
            let vals: Vec<u8> = inputs.iter().filter_map(|s| s.parse::<u8>().ok()).collect();
            (Arc::new(UInt8Array::from(vals)), LogicalType::UInt8)
        }
        _ => (
            Arc::new(StringArray::from(inputs.to_vec())),
            LogicalType::Utf8,
        ),
    }
}

fn build_typed_array_best_effort(inputs: &[String], logical_type: &LogicalType) -> ArrayRef {
    match logical_type {
        LogicalType::Boolean if inputs.iter().all(|s| s.parse::<bool>().is_ok()) => {
            let vals: Vec<bool> = inputs
                .iter()
                .filter_map(|s| s.parse::<bool>().ok())
                .collect();
            Arc::new(BooleanArray::from(vals))
        }
        LogicalType::Int64 if inputs.iter().all(|s| s.parse::<i64>().is_ok()) => {
            let vals: Vec<i64> = inputs
                .iter()
                .filter_map(|s| s.parse::<i64>().ok())
                .collect();
            Arc::new(Int64Array::from(vals))
        }
        LogicalType::Int32 if inputs.iter().all(|s| s.parse::<i32>().is_ok()) => {
            let vals: Vec<i32> = inputs
                .iter()
                .filter_map(|s| s.parse::<i32>().ok())
                .collect();
            Arc::new(Int32Array::from(vals))
        }
        LogicalType::Int16 if inputs.iter().all(|s| s.parse::<i16>().is_ok()) => {
            let vals: Vec<i16> = inputs
                .iter()
                .filter_map(|s| s.parse::<i16>().ok())
                .collect();
            Arc::new(Int16Array::from(vals))
        }
        LogicalType::Int8 if inputs.iter().all(|s| s.parse::<i8>().is_ok()) => {
            let vals: Vec<i8> = inputs.iter().filter_map(|s| s.parse::<i8>().ok()).collect();
            Arc::new(Int8Array::from(vals))
        }
        LogicalType::UInt8 if inputs.iter().all(|s| s.parse::<u8>().is_ok()) => {
            let vals: Vec<u8> = inputs.iter().filter_map(|s| s.parse::<u8>().ok()).collect();
            Arc::new(UInt8Array::from(vals))
        }
        LogicalType::Float64 if inputs.iter().all(|s| s.parse::<f64>().is_ok()) => {
            let vals: Vec<f64> = inputs
                .iter()
                .filter_map(|s| s.parse::<f64>().ok())
                .collect();
            Arc::new(Float64Array::from(vals))
        }
        LogicalType::Float32 if inputs.iter().all(|s| s.parse::<f32>().is_ok()) => {
            let vals: Vec<f32> = inputs
                .iter()
                .filter_map(|s| s.parse::<f32>().ok())
                .collect();
            Arc::new(Float32Array::from(vals))
        }
        LogicalType::Decimal { precision, scale } => {
            let parsed: Option<Vec<i128>> = inputs
                .iter()
                .map(|s| match parse_constant_literal(logical_type, s) {
                    Ok(ParsedConstant::Decimal128 { value, .. }) => Some(value),
                    _ => None,
                })
                .collect();
            if let Some(vals) = parsed
                && let Ok(arr) =
                    Decimal128Array::from(vals).with_precision_and_scale(*precision, *scale)
            {
                Arc::new(arr)
            } else {
                Arc::new(StringArray::from(inputs.to_vec()))
            }
        }
        LogicalType::Date32
        | LogicalType::TimestampMicrosecond
        | LogicalType::TimestampNanosecond => build_temporal_array(inputs, logical_type)
            .unwrap_or_else(|| Arc::new(StringArray::from(inputs.to_vec()))),
        LogicalType::List(elem_type) => {
            let mut offsets: Vec<i32> = Vec::with_capacity(inputs.len() + 1);
            let mut flat_strings: Vec<Option<String>> = Vec::new();
            offsets.push(0);
            for raw in inputs {
                if let Ok(serde_json::Value::Array(items)) =
                    serde_json::from_str::<serde_json::Value>(raw)
                {
                    for item in items {
                        match item {
                            serde_json::Value::Null => flat_strings.push(None),
                            serde_json::Value::String(s) => flat_strings.push(Some(s)),
                            other => flat_strings.push(Some(other.to_string())),
                        }
                    }
                } else {
                    flat_strings.push(Some(raw.clone()));
                }
                offsets.push(i32::try_from(flat_strings.len()).unwrap_or(i32::MAX));
            }
            let non_null_strings: Vec<String> = flat_strings
                .iter()
                .map(|opt| opt.clone().unwrap_or_default())
                .collect();
            let raw_child = if flat_strings.is_empty() {
                let dt = elem_type.to_arrow_type().unwrap_or(DataType::Utf8);
                arrow_array::new_empty_array(&dt)
            } else {
                build_typed_array_best_effort(&non_null_strings, elem_type)
            };
            let child_array: ArrayRef = if flat_strings.iter().any(Option::is_none) {
                let validity: Vec<bool> = flat_strings.iter().map(Option::is_some).collect();
                let null_buf = arrow_buffer::NullBuffer::from(validity);
                match raw_child
                    .into_data()
                    .into_builder()
                    .nulls(Some(null_buf))
                    .build()
                {
                    Ok(data) => arrow_array::make_array(data),
                    Err(_) => Arc::new(StringArray::from(flat_strings)),
                }
            } else {
                raw_child
            };
            let item_field = Arc::new(
                elem_type
                    .to_arrow_field("item", true)
                    .unwrap_or_else(|_| arrow_schema::Field::new("item", DataType::Utf8, true)),
            );
            let offset_buf =
                arrow_buffer::OffsetBuffer::new(arrow_buffer::ScalarBuffer::from(offsets));
            match arrow_array::ListArray::try_new(item_field, offset_buf, child_array, None) {
                Ok(list_arr) => Arc::new(list_arr),
                Err(_) => Arc::new(StringArray::from(inputs.to_vec())),
            }
        }
        _ => Arc::new(StringArray::from(inputs.to_vec())),
    }
}

fn build_array_for_generalize(
    inputs: &[String],
    logical_type: &LogicalType,
    mode: GeneralizeMode,
) -> Option<ArrayRef> {
    match mode {
        GeneralizeMode::Zip3SafeHarbor => Some(Arc::new(StringArray::from(inputs.to_vec()))),
        GeneralizeMode::YearOnly | GeneralizeMode::MonthOnly | GeneralizeMode::DayOnly => {
            build_temporal_array(inputs, logical_type)
        }
        GeneralizeMode::HourOnly | GeneralizeMode::MinuteOnly | GeneralizeMode::SecondOnly => {
            if matches!(logical_type, LogicalType::Date32) {
                None
            } else {
                build_temporal_array(inputs, logical_type)
                    .filter(|arr| !matches!(arr.data_type(), DataType::Date32))
            }
        }
        GeneralizeMode::Bucket(_) => {
            if inputs.iter().all(|s| s.parse::<i64>().is_ok()) {
                let vals: Vec<i64> = inputs
                    .iter()
                    .filter_map(|s| s.parse::<i64>().ok())
                    .collect();
                Some(Arc::new(Int64Array::from(vals)))
            } else if inputs.iter().all(|s| s.parse::<f64>().is_ok()) {
                let vals: Vec<f64> = inputs
                    .iter()
                    .filter_map(|s| s.parse::<f64>().ok())
                    .collect();
                Some(Arc::new(Float64Array::from(vals)))
            } else {
                None
            }
        }
    }
}

fn build_temporal_array(inputs: &[String], logical_type: &LogicalType) -> Option<ArrayRef> {
    let want_timestamp = matches!(
        logical_type,
        LogicalType::TimestampMicrosecond | LogicalType::TimestampNanosecond
    ) || inputs.iter().any(|s| s.contains('T') || s.contains(' '));

    if want_timestamp {
        let mut micros = Vec::with_capacity(inputs.len());
        for s in inputs {
            micros.push(parse_iso_timestamp_micros(s)?);
        }
        Some(Arc::new(TimestampMicrosecondArray::from(micros)))
    } else {
        let mut days = Vec::with_capacity(inputs.len());
        for s in inputs {
            days.push(parse_iso_date_days(s)?);
        }
        Some(Arc::new(Date32Array::from(days)))
    }
}

fn parse_iso_date_days(s: &str) -> Option<i32> {
    let date_part = s.split(['T', ' ']).next()?;
    let mut parts = date_part.split('-');
    let year: i32 = parts.next()?.parse().ok()?;
    let month: u32 = parts.next()?.parse().ok()?;
    let day: u32 = parts.next()?.parse().ok()?;
    if parts.next().is_some() || !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    Some(days_from_civil(year, month, day))
}

fn parse_iso_timestamp_micros(s: &str) -> Option<i64> {
    let trimmed = s.trim().trim_end_matches('Z');
    let (date_part, time_part) = match trimmed.split_once('T').or_else(|| trimmed.split_once(' ')) {
        Some((d, t)) => (d, Some(t)),
        None => (trimmed, None),
    };
    let days = parse_iso_date_days(date_part)?;
    let day_micros = i64::from(days).checked_mul(MICROS_PER_DAY)?;
    let Some(t) = time_part else {
        return Some(day_micros);
    };
    let mut parts = t.split(':');
    let hour: i64 = parts.next()?.parse().ok()?;
    let minute: i64 = parts.next()?.parse().ok()?;
    let sec_part = parts.next().unwrap_or("0");
    let mut sec_split = sec_part.splitn(2, '.');
    let sec_whole: i64 = sec_split.next()?.parse().ok()?;
    if !(0..24).contains(&hour) || !(0..60).contains(&minute) || !(0..60).contains(&sec_whole) {
        return None;
    }
    let frac_micros: i64 = if let Some(frac) = sec_split.next() {
        if frac.is_empty() || !frac.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        let mut padded = [b'0'; 6];
        for (slot, b) in padded.iter_mut().zip(frac.bytes()) {
            *slot = b;
        }
        std::str::from_utf8(&padded).ok()?.parse().ok()?
    } else {
        0
    };
    let time_micros = (hour * 3_600 + minute * 60 + sec_whole) * 1_000_000 + frac_micros;
    day_micros.checked_add(time_micros)
}

fn pair_inputs_and_outputs(inputs: &[String], output: &dyn Array) -> Vec<PreviewSamplePair> {
    inputs
        .iter()
        .enumerate()
        .map(|(i, input)| PreviewSamplePair {
            input: input.clone(),
            output: format_array_value(output, i),
        })
        .collect()
}

fn pair_inputs_with_null_outputs(inputs: &[String]) -> Vec<PreviewSamplePair> {
    inputs
        .iter()
        .map(|input| PreviewSamplePair {
            input: input.clone(),
            output: None,
        })
        .collect()
}

fn format_array_value(array: &dyn Array, index: usize) -> Option<String> {
    if index >= array.len() || array.is_null(index) {
        return None;
    }
    match array.data_type() {
        DataType::Utf8 => array
            .as_any()
            .downcast_ref::<StringArray>()
            .map(|a| a.value(index).to_owned()),
        DataType::LargeUtf8 => array
            .as_any()
            .downcast_ref::<arrow_array::LargeStringArray>()
            .map(|a| a.value(index).to_owned()),
        DataType::Boolean => array
            .as_any()
            .downcast_ref::<BooleanArray>()
            .map(|a| a.value(index).to_string()),
        DataType::Int8 => array
            .as_any()
            .downcast_ref::<Int8Array>()
            .map(|a| a.value(index).to_string()),
        DataType::Int16 => array
            .as_any()
            .downcast_ref::<Int16Array>()
            .map(|a| a.value(index).to_string()),
        DataType::Int32 => array
            .as_any()
            .downcast_ref::<Int32Array>()
            .map(|a| a.value(index).to_string()),
        DataType::Int64 => array
            .as_any()
            .downcast_ref::<Int64Array>()
            .map(|a| a.value(index).to_string()),
        DataType::UInt8 => array
            .as_any()
            .downcast_ref::<UInt8Array>()
            .map(|a| a.value(index).to_string()),
        DataType::Float32 => array
            .as_any()
            .downcast_ref::<Float32Array>()
            .map(|a| format!("{:.2}", a.value(index))),
        DataType::Float64 => array
            .as_any()
            .downcast_ref::<Float64Array>()
            .map(|a| format!("{:.2}", a.value(index))),
        DataType::Decimal128(_, scale) => array
            .as_any()
            .downcast_ref::<Decimal128Array>()
            .map(|a| format_decimal128(a.value(index), *scale)),
        DataType::Date32 => array.as_any().downcast_ref::<Date32Array>().map(|a| {
            let (y, m, d) = civil_from_days(a.value(index));
            format!("{y:04}-{m:02}-{d:02}")
        }),
        DataType::Timestamp(arrow_schema::TimeUnit::Microsecond, _) => array
            .as_any()
            .downcast_ref::<TimestampMicrosecondArray>()
            .map(|a| {
                let micros = a.value(index);
                let days = i32::try_from(micros.div_euclid(MICROS_PER_DAY)).unwrap_or(0);
                let rem_secs = micros.rem_euclid(MICROS_PER_DAY) / 1_000_000;
                let h = rem_secs / 3_600;
                let min = (rem_secs % 3_600) / 60;
                let s = rem_secs % 60;
                let (y, m, d) = civil_from_days(days);
                format!("{y:04}-{m:02}-{d:02}T{h:02}:{min:02}:{s:02}Z")
            }),
        DataType::List(_) => array
            .as_any()
            .downcast_ref::<arrow_array::ListArray>()
            .and_then(|list| {
                let values = list.values();
                // Enforce 1D-only list depth (no recursive formatting for nested lists).
                if matches!(values.data_type(), DataType::List(_)) {
                    return None;
                }
                let offsets = list.offsets();
                let start = usize::try_from(offsets[index]).ok()?;
                let end = usize::try_from(offsets[index + 1]).ok()?;
                let mut items = Vec::with_capacity(end.saturating_sub(start));
                for j in start..end {
                    match format_array_value(values.as_ref(), j) {
                        Some(v) => items.push(serde_json::Value::String(v)),
                        None => items.push(serde_json::Value::Null),
                    }
                }
                serde_json::to_string(&items).ok()
            }),
        _ => None,
    }
}

fn parse_scalar_logical_type(trimmed: &str, raw: &str) -> (LogicalType, Option<String>) {
    match trimmed {
        "boolean" | "bool" => (LogicalType::Boolean, None),
        "int8" => (LogicalType::Int8, None),
        "int16" => (LogicalType::Int16, None),
        "int32" | "int" => (LogicalType::Int32, None),
        "int64" | "bigint" => (LogicalType::Int64, None),
        "uint8" | "tinyint" => (LogicalType::UInt8, None),
        "float32" => (LogicalType::Float32, None),
        "float64" | "double" => (LogicalType::Float64, None),
        "utf8" | "string" | "text" => (LogicalType::Utf8, None),
        "large_utf8" | "largeutf8" => (LogicalType::LargeUtf8, None),
        "binary" => (LogicalType::Binary, None),
        "large_binary" | "largebinary" => (LogicalType::LargeBinary, None),
        "date32" | "date" => (LogicalType::Date32, None),
        "time64[ns]" | "time64nanosecond" => (LogicalType::Time64Nanosecond, None),
        "timestamp[us]" | "timestamp_us" | "timestampmicrosecond" => {
            (LogicalType::TimestampMicrosecond, None)
        }
        "timestamp[ns]" | "timestamp_ns" | "timestampnanosecond" => {
            (LogicalType::TimestampNanosecond, None)
        }
        "uuid" => (LogicalType::Uuid, None),
        s if s.starts_with("decimal(") && s.ends_with(')') => {
            let inner = &s["decimal(".len()..s.len() - 1];
            let mut parts = inner.split(',');
            let parsed = parts
                .next()
                .and_then(|p| p.trim().parse::<u8>().ok())
                .zip(parts.next().and_then(|sc| sc.trim().parse::<i8>().ok()))
                .and_then(|(p, sc)| LogicalType::decimal(p, sc).ok());
            match parsed {
                Some(dt) => (dt, None),
                None => (
                    LogicalType::Utf8,
                    Some(format!(
                        "Could not parse decimal logical type `{raw}`; previewing as utf8"
                    )),
                ),
            }
        }
        "unsupported" => (LogicalType::Utf8, None),
        _ => (
            LogicalType::Utf8,
            Some(format!(
                "Unrecognized logical type `{raw}`; previewing as utf8"
            )),
        ),
    }
}

/// Parse a catalog `logical_type` string into a canonical [`LogicalType`].
///
/// Enforces 1D-only lists (`unbak_types::MAX_LIST_DEPTH == 1`) without recursion. Unknown,
/// nested-list, or `"unsupported"` type strings fall back to [`LogicalType::Utf8`] with a warning.
pub fn parse_logical_type(raw: &str) -> (LogicalType, Option<String>) {
    let trimmed = raw.trim().to_ascii_lowercase();
    if (trimmed.starts_with("list<") && trimmed.ends_with('>')) || trimmed.ends_with("[]") {
        let inner_raw = if let Some(stripped) = trimmed.strip_suffix("[]") {
            stripped.trim()
        } else {
            trimmed["list<".len()..trimmed.len() - 1].trim()
        };
        if (inner_raw.starts_with("list<") && inner_raw.ends_with('>')) || inner_raw.ends_with("[]")
        {
            return (
                LogicalType::Utf8,
                Some(format!(
                    "Unsupported nested list type `{raw}`; previewing as utf8"
                )),
            );
        }
        let (inner_ty, inner_warn) = parse_scalar_logical_type(inner_raw, raw);
        return match LogicalType::list(inner_ty) {
            Ok(list_ty) => (list_ty, inner_warn),
            Err(_) => (
                LogicalType::Utf8,
                Some(format!(
                    "Unsupported nested list type `{raw}`; previewing as utf8"
                )),
            ),
        };
    }
    parse_scalar_logical_type(trimmed.as_str(), raw)
}

fn synthesize_json_preview_samples() -> Vec<String> {
    vec![
        r#"{"patient":{"name":"Jane Doe","ssn":"123-45-6789","dob":"1984-06-15"},"encounter_id":"ENC-4012"}"#.to_owned(),
        r#"{"patient":{"name":"John Smith","ssn":"987-65-4321","dob":"1971-11-03"},"encounter_id":"ENC-4013"}"#.to_owned(),
        r#"{"patient":{"name":"Maria Garcia","ssn":"555-23-8901","dob":"1992-02-28"},"encounter_id":"ENC-4014"}"#.to_owned(),
    ]
}

fn synthesize_xml_preview_samples() -> Vec<String> {
    vec![
        "<record><patient><name>Jane Doe</name><ssn>123-45-6789</ssn><dob>1984-06-15</dob></patient><encounter_id>ENC-4012</encounter_id></record>".to_owned(),
        "<record><patient><name>John Smith</name><ssn>987-65-4321</ssn><dob>1971-11-03</dob></patient><encounter_id>ENC-4013</encounter_id></record>".to_owned(),
        "<record><patient><name>Maria Garcia</name><ssn>555-23-8901</ssn><dob>1992-02-28</dob></patient><encounter_id>ENC-4014</encounter_id></record>".to_owned(),
    ]
}

fn synthesize_html_preview_samples() -> Vec<String> {
    vec![
        r#"<div class="card"><span data-mrn="84920194">Jane Doe</span><br><p>SSN: <b class="ssn">123-45-6789</b></p></div>"#.to_owned(),
        r#"<div class="card"><span data-mrn="73819042">John Smith</span><br><p>SSN: <b class="ssn">987-65-4321</b></p></div>"#.to_owned(),
        r#"<div class="card"><span data-mrn="61204958">Maria Garcia</span><br><p>SSN: <b class="ssn">555-23-8901</b></p></div>"#.to_owned(),
    ]
}

fn synthesize_csv_preview_samples() -> Vec<String> {
    vec![
        r#"INV-4012,"Jane Doe",123-45-6789,2026-03-19,145.00"#.to_owned(),
        r#"INV-4013,"John Smith",987-65-4321,2026-03-20,89.50"#.to_owned(),
        r#"INV-4014,"Maria Garcia",555-23-8901,2026-03-21,210.25"#.to_owned(),
    ]
}

fn synthesize_regex_preview_samples() -> Vec<String> {
    vec![
        "ProductId:123-BuyerId:234".to_owned(),
        "ProductId:456-BuyerId:789".to_owned(),
        "ProductId:908-BuyerId:112".to_owned(),
        "ProductId:314-BuyerId:628".to_owned(),
        "ProductId:775-BuyerId:490".to_owned(),
    ]
}

/// Generate 5 deterministic, type- and classification-matched synthetic preview inputs when a
/// column has no cached classification samples.
#[must_use]
pub fn synthesize_preview_samples(
    column: &str,
    logical_type: &LogicalType,
    classification: Option<ClassificationLabel>,
) -> Vec<String> {
    let lower = column.to_ascii_lowercase();

    match logical_type {
        LogicalType::Date32 => {
            if is_dob_column(&lower) {
                return vec![
                    "1984-06-15".to_owned(),
                    "1971-11-03".to_owned(),
                    "1992-02-28".to_owned(),
                    "1963-09-19".to_owned(),
                    "1932-04-11".to_owned(),
                ];
            }
            return vec![
                "2025-01-14".to_owned(),
                "2025-03-22".to_owned(),
                "2025-06-09".to_owned(),
                "2025-08-30".to_owned(),
                "2025-11-17".to_owned(),
            ];
        }
        LogicalType::TimestampMicrosecond | LogicalType::TimestampNanosecond => {
            return vec![
                "2025-01-14T08:15:00Z".to_owned(),
                "2025-03-22T14:30:00Z".to_owned(),
                "2025-06-09T11:45:00Z".to_owned(),
                "2025-08-30T17:05:00Z".to_owned(),
                "2025-11-17T09:20:00Z".to_owned(),
            ];
        }
        LogicalType::Boolean => {
            return vec![
                "true".to_owned(),
                "false".to_owned(),
                "true".to_owned(),
                "true".to_owned(),
                "false".to_owned(),
            ];
        }
        LogicalType::Int8 | LogicalType::UInt8 => {
            return vec![
                "12".to_owned(),
                "27".to_owned(),
                "45".to_owned(),
                "68".to_owned(),
                "91".to_owned(),
            ];
        }
        LogicalType::Int16 => {
            return vec![
                "10421".to_owned(),
                "10422".to_owned(),
                "10423".to_owned(),
                "10424".to_owned(),
                "10425".to_owned(),
            ];
        }
        LogicalType::Int32 | LogicalType::Int64 => {
            return vec![
                "104821".to_owned(),
                "104822".to_owned(),
                "104823".to_owned(),
                "104824".to_owned(),
                "104825".to_owned(),
            ];
        }
        LogicalType::Float32 | LogicalType::Float64 | LogicalType::Decimal { .. } => {
            return vec![
                "124.50".to_owned(),
                "289.75".to_owned(),
                "412.10".to_owned(),
                "58.25".to_owned(),
                "940.00".to_owned(),
            ];
        }
        LogicalType::Uuid => {
            return vec![
                "00000000-0000-4000-8000-000000000101".to_owned(),
                "00000000-0000-4000-8000-000000000102".to_owned(),
                "00000000-0000-4000-8000-000000000103".to_owned(),
                "00000000-0000-4000-8000-000000000104".to_owned(),
                "00000000-0000-4000-8000-000000000105".to_owned(),
            ];
        }
        LogicalType::List(elem_type) => {
            if matches!(
                elem_type.as_ref(),
                LogicalType::Int8 | LogicalType::Int16 | LogicalType::Int32 | LogicalType::Int64
            ) {
                return vec![
                    "[101, 204, null]".to_owned(),
                    "[305]".to_owned(),
                    "[]".to_owned(),
                ];
            }
            if lower.contains("json") || lower.contains("payload") || lower.contains("note") {
                return vec![
                    r#"["{\"mrn\":\"MRN-4821\",\"tag\":\"intake\"}", null]"#.to_owned(),
                    r#"["{\"mrn\":\"MRN-1094\",\"tag\":\"followup\"}"]"#.to_owned(),
                    "[]".to_owned(),
                ];
            }
            return vec![
                r#"["alex.rivera@synthetic.invalid", "vip-care", null]"#.to_owned(),
                r#"["jordan.patel@synthetic.invalid", "follow-up"]"#.to_owned(),
                "[]".to_owned(),
            ];
        }
        _ => {}
    }

    // String/semantic fallbacks by column name or classification label.
    if lower.contains("mrn") {
        vec![
            "MRN-0001-4821".to_owned(),
            "MRN-0001-1094".to_owned(),
            "MRN-0001-7732".to_owned(),
            "MRN-0001-3318".to_owned(),
            "MRN-0001-9506".to_owned(),
        ]
    } else if lower.contains("ssn") {
        vec![
            "900-00-4821".to_owned(),
            "900-00-1094".to_owned(),
            "900-00-7732".to_owned(),
            "900-00-3318".to_owned(),
            "900-00-9506".to_owned(),
        ]
    } else if lower.contains("zip") || lower.contains("postal") {
        vec![
            "02139".to_owned(),
            "10001".to_owned(),
            "03601".to_owned(),
            "94107".to_owned(),
            "89012".to_owned(),
        ]
    } else if lower.contains("email") {
        vec![
            "alex.rivera@synthetic.invalid".to_owned(),
            "jordan.patel@synthetic.invalid".to_owned(),
            "morgan.chen@synthetic.invalid".to_owned(),
            "casey.novak@synthetic.invalid".to_owned(),
            "riley.sato@synthetic.invalid".to_owned(),
        ]
    } else if lower.contains("phone") || lower.contains("tel") {
        vec![
            "(617) 555-0142".to_owned(),
            "(212) 555-0188".to_owned(),
            "(415) 555-0119".to_owned(),
            "(312) 555-0164".to_owned(),
            "(206) 555-0195".to_owned(),
        ]
    } else if lower.contains("first_name") || lower == "fname" {
        vec![
            "Avery".to_owned(),
            "Jordan".to_owned(),
            "Morgan".to_owned(),
            "Casey".to_owned(),
            "Riley".to_owned(),
        ]
    } else if lower.contains("last_name") || lower == "lname" {
        vec![
            "Rivera".to_owned(),
            "Patel".to_owned(),
            "Chen".to_owned(),
            "Novak".to_owned(),
            "Sato".to_owned(),
        ]
    } else if matches!(classification, Some(ClassificationLabel::Secret)) {
        vec![
            "sk_syn_00000001".to_owned(),
            "sk_syn_00000002".to_owned(),
            "sk_syn_00000003".to_owned(),
            "sk_syn_00000004".to_owned(),
            "sk_syn_00000005".to_owned(),
        ]
    } else {
        vec![
            format!("{column}_syn_001"),
            format!("{column}_syn_002"),
            format!("{column}_syn_003"),
            format!("{column}_syn_004"),
            format!("{column}_syn_005"),
        ]
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use arrow_array::StringArray;

    fn sample_context(environment: PolicyEnvironment) -> PolicyPreviewContext {
        let mut catalog_columns = BTreeMap::new();
        catalog_columns.insert(
            "mrn".to_owned(),
            CatalogColumnDto {
                id: Uuid::new_v4(),
                ordinal: 1,
                name: "mrn".to_owned(),
                native_type: "varchar(20)".to_owned(),
                logical_type: "utf8".to_owned(),
                nullable: false,
                is_primary_key: false,
                unsupported_reason: None,
                classification_label: Some("phi.direct".to_owned()),
                description: None,
            },
        );
        catalog_columns.insert(
            "date_of_birth".to_owned(),
            CatalogColumnDto {
                id: Uuid::new_v4(),
                ordinal: 2,
                name: "date_of_birth".to_owned(),
                native_type: "date".to_owned(),
                logical_type: "date32".to_owned(),
                nullable: false,
                is_primary_key: false,
                unsupported_reason: None,
                classification_label: Some("phi.quasi".to_owned()),
                description: None,
            },
        );
        catalog_columns.insert(
            "zip_code".to_owned(),
            CatalogColumnDto {
                id: Uuid::new_v4(),
                ordinal: 3,
                name: "zip_code".to_owned(),
                native_type: "char(5)".to_owned(),
                logical_type: "utf8".to_owned(),
                nullable: true,
                is_primary_key: false,
                unsupported_reason: None,
                classification_label: Some("phi.quasi".to_owned()),
                description: None,
            },
        );
        catalog_columns.insert(
            "patient_id".to_owned(),
            CatalogColumnDto {
                id: Uuid::new_v4(),
                ordinal: 0,
                name: "patient_id".to_owned(),
                native_type: "bigint".to_owned(),
                logical_type: "int64".to_owned(),
                nullable: false,
                is_primary_key: true,
                unsupported_reason: None,
                classification_label: Some("public".to_owned()),
                description: None,
            },
        );

        let mut catalog_classifications = BTreeMap::new();
        catalog_classifications.insert("mrn".to_owned(), ClassificationLabel::PhiDirect);
        catalog_classifications.insert("date_of_birth".to_owned(), ClassificationLabel::PhiQuasi);
        catalog_classifications.insert("zip_code".to_owned(), ClassificationLabel::PhiQuasi);
        catalog_classifications.insert("patient_id".to_owned(), ClassificationLabel::Public);

        let mut column_samples = BTreeMap::new();
        column_samples.insert(
            "mrn".to_owned(),
            ColumnCachedSamples {
                source: PreviewSampleSource::CatalogMasked,
                values: Sensitive::new(Zeroizing::new(vec![
                    "MRN-****-4821".to_owned(),
                    "MRN-****-1094".to_owned(),
                    "MRN-****-7732".to_owned(),
                ])),
            },
        );

        PolicyPreviewContext {
            policy_id: Uuid::from_u128(0x1111_2222_3333_4444_5555_6666_7777_8888),
            environment,
            snapshot_id: Some(Uuid::from_u128(0xaaaa_bbbb_cccc_dddd_eeee_ffff_0000_1111)),
            catalog_columns,
            catalog_classifications,
            column_samples,
            table_rows: None,
            audit_entry_id: None,
        }
    }

    #[test]
    fn tokenize_preview_matches_unbak_deid_directly() {
        let ctx = sample_context(PolicyEnvironment::LowerEnv);
        let req = PolicyPreviewRequest {
            snapshot_id: ctx.snapshot_id,
            table_rule: PolicyTableRule {
                mode: crate::models::TableMode::DeIdentify,
                incremental: None,
                schema_name: "dbo".to_owned(),
                table_name: "Patients".to_owned(),
                entity_type: Some("patient".to_owned()),
                entity_key_column: Some("patient_id".to_owned()),
                columns: vec![PolicyColumnRule {
                    column: "mrn".to_owned(),
                    output_name: None,
                    classification: Some(ClassificationLabel::PhiDirect),
                    action: ColumnAction::Tokenize,
                    entity_type: None,
                    key_name: Some("patient-mrn-key".to_owned()),
                    transform_params: None,
                    preset_id: None,
                    comment: None,
                    fk_override: false,
                    locked_for_children: false,
                }],
                rows: Vec::new(),
                where_filter: None,
            },
            column: Some("mrn".to_owned()),
            row_rule_index: None,
            row_filter: None,
            use_unmasked: false,
            reason: None,
        };

        let resp = execute_policy_preview(&req, &ctx).expect("preview succeeds");
        assert_eq!(resp.columns.len(), 1);
        let col = &resp.columns[0];
        assert_eq!(col.sample_source, PreviewSampleSource::CatalogMasked);
        assert!(col.warnings.is_empty(), "warnings: {:?}", col.warnings);

        // Verify exact byte-for-byte parity with unbak_deid::tokenize_array.
        let key =
            derive_ephemeral_preview_key(ctx.policy_id, "dbo.Patients", "mrn", "patient-mrn-key")
                .expect("key");
        let input_arr = StringArray::from(vec!["MRN-****-4821", "MRN-****-1094", "MRN-****-7732"]);
        let expected_arr = tokenize_array(
            "mrn",
            &input_arr,
            &LogicalType::Utf8,
            &EntityType::Patient,
            &key,
            false,
        )
        .expect("tokenize_array");
        let expected_str = expected_arr
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("utf8");

        for (i, pair) in col.samples.iter().enumerate() {
            assert_eq!(pair.output.as_deref(), Some(expected_str.value(i)));
            assert!(
                pair.output
                    .as_deref()
                    .unwrap_or_default()
                    .starts_with("tok_")
            );
        }

        // Changing key_name changes ephemeral key and produces different tokenized output.
        let mut req2 = req.clone();
        req2.table_rule.columns[0].key_name = Some("other-mrn-key".to_owned());
        let resp2 = execute_policy_preview(&req2, &ctx).expect("preview2 succeeds");
        assert_ne!(
            resp.columns[0].samples[0].output,
            resp2.columns[0].samples[0].output
        );
    }

    #[test]
    fn all_nine_column_actions_succeed_and_lower_env_emits_warning() {
        let ctx = sample_context(PolicyEnvironment::LowerEnv);
        let actions = [
            (
                "patient_id",
                ClassificationLabel::Public,
                ColumnAction::Keep,
            ),
            ("mrn", ClassificationLabel::PhiDirect, ColumnAction::Drop),
            ("mrn", ClassificationLabel::PhiDirect, ColumnAction::Null),
            ("mrn", ClassificationLabel::PhiDirect, ColumnAction::Redact),
            (
                "mrn",
                ClassificationLabel::PhiDirect,
                ColumnAction::Tokenize,
            ),
            ("mrn", ClassificationLabel::PhiDirect, ColumnAction::Fake),
            (
                "date_of_birth",
                ClassificationLabel::PhiQuasi,
                ColumnAction::DateShift,
            ),
            (
                "zip_code",
                ClassificationLabel::PhiQuasi,
                ColumnAction::Generalize,
            ),
            (
                "patient_id",
                ClassificationLabel::Public,
                ColumnAction::Cast,
            ),
        ];

        for (col_name, label, action) in actions {
            let req = PolicyPreviewRequest {
                snapshot_id: ctx.snapshot_id,
                table_rule: PolicyTableRule {
                    mode: crate::models::TableMode::DeIdentify,
                    incremental: None,
                    schema_name: "dbo".to_owned(),
                    table_name: "Patients".to_owned(),
                    entity_type: Some("patient".to_owned()),
                    entity_key_column: Some("patient_id".to_owned()),
                    columns: vec![PolicyColumnRule {
                        column: col_name.to_owned(),
                        output_name: None,
                        classification: Some(label),
                        action,
                        entity_type: None,
                        key_name: Some("test-key".to_owned()),
                        transform_params: None,
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    }],
                    rows: Vec::new(),
                    where_filter: None,
                },
                column: Some(col_name.to_owned()),
                row_rule_index: None,
                row_filter: None,
                use_unmasked: false,
                reason: None,
            };
            let resp = execute_policy_preview(&req, &ctx).expect("action preview succeeds");
            let col = &resp.columns[0];
            assert!(!col.samples.is_empty(), "samples for {action:?}");
            match action {
                ColumnAction::Drop => {
                    assert!(col.dropped);
                    assert!(col.samples.iter().all(|s| s.output.is_none()));
                }
                ColumnAction::Null => {
                    assert!(!col.dropped);
                    assert!(col.samples.iter().all(|s| s.output.is_none()));
                }
                ColumnAction::Keep => {
                    assert!(
                        col.samples
                            .iter()
                            .all(|s| s.output.as_deref() == Some(s.input.as_str()))
                    );
                }
                ColumnAction::Generalize => {
                    // Synthetic zip_code includes 03601 (low-pop -> 000) and 02139 (-> 021).
                    assert_eq!(col.sample_source, PreviewSampleSource::Synthetic);
                    assert_eq!(col.samples[0].output.as_deref(), Some("021"));
                    assert_eq!(col.samples[2].output.as_deref(), Some("000"));
                }
                ColumnAction::DateShift => {
                    // Synthetic date_of_birth includes 1932-04-11 (age > 89 -> Safe Harbor 1936-01-01).
                    assert_eq!(col.sample_source, PreviewSampleSource::Synthetic);
                    assert_eq!(col.samples[4].output.as_deref(), Some("1936-01-01"));
                }
                _ => {
                    assert!(col.samples.iter().all(|s| s.output.is_some()));
                }
            }
        }

        // Verify lower-env guard warning from PolicyCompiler when `keep` is selected on `phi.direct`.
        let warn_req = PolicyPreviewRequest {
            snapshot_id: ctx.snapshot_id,
            table_rule: PolicyTableRule {
                mode: crate::models::TableMode::DeIdentify,
                incremental: None,
                schema_name: "dbo".to_owned(),
                table_name: "Patients".to_owned(),
                entity_type: Some("patient".to_owned()),
                entity_key_column: Some("patient_id".to_owned()),
                columns: vec![PolicyColumnRule {
                    column: "mrn".to_owned(),
                    output_name: None,
                    classification: Some(ClassificationLabel::PhiDirect),
                    action: ColumnAction::Keep,
                    entity_type: None,
                    key_name: None,
                    transform_params: None,
                    preset_id: None,
                    comment: None,
                    fk_override: false,
                    locked_for_children: false,
                }],
                rows: Vec::new(),
                where_filter: None,
            },
            column: Some("mrn".to_owned()),
            row_rule_index: None,
            row_filter: None,
            use_unmasked: false,
            reason: None,
        };
        let warn_resp = execute_policy_preview(&warn_req, &ctx).expect("warning preview succeeds");
        assert!(
            warn_resp.columns[0]
                .warnings
                .iter()
                .any(|w| w.contains("lower-env") && w.contains("phi.direct")),
            "expected lower-env warning, got {:?}",
            warn_resp.columns[0].warnings
        );
    }

    #[test]
    fn preview_caps_samples_at_ten() {
        let mut ctx = sample_context(PolicyEnvironment::ProdAnalytics);
        ctx.column_samples.insert(
            "mrn".to_owned(),
            ColumnCachedSamples {
                source: PreviewSampleSource::CatalogMasked,
                values: Sensitive::new(Zeroizing::new(
                    (0..25).map(|i| format!("MRN-****-{i:04}")).collect(),
                )),
            },
        );
        let req = PolicyPreviewRequest {
            snapshot_id: ctx.snapshot_id,
            table_rule: PolicyTableRule {
                mode: crate::models::TableMode::DeIdentify,
                incremental: None,
                schema_name: "dbo".to_owned(),
                table_name: "Patients".to_owned(),
                entity_type: None,
                entity_key_column: None,
                columns: vec![PolicyColumnRule {
                    column: "mrn".to_owned(),
                    output_name: None,
                    classification: Some(ClassificationLabel::PhiDirect),
                    action: ColumnAction::Redact,
                    entity_type: None,
                    key_name: None,
                    transform_params: None,
                    preset_id: None,
                    comment: None,
                    fk_override: false,
                    locked_for_children: false,
                }],
                rows: Vec::new(),
                where_filter: None,
            },
            column: Some("mrn".to_owned()),
            row_rule_index: None,
            row_filter: None,
            use_unmasked: false,
            reason: None,
        };
        let resp = execute_policy_preview(&req, &ctx).expect("capped preview succeeds");
        assert_eq!(resp.columns[0].samples.len(), MAX_PREVIEW_SAMPLES);
    }

    #[test]
    fn lower_env_catalog_classification_is_authoritative_over_override() {
        let ctx = sample_context(PolicyEnvironment::LowerEnv);
        // `mrn` is catalog-classified `phi.direct`; overriding to `public` with `keep` must still
        // emit both the conflict warning AND the PolicyCompiler forbidden-keep warning.
        let req = PolicyPreviewRequest {
            snapshot_id: ctx.snapshot_id,
            table_rule: PolicyTableRule {
                mode: crate::models::TableMode::DeIdentify,
                incremental: None,
                schema_name: "dbo".to_owned(),
                table_name: "Patients".to_owned(),
                entity_type: Some("patient".to_owned()),
                entity_key_column: Some("patient_id".to_owned()),
                columns: vec![PolicyColumnRule {
                    column: "mrn".to_owned(),
                    output_name: None,
                    classification: Some(ClassificationLabel::Public),
                    action: ColumnAction::Keep,
                    entity_type: None,
                    key_name: None,
                    transform_params: None,
                    preset_id: None,
                    comment: None,
                    fk_override: false,
                    locked_for_children: false,
                }],
                rows: Vec::new(),
                where_filter: None,
            },
            column: Some("mrn".to_owned()),
            row_rule_index: None,
            row_filter: None,
            use_unmasked: false,
            reason: None,
        };
        let resp = execute_policy_preview(&req, &ctx).expect("preview succeeds");
        let col = &resp.columns[0];
        assert_eq!(col.classification, Some(ClassificationLabel::PhiDirect));
        assert!(
            col.warnings
                .iter()
                .any(|w| w.contains("conflicts with reviewed catalog classification")),
            "expected conflict warning, got {:?}",
            col.warnings
        );
        assert!(
            col.warnings
                .iter()
                .any(|w| w.contains("phi.direct") && w.contains("lower-env")),
            "expected PolicyCompiler forbidden-keep warning, got {:?}",
            col.warnings
        );
    }

    #[test]
    fn missing_key_name_emits_ephemeral_fallback_warning() {
        let ctx = sample_context(PolicyEnvironment::LowerEnv);
        for (col_name, action) in [
            ("mrn", ColumnAction::Tokenize),
            ("mrn", ColumnAction::Fake),
            ("date_of_birth", ColumnAction::DateShift),
        ] {
            let req = PolicyPreviewRequest {
                snapshot_id: ctx.snapshot_id,
                table_rule: PolicyTableRule {
                    mode: crate::models::TableMode::DeIdentify,
                    incremental: None,
                    schema_name: "dbo".to_owned(),
                    table_name: "Patients".to_owned(),
                    entity_type: Some("patient".to_owned()),
                    entity_key_column: Some("patient_id".to_owned()),
                    columns: vec![PolicyColumnRule {
                        column: col_name.to_owned(),
                        output_name: None,
                        classification: None,
                        action,
                        entity_type: None,
                        key_name: None,
                        transform_params: None,
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    }],
                    rows: Vec::new(),
                    where_filter: None,
                },
                column: Some(col_name.to_owned()),
                row_rule_index: None,
                row_filter: None,
                use_unmasked: false,
                reason: None,
            };
            let resp = execute_policy_preview(&req, &ctx).expect("preview succeeds");
            let col = &resp.columns[0];
            assert_eq!(col.key_name.as_deref(), Some(DEFAULT_PREVIEW_KEY_NAME));
            assert!(
                col.warnings.iter().any(
                    |w| w.contains("has no `key_name`") && w.contains(DEFAULT_PREVIEW_KEY_NAME)
                ),
                "expected fallback key warning for {action:?}, got {:?}",
                col.warnings
            );
        }
    }

    #[test]
    fn int16_synthetic_samples_and_typed_cast_arrays_succeed() {
        let samples = synthesize_preview_samples("ward_code", &LogicalType::Int16, None);
        assert!(samples.iter().all(|s| s.parse::<i16>().is_ok()));

        let int16_arr = build_typed_array_best_effort(&samples, &LogicalType::Int16);
        assert_eq!(int16_arr.data_type(), &DataType::Int16);

        let int8_arr =
            build_typed_array_best_effort(&["1".to_owned(), "2".to_owned()], &LogicalType::Int8);
        assert_eq!(int8_arr.data_type(), &DataType::Int8);

        let uint8_arr = build_typed_array_best_effort(
            &["10".to_owned(), "200".to_owned()],
            &LogicalType::UInt8,
        );
        assert_eq!(uint8_arr.data_type(), &DataType::UInt8);

        let ts_samples =
            synthesize_preview_samples("created_at", &LogicalType::TimestampMicrosecond, None);
        let ts_arr = build_typed_array_best_effort(&ts_samples, &LogicalType::TimestampMicrosecond);
        assert!(matches!(
            ts_arr.data_type(),
            DataType::Timestamp(arrow_schema::TimeUnit::Microsecond, _)
        ));
    }

    #[test]
    fn validate_preview_request_enforces_bounds_and_uniqueness() {
        let base_col = |name: &str| PolicyColumnRule {
            column: name.to_owned(),
            output_name: None,
            classification: Some(ClassificationLabel::Public),
            action: ColumnAction::Keep,
            entity_type: None,
            key_name: None,
            transform_params: None,
            preset_id: None,
            comment: None,
            fk_override: false,
            locked_for_children: false,
        };

        // Too many columns (> MAX_PREVIEW_COLUMNS).
        let too_many = PolicyPreviewRequest {
            snapshot_id: None,
            table_rule: PolicyTableRule {
                mode: crate::models::TableMode::DeIdentify,
                incremental: None,
                schema_name: "dbo".to_owned(),
                table_name: "Wide".to_owned(),
                entity_type: None,
                entity_key_column: None,
                columns: (0..=MAX_PREVIEW_COLUMNS)
                    .map(|i| base_col(&format!("c{i}")))
                    .collect(),
                rows: Vec::new(),
                where_filter: None,
            },
            column: None,
            row_rule_index: None,
            row_filter: None,
            use_unmasked: false,
            reason: None,
        };
        assert!(validate_preview_request(&too_many).is_err());

        // Duplicate columns.
        let dup = PolicyPreviewRequest {
            snapshot_id: None,
            table_rule: PolicyTableRule {
                mode: crate::models::TableMode::DeIdentify,
                incremental: None,
                schema_name: "dbo".to_owned(),
                table_name: "Dup".to_owned(),
                entity_type: None,
                entity_key_column: None,
                columns: vec![base_col("mrn"), base_col("mrn")],
                rows: Vec::new(),
                where_filter: None,
            },
            column: None,
            row_rule_index: None,
            row_filter: None,
            use_unmasked: false,
            reason: None,
        };
        assert!(validate_preview_request(&dup).is_err());

        // Empty column name.
        let empty_col = PolicyPreviewRequest {
            snapshot_id: None,
            table_rule: PolicyTableRule {
                mode: crate::models::TableMode::DeIdentify,
                incremental: None,
                schema_name: "dbo".to_owned(),
                table_name: "Empty".to_owned(),
                entity_type: None,
                entity_key_column: None,
                columns: vec![base_col("   ")],
                rows: Vec::new(),
                where_filter: None,
            },
            column: None,
            row_rule_index: None,
            row_filter: None,
            use_unmasked: false,
            reason: None,
        };
        assert!(validate_preview_request(&empty_col).is_err());

        // Oversized reason (> MAX_PREVIEW_REASON_BYTES).
        let long_reason = PolicyPreviewRequest {
            snapshot_id: None,
            table_rule: PolicyTableRule {
                mode: crate::models::TableMode::DeIdentify,
                incremental: None,
                schema_name: "dbo".to_owned(),
                table_name: "Patients".to_owned(),
                entity_type: None,
                entity_key_column: None,
                columns: vec![base_col("mrn")],
                rows: Vec::new(),
                where_filter: None,
            },
            column: Some("mrn".to_owned()),
            row_rule_index: None,
            row_filter: None,
            use_unmasked: true,
            reason: Some("a".repeat(MAX_PREVIEW_REASON_BYTES + 1)),
        };
        assert!(validate_preview_request(&long_reason).is_err());
    }

    #[test]
    fn linked_fake_preview_emits_coherent_identities_and_separates_groups() {
        let policy_id = Uuid::new_v4();
        let ctx = PolicyPreviewContext {
            policy_id,
            environment: PolicyEnvironment::LowerEnv,
            snapshot_id: None,
            catalog_columns: BTreeMap::new(),
            catalog_classifications: BTreeMap::new(),
            column_samples: BTreeMap::new(),
            table_rows: None,
            audit_entry_id: None,
        };

        let make_fake_col = |name: &str, kind: FakeKind, group: &str| PolicyColumnRule {
            column: name.to_owned(),
            output_name: None,
            classification: Some(ClassificationLabel::PhiDirect),
            action: ColumnAction::Fake,
            entity_type: None,
            key_name: Some("patient-token-key".to_owned()),
            transform_params: Some(crate::models::TransformParams {
                kind: Some(kind),
                link_group: Some(group.to_owned()),
                ..crate::models::TransformParams::default()
            }),
            preset_id: None,
            comment: None,
            fk_override: false,
            locked_for_children: false,
        };

        let req = PolicyPreviewRequest {
            snapshot_id: None,
            table_rule: PolicyTableRule {
                mode: crate::models::TableMode::DeIdentify,
                incremental: None,
                schema_name: "dbo".to_owned(),
                table_name: "Patients".to_owned(),
                entity_type: Some("patient".to_owned()),
                entity_key_column: Some("patient_id".to_owned()),
                columns: vec![
                    make_fake_col("first_name", FakeKind::FirstName, "patient_identity"),
                    make_fake_col("last_name", FakeKind::LastName, "patient_identity"),
                    make_fake_col("full_name", FakeKind::FullName, "patient_identity"),
                    make_fake_col("email", FakeKind::Email, "patient_identity"),
                    make_fake_col("emergency_name", FakeKind::FullName, "emergency_contact"),
                ],
                rows: Vec::new(),
                where_filter: None,
            },
            column: None,
            row_rule_index: None,
            row_filter: None,
            use_unmasked: false,
            reason: None,
        };

        let resp = execute_policy_preview(&req, &ctx).expect("linked preview succeeds");
        assert_eq!(resp.columns.len(), 5);
        let first = &resp.columns[0].samples;
        let last = &resp.columns[1].samples;
        let full = &resp.columns[2].samples;
        let email = &resp.columns[3].samples;
        let emergency = &resp.columns[4].samples;
        assert!(!first.is_empty());

        let mut distinct_emergency = 0usize;
        for i in 0..first.len() {
            let f = first[i].output.as_deref().expect("first");
            let l = last[i].output.as_deref().expect("last");
            let fl = full[i].output.as_deref().expect("full");
            let em = email[i].output.as_deref().expect("email");
            let ec = emergency[i].output.as_deref().expect("emergency");
            assert_eq!(fl, format!("{f} {l}"), "preview row {i} full_name mismatch");
            let expected_prefix = format!("{}.{}.", f.to_ascii_lowercase(), l.to_ascii_lowercase());
            assert!(
                em.starts_with(&expected_prefix) && em.ends_with("@synthetic.invalid"),
                "preview row {i} email `{em}` must start with `{expected_prefix}`"
            );
            if ec != fl {
                distinct_emergency += 1;
            }
        }
        assert!(distinct_emergency > 0);
    }

    #[test]
    fn preview_executes_csv_mask_and_html_mask_on_synthetic_samples() {
        let ctx = sample_context(PolicyEnvironment::LowerEnv);

        let csv_req = PolicyPreviewRequest {
            snapshot_id: ctx.snapshot_id,
            table_rule: PolicyTableRule {
                mode: crate::models::TableMode::DeIdentify,
                incremental: None,
                schema_name: "dbo".to_owned(),
                table_name: "Patients".to_owned(),
                entity_type: Some("patient".to_owned()),
                entity_key_column: Some("patient_id".to_owned()),
                columns: vec![PolicyColumnRule {
                    column: "billing_csv".to_owned(),
                    output_name: None,
                    classification: Some(ClassificationLabel::PhiDirect),
                    action: ColumnAction::CsvMask,
                    entity_type: None,
                    key_name: None,
                    comment: None,
                    fk_override: false,
                    preset_id: None,
                    transform_params: Some(TransformParams {
                        delimiter: Some(",".to_owned()),
                        quote_char: Some("\"".to_owned()),
                        preserve_quotes: Some(true),
                        index_rules: Some(vec![
                            CsvIndexRuleParam {
                                index: 1,
                                action: ColumnAction::Fake,
                                key_name: Some("patient-key".to_owned()),
                                transform_params: Some(Box::new(TransformParams {
                                    kind: Some(FakeKind::FullName),
                                    ..Default::default()
                                })),
                            },
                            CsvIndexRuleParam {
                                index: 2,
                                action: ColumnAction::Redact,
                                key_name: None,
                                transform_params: Some(Box::new(TransformParams {
                                    mask_char: Some("*".to_owned()),
                                    keep_last: Some(4),
                                    ..Default::default()
                                })),
                            },
                        ]),
                        default_rule: None,
                        on_parse_error: Some(ParseErrorFallback::Null),
                        ..Default::default()
                    }),
                    locked_for_children: false,
                }],
                rows: Vec::new(),
                where_filter: None,
            },
            column: None,
            row_rule_index: None,
            row_filter: None,
            use_unmasked: false,
            reason: None,
        };

        let csv_resp = execute_policy_preview(&csv_req, &ctx).expect("csv_mask preview succeeds");
        assert_eq!(csv_resp.columns.len(), 1);
        let csv_samples = &csv_resp.columns[0].samples;
        assert_eq!(csv_samples.len(), 3);
        let first_csv = csv_samples[0].output.as_deref().expect("csv output");
        assert!(first_csv.starts_with("INV-4012,\""));
        assert!(!first_csv.contains("Jane Doe"));
        assert!(first_csv.contains("***-**-6789"));

        let html_req = PolicyPreviewRequest {
            snapshot_id: ctx.snapshot_id,
            table_rule: PolicyTableRule {
                mode: crate::models::TableMode::DeIdentify,
                incremental: None,
                schema_name: "dbo".to_owned(),
                table_name: "Patients".to_owned(),
                entity_type: Some("patient".to_owned()),
                entity_key_column: Some("patient_id".to_owned()),
                columns: vec![PolicyColumnRule {
                    column: "portal_html".to_owned(),
                    output_name: None,
                    classification: Some(ClassificationLabel::PhiDirect),
                    action: ColumnAction::HtmlMask,
                    entity_type: None,
                    key_name: None,
                    comment: None,
                    fk_override: false,
                    preset_id: None,
                    transform_params: Some(TransformParams {
                        path_rules: Some(vec![
                            PathRuleParam {
                                path: "//span/@data-mrn".to_owned(),
                                action: ColumnAction::Tokenize,
                                key_name: Some("patient-key".to_owned()),
                                transform_params: Some(Box::new(TransformParams {
                                    format_preserving: Some(true),
                                    ..Default::default()
                                })),
                            },
                            PathRuleParam {
                                path: "//b".to_owned(),
                                action: ColumnAction::Redact,
                                key_name: None,
                                transform_params: Some(Box::new(TransformParams {
                                    mask_char: Some("*".to_owned()),
                                    keep_last: Some(4),
                                    ..Default::default()
                                })),
                            },
                        ]),
                        on_parse_error: Some(ParseErrorFallback::Null),
                        ..Default::default()
                    }),
                    locked_for_children: false,
                }],
                rows: Vec::new(),
                where_filter: None,
            },
            column: None,
            row_rule_index: None,
            row_filter: None,
            use_unmasked: false,
            reason: None,
        };

        let html_resp =
            execute_policy_preview(&html_req, &ctx).expect("html_mask preview succeeds");
        assert_eq!(html_resp.columns.len(), 1);
        let first_html = html_resp.columns[0].samples[0]
            .output
            .as_deref()
            .expect("html output");
        assert!(first_html.contains("<br>"));
        assert!(!first_html.contains("84920194"));
        assert!(first_html.contains("***-**-6789"));
    }

    #[test]
    fn preview_executes_json_mask_and_xml_mask_on_synthetic_samples() {
        let ctx = sample_context(PolicyEnvironment::LowerEnv);

        let json_req = PolicyPreviewRequest {
            snapshot_id: ctx.snapshot_id,
            table_rule: PolicyTableRule {
                mode: crate::models::TableMode::DeIdentify,
                incremental: None,
                schema_name: "dbo".to_owned(),
                table_name: "Patients".to_owned(),
                entity_type: Some("patient".to_owned()),
                entity_key_column: Some("patient_id".to_owned()),
                columns: vec![PolicyColumnRule {
                    column: "clinical_payload".to_owned(),
                    output_name: None,
                    classification: Some(ClassificationLabel::PhiDirect),
                    action: ColumnAction::JsonMask,
                    entity_type: None,
                    key_name: None,
                    transform_params: Some(TransformParams {
                        path_rules: Some(vec![
                            PathRuleParam {
                                path: "$.patient.ssn".to_owned(),
                                action: ColumnAction::Redact,
                                key_name: None,
                                transform_params: Some(Box::new(TransformParams {
                                    mask_char: Some("*".to_owned()),
                                    keep_last: Some(4),
                                    ..Default::default()
                                })),
                            },
                            PathRuleParam {
                                path: "$.patient.name".to_owned(),
                                action: ColumnAction::Fake,
                                key_name: Some("patient-key".to_owned()),
                                transform_params: Some(Box::new(TransformParams {
                                    kind: Some(FakeKind::FullName),
                                    ..Default::default()
                                })),
                            },
                        ]),
                        on_parse_error: Some(ParseErrorFallback::Null),
                        ..Default::default()
                    }),
                    preset_id: None,
                    comment: None,
                    fk_override: false,
                    locked_for_children: false,
                }],
                rows: Vec::new(),
                where_filter: None,
            },
            column: Some("clinical_payload".to_owned()),
            row_rule_index: None,
            row_filter: None,
            use_unmasked: false,
            reason: None,
        };
        let json_resp =
            execute_policy_preview(&json_req, &ctx).expect("json_mask preview succeeds");
        let json_col = &json_resp.columns[0];
        assert!(
            json_col.warnings.is_empty(),
            "warnings: {:?}",
            json_col.warnings
        );
        assert_eq!(json_col.samples.len(), 3);
        let first_out = json_col.samples[0].output.as_deref().expect("json output");
        assert!(first_out.contains("***-**-6789"), "got: {first_out}");
        assert!(!first_out.contains("Jane Doe"), "got: {first_out}");
        assert!(first_out.contains("ENC-4012"), "got: {first_out}");

        let xml_req = PolicyPreviewRequest {
            snapshot_id: ctx.snapshot_id,
            table_rule: PolicyTableRule {
                mode: crate::models::TableMode::DeIdentify,
                incremental: None,
                schema_name: "dbo".to_owned(),
                table_name: "Patients".to_owned(),
                entity_type: Some("patient".to_owned()),
                entity_key_column: Some("patient_id".to_owned()),
                columns: vec![PolicyColumnRule {
                    column: "cda_document".to_owned(),
                    output_name: None,
                    classification: Some(ClassificationLabel::PhiDirect),
                    action: ColumnAction::XmlMask,
                    entity_type: None,
                    key_name: None,
                    transform_params: Some(TransformParams {
                        path_rules: Some(vec![PathRuleParam {
                            path: "/record/patient/ssn".to_owned(),
                            action: ColumnAction::Redact,
                            key_name: None,
                            transform_params: Some(Box::new(TransformParams {
                                mask_char: Some("*".to_owned()),
                                keep_last: Some(4),
                                ..Default::default()
                            })),
                        }]),
                        on_parse_error: Some(ParseErrorFallback::Null),
                        ..Default::default()
                    }),
                    preset_id: None,
                    comment: None,
                    fk_override: false,
                    locked_for_children: false,
                }],
                rows: Vec::new(),
                where_filter: None,
            },
            column: Some("cda_document".to_owned()),
            row_rule_index: None,
            row_filter: None,
            use_unmasked: false,
            reason: None,
        };
        let xml_resp = execute_policy_preview(&xml_req, &ctx).expect("xml_mask preview succeeds");
        let xml_col = &xml_resp.columns[0];
        assert!(
            xml_col.warnings.is_empty(),
            "warnings: {:?}",
            xml_col.warnings
        );
        let xml_out = xml_col.samples[0].output.as_deref().expect("xml output");
        assert!(xml_out.contains("<ssn>***-**-6789</ssn>"), "got: {xml_out}");
        assert!(
            xml_out.contains("<encounter_id>ENC-4012</encounter_id>"),
            "got: {xml_out}"
        );
    }

    #[test]
    fn conditional_row_override_preview_compiles_rows_and_transforms_samples() {
        use crate::models::{PolicyRowRule, RowColumnOverride, RowColumnOverrideSpec};

        let ctx = sample_context(PolicyEnvironment::LowerEnv);

        // 1. Valid conditional override with redact(keep_last=0, mask_char='#') previews
        //    fully masked output and compiles cleanly with zero warnings.
        let valid_req = PolicyPreviewRequest {
            snapshot_id: ctx.snapshot_id,
            table_rule: PolicyTableRule {
                mode: crate::models::TableMode::DeIdentify,
                incremental: None,
                schema_name: "dbo".to_owned(),
                table_name: "Patients".to_owned(),
                entity_type: Some("patient".to_owned()),
                entity_key_column: Some("patient_id".to_owned()),
                columns: vec![
                    PolicyColumnRule {
                        column: "mrn".to_owned(),
                        output_name: None,
                        classification: Some(ClassificationLabel::PhiDirect),
                        action: ColumnAction::Tokenize,
                        entity_type: None,
                        key_name: Some("patient-mrn-key".to_owned()),
                        transform_params: None,
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    },
                    PolicyColumnRule {
                        column: "zip_code".to_owned(),
                        output_name: None,
                        classification: Some(ClassificationLabel::PhiQuasi),
                        action: ColumnAction::Generalize,
                        entity_type: None,
                        key_name: None,
                        transform_params: None,
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    },
                ],
                rows: vec![PolicyRowRule {
                    exclude_when: None,
                    when: Some("zip_code = '94107'".to_owned()),
                    column_overrides: BTreeMap::from([(
                        "mrn".to_owned(),
                        RowColumnOverride::from(RowColumnOverrideSpec {
                            action: ColumnAction::Redact,
                            key_name: None,
                            transform_params: Some(TransformParams {
                                mask_char: Some("#".to_owned()),
                                keep_last: Some(0),
                                ..Default::default()
                            }),
                            preset_id: None,
                        }),
                    )]),
                }],
                where_filter: None,
            },
            column: Some("mrn".to_owned()),
            row_rule_index: Some(0),
            row_filter: None,
            use_unmasked: false,
            reason: None,
        };

        let valid_resp = execute_policy_preview(&valid_req, &ctx).expect("preview succeeds");
        assert_eq!(valid_resp.columns.len(), 1);
        let col = &valid_resp.columns[0];
        assert_eq!(col.action, ColumnAction::Redact);
        assert!(col.warnings.is_empty(), "warnings: {:?}", col.warnings);
        assert!(!col.samples.is_empty());
        for pair in &col.samples {
            let out = pair.output.as_deref().expect("redacted output");
            assert!(
                out.contains('#') && !out.chars().any(char::is_alphanumeric),
                "expected all alphanumeric chars masked with '#' for keep_last=0, got: {out}"
            );
        }

        // 2. Invalid conditional override in lower-env (`keep` on `phi.direct`) surfaces a
        //    PolicyCompiler warning instead of silently passing.
        let mut forbidden_req = valid_req.clone();
        forbidden_req.table_rule.rows[0].column_overrides.insert(
            "mrn".to_owned(),
            RowColumnOverride::from(ColumnAction::Keep),
        );
        let forbidden_resp =
            execute_policy_preview(&forbidden_req, &ctx).expect("preview returns warnings");
        assert!(
            !forbidden_resp.columns[0].warnings.is_empty(),
            "expected compiler warning for forbidden lower-env keep override"
        );

        // 3. Invalid predicate syntax surfaces a warning.
        let mut bad_pred_req = valid_req.clone();
        bad_pred_req.table_rule.rows[0].when = Some("zip_code === ???".to_owned());
        let bad_pred_resp =
            execute_policy_preview(&bad_pred_req, &ctx).expect("preview returns predicate warning");
        assert!(
            bad_pred_resp.columns[0]
                .warnings
                .iter()
                .any(|w| w.contains("invalid `when` predicate")),
            "expected invalid predicate warning, got: {:?}",
            bad_pred_resp.columns[0].warnings
        );

        // 4. Out-of-bounds row_rule_index is rejected at request validation.
        let mut oob_req = valid_req;
        oob_req.row_rule_index = Some(5);
        assert!(matches!(
            execute_policy_preview(&oob_req, &ctx),
            Err(ServerError::Validation(_))
        ));
    }

    #[test]
    fn row_aligned_preview_filters_source_rows_and_evaluates_link_group_and_row_rules() {
        use crate::models::{PolicyRowRule, ReportedTableSampleRows, RowColumnOverride};

        let mut ctx = sample_context(PolicyEnvironment::LowerEnv);
        ctx.catalog_columns.insert(
            "state".to_owned(),
            CatalogColumnDto {
                id: Uuid::new_v4(),
                name: "state".to_owned(),
                native_type: "char(2)".to_owned(),
                logical_type: "Utf8".to_owned(),
                nullable: false,
                is_primary_key: false,
                ordinal: 5,
                unsupported_reason: None,
                classification_label: Some("public".to_owned()),
                description: None,
            },
        );
        ctx.catalog_classifications
            .insert("state".to_owned(), ClassificationLabel::Public);
        ctx.catalog_columns.insert(
            "first_name".to_owned(),
            CatalogColumnDto {
                id: Uuid::new_v4(),
                name: "first_name".to_owned(),
                native_type: "nvarchar(64)".to_owned(),
                logical_type: "Utf8".to_owned(),
                nullable: false,
                is_primary_key: false,
                ordinal: 6,
                unsupported_reason: None,
                classification_label: Some("phi.direct".to_owned()),
                description: None,
            },
        );
        ctx.catalog_columns.insert(
            "last_name".to_owned(),
            CatalogColumnDto {
                id: Uuid::new_v4(),
                name: "last_name".to_owned(),
                native_type: "nvarchar(64)".to_owned(),
                logical_type: "Utf8".to_owned(),
                nullable: false,
                is_primary_key: false,
                ordinal: 7,
                unsupported_reason: None,
                classification_label: Some("phi.direct".to_owned()),
                description: None,
            },
        );

        let mut rows = Vec::new();
        for i in 0..30 {
            let state = if i % 3 == 0 { "CA" } else { "NY" };
            rows.push(vec![
                Some((10_000 + i).to_string()),
                Some(format!("First{i}")),
                Some(format!("Last{i}")),
                Some(state.to_owned()),
            ]);
        }
        ctx.table_rows = Some(TableCachedRows::from_shared(
            PreviewSampleSource::CatalogMasked,
            Arc::new(StoredTableSampleRows {
                columns: vec![
                    "patient_id".to_owned(),
                    "first_name".to_owned(),
                    "last_name".to_owned(),
                    "state".to_owned(),
                ],
                rows: Sensitive::new(Zeroizing::new(rows)),
            }),
        ));

        let table_rule = PolicyTableRule {
            mode: crate::models::TableMode::DeIdentify,
            incremental: None,
            schema_name: "dbo".to_owned(),
            table_name: "Patients".to_owned(),
            entity_type: Some("patient".to_owned()),
            entity_key_column: Some("patient_id".to_owned()),
            columns: vec![
                PolicyColumnRule {
                    column: "patient_id".to_owned(),
                    output_name: None,
                    classification: Some(ClassificationLabel::Public),
                    action: ColumnAction::Keep,
                    entity_type: None,
                    key_name: None,
                    transform_params: None,
                    preset_id: None,
                    comment: None,
                    fk_override: false,
                    locked_for_children: false,
                },
                PolicyColumnRule {
                    column: "first_name".to_owned(),
                    output_name: None,
                    classification: Some(ClassificationLabel::PhiDirect),
                    action: ColumnAction::Fake,
                    entity_type: None,
                    key_name: Some("patient-key-v1".to_owned()),
                    transform_params: Some(TransformParams {
                        kind: Some(FakeKind::FirstName),
                        link_group: Some("person".to_owned()),
                        ..Default::default()
                    }),
                    preset_id: None,
                    comment: None,
                    fk_override: false,
                    locked_for_children: false,
                },
                PolicyColumnRule {
                    column: "last_name".to_owned(),
                    output_name: None,
                    classification: Some(ClassificationLabel::PhiDirect),
                    action: ColumnAction::Fake,
                    entity_type: None,
                    key_name: Some("patient-key-v1".to_owned()),
                    transform_params: Some(TransformParams {
                        kind: Some(FakeKind::LastName),
                        link_group: Some("person".to_owned()),
                        ..Default::default()
                    }),
                    preset_id: None,
                    comment: None,
                    fk_override: false,
                    locked_for_children: false,
                },
                PolicyColumnRule {
                    column: "state".to_owned(),
                    output_name: None,
                    classification: Some(ClassificationLabel::Public),
                    action: ColumnAction::Keep,
                    entity_type: None,
                    key_name: None,
                    transform_params: None,
                    preset_id: None,
                    comment: None,
                    fk_override: false,
                    locked_for_children: false,
                },
            ],
            rows: vec![
                PolicyRowRule {
                    exclude_when: Some("patient_id = 10000".to_owned()),
                    when: None,
                    column_overrides: BTreeMap::new(),
                },
                PolicyRowRule {
                    exclude_when: None,
                    when: Some("patient_id = 10003".to_owned()),
                    column_overrides: BTreeMap::from([(
                        "last_name".to_owned(),
                        RowColumnOverride::Action(ColumnAction::Null),
                    )]),
                },
            ],
            where_filter: None,
        };

        let req = PolicyPreviewRequest {
            snapshot_id: ctx.snapshot_id,
            table_rule: table_rule.clone(),
            column: None,
            row_rule_index: None,
            row_filter: Some("state = 'CA'".to_owned()),
            use_unmasked: false,
            reason: None,
        };

        let resp = execute_policy_preview(&req, &ctx).expect("row-aligned preview succeeds");
        // Capped at MAX_PREVIEW_ROWS (25), of which indices 0,3,6,9,12,15,18,21,24 (9 rows) are CA.
        assert_eq!(resp.total_cached_rows, MAX_PREVIEW_ROWS);
        assert_eq!(resp.matched_rows, 9);
        assert_eq!(resp.rows.len(), 9);
        assert_eq!(resp.sample_source, PreviewSampleSource::CatalogMasked);

        // Row 0 (`patient_id = 10000`) is marked excluded by `exclude_when`.
        assert!(resp.rows[0].excluded);
        assert!(!resp.rows[1].excluded);

        // Row 1 (`patient_id = 10003`) has `last_name` overridden to `null`.
        let overridden_cell = resp.rows[1].cells.get("last_name").expect("last_name cell");
        assert!(overridden_cell.overridden);
        assert_eq!(overridden_cell.output, None);

        // Debug redaction: sample values never leak into Debug output.
        let debug_resp = format!("{resp:?}");
        assert!(!debug_resp.contains("First0"), "leaked input: {debug_resp}");
        let debug_ctx = format!("{ctx:?}");
        assert!(!debug_ctx.contains("First0"), "leaked ctx: {debug_ctx}");
        let reported = ReportedTableSampleRows {
            table_ref: "dbo.Patients".to_owned(),
            columns: vec!["first_name".to_owned()],
            masked_rows: vec![vec![Some("SecretSampleVal".to_owned())]],
        };
        let debug_rep = format!("{reported:?}");
        assert!(
            !debug_rep.contains("SecretSampleVal"),
            "leaked reported row: {debug_rep}"
        );

        // Invalid row_filter syntax returns typed InvalidRowFilter error.
        let mut bad_req = req;
        bad_req.row_filter = Some("state = 'CA".to_owned());
        let bad_err = execute_policy_preview(&bad_req, &ctx)
            .expect_err("malformed row_filter must return InvalidRowFilter");
        assert!(matches!(bad_err, ServerError::InvalidRowFilter(_)));
        assert_eq!(bad_err.code(), "invalid_row_filter");

        // Synthetic fallback when table_rows is None.
        let mut synth_ctx = sample_context(PolicyEnvironment::LowerEnv);
        synth_ctx.table_rows = None;
        let synth_req = PolicyPreviewRequest {
            snapshot_id: synth_ctx.snapshot_id,
            table_rule,
            column: None,
            row_rule_index: None,
            row_filter: None,
            use_unmasked: false,
            reason: None,
        };
        let synth_resp =
            execute_policy_preview(&synth_req, &synth_ctx).expect("synthetic preview succeeds");
        assert_eq!(synth_resp.sample_source, PreviewSampleSource::Synthetic);
        assert!(!synth_resp.rows.is_empty());
    }

    #[test]
    fn preview_executes_character_substitution_rule() {
        let ctx = sample_context(PolicyEnvironment::LowerEnv);
        let sub_req = PolicyPreviewRequest {
            snapshot_id: ctx.snapshot_id,
            table_rule: PolicyTableRule {
                mode: crate::models::TableMode::DeIdentify,
                incremental: None,
                where_filter: None,
                schema_name: "dbo".to_owned(),
                table_name: "Patients".to_owned(),
                entity_type: Some("patient".to_owned()),
                entity_key_column: Some("patient_id".to_owned()),
                columns: vec![PolicyColumnRule {
                    column: "mrn".to_owned(),
                    output_name: None,
                    classification: Some(ClassificationLabel::PhiDirect),
                    action: ColumnAction::CharacterSubstitution,
                    entity_type: None,
                    key_name: Some("patient-mrn-key".to_owned()),
                    transform_params: Some(TransformParams {
                        preserve_case: Some(true),
                        ..Default::default()
                    }),
                    preset_id: None,
                    comment: None,
                    fk_override: false,
                    locked_for_children: false,
                }],
                rows: Vec::new(),
            },
            column: Some("mrn".to_owned()),
            row_rule_index: None,
            row_filter: None,
            use_unmasked: false,
            reason: None,
        };

        let first = execute_policy_preview(&sub_req, &ctx)
            .expect("character_substitution preview succeeds");
        let second = execute_policy_preview(&sub_req, &ctx)
            .expect("second character_substitution preview succeeds");
        assert!(
            first.columns[0].warnings.is_empty(),
            "warnings: {:?}",
            first.columns[0].warnings
        );
        assert_eq!(first.columns[0].samples, second.columns[0].samples);
        assert!(!first.columns[0].samples.is_empty());
        for sample in &first.columns[0].samples {
            if let Some(trans) = &sample.output {
                let orig = &sample.input;
                assert_eq!(orig.chars().count(), trans.chars().count());
                for (o, t) in orig.chars().zip(trans.chars()) {
                    if o.is_ascii_uppercase() {
                        assert!(t.is_ascii_uppercase());
                    } else if o.is_ascii_lowercase() {
                        assert!(t.is_ascii_lowercase());
                    } else if o.is_ascii_digit() {
                        assert!(t.is_ascii_digit());
                    } else if !o.is_alphabetic() && !o.is_numeric() {
                        assert_eq!(o, t);
                    }
                }
            }
        }
    }

    #[test]
    fn preview_executes_character_scramble_and_regex_mask_rules() {
        use crate::models::{NoMatchFallback, RegexCaptureGroupParam, RegexRuleParam};

        let ctx = sample_context(PolicyEnvironment::LowerEnv);

        // 1. Consistent keyed character_scramble produces deterministic class-preserving output.
        let scramble_req = PolicyPreviewRequest {
            snapshot_id: ctx.snapshot_id,
            table_rule: PolicyTableRule {
                mode: crate::models::TableMode::DeIdentify,
                incremental: None,
                schema_name: "dbo".to_owned(),
                table_name: "Patients".to_owned(),
                entity_type: Some("patient".to_owned()),
                entity_key_column: Some("patient_id".to_owned()),
                columns: vec![PolicyColumnRule {
                    column: "mrn".to_owned(),
                    output_name: None,
                    classification: Some(ClassificationLabel::PhiDirect),
                    action: ColumnAction::CharacterScramble,
                    entity_type: None,
                    key_name: Some("patient-mrn-key".to_owned()),
                    transform_params: Some(TransformParams {
                        preserve_case: Some(true),
                        consistent: Some(true),
                        ..Default::default()
                    }),
                    preset_id: None,
                    comment: None,
                    fk_override: false,
                    locked_for_children: false,
                }],
                rows: Vec::new(),
                where_filter: None,
            },
            column: Some("mrn".to_owned()),
            row_rule_index: None,
            row_filter: None,
            use_unmasked: false,
            reason: None,
        };
        let resp_a = execute_policy_preview(&scramble_req, &ctx)
            .expect("character_scramble preview succeeds");
        let resp_b = execute_policy_preview(&scramble_req, &ctx)
            .expect("second character_scramble preview succeeds");
        assert!(
            resp_a.columns[0].warnings.is_empty(),
            "warnings: {:?}",
            resp_a.columns[0].warnings
        );
        assert_eq!(resp_a.columns[0].samples, resp_b.columns[0].samples);
        assert_eq!(resp_a.columns[0].samples.len(), 3);

        // 2. regex_mask with two capture groups (character_scramble + redact) masks synthetic
        //    ProductId:123-BuyerId:234 samples cleanly.
        let regex_req = PolicyPreviewRequest {
            snapshot_id: ctx.snapshot_id,
            table_rule: PolicyTableRule {
                mode: crate::models::TableMode::DeIdentify,
                incremental: None,
                schema_name: "dbo".to_owned(),
                table_name: "Patients".to_owned(),
                entity_type: Some("patient".to_owned()),
                entity_key_column: Some("patient_id".to_owned()),
                columns: vec![PolicyColumnRule {
                    column: "composite_id".to_owned(),
                    output_name: None,
                    classification: Some(ClassificationLabel::PhiDirect),
                    action: ColumnAction::RegexMask,
                    entity_type: None,
                    key_name: None,
                    transform_params: Some(TransformParams {
                        regex_rules: Some(vec![RegexRuleParam {
                            pattern: r"^ProductId:([0-9]{3})-BuyerId:([0-9]{3})$".to_owned(),
                            groups: vec![
                                RegexCaptureGroupParam {
                                    action: ColumnAction::CharacterScramble,
                                    key_name: None,
                                    transform_params: Some(Box::new(TransformParams {
                                        preserve_case: Some(true),
                                        ..Default::default()
                                    })),
                                },
                                RegexCaptureGroupParam {
                                    action: ColumnAction::Redact,
                                    key_name: None,
                                    transform_params: Some(Box::new(TransformParams {
                                        mask_char: Some("*".to_owned()),
                                        keep_last: Some(0),
                                        ..Default::default()
                                    })),
                                },
                            ],
                        }]),
                        replace_all: Some(true),
                        on_no_match: Some(NoMatchFallback::Null),
                        ..Default::default()
                    }),
                    preset_id: None,
                    comment: None,
                    fk_override: false,
                    locked_for_children: false,
                }],
                rows: Vec::new(),
                where_filter: None,
            },
            column: Some("composite_id".to_owned()),
            row_rule_index: None,
            row_filter: None,
            use_unmasked: false,
            reason: None,
        };
        let regex_resp =
            execute_policy_preview(&regex_req, &ctx).expect("regex_mask preview succeeds");
        let regex_col = &regex_resp.columns[0];
        assert!(
            regex_col.warnings.is_empty(),
            "warnings: {:?}",
            regex_col.warnings
        );
        assert_eq!(regex_col.samples.len(), 5);
        for sample in &regex_col.samples {
            let out = sample.output.as_deref().expect("regex_mask output");
            assert!(out.starts_with("ProductId:"), "got: {out}");
            assert!(out.ends_with("-BuyerId:***"), "got: {out}");
        }
    }

    #[test]
    fn preview_executes_find_and_replace_rule() {
        let mut far_ctx = sample_context(PolicyEnvironment::LowerEnv);
        far_ctx.catalog_columns.insert(
            "webhook_url".to_owned(),
            CatalogColumnDto {
                id: Uuid::new_v4(),
                ordinal: 4,
                name: "webhook_url".to_owned(),
                native_type: "varchar(255)".to_owned(),
                logical_type: "utf8".to_owned(),
                nullable: true,
                is_primary_key: false,
                unsupported_reason: None,
                classification_label: Some("confidential".to_owned()),
                description: None,
            },
        );
        far_ctx
            .catalog_classifications
            .insert("webhook_url".to_owned(), ClassificationLabel::Confidential);
        far_ctx.column_samples.insert(
            "webhook_url".to_owned(),
            ColumnCachedSamples {
                source: PreviewSampleSource::CatalogMasked,
                values: Sensitive::new(Zeroizing::new(vec![
                    "https://prod.example.test/hooks".to_owned(),
                    "https://partner.example.org/events".to_owned(),
                ])),
            },
        );
        let far_req = PolicyPreviewRequest {
            snapshot_id: far_ctx.snapshot_id,
            table_rule: PolicyTableRule {
                mode: crate::models::TableMode::DeIdentify,
                incremental: None,
                schema_name: "dbo".to_owned(),
                table_name: "Patients".to_owned(),
                entity_type: Some("patient".to_owned()),
                entity_key_column: Some("patient_id".to_owned()),
                columns: vec![PolicyColumnRule {
                    column: "webhook_url".to_owned(),
                    output_name: None,
                    classification: Some(ClassificationLabel::Confidential),
                    action: ColumnAction::FindAndReplace,
                    entity_type: None,
                    key_name: None,
                    transform_params: Some(TransformParams {
                        find: Some("prod.example.test".to_owned()),
                        replace: Some("staging.example.test".to_owned()),
                        use_regex: Some(false),
                        ..Default::default()
                    }),
                    preset_id: None,
                    comment: None,
                    fk_override: false,
                    locked_for_children: false,
                }],
                rows: Vec::new(),
                where_filter: None,
            },
            column: Some("webhook_url".to_owned()),
            row_rule_index: None,
            row_filter: None,
            use_unmasked: false,
            reason: None,
        };
        let far_resp =
            execute_policy_preview(&far_req, &far_ctx).expect("find_and_replace preview succeeds");
        let far_col = &far_resp.columns[0];
        assert!(
            far_col.warnings.is_empty(),
            "warnings: {:?}",
            far_col.warnings
        );
        assert_eq!(far_col.samples.len(), 2);
        assert_eq!(
            far_col.samples[0].output.as_deref(),
            Some("https://staging.example.test/hooks")
        );
        assert_eq!(
            far_col.samples[1].output.as_deref(),
            Some("https://partner.example.org/events")
        );
    }

    fn wide_table_preview_fixture() -> (PolicyPreviewRequest, PolicyPreviewContext) {
        use crate::models::{PolicyRowRule, RowColumnOverride, RowColumnOverrideSpec};

        let mut catalog_columns = BTreeMap::new();
        let mut catalog_classifications = BTreeMap::new();
        let mut columns = Vec::with_capacity(MAX_PREVIEW_COLUMNS);

        for i in 0..MAX_PREVIEW_COLUMNS {
            let name = format!("col_{i:02}");
            let (native_type, logical_type, class_str, class_label, action, key_name) = match i % 4
            {
                0 => (
                    "varchar(64)",
                    "utf8",
                    "phi.direct",
                    ClassificationLabel::PhiDirect,
                    ColumnAction::Tokenize,
                    Some("wide-tok-key".to_owned()),
                ),
                1 => (
                    "varchar(64)",
                    "utf8",
                    "phi.quasi",
                    ClassificationLabel::PhiQuasi,
                    ColumnAction::Redact,
                    None,
                ),
                2 => (
                    "bigint",
                    "int64",
                    "phi.quasi",
                    ClassificationLabel::PhiQuasi,
                    ColumnAction::Generalize,
                    None,
                ),
                _ => (
                    "varchar(64)",
                    "utf8",
                    "public",
                    ClassificationLabel::Public,
                    ColumnAction::Keep,
                    None,
                ),
            };
            catalog_columns.insert(
                name.clone(),
                CatalogColumnDto {
                    id: Uuid::from_u128(0x1000 + i as u128),
                    ordinal: u32::try_from(i).unwrap_or(0),
                    name: name.clone(),
                    native_type: native_type.to_owned(),
                    logical_type: logical_type.to_owned(),
                    nullable: i != 0,
                    is_primary_key: i == 0,
                    unsupported_reason: None,
                    classification_label: Some(class_str.to_owned()),
                    description: None,
                },
            );
            catalog_classifications.insert(name.clone(), class_label);
            columns.push(PolicyColumnRule {
                column: name,
                output_name: None,
                classification: Some(class_label),
                action,
                entity_type: None,
                key_name,
                transform_params: None,
                preset_id: None,
                comment: None,
                fk_override: false,
                locked_for_children: false,
            });
        }

        let mut rows = Vec::with_capacity(8);
        for r in 0..8 {
            let filter_col = format!("col_{:02}", (r * 4) + 3);
            let target_col = format!("col_{:02}", (r * 4) + 1);
            if r % 2 == 0 {
                rows.push(PolicyRowRule {
                    exclude_when: Some(format!("{filter_col} = 'excluded_{r}'")),
                    when: None,
                    column_overrides: BTreeMap::new(),
                });
            } else {
                rows.push(PolicyRowRule {
                    exclude_when: None,
                    when: Some(format!("{filter_col} = 'override_{r}'")),
                    column_overrides: BTreeMap::from([(
                        target_col,
                        RowColumnOverride::from(RowColumnOverrideSpec {
                            action: ColumnAction::Redact,
                            key_name: None,
                            transform_params: Some(TransformParams {
                                mask_char: Some("*".to_owned()),
                                keep_last: Some(0),
                                ..Default::default()
                            }),
                            preset_id: None,
                        }),
                    )]),
                });
            }
        }

        let ctx = PolicyPreviewContext {
            policy_id: Uuid::from_u128(0x2222_3333_4444_5555_6666_7777_8888_9999),
            environment: PolicyEnvironment::LowerEnv,
            snapshot_id: Some(Uuid::from_u128(0xbbbb_cccc_dddd_eeee_ffff_0000_1111_2222)),
            catalog_columns,
            catalog_classifications,
            column_samples: BTreeMap::new(),
            table_rows: None,
            audit_entry_id: None,
        };

        let req = PolicyPreviewRequest {
            snapshot_id: ctx.snapshot_id,
            table_rule: PolicyTableRule {
                mode: crate::models::TableMode::DeIdentify,
                incremental: None,
                schema_name: "dbo".to_owned(),
                table_name: "WidePatients".to_owned(),
                entity_type: Some("patient".to_owned()),
                entity_key_column: Some("col_00".to_owned()),
                columns,
                rows,
                where_filter: None,
            },
            column: None,
            row_rule_index: None,
            row_filter: None,
            use_unmasked: false,
            reason: None,
        };

        (req, ctx)
    }

    fn reset_preview_compile_calls() {
        PREVIEW_COMPILE_CALLS.with(|calls| calls.set(0));
    }

    fn preview_compile_calls() -> usize {
        PREVIEW_COMPILE_CALLS.with(std::cell::Cell::get)
    }

    #[test]
    fn wide_table_valid_preview_compiles_policy_once() {
        let (req, ctx) = wide_table_preview_fixture();
        reset_preview_compile_calls();

        let resp = execute_policy_preview(&req, &ctx).expect("wide preview succeeds");
        assert_eq!(resp.columns.len(), MAX_PREVIEW_COLUMNS);
        for col in &resp.columns {
            assert!(
                col.warnings.is_empty(),
                "col {} warnings: {:?}",
                col.column,
                col.warnings
            );
        }
        assert_eq!(
            preview_compile_calls(),
            1,
            "valid 64-column preview must invoke PolicyCompiler::compile_preview exactly once"
        );
    }

    #[test]
    fn hoisted_compiler_preserves_per_column_error_attribution_for_invalid_drafts() {
        let ctx = sample_context(PolicyEnvironment::LowerEnv);

        // Table with two invalid columns (`mrn` Keep on PhiDirect and `unclassified_col` missing
        // a classification) plus one valid column (`zip_code`).
        let req = PolicyPreviewRequest {
            snapshot_id: ctx.snapshot_id,
            table_rule: PolicyTableRule {
                mode: crate::models::TableMode::DeIdentify,
                incremental: None,
                schema_name: "dbo".to_owned(),
                table_name: "Patients".to_owned(),
                entity_type: Some("patient".to_owned()),
                entity_key_column: Some("patient_id".to_owned()),
                columns: vec![
                    PolicyColumnRule {
                        column: "mrn".to_owned(),
                        output_name: None,
                        classification: Some(ClassificationLabel::PhiDirect),
                        action: ColumnAction::Keep,
                        entity_type: None,
                        key_name: None,
                        transform_params: None,
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    },
                    PolicyColumnRule {
                        column: "unclassified_col".to_owned(),
                        output_name: None,
                        classification: None,
                        action: ColumnAction::Redact,
                        entity_type: None,
                        key_name: None,
                        transform_params: None,
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    },
                    PolicyColumnRule {
                        column: "zip_code".to_owned(),
                        output_name: None,
                        classification: Some(ClassificationLabel::PhiQuasi),
                        action: ColumnAction::Generalize,
                        entity_type: None,
                        key_name: None,
                        transform_params: None,
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    },
                ],
                rows: Vec::new(),
                where_filter: None,
            },
            column: None,
            row_rule_index: None,
            row_filter: None,
            use_unmasked: false,
            reason: None,
        };

        let resp = execute_policy_preview(&req, &ctx).expect("preview succeeds");
        assert_eq!(resp.columns.len(), 3);

        let mrn = &resp.columns[0];
        assert!(
            mrn.warnings
                .iter()
                .any(|w| w.contains("`mrn`") && w.contains("forbids")),
            "expected mrn-specific lower-env warning, got: {:?}",
            mrn.warnings
        );

        let unclassified = &resp.columns[1];
        assert!(
            unclassified
                .warnings
                .iter()
                .any(|w| w.contains("`unclassified_col`")),
            "expected unclassified_col-specific warning, got: {:?}",
            unclassified.warnings
        );
    }

    #[test]
    fn hoisted_compiler_handles_invalid_row_predicates_and_empty_catalog_guard() {
        use crate::models::{PolicyRowRule, RowColumnOverride, RowColumnOverrideSpec};

        let ctx = sample_context(PolicyEnvironment::LowerEnv);
        let make_req = |row_rule_index: Option<usize>| PolicyPreviewRequest {
            snapshot_id: ctx.snapshot_id,
            table_rule: PolicyTableRule {
                mode: crate::models::TableMode::DeIdentify,
                incremental: None,
                schema_name: "dbo".to_owned(),
                table_name: "Patients".to_owned(),
                entity_type: Some("patient".to_owned()),
                entity_key_column: Some("patient_id".to_owned()),
                columns: vec![
                    PolicyColumnRule {
                        column: "mrn".to_owned(),
                        output_name: None,
                        classification: Some(ClassificationLabel::PhiDirect),
                        action: ColumnAction::Tokenize,
                        entity_type: None,
                        key_name: Some("patient-mrn-key".to_owned()),
                        transform_params: None,
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    },
                    PolicyColumnRule {
                        column: "zip_code".to_owned(),
                        output_name: None,
                        classification: Some(ClassificationLabel::PhiQuasi),
                        action: ColumnAction::Generalize,
                        entity_type: None,
                        key_name: None,
                        transform_params: None,
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    },
                ],
                rows: vec![
                    PolicyRowRule {
                        exclude_when: Some("invalid === syntax".to_owned()),
                        when: None,
                        column_overrides: BTreeMap::new(),
                    },
                    PolicyRowRule {
                        exclude_when: None,
                        when: None,
                        column_overrides: BTreeMap::from([(
                            "mrn".to_owned(),
                            RowColumnOverride::from(RowColumnOverrideSpec {
                                action: ColumnAction::Redact,
                                key_name: None,
                                transform_params: None,
                                preset_id: None,
                            }),
                        )]),
                    },
                    PolicyRowRule {
                        exclude_when: None,
                        when: Some("bad_when === syntax".to_owned()),
                        column_overrides: BTreeMap::from([(
                            "zip_code".to_owned(),
                            RowColumnOverride::from(RowColumnOverrideSpec {
                                action: ColumnAction::Null,
                                key_name: None,
                                transform_params: None,
                                preset_id: None,
                            }),
                        )]),
                    },
                ],
                where_filter: None,
            },
            column: None,
            row_rule_index,
            row_filter: None,
            use_unmasked: false,
            reason: None,
        };

        // Non-empty catalog: invalid exclude_when applies to all columns; missing/invalid `when`
        // applies only to the overridden column when row_rule_index is None.
        reset_preview_compile_calls();
        let resp = execute_policy_preview(&make_req(None), &ctx).expect("preview succeeds");
        assert_eq!(preview_compile_calls(), 1);
        let mrn_warnings = &resp.columns[0].warnings;
        let zip_warnings = &resp.columns[1].warnings;

        assert!(
            mrn_warnings
                .iter()
                .any(|w| w.starts_with("Row rule #1 invalid `exclude_when` predicate:"))
        );
        assert!(
            mrn_warnings
                .iter()
                .any(|w| w == "Row rule #2 conditional override is missing a `when` predicate")
        );
        assert!(
            !mrn_warnings
                .iter()
                .any(|w| w.contains("Row rule #3 invalid `when` predicate"))
        );

        assert!(
            zip_warnings
                .iter()
                .any(|w| w.starts_with("Row rule #1 invalid `exclude_when` predicate:"))
        );
        assert!(
            !zip_warnings
                .iter()
                .any(|w| w.contains("Row rule #2 conditional override is missing"))
        );
        assert!(
            zip_warnings
                .iter()
                .any(|w| w.starts_with("Row rule #3 invalid `when` predicate:"))
        );

        // Selecting row_rule_index = Some(2) propagates Row rule #3's invalid `when` to all columns.
        let resp_selected =
            execute_policy_preview(&make_req(Some(2)), &ctx).expect("preview succeeds");
        assert!(
            resp_selected.columns[0]
                .warnings
                .iter()
                .any(|w| w.starts_with("Row rule #3 invalid `when` predicate:")),
            "expected selected row rule warning on mrn, got: {:?}",
            resp_selected.columns[0].warnings
        );

        // Empty catalog_columns skips `exclude_when` unless that row rule is selected.
        let mut empty_cat_ctx = sample_context(PolicyEnvironment::LowerEnv);
        empty_cat_ctx.catalog_columns.clear();
        let resp_empty_cat =
            execute_policy_preview(&make_req(None), &empty_cat_ctx).expect("preview succeeds");
        assert!(
            !resp_empty_cat.columns[0]
                .warnings
                .iter()
                .any(|w| w.contains("exclude_when")),
            "empty catalog should skip unselected exclude_when, got: {:?}",
            resp_empty_cat.columns[0].warnings
        );
        let resp_empty_cat_selected =
            execute_policy_preview(&make_req(Some(0)), &empty_cat_ctx).expect("preview succeeds");
        assert!(
            resp_empty_cat_selected.columns[0]
                .warnings
                .iter()
                .any(|w| w.starts_with("Row rule #1 invalid `exclude_when` predicate:")),
            "selected exclude_when should still warn on empty catalog, got: {:?}",
            resp_empty_cat_selected.columns[0].warnings
        );
    }

    #[test]
    fn hoisted_compiler_isolates_conditional_override_errors_and_handles_all_drop() {
        use crate::models::{PolicyRowRule, RowColumnOverride, RowColumnOverrideSpec};

        let ctx = sample_context(PolicyEnvironment::LowerEnv);
        let table_rule = PolicyTableRule {
            mode: crate::models::TableMode::DeIdentify,
            incremental: None,
            schema_name: "dbo".to_owned(),
            table_name: "Patients".to_owned(),
            entity_type: Some("patient".to_owned()),
            entity_key_column: Some("patient_id".to_owned()),
            columns: vec![
                PolicyColumnRule {
                    column: "mrn".to_owned(),
                    output_name: None,
                    classification: Some(ClassificationLabel::PhiDirect),
                    action: ColumnAction::Tokenize,
                    entity_type: None,
                    key_name: Some("patient-mrn-key".to_owned()),
                    transform_params: None,
                    preset_id: None,
                    comment: None,
                    fk_override: false,
                    locked_for_children: false,
                },
                PolicyColumnRule {
                    column: "zip_code".to_owned(),
                    output_name: None,
                    classification: Some(ClassificationLabel::PhiQuasi),
                    action: ColumnAction::Generalize,
                    entity_type: None,
                    key_name: None,
                    transform_params: None,
                    preset_id: None,
                    comment: None,
                    fk_override: false,
                    locked_for_children: false,
                },
            ],
            rows: vec![PolicyRowRule {
                exclude_when: None,
                when: Some("zip_code = '94107'".to_owned()),
                column_overrides: BTreeMap::from([(
                    "zip_code".to_owned(),
                    RowColumnOverride::from(RowColumnOverrideSpec {
                        action: ColumnAction::Drop,
                        key_name: None,
                        transform_params: None,
                        preset_id: None,
                    }),
                )]),
            }],
            where_filter: None,
        };

        // Full-table preview: fast-path fails on zip_code's Drop override, fallback attributes the
        // error only to zip_code and leaves mrn warning-free.
        let full_req = PolicyPreviewRequest {
            snapshot_id: ctx.snapshot_id,
            table_rule: table_rule.clone(),
            column: None,
            row_rule_index: None,
            row_filter: None,
            use_unmasked: false,
            reason: None,
        };
        let full_resp = execute_policy_preview(&full_req, &ctx).expect("full preview succeeds");
        assert!(
            full_resp.columns[0].warnings.is_empty(),
            "mrn should not receive zip_code override error: {:?}",
            full_resp.columns[0].warnings
        );
        assert!(
            full_resp.columns[1]
                .warnings
                .iter()
                .any(|w| w.contains("cannot use `drop`")),
            "zip_code should receive conditional drop error: {:?}",
            full_resp.columns[1].warnings
        );

        // Single-column preview for `mrn` also stays warning-free and compiles only once.
        let single_req = PolicyPreviewRequest {
            snapshot_id: ctx.snapshot_id,
            table_rule,
            column: Some("mrn".to_owned()),
            row_rule_index: None,
            row_filter: None,
            use_unmasked: false,
            reason: None,
        };
        reset_preview_compile_calls();
        let single_resp =
            execute_policy_preview(&single_req, &ctx).expect("single preview succeeds");
        assert_eq!(preview_compile_calls(), 1);
        assert!(
            single_resp.columns[0].warnings.is_empty(),
            "single-column mrn preview warnings: {:?}",
            single_resp.columns[0].warnings
        );

        // All-Drop table emits EmptyOutput warning on every column.
        let all_drop_req = PolicyPreviewRequest {
            snapshot_id: ctx.snapshot_id,
            table_rule: PolicyTableRule {
                mode: crate::models::TableMode::DeIdentify,
                incremental: None,
                schema_name: "dbo".to_owned(),
                table_name: "Patients".to_owned(),
                entity_type: None,
                entity_key_column: None,
                columns: vec![
                    PolicyColumnRule {
                        column: "mrn".to_owned(),
                        output_name: None,
                        classification: Some(ClassificationLabel::PhiDirect),
                        action: ColumnAction::Drop,
                        entity_type: None,
                        key_name: None,
                        transform_params: None,
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    },
                    PolicyColumnRule {
                        column: "zip_code".to_owned(),
                        output_name: None,
                        classification: Some(ClassificationLabel::PhiQuasi),
                        action: ColumnAction::Drop,
                        entity_type: None,
                        key_name: None,
                        transform_params: None,
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    },
                ],
                rows: Vec::new(),
                where_filter: None,
            },
            column: None,
            row_rule_index: None,
            row_filter: None,
            use_unmasked: false,
            reason: None,
        };
        let all_drop_resp =
            execute_policy_preview(&all_drop_req, &ctx).expect("all-drop preview succeeds");
        for col in &all_drop_resp.columns {
            assert!(
                !col.warnings.is_empty(),
                "expected EmptyOutput warning on all-drop column {}",
                col.column
            );
        }
    }

    fn assert_single_and_row_aligned_column_parity(
        single_ctx: &PolicyPreviewContext,
        row_aligned_ctx: &PolicyPreviewContext,
        req: &PolicyPreviewRequest,
    ) -> ColumnPreviewResult {
        assert!(
            req.column.is_some(),
            "parity helper expects single-column request"
        );
        assert!(
            single_ctx.table_rows.is_none(),
            "single_ctx must route through preview_single_column"
        );
        assert!(
            row_aligned_ctx
                .table_rows
                .as_ref()
                .is_some_and(|t| !t.rows().is_empty()),
            "row_aligned_ctx must route through execute_row_aligned_preview"
        );

        let single_resp =
            execute_policy_preview(req, single_ctx).expect("single-column preview succeeds");
        let row_aligned_resp =
            execute_policy_preview(req, row_aligned_ctx).expect("row-aligned preview succeeds");

        assert_eq!(single_resp.columns.len(), 1);
        assert_eq!(row_aligned_resp.columns.len(), 1);
        let single_col = &single_resp.columns[0];
        let row_col = &row_aligned_resp.columns[0];

        assert_eq!(single_col.column, row_col.column);
        assert_eq!(single_col.action, row_col.action);
        assert_eq!(single_col.classification, row_col.classification);
        assert_eq!(single_col.logical_type, row_col.logical_type);
        assert_eq!(single_col.key_name, row_col.key_name);
        assert_eq!(single_col.dropped, row_col.dropped);
        assert_eq!(
            single_col.warnings, row_col.warnings,
            "single-column and row-aligned warnings must match in content and order"
        );

        single_col.clone()
    }

    fn with_table_rows_for_column(
        mut ctx: PolicyPreviewContext,
        column: &str,
        values: &[&str],
    ) -> PolicyPreviewContext {
        ctx.table_rows = Some(TableCachedRows::from_shared(
            PreviewSampleSource::CatalogMasked,
            Arc::new(StoredTableSampleRows {
                columns: vec![column.to_owned()],
                rows: Sensitive::new(Zeroizing::new(
                    values.iter().map(|v| vec![Some((*v).to_owned())]).collect(),
                )),
            }),
        ));
        ctx
    }

    #[test]
    fn single_and_row_aligned_preview_match_classification_conflict_and_fallback_key() {
        let single_ctx = sample_context(PolicyEnvironment::LowerEnv);
        let row_aligned_ctx = with_table_rows_for_column(
            sample_context(PolicyEnvironment::LowerEnv),
            "mrn",
            &["MRN-****-4821", "MRN-****-1094", "MRN-****-7732"],
        );

        let req = PolicyPreviewRequest {
            snapshot_id: single_ctx.snapshot_id,
            table_rule: PolicyTableRule {
                mode: crate::models::TableMode::DeIdentify,
                incremental: None,
                schema_name: "dbo".to_owned(),
                table_name: "Patients".to_owned(),
                entity_type: Some("patient".to_owned()),
                entity_key_column: None,
                columns: vec![PolicyColumnRule {
                    column: "mrn".to_owned(),
                    output_name: None,
                    classification: Some(ClassificationLabel::Public),
                    action: ColumnAction::Tokenize,
                    entity_type: None,
                    key_name: None,
                    transform_params: None,
                    preset_id: None,
                    comment: None,
                    fk_override: false,
                    locked_for_children: false,
                }],
                rows: Vec::new(),
                where_filter: None,
            },
            column: Some("mrn".to_owned()),
            row_rule_index: None,
            row_filter: None,
            use_unmasked: false,
            reason: None,
        };

        let col = assert_single_and_row_aligned_column_parity(&single_ctx, &row_aligned_ctx, &req);
        assert_eq!(col.classification, Some(ClassificationLabel::PhiDirect));
        assert_eq!(col.key_name.as_deref(), Some(DEFAULT_PREVIEW_KEY_NAME));
        assert_eq!(
            col.warnings,
            vec![
                "lower-env classification `public` conflicts with reviewed catalog classification `phi.direct`".to_owned(),
                format!(
                    "Action `tokenize` on `dbo.Patients.mrn` has no `key_name`; previewing with ephemeral fallback key `{DEFAULT_PREVIEW_KEY_NAME}`"
                ),
            ]
        );
    }

    #[test]
    fn single_and_row_aligned_preview_match_override_key_warnings_and_explicit_key() {
        use crate::models::{PolicyRowRule, RowColumnOverride, RowColumnOverrideSpec};

        let single_ctx = sample_context(PolicyEnvironment::LowerEnv);
        let row_aligned_ctx = with_table_rows_for_column(
            sample_context(PolicyEnvironment::LowerEnv),
            "mrn",
            &["MRN-****-4821", "MRN-****-1094", "MRN-****-7732"],
        );

        let base_col = PolicyColumnRule {
            column: "mrn".to_owned(),
            output_name: None,
            classification: Some(ClassificationLabel::PhiDirect),
            action: ColumnAction::Tokenize,
            entity_type: None,
            key_name: None,
            transform_params: None,
            preset_id: None,
            comment: None,
            fk_override: false,
            locked_for_children: false,
        };

        // Row rule 0: override with no key_name emits conditional override fallback warning
        // (and suppresses the base-action fallback warning).
        // Row rule 1: override with explicit key_name emits no fallback warning.
        let table_rule = PolicyTableRule {
            mode: crate::models::TableMode::DeIdentify,
            incremental: None,
            schema_name: "dbo".to_owned(),
            table_name: "Patients".to_owned(),
            entity_type: Some("patient".to_owned()),
            entity_key_column: None,
            columns: vec![base_col],
            rows: vec![
                PolicyRowRule {
                    exclude_when: None,
                    when: Some("mrn = 'MRN-****-4821'".to_owned()),
                    column_overrides: BTreeMap::from([(
                        "mrn".to_owned(),
                        RowColumnOverride::from(RowColumnOverrideSpec {
                            action: ColumnAction::Tokenize,
                            key_name: None,
                            transform_params: None,
                            preset_id: None,
                        }),
                    )]),
                },
                PolicyRowRule {
                    exclude_when: None,
                    when: Some("mrn = 'MRN-****-4821'".to_owned()),
                    column_overrides: BTreeMap::from([(
                        "mrn".to_owned(),
                        RowColumnOverride::from(RowColumnOverrideSpec {
                            action: ColumnAction::Tokenize,
                            key_name: Some("override-mrn-key".to_owned()),
                            transform_params: None,
                            preset_id: None,
                        }),
                    )]),
                },
            ],
            where_filter: None,
        };

        let fallback_override_req = PolicyPreviewRequest {
            snapshot_id: single_ctx.snapshot_id,
            table_rule: table_rule.clone(),
            column: Some("mrn".to_owned()),
            row_rule_index: Some(0),
            row_filter: None,
            use_unmasked: false,
            reason: None,
        };
        let fallback_col = assert_single_and_row_aligned_column_parity(
            &single_ctx,
            &row_aligned_ctx,
            &fallback_override_req,
        );
        assert_eq!(
            fallback_col.key_name.as_deref(),
            Some(DEFAULT_PREVIEW_KEY_NAME)
        );
        assert_eq!(
            fallback_col.warnings,
            vec![format!(
                "Conditional override `tokenize` on `dbo.Patients.mrn` has no `key_name`; previewing with ephemeral fallback key `{DEFAULT_PREVIEW_KEY_NAME}`"
            )]
        );

        let explicit_override_req = PolicyPreviewRequest {
            snapshot_id: single_ctx.snapshot_id,
            table_rule,
            column: Some("mrn".to_owned()),
            row_rule_index: Some(1),
            row_filter: None,
            use_unmasked: false,
            reason: None,
        };
        let explicit_col = assert_single_and_row_aligned_column_parity(
            &single_ctx,
            &row_aligned_ctx,
            &explicit_override_req,
        );
        assert_eq!(explicit_col.key_name.as_deref(), Some("override-mrn-key"));
        assert!(
            explicit_col.warnings.is_empty(),
            "unexpected warnings: {:?}",
            explicit_col.warnings
        );
    }

    #[test]
    fn single_and_row_aligned_preview_match_link_group_mismatches_and_warning_order() {
        let make_link_group_ctx = || {
            let mut ctx = sample_context(PolicyEnvironment::LowerEnv);
            // Add cached samples for date_of_birth so single-column path is taken.
            ctx.column_samples.insert(
                "date_of_birth".to_owned(),
                ColumnCachedSamples {
                    source: PreviewSampleSource::CatalogMasked,
                    values: Sensitive::new(Zeroizing::new(vec!["1985-04-12".to_owned()])),
                },
            );
            for (name, ordinal) in [("first_name", 4), ("last_name", 5), ("middle_name", 6)] {
                ctx.catalog_columns.insert(
                    name.to_owned(),
                    CatalogColumnDto {
                        id: Uuid::new_v4(),
                        ordinal,
                        name: name.to_owned(),
                        native_type: "varchar(50)".to_owned(),
                        logical_type: "utf8".to_owned(),
                        nullable: false,
                        is_primary_key: false,
                        unsupported_reason: None,
                        classification_label: Some("phi.direct".to_owned()),
                        description: None,
                    },
                );
                ctx.catalog_classifications
                    .insert(name.to_owned(), ClassificationLabel::PhiDirect);
            }
            ctx.column_samples.insert(
                "first_name".to_owned(),
                ColumnCachedSamples {
                    source: PreviewSampleSource::CatalogMasked,
                    values: Sensitive::new(Zeroizing::new(vec!["Alice".to_owned()])),
                },
            );
            ctx
        };

        let single_ctx = make_link_group_ctx();
        let row_aligned_dob_ctx =
            with_table_rows_for_column(make_link_group_ctx(), "date_of_birth", &["1985-04-12"]);
        let row_aligned_name_ctx =
            with_table_rows_for_column(make_link_group_ctx(), "first_name", &["Alice"]);

        // 1. Setup warnings (lower-env conflict + fallback key) -> compiler warning (Fake FirstName
        //    on date32) -> link_group key_name mismatch (breaking on first mismatched sibling).
        let key_mismatch_req = PolicyPreviewRequest {
            snapshot_id: single_ctx.snapshot_id,
            table_rule: PolicyTableRule {
                mode: crate::models::TableMode::DeIdentify,
                incremental: None,
                schema_name: "dbo".to_owned(),
                table_name: "Patients".to_owned(),
                entity_type: Some("patient".to_owned()),
                entity_key_column: None,
                columns: vec![
                    PolicyColumnRule {
                        column: "date_of_birth".to_owned(),
                        output_name: None,
                        classification: Some(ClassificationLabel::Public),
                        action: ColumnAction::Fake,
                        entity_type: None,
                        key_name: None,
                        transform_params: Some(TransformParams {
                            kind: Some(FakeKind::FirstName),
                            link_group: Some("person".to_owned()),
                            ..Default::default()
                        }),
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    },
                    PolicyColumnRule {
                        column: "last_name".to_owned(),
                        output_name: None,
                        classification: Some(ClassificationLabel::PhiDirect),
                        action: ColumnAction::Fake,
                        entity_type: None,
                        key_name: Some("sibling-key-1".to_owned()),
                        transform_params: Some(TransformParams {
                            kind: Some(FakeKind::LastName),
                            link_group: Some("person".to_owned()),
                            ..Default::default()
                        }),
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    },
                    PolicyColumnRule {
                        column: "middle_name".to_owned(),
                        output_name: None,
                        classification: Some(ClassificationLabel::PhiDirect),
                        action: ColumnAction::Fake,
                        entity_type: None,
                        key_name: Some("sibling-key-2".to_owned()),
                        transform_params: Some(TransformParams {
                            kind: Some(FakeKind::FirstName),
                            link_group: Some("person".to_owned()),
                            ..Default::default()
                        }),
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    },
                ],
                rows: Vec::new(),
                where_filter: None,
            },
            column: Some("date_of_birth".to_owned()),
            row_rule_index: None,
            row_filter: None,
            use_unmasked: false,
            reason: None,
        };

        let key_mismatch_col = assert_single_and_row_aligned_column_parity(
            &single_ctx,
            &row_aligned_dob_ctx,
            &key_mismatch_req,
        );
        assert_eq!(
            key_mismatch_col.warnings[0],
            "lower-env classification `public` conflicts with reviewed catalog classification `phi.quasi`"
        );
        assert_eq!(
            key_mismatch_col.warnings[1],
            format!(
                "Action `fake` on `dbo.Patients.date_of_birth` has no `key_name`; previewing with ephemeral fallback key `{DEFAULT_PREVIEW_KEY_NAME}`"
            )
        );
        let link_group_warning =
            "Link group `person` has mismatched `key_name` with sibling column `last_name`";
        let link_idx = key_mismatch_col
            .warnings
            .iter()
            .position(|w| w == link_group_warning)
            .expect("expected link_group key_name mismatch warning");
        assert!(
            link_idx > 2,
            "link_group warning should appear after setup and compiler warnings: {:?}",
            key_mismatch_col.warnings
        );
        assert!(
            !key_mismatch_col
                .warnings
                .iter()
                .any(|w| w.contains("middle_name")),
            "link_group check should break on first mismatched sibling: {:?}",
            key_mismatch_col.warnings
        );

        // 2. link_group entity_type mismatch (matching key_name, differing entity_type).
        //    Without `entity_key_column`, the compiler emits an entity-binding warning first,
        //    confirming compiler warnings precede `link_group` mismatch warnings on both paths.
        let entity_mismatch_req = PolicyPreviewRequest {
            snapshot_id: single_ctx.snapshot_id,
            table_rule: PolicyTableRule {
                mode: crate::models::TableMode::DeIdentify,
                incremental: None,
                schema_name: "dbo".to_owned(),
                table_name: "Patients".to_owned(),
                entity_type: Some("patient".to_owned()),
                entity_key_column: None,
                columns: vec![
                    PolicyColumnRule {
                        column: "first_name".to_owned(),
                        output_name: None,
                        classification: Some(ClassificationLabel::PhiDirect),
                        action: ColumnAction::Fake,
                        entity_type: Some("patient".to_owned()),
                        key_name: Some("shared-fake-key".to_owned()),
                        transform_params: Some(TransformParams {
                            kind: Some(FakeKind::FirstName),
                            link_group: Some("person".to_owned()),
                            ..Default::default()
                        }),
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    },
                    PolicyColumnRule {
                        column: "last_name".to_owned(),
                        output_name: None,
                        classification: Some(ClassificationLabel::PhiDirect),
                        action: ColumnAction::Fake,
                        entity_type: Some("provider".to_owned()),
                        key_name: Some("shared-fake-key".to_owned()),
                        transform_params: Some(TransformParams {
                            kind: Some(FakeKind::LastName),
                            link_group: Some("person".to_owned()),
                            ..Default::default()
                        }),
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    },
                ],
                rows: Vec::new(),
                where_filter: None,
            },
            column: Some("first_name".to_owned()),
            row_rule_index: None,
            row_filter: None,
            use_unmasked: false,
            reason: None,
        };

        let entity_mismatch_col = assert_single_and_row_aligned_column_parity(
            &single_ctx,
            &row_aligned_name_ctx,
            &entity_mismatch_req,
        );
        assert_eq!(
            entity_mismatch_col.warnings,
            vec![
                "column `first_name` in table `dbo.Patients` requires an entity binding for `patient`"
                    .to_owned(),
                "Link group `person` has mismatched `entity_type` with sibling column `last_name`"
                    .to_owned(),
            ]
        );
    }

    #[test]
    fn collect_preview_accessed_columns_covers_predicates_entity_key_and_row_rule_bypass() {
        use crate::models::{PolicyRowRule, RowColumnOverride, RowColumnOverrideSpec};

        let make_override = || {
            BTreeMap::from([(
                "patient_id".to_owned(),
                RowColumnOverride::from(RowColumnOverrideSpec {
                    action: ColumnAction::Null,
                    key_name: None,
                    transform_params: None,
                    preset_id: None,
                }),
            )])
        };

        let req = PolicyPreviewRequest {
            snapshot_id: None,
            table_rule: PolicyTableRule {
                mode: crate::models::TableMode::DeIdentify,
                incremental: None,
                schema_name: "dbo".to_owned(),
                table_name: "patients".to_owned(),
                entity_type: Some("patient".to_owned()),
                entity_key_column: Some("entity_pk".to_owned()),
                columns: vec![
                    PolicyColumnRule {
                        column: "patient_id".to_owned(),
                        output_name: None,
                        classification: Some(ClassificationLabel::Public),
                        action: ColumnAction::Keep,
                        entity_type: None,
                        key_name: None,
                        transform_params: None,
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    },
                    PolicyColumnRule {
                        column: "unused_rule_col".to_owned(),
                        output_name: None,
                        classification: Some(ClassificationLabel::Public),
                        action: ColumnAction::Keep,
                        entity_type: None,
                        key_name: None,
                        transform_params: None,
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    },
                ],
                rows: vec![
                    PolicyRowRule {
                        exclude_when: Some("status = 'closed'".to_owned()),
                        when: Some("tier = 'vip'".to_owned()),
                        column_overrides: make_override(),
                    },
                    PolicyRowRule {
                        exclude_when: None,
                        when: Some("ignored_no_overrides = 'x'".to_owned()),
                        column_overrides: BTreeMap::new(),
                    },
                ],
                where_filter: None,
            },
            column: Some("patient_id".to_owned()),
            row_rule_index: None,
            row_filter: Some("ssn RLIKE '^100-10-'".to_owned()),
            use_unmasked: true,
            reason: Some("verify formatting".to_owned()),
        };

        let cols = collect_preview_accessed_columns(&req).expect("collect columns");
        let expected: BTreeSet<String> = ["patient_id", "ssn", "status", "tier", "entity_pk"]
            .into_iter()
            .map(str::to_owned)
            .collect();
        assert_eq!(cols, expected);

        // Selecting row_rule_index = Some(0) bypasses row rule #0's `when` predicate (`tier`).
        let mut bypassed = req.clone();
        bypassed.row_rule_index = Some(0);
        let bypassed_cols = collect_preview_accessed_columns(&bypassed).expect("collect bypassed");
        let expected_bypassed: BTreeSet<String> = ["patient_id", "ssn", "status", "entity_pk"]
            .into_iter()
            .map(str::to_owned)
            .collect();
        assert_eq!(bypassed_cols, expected_bypassed);

        // Invalid row_filter returns a validation error.
        let mut invalid = req;
        invalid.row_filter = Some("ssn === ???".to_owned());
        assert!(matches!(
            collect_preview_accessed_columns(&invalid),
            Err(ServerError::Validation(_))
        ));
    }

    #[test]
    fn row_aligned_preview_masks_unclassified_and_sensitive_cached_rows_when_not_unmasked() {
        let mut ctx = sample_context(PolicyEnvironment::LowerEnv);
        ctx.catalog_classifications.clear();
        ctx.catalog_classifications
            .insert("patient_id".to_owned(), ClassificationLabel::Public);
        ctx.catalog_classifications
            .insert("custom_note".to_owned(), ClassificationLabel::PhiDirect);
        ctx.catalog_classifications
            .insert("api_credential".to_owned(), ClassificationLabel::Secret);
        ctx.catalog_classifications.insert(
            "clinical_note".to_owned(),
            ClassificationLabel::FreeTextPossiblePhi,
        );

        let raw_rows = vec![vec![
            Some("1001".to_owned()),
            Some("SYNTH-PHI-001".to_owned()),
            Some("SYNTH-UNCLASSIFIED-002".to_owned()),
            Some("SYNTH-CRED-003".to_owned()),
            Some("SYNTH-FREE-TEXT-004".to_owned()),
        ]];
        ctx.table_rows = Some(TableCachedRows::from_shared(
            PreviewSampleSource::CatalogMasked,
            Arc::new(StoredTableSampleRows {
                columns: vec![
                    "patient_id".to_owned(),
                    "custom_note".to_owned(),
                    "unflagged_note".to_owned(),
                    "api_credential".to_owned(),
                    "clinical_note".to_owned(),
                ],
                rows: Sensitive::new(Zeroizing::new(raw_rows)),
            }),
        ));

        let req = PolicyPreviewRequest {
            snapshot_id: ctx.snapshot_id,
            table_rule: PolicyTableRule {
                mode: crate::models::TableMode::DeIdentify,
                incremental: None,
                schema_name: "dbo".to_owned(),
                table_name: "Patients".to_owned(),
                entity_type: Some("patient".to_owned()),
                entity_key_column: Some("patient_id".to_owned()),
                columns: vec![
                    PolicyColumnRule {
                        column: "patient_id".to_owned(),
                        output_name: None,
                        classification: Some(ClassificationLabel::Public),
                        action: ColumnAction::Keep,
                        entity_type: None,
                        key_name: None,
                        transform_params: None,
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    },
                    PolicyColumnRule {
                        column: "custom_note".to_owned(),
                        output_name: None,
                        classification: Some(ClassificationLabel::PhiDirect),
                        action: ColumnAction::Redact,
                        entity_type: None,
                        key_name: None,
                        transform_params: None,
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    },
                    PolicyColumnRule {
                        column: "unflagged_note".to_owned(),
                        output_name: None,
                        classification: None,
                        action: ColumnAction::Keep,
                        entity_type: None,
                        key_name: None,
                        transform_params: None,
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    },
                    PolicyColumnRule {
                        column: "api_credential".to_owned(),
                        output_name: None,
                        classification: Some(ClassificationLabel::Secret),
                        action: ColumnAction::Redact,
                        entity_type: None,
                        key_name: None,
                        transform_params: None,
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    },
                    PolicyColumnRule {
                        column: "clinical_note".to_owned(),
                        output_name: None,
                        classification: Some(ClassificationLabel::FreeTextPossiblePhi),
                        action: ColumnAction::Redact,
                        entity_type: None,
                        key_name: None,
                        transform_params: None,
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    },
                ],
                rows: Vec::new(),
                where_filter: None,
            },
            column: None,
            row_rule_index: None,
            row_filter: None,
            use_unmasked: false,
            reason: None,
        };

        let resp = execute_policy_preview(&req, &ctx).expect("preview succeeds");
        let row0 = &resp.rows[0].cells;
        assert_eq!(row0["patient_id"].input.as_deref(), Some("1001"));
        assert_eq!(
            row0["custom_note"].input.as_deref(),
            Some("<redacted:13 chars>")
        );
        assert_eq!(
            row0["unflagged_note"].input.as_deref(),
            Some("<redacted:22 chars>")
        );
        assert_eq!(
            row0["api_credential"].input.as_deref(),
            Some("<redacted:14 chars>")
        );
        assert_eq!(
            row0["clinical_note"].input.as_deref(),
            Some("<redacted:19 chars>")
        );

        for col in &resp.columns {
            if col.column != "patient_id" {
                assert!(
                    col.samples.iter().all(|s| !s.input.starts_with("SYNTH-")),
                    "column `{}` leaked raw value: {:?}",
                    col.column,
                    col.samples
                );
            }
        }
    }

    #[test]
    #[expect(clippy::too_many_lines)]
    fn preview_executes_noise_and_constant_rules_including_decimal() {
        let mut ctx = sample_context(PolicyEnvironment::LowerEnv);
        ctx.catalog_columns.insert(
            "billing_amount".to_owned(),
            CatalogColumnDto {
                id: Uuid::new_v4(),
                ordinal: 10,
                name: "billing_amount".to_owned(),
                native_type: "decimal(10,2)".to_owned(),
                logical_type: "decimal(10,2)".to_owned(),
                nullable: true,
                is_primary_key: false,
                unsupported_reason: None,
                classification_label: Some("phi.quasi".to_owned()),
                description: None,
            },
        );
        ctx.catalog_columns.insert(
            "status_code".to_owned(),
            CatalogColumnDto {
                id: Uuid::new_v4(),
                ordinal: 11,
                name: "status_code".to_owned(),
                native_type: "nvarchar(32)".to_owned(),
                logical_type: "utf8".to_owned(),
                nullable: true,
                is_primary_key: false,
                unsupported_reason: None,
                classification_label: Some("public".to_owned()),
                description: None,
            },
        );
        ctx.column_samples.insert(
            "billing_amount".to_owned(),
            ColumnCachedSamples {
                source: PreviewSampleSource::CatalogMasked,
                values: Sensitive::new(Zeroizing::new(vec![
                    "1240.50".to_owned(),
                    "89.00".to_owned(),
                    "5000.00".to_owned(),
                ])),
            },
        );
        ctx.column_samples.insert(
            "status_code".to_owned(),
            ColumnCachedSamples {
                source: PreviewSampleSource::CatalogMasked,
                values: Sensitive::new(Zeroizing::new(vec![
                    "PENDING".to_owned(),
                    "CLOSED".to_owned(),
                    "HOLD".to_owned(),
                ])),
            },
        );

        let req = PolicyPreviewRequest {
            snapshot_id: ctx.snapshot_id,
            table_rule: PolicyTableRule {
                mode: crate::models::TableMode::DeIdentify,
                incremental: None,
                schema_name: "dbo".to_owned(),
                table_name: "Patients".to_owned(),
                entity_type: None,
                entity_key_column: None,
                columns: vec![
                    PolicyColumnRule {
                        column: "billing_amount".to_owned(),
                        output_name: None,
                        classification: Some(ClassificationLabel::PhiQuasi),
                        action: ColumnAction::Noise,
                        entity_type: None,
                        key_name: Some("patient-mrn-key".to_owned()),
                        transform_params: Some(crate::models::TransformParams {
                            noise_mode: Some(unbak_policy::NoiseMode::Multiplicative),
                            scale: Some(unbak_policy::FiniteF64::new(0.05).unwrap()),
                            min: Some(unbak_policy::FiniteF64::new(0.0).unwrap()),
                            max: Some(unbak_policy::FiniteF64::new(50_000.0).unwrap()),
                            consistent: Some(true),
                            preserve_nulls: Some(true),
                            ..Default::default()
                        }),
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    },
                    PolicyColumnRule {
                        column: "status_code".to_owned(),
                        output_name: None,
                        classification: Some(ClassificationLabel::Public),
                        action: ColumnAction::Constant,
                        entity_type: None,
                        key_name: None,
                        transform_params: Some(crate::models::TransformParams {
                            value: Some("ACTIVE".to_owned()),
                            preserve_nulls: Some(true),
                            ..Default::default()
                        }),
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    },
                ],
                rows: Vec::new(),
                where_filter: None,
            },
            column: None,
            row_rule_index: None,
            row_filter: None,
            use_unmasked: false,
            reason: None,
        };

        let resp = execute_policy_preview(&req, &ctx).expect("noise + constant preview succeeds");
        assert_eq!(resp.columns.len(), 2);

        let amount_col = &resp.columns[0];
        assert!(
            amount_col.warnings.is_empty(),
            "amount column warnings: {:?}",
            amount_col.warnings
        );
        assert_eq!(amount_col.samples.len(), 3);
        for pair in &amount_col.samples {
            let input_val: f64 = pair.input.parse().expect("numeric input");
            let out_str = pair.output.as_deref().expect("non-null noise output");
            let out_val: f64 = out_str.parse().expect("numeric decimal output");
            assert!(
                (0.0..=50_000.0).contains(&out_val),
                "out of bounds: {out_val}"
            );
            assert!(
                (out_val - input_val).abs() <= input_val * 0.05 + 0.02,
                "perturbation too large: input={input_val} output={out_val}"
            );
        }

        // Deterministic keyed noise produces identical output on repeated preview.
        let resp2 = execute_policy_preview(&req, &ctx).expect("second preview succeeds");
        assert_eq!(resp.columns[0].samples, resp2.columns[0].samples);

        let status_col = &resp.columns[1];
        assert!(
            status_col.warnings.is_empty(),
            "status column warnings: {:?}",
            status_col.warnings
        );
        assert_eq!(status_col.samples.len(), 3);
        for pair in &status_col.samples {
            assert_eq!(pair.output.as_deref(), Some("ACTIVE"));
        }
    }

    #[test]
    fn preview_lower_env_forbids_noise_on_phi_direct_and_secret() {
        for (label_str, label) in [
            ("phi.direct", ClassificationLabel::PhiDirect),
            (
                "free_text_possible_phi",
                ClassificationLabel::FreeTextPossiblePhi,
            ),
            ("secret", ClassificationLabel::Secret),
        ] {
            let mut ctx = sample_context(PolicyEnvironment::LowerEnv);
            ctx.catalog_columns.insert(
                "patient_id".to_owned(),
                CatalogColumnDto {
                    id: Uuid::new_v4(),
                    ordinal: 1,
                    name: "patient_id".to_owned(),
                    native_type: "bigint".to_owned(),
                    logical_type: "int64".to_owned(),
                    nullable: false,
                    is_primary_key: true,
                    unsupported_reason: None,
                    classification_label: Some(label_str.to_owned()),
                    description: None,
                },
            );
            ctx.column_samples.insert(
                "patient_id".to_owned(),
                ColumnCachedSamples {
                    source: PreviewSampleSource::CatalogMasked,
                    values: Sensitive::new(Zeroizing::new(vec![
                        "100001".to_owned(),
                        "100002".to_owned(),
                    ])),
                },
            );
            let req = PolicyPreviewRequest {
                snapshot_id: ctx.snapshot_id,
                table_rule: PolicyTableRule {
                    mode: crate::models::TableMode::DeIdentify,
                    incremental: None,
                    schema_name: "dbo".to_owned(),
                    table_name: "Patients".to_owned(),
                    entity_type: None,
                    entity_key_column: None,
                    columns: vec![PolicyColumnRule {
                        column: "patient_id".to_owned(),
                        output_name: None,
                        classification: Some(label),
                        action: ColumnAction::Noise,
                        entity_type: None,
                        key_name: None,
                        transform_params: Some(crate::models::TransformParams {
                            noise_mode: Some(unbak_policy::NoiseMode::Multiplicative),
                            scale: Some(unbak_policy::FiniteF64::new(1e-20).unwrap()),
                            ..Default::default()
                        }),
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    }],
                    rows: Vec::new(),
                    where_filter: None,
                },
                column: None,
                row_rule_index: None,
                row_filter: None,
                use_unmasked: false,
                reason: None,
            };

            let resp = execute_policy_preview(&req, &ctx)
                .expect("preview should return warning rather than panic");
            assert_eq!(resp.columns.len(), 1);
            assert!(
                resp.columns[0]
                    .warnings
                    .iter()
                    .any(|w| w.contains("lower-env")),
                "expected lower-env guardrail warning for {label_str}, got {:?}",
                resp.columns[0].warnings
            );
        }
    }

    #[test]
    fn infer_fake_kind_recognizes_all_new_column_name_patterns() {
        assert_eq!(infer_fake_kind("ssn"), FakeKind::Ssn);
        assert_eq!(infer_fake_kind("patient_ssn"), FakeKind::Ssn);
        assert_eq!(infer_fake_kind("social_security_number"), FakeKind::Ssn);
        assert_eq!(infer_fake_kind("sin"), FakeKind::Sin);
        assert_eq!(infer_fake_kind("employee_sin"), FakeKind::Sin);
        assert_eq!(infer_fake_kind("sin_number"), FakeKind::Sin);
        assert_eq!(infer_fake_kind("social_insurance_number"), FakeKind::Sin);
        assert_eq!(infer_fake_kind("credit_card"), FakeKind::CreditCard);
        assert_eq!(infer_fake_kind("card_number"), FakeKind::CreditCard);
        assert_eq!(infer_fake_kind("iban"), FakeKind::Iban);
        assert_eq!(infer_fake_kind("customer_iban"), FakeKind::Iban);
        assert_eq!(infer_fake_kind("bank_iban"), FakeKind::Iban);
        assert_eq!(infer_fake_kind("ip_addr"), FakeKind::IpAddress);
        assert_eq!(infer_fake_kind("ip_address"), FakeKind::IpAddress);
        assert_eq!(infer_fake_kind("ipv4"), FakeKind::IpAddress);
        assert_eq!(infer_fake_kind("client_ip"), FakeKind::IpAddress);
        assert_eq!(infer_fake_kind("host_ip"), FakeKind::IpAddress);
        assert_eq!(infer_fake_kind("mac_address"), FakeKind::MacAddress);
        assert_eq!(infer_fake_kind("mac_addr"), FakeKind::MacAddress);
        assert_eq!(infer_fake_kind("device_mac"), FakeKind::MacAddress);
        assert_eq!(infer_fake_kind("url"), FakeKind::Url);
        assert_eq!(infer_fake_kind("request_uri"), FakeKind::Url);
        assert_eq!(infer_fake_kind("webhook_url"), FakeKind::Url);
        assert_eq!(infer_fake_kind("api_endpoint"), FakeKind::Url);
        assert_eq!(infer_fake_kind("hostname"), FakeKind::Hostname);
        assert_eq!(infer_fake_kind("server_host_name"), FakeKind::Hostname);
        assert_eq!(infer_fake_kind("fqdn"), FakeKind::Hostname);
        assert_eq!(infer_fake_kind("domain"), FakeKind::Hostname);
        assert_eq!(infer_fake_kind("uuid"), FakeKind::Uuid);
        assert_eq!(infer_fake_kind("record_guid"), FakeKind::Uuid);
        assert_eq!(infer_fake_kind("state"), FakeKind::State);
        assert_eq!(infer_fake_kind("billing_state"), FakeKind::State);
        assert_eq!(infer_fake_kind("state_code"), FakeKind::State);
        assert_eq!(infer_fake_kind("zip"), FakeKind::Zip);
        assert_eq!(infer_fake_kind("postal_code"), FakeKind::Zip);
        assert_eq!(infer_fake_kind("country"), FakeKind::Country);
        assert_eq!(infer_fake_kind("billing_country"), FakeKind::Country);
        // Ensure substring false positives do not misclassify unrelated column names.
        assert_eq!(infer_fake_kind("statement"), FakeKind::FullName);
        assert_eq!(infer_fake_kind("curly"), FakeKind::FullName);
        assert_eq!(infer_fake_kind("security"), FakeKind::FullName);
        assert_eq!(infer_fake_kind("pharmacy"), FakeKind::FullName);
        assert_eq!(infer_fake_kind("business"), FakeKind::FullName);
        assert_eq!(infer_fake_kind("single"), FakeKind::FullName);
        assert_eq!(infer_fake_kind("using"), FakeKind::FullName);
        assert_eq!(infer_fake_kind("company"), FakeKind::Company);
        assert_eq!(infer_fake_kind("street_address"), FakeKind::Address);
    }

    #[test]
    fn validate_preview_request_distinguishes_row_filter_errors_from_rule_validation() {
        let base_table = PolicyTableRule {
            schema_name: "dbo".to_owned(),
            table_name: "Patients".to_owned(),
            mode: Default::default(),
            incremental: None,
            entity_type: None,
            entity_key_column: None,
            columns: vec![PolicyColumnRule {
                column: "zip_code".to_owned(),
                output_name: None,
                classification: Some(ClassificationLabel::PhiQuasi),
                action: ColumnAction::Keep,
                entity_type: None,
                key_name: None,
                transform_params: None,
                preset_id: None,
                comment: None,
                fk_override: false,
                locked_for_children: false,
            }],
            rows: Vec::new(),
            where_filter: None,
        };

        // 1. Malformed row_filter syntax -> InvalidRowFilter ("invalid_row_filter", 422).
        let parse_err_req = PolicyPreviewRequest {
            snapshot_id: None,
            table_rule: base_table.clone(),
            column: None,
            row_rule_index: None,
            row_filter: Some("zip_code = '94107".to_owned()),
            use_unmasked: false,
            reason: None,
        };
        let err = validate_preview_request(&parse_err_req)
            .expect_err("malformed row_filter must fail validation");
        assert!(matches!(err, ServerError::InvalidRowFilter(_)));
        assert_eq!(err.code(), "invalid_row_filter");
        assert_eq!(
            err.status_code(),
            axum::http::StatusCode::UNPROCESSABLE_ENTITY
        );

        // 2. Overlong row_filter -> InvalidRowFilter ("invalid_row_filter", 422).
        let overlong_req = PolicyPreviewRequest {
            snapshot_id: None,
            table_rule: base_table.clone(),
            column: None,
            row_rule_index: None,
            row_filter: Some("a".repeat(MAX_PREVIEW_ROW_FILTER_BYTES + 1)),
            use_unmasked: false,
            reason: None,
        };
        let err = validate_preview_request(&overlong_req)
            .expect_err("overlong row_filter must fail validation");
        assert!(matches!(err, ServerError::InvalidRowFilter(_)));
        assert_eq!(err.code(), "invalid_row_filter");
        assert_eq!(
            err.status_code(),
            axum::http::StatusCode::UNPROCESSABLE_ENTITY
        );

        // 3. Invalid column transform_params even with a valid row_filter -> Validation ("validation_error").
        let mut bad_col_table = base_table.clone();
        bad_col_table.columns[0].action = ColumnAction::JsonMask;
        bad_col_table.columns[0].transform_params = None;
        let bad_col_req = PolicyPreviewRequest {
            snapshot_id: None,
            table_rule: bad_col_table,
            column: None,
            row_rule_index: None,
            row_filter: Some("zip_code = '94107'".to_owned()),
            use_unmasked: false,
            reason: None,
        };
        let err = validate_preview_request(&bad_col_req)
            .expect_err("json_mask without rules must fail validation");
        assert!(matches!(err, ServerError::Validation(_)));
        assert_eq!(err.code(), "validation_error");

        // 4. Exceeding MAX_PREVIEW_COLUMNS -> Validation ("validation_error").
        let mut wide_table = base_table;
        wide_table.columns = (0..=MAX_PREVIEW_COLUMNS)
            .map(|idx| PolicyColumnRule {
                column: format!("col_{idx}"),
                output_name: None,
                classification: None,
                action: ColumnAction::Keep,
                entity_type: None,
                key_name: None,
                transform_params: None,
                preset_id: None,
                comment: None,
                fk_override: false,
                locked_for_children: false,
            })
            .collect();
        let wide_req = PolicyPreviewRequest {
            snapshot_id: None,
            table_rule: wide_table,
            column: None,
            row_rule_index: None,
            row_filter: Some("col_0 = 'x'".to_owned()),
            use_unmasked: false,
            reason: None,
        };
        let err = validate_preview_request(&wide_req)
            .expect_err("exceeding MAX_PREVIEW_COLUMNS must fail validation");
        assert!(matches!(err, ServerError::Validation(_)));
        assert_eq!(err.code(), "validation_error");
    }

    #[test]
    fn resolve_source_table_rows_borrows_cached_arc_without_cloning() {
        let mut ctx = sample_context(PolicyEnvironment::LowerEnv);
        let columns: Vec<String> = (0..64).map(|c| format!("col_{c:02}")).collect();
        let rows: Vec<Vec<Option<String>>> = (0..(MAX_PREVIEW_ROWS + 5))
            .map(|_| {
                (0..64)
                    .map(|_| Some("<redacted:12 chars>".to_owned()))
                    .collect()
            })
            .collect();
        let shared = Arc::new(StoredTableSampleRows {
            columns,
            rows: Sensitive::new(Zeroizing::new(rows)),
        });
        ctx.table_rows = Some(TableCachedRows::from_shared(
            PreviewSampleSource::CatalogMasked,
            Arc::clone(&shared),
        ));

        // Verify Debug redacts cell values.
        let debug_str = format!("{:?}", ctx.table_rows.as_ref().expect("table_rows"));
        assert!(!debug_str.contains("<redacted:"));

        let table_rule = PolicyTableRule {
            mode: crate::models::TableMode::DeIdentify,
            incremental: None,
            schema_name: "dbo".to_owned(),
            table_name: "Patients".to_owned(),
            entity_type: Some("patient".to_owned()),
            entity_key_column: Some("col_00".to_owned()),
            columns: vec![PolicyColumnRule {
                column: "col_00".to_owned(),
                output_name: None,
                classification: Some(ClassificationLabel::Public),
                action: ColumnAction::Keep,
                entity_type: None,
                key_name: None,
                transform_params: None,
                preset_id: None,
                comment: None,
                fk_override: false,
                locked_for_children: false,
            }],
            rows: Vec::new(),
            where_filter: None,
        };

        let resolved = resolve_source_table_rows(&ctx, &table_rule, false);
        assert!(
            matches!(resolved, ResolvedSourceRows::Borrowed { .. }),
            "cached table_rows must be borrowed rather than cloned"
        );
        assert_eq!(resolved.source(), PreviewSampleSource::CatalogMasked);
        assert_eq!(resolved.columns().len(), 64);
        assert_eq!(resolved.rows().len(), MAX_PREVIEW_ROWS);
        assert!(
            std::ptr::eq(resolved.columns().as_ptr(), shared.columns.as_ptr()),
            "columns slice must point directly into the shared Arc buffer"
        );
        assert!(
            std::ptr::eq(
                resolved.rows().as_ptr(),
                shared.rows.expose_secret().as_ptr()
            ),
            "rows slice must point directly into the shared Arc buffer"
        );
        assert_eq!(Arc::strong_count(&shared), 2);
    }

    #[test]
    fn template_preview_evaluates_siblings_before_target_in_row_aligned_mode() {
        let mut ctx = sample_context(PolicyEnvironment::LowerEnv);
        let shared = Arc::new(StoredTableSampleRows {
            columns: vec![
                "work_email".to_owned(),
                "first_name".to_owned(),
                "last_name".to_owned(),
            ],
            rows: Sensitive::new(Zeroizing::new(vec![
                vec![
                    Some("orig1@real.invalid".to_owned()),
                    Some("Alice".to_owned()),
                    Some("Smith".to_owned()),
                ],
                vec![None, Some("Bob".to_owned()), Some("Jones".to_owned())],
            ])),
        });
        ctx.table_rows = Some(TableCachedRows::from_shared(
            PreviewSampleSource::CatalogUnmasked,
            shared,
        ));

        let table_rule =
            PolicyTableRule {
                mode: crate::models::TableMode::DeIdentify,
                incremental: None,
                schema_name: "dbo".to_owned(),
                table_name: "Employees".to_owned(),
                entity_type: Some("patient".to_owned()),
                entity_key_column: None,
                columns: vec![
                PolicyColumnRule {
                    column: "work_email".to_owned(),
                    output_name: None,
                    classification: Some(ClassificationLabel::PhiDirect),
                    action: ColumnAction::Template,
                    entity_type: None,
                    key_name: None,
                    transform_params: Some(TransformParams {
                        template: Some(
                            "{{ first_name | downcase }}.{{ last_name | downcase }}@example.test"
                                .to_owned(),
                        ),
                        preserve_nulls: Some(true),
                        on_null_reference: Some(unbak_policy::NullReferenceBehavior::Empty),
                        ..TransformParams::default()
                    }),
                    preset_id: None,
                    comment: None,

                    fk_override: false,
                 locked_for_children: false, },
                PolicyColumnRule {
                    column: "first_name".to_owned(),
                    output_name: None,
                    classification: Some(ClassificationLabel::PhiDirect),
                    action: ColumnAction::Fake,
                    entity_type: None,
                    key_name: Some("k-fake".to_owned()),
                    transform_params: Some(TransformParams {
                        kind: Some(FakeKind::FirstName),
                        ..TransformParams::default()
                    }),
                    preset_id: None,
                    comment: None,

                    fk_override: false,
                 locked_for_children: false, },
                PolicyColumnRule {
                    column: "last_name".to_owned(),
                    output_name: None,
                    classification: Some(ClassificationLabel::PhiDirect),
                    action: ColumnAction::Fake,
                    entity_type: None,
                    key_name: Some("k-fake".to_owned()),
                    transform_params: Some(TransformParams {
                        kind: Some(FakeKind::LastName),
                        ..TransformParams::default()
                    }),
                    preset_id: None,
                    comment: None,

                    fk_override: false,
                 locked_for_children: false, },
            ],
                rows: Vec::new(),
                where_filter: None,
            };

        // Preview ONLY `work_email` (which appears before `first_name` and `last_name`).
        let req = PolicyPreviewRequest {
            snapshot_id: None,
            table_rule,
            column: Some("work_email".to_owned()),
            row_rule_index: None,
            row_filter: None,
            use_unmasked: false,
            reason: None,
        };

        let resp = execute_policy_preview(&req, &ctx).expect("preview");
        assert_eq!(resp.columns.len(), 1);
        assert_eq!(resp.columns[0].column, "work_email");
        assert_eq!(resp.rows.len(), 2);

        let row0 = &resp.rows[0];
        let fn0 = row0
            .cells
            .get("first_name")
            .and_then(|c| c.output.as_deref())
            .expect("first_name output");
        let ln0 = row0
            .cells
            .get("last_name")
            .and_then(|c| c.output.as_deref())
            .expect("last_name output");
        let em0 = row0
            .cells
            .get("work_email")
            .and_then(|c| c.output.as_deref())
            .expect("work_email output");
        assert_eq!(
            em0,
            format!("{}.{}@example.test", fn0.to_lowercase(), ln0.to_lowercase())
        );

        // Row 1 had NULL work_email with preserve_nulls=true.
        assert!(
            resp.rows[1]
                .cells
                .get("work_email")
                .and_then(|c| c.output.as_deref())
                .is_none()
        );
    }

    #[test]
    fn derive_sub_rule_preview_keys_extracts_six_keyed_variants_and_deduplicates() {
        let policy_id = Uuid::new_v4();
        let table_ref = "dbo.Patients";
        let column = "payload";
        let scale = FiniteF64::new(1.0).expect("finite scale");

        let rules = vec![
            ColumnRule::Tokenize {
                key_ref: "key_tok".to_owned(),
                format_preserving: false,
            },
            ColumnRule::Tokenize {
                key_ref: "key_tok".to_owned(),
                format_preserving: true,
            },
            ColumnRule::Fake {
                key_ref: "key_fake".to_owned(),
                kind: FakeKind::FullName,
                link_group: None,
                consistent_with: None,
                email_domain: None,
            },
            ColumnRule::DateShift {
                key_ref: "key_date".to_owned(),
                max_days: 30,
                entity_type: None,
                generalize_over_89: false,
                consistent_with: None,
            },
            ColumnRule::CharacterScramble {
                preserve_case: true,
                consistent: true,
                key_ref: Some("key_scramble".to_owned()),
                consistent_with: None,
            },
            ColumnRule::CharacterScramble {
                preserve_case: true,
                consistent: false,
                key_ref: None,
                consistent_with: None,
            },
            ColumnRule::Noise {
                mode: NoiseMode::Additive,
                scale,
                min: None,
                max: None,
                consistent: true,
                key_ref: Some("key_noise".to_owned()),
                consistent_with: None,
                preserve_nulls: true,
            },
            ColumnRule::Noise {
                mode: NoiseMode::Additive,
                scale,
                min: None,
                max: None,
                consistent: false,
                key_ref: None,
                consistent_with: None,
                preserve_nulls: true,
            },
            ColumnRule::CustomCategorical {
                values: Vec::new(),
                consistent: true,
                key_ref: Some("key_custom_cat".to_owned()),
                consistent_with: None,
            },
            ColumnRule::CustomCategorical {
                values: Vec::new(),
                consistent: false,
                key_ref: None,
                consistent_with: None,
            },
            // Unkeyed and intentionally excluded sub-rule variants:
            ColumnRule::Keep,
            ColumnRule::Redact {
                mask_char: '*',
                keep_last: 2,
            },
            ColumnRule::Categorical {
                consistent: true,
                key_ref: Some("key_categorical_excluded".to_owned()),
                consistent_with: None,
                max_categories: None,
                partition_by: Vec::new(),
                max_partitions: None,
                differential_privacy: false,
                dp_epsilon: None,
                dp_min_category_count: None,
            },
        ];

        let derived_map = derive_sub_rule_preview_keys(policy_id, table_ref, column, &rules)
            .expect("sub-rule key derivation should succeed");

        let expected_names = [
            "key_custom_cat",
            "key_date",
            "key_fake",
            "key_noise",
            "key_scramble",
            "key_tok",
        ];
        let actual_names: Vec<&str> = derived_map.keys().map(String::as_str).collect();
        assert_eq!(actual_names, expected_names);

        for key_name in expected_names {
            let expected_key = derive_ephemeral_preview_key(policy_id, table_ref, column, key_name)
                .expect("direct key derivation should succeed");
            let actual_key = derived_map.get(key_name).expect("derived key present");
            assert!(
                actual_key.expose_secret() == expected_key.expose_secret(),
                "derived bytes for `{key_name}` must match derive_ephemeral_preview_key"
            );
        }
    }

    #[test]
    fn derive_optional_preview_key_handles_none_and_some() {
        let policy_id = Uuid::new_v4();
        let table_ref = "dbo.Patients";
        let column = "notes";

        let none_result = derive_optional_preview_key(policy_id, table_ref, column, None)
            .expect("None key_ref should succeed");
        assert!(none_result.is_none());

        let some_result = derive_optional_preview_key(policy_id, table_ref, column, Some("k_opt"))
            .expect("Some key_ref should succeed")
            .expect("Some key_ref should yield a derived key");
        let expected_key = derive_ephemeral_preview_key(policy_id, table_ref, column, "k_opt")
            .expect("direct key derivation should succeed");
        assert!(some_result.expose_secret() == expected_key.expose_secret());
    }

    #[test]
    fn pair_inputs_with_null_outputs_preserves_inputs_with_none_outputs() {
        assert!(pair_inputs_with_null_outputs(&[]).is_empty());

        let inputs = vec!["alpha".to_owned(), "beta".to_owned(), String::new()];
        let pairs = pair_inputs_with_null_outputs(&inputs);
        assert_eq!(pairs.len(), inputs.len());
        for (pair, expected_input) in pairs.iter().zip(&inputs) {
            assert_eq!(&pair.input, expected_input);
            assert_eq!(pair.output, None);
        }
    }

    #[test]
    fn preview_random_boolean_stateless() {
        use crate::models::TableMode;

        let policy_id = Uuid::new_v4();
        let table_rule = PolicyTableRule {
            schema_name: "public".to_owned(),
            table_name: "patients".to_owned(),
            mode: TableMode::DeIdentify,
            incremental: None,
            entity_type: None,
            entity_key_column: None,
            columns: vec![
                PolicyColumnRule {
                    column: "is_vip_patient".to_owned(),
                    output_name: None,
                    action: ColumnAction::RandomBoolean,
                    classification: Some(ClassificationLabel::PhiDirect),
                    key_name: Some("prod-phi-hmac-v2".to_owned()),
                    entity_type: None,
                    comment: None,
                    transform_params: Some(TransformParams {
                        percent_true: Some(FiniteF64::new(100.0).unwrap()),
                        consistent: Some(true),
                        preserve_nulls: Some(true),
                        ..Default::default()
                    }),
                    preset_id: None,
                    fk_override: false,
                    locked_for_children: false,
                },
                PolicyColumnRule {
                    column: "is_archived".to_owned(),
                    output_name: None,
                    action: ColumnAction::RandomBoolean,
                    classification: Some(ClassificationLabel::PhiDirect),
                    key_name: None,
                    entity_type: None,
                    comment: None,
                    transform_params: Some(TransformParams {
                        percent_true: Some(FiniteF64::new(0.0).unwrap()),
                        consistent: Some(false),
                        preserve_nulls: Some(false),
                        ..Default::default()
                    }),
                    preset_id: None,
                    fk_override: false,
                    locked_for_children: false,
                },
            ],
            rows: vec![],
            where_filter: None,
        };

        let mut catalog_columns = BTreeMap::new();
        for (ordinal, col_name) in ["is_vip_patient", "is_archived"].into_iter().enumerate() {
            catalog_columns.insert(
                col_name.to_owned(),
                CatalogColumnDto {
                    id: Uuid::new_v4(),
                    ordinal: u32::try_from(ordinal).unwrap(),
                    name: col_name.to_owned(),
                    native_type: "boolean".to_owned(),
                    logical_type: "boolean".to_owned(),
                    nullable: true,
                    is_primary_key: false,
                    unsupported_reason: None,
                    classification_label: Some("phi.direct".to_owned()),
                    description: None,
                },
            );
        }

        let mut column_samples = BTreeMap::new();
        column_samples.insert(
            "is_vip_patient".to_owned(),
            ColumnCachedSamples {
                source: PreviewSampleSource::Synthetic,
                values: Sensitive::new(Zeroizing::new(vec![
                    "true".to_owned(),
                    "false".to_owned(),
                    "true".to_owned(),
                ])),
            },
        );
        column_samples.insert(
            "is_archived".to_owned(),
            ColumnCachedSamples {
                source: PreviewSampleSource::Synthetic,
                values: Sensitive::new(Zeroizing::new(vec![
                    "true".to_owned(),
                    "false".to_owned(),
                    "true".to_owned(),
                ])),
            },
        );

        let ctx = PolicyPreviewContext {
            policy_id,
            environment: PolicyEnvironment::LowerEnv,
            snapshot_id: None,
            audit_entry_id: None,
            catalog_columns,
            catalog_classifications: BTreeMap::new(),
            column_samples,
            table_rows: None,
        };

        let req = PolicyPreviewRequest {
            table_rule,
            column: None,
            row_rule_index: None,
            row_filter: None,
            snapshot_id: None,
            use_unmasked: false,
            reason: None,
        };

        let resp = execute_policy_preview(&req, &ctx).expect("random_boolean preview must succeed");

        let vip = resp
            .columns
            .iter()
            .find(|c| c.column == "is_vip_patient")
            .unwrap();
        assert!(
            vip.warnings.is_empty(),
            "unexpected warnings: {:?}",
            vip.warnings
        );
        assert_eq!(vip.samples.len(), 3);
        assert_eq!(vip.samples[0].output.as_deref(), Some("true"));
        assert_eq!(vip.samples[1].output.as_deref(), Some("true"));
        assert_eq!(vip.samples[2].output.as_deref(), Some("true"));

        let archived = resp
            .columns
            .iter()
            .find(|c| c.column == "is_archived")
            .unwrap();
        assert!(
            archived.warnings.is_empty(),
            "unexpected warnings: {:?}",
            archived.warnings
        );
        assert_eq!(archived.samples.len(), 3);
        assert_eq!(archived.samples[0].output.as_deref(), Some("false"));
        assert_eq!(archived.samples[1].output.as_deref(), Some("false"));
        assert_eq!(archived.samples[2].output.as_deref(), Some("false"));
    }

    #[test]
    fn preview_sequential_integer_and_random_number_stateless() {
        use crate::models::TableMode;

        let policy_id = Uuid::new_v4();
        let table_rule = PolicyTableRule {
            schema_name: "public".to_owned(),
            table_name: "encounters".to_owned(),
            mode: TableMode::DeIdentify,
            incremental: None,
            entity_type: None,
            entity_key_column: None,
            columns: vec![
                PolicyColumnRule {
                    column: "encounter_id".to_owned(),
                    output_name: None,
                    action: ColumnAction::SequentialInteger,
                    classification: Some(ClassificationLabel::PhiDirect),
                    key_name: None,
                    entity_type: None,
                    comment: None,
                    transform_params: Some(TransformParams {
                        start: Some(1000),
                        step: Some(5),
                        preserve_nulls: Some(true),
                        ..Default::default()
                    }),
                    preset_id: None,
                    fk_override: false,
                    locked_for_children: false,
                },
                PolicyColumnRule {
                    column: "risk_score".to_owned(),
                    output_name: None,
                    action: ColumnAction::RandomNumber,
                    classification: Some(ClassificationLabel::PhiDirect),
                    key_name: Some("prod-phi-hmac-v2".to_owned()),
                    entity_type: None,
                    comment: None,
                    transform_params: Some(TransformParams {
                        min: Some(FiniteF64::new(0.0).unwrap()),
                        max: Some(FiniteF64::new(100.0).unwrap()),
                        consistent: Some(true),
                        preserve_nulls: Some(true),
                        ..Default::default()
                    }),
                    preset_id: None,
                    fk_override: false,
                    locked_for_children: false,
                },
            ],
            rows: vec![],
            where_filter: None,
        };

        let mut catalog_columns = BTreeMap::new();
        catalog_columns.insert(
            "encounter_id".to_owned(),
            CatalogColumnDto {
                id: Uuid::new_v4(),
                ordinal: 0,
                name: "encounter_id".to_owned(),
                native_type: "bigint".to_owned(),
                logical_type: "int64".to_owned(),
                nullable: true,
                is_primary_key: true,
                unsupported_reason: None,
                classification_label: Some("phi.direct".to_owned()),
                description: None,
            },
        );
        catalog_columns.insert(
            "risk_score".to_owned(),
            CatalogColumnDto {
                id: Uuid::new_v4(),
                ordinal: 1,
                name: "risk_score".to_owned(),
                native_type: "float".to_owned(),
                logical_type: "float64".to_owned(),
                nullable: true,
                is_primary_key: false,
                unsupported_reason: None,
                classification_label: Some("phi.direct".to_owned()),
                description: None,
            },
        );

        let mut column_samples = BTreeMap::new();
        column_samples.insert(
            "encounter_id".to_owned(),
            ColumnCachedSamples {
                source: PreviewSampleSource::Synthetic,
                values: Sensitive::new(Zeroizing::new(vec![
                    "10".to_owned(),
                    "20".to_owned(),
                    "30".to_owned(),
                ])),
            },
        );
        column_samples.insert(
            "risk_score".to_owned(),
            ColumnCachedSamples {
                source: PreviewSampleSource::Synthetic,
                values: Sensitive::new(Zeroizing::new(vec![
                    "87.42".to_owned(),
                    "12.05".to_owned(),
                    "87.42".to_owned(),
                ])),
            },
        );

        let ctx = PolicyPreviewContext {
            policy_id,
            environment: PolicyEnvironment::LowerEnv,
            snapshot_id: None,
            audit_entry_id: None,
            catalog_columns,
            catalog_classifications: BTreeMap::new(),
            column_samples,
            table_rows: None,
        };

        let req = PolicyPreviewRequest {
            table_rule,
            column: None,
            row_rule_index: None,
            row_filter: None,
            snapshot_id: None,
            use_unmasked: false,
            reason: None,
        };

        let resp = execute_policy_preview(&req, &ctx).expect("preview must succeed");
        let seq_col = resp
            .columns
            .iter()
            .find(|c| c.column == "encounter_id")
            .expect("encounter_id preview");
        assert!(
            seq_col.warnings.is_empty(),
            "unexpected warnings: {:?}",
            seq_col.warnings
        );
        let seq_outputs: Vec<Option<&str>> = seq_col
            .samples
            .iter()
            .map(|p| p.output.as_deref())
            .collect();
        assert_eq!(seq_outputs, vec![Some("1000"), Some("1005"), Some("1010")]);

        let rand_col = resp
            .columns
            .iter()
            .find(|c| c.column == "risk_score")
            .expect("risk_score preview");
        assert!(
            rand_col.warnings.is_empty(),
            "unexpected warnings: {:?}",
            rand_col.warnings
        );
        let v0: f64 = rand_col.samples[0]
            .output
            .as_deref()
            .unwrap()
            .parse()
            .unwrap();
        let v1: f64 = rand_col.samples[1]
            .output
            .as_deref()
            .unwrap()
            .parse()
            .unwrap();
        let v2: f64 = rand_col.samples[2]
            .output
            .as_deref()
            .unwrap()
            .parse()
            .unwrap();
        assert!((0.0..100.0).contains(&v0));
        assert!((0.0..100.0).contains(&v1));
        assert_eq!(
            v0, v2,
            "consistent=true preview must repeat identical output for identical input"
        );
    }

    #[test]
    fn preview_random_timestamp_stateless() {
        use crate::models::TableMode;

        let policy_id = Uuid::new_v4();
        let table_rule = PolicyTableRule {
            schema_name: "public".to_owned(),
            table_name: "encounters".to_owned(),
            mode: TableMode::DeIdentify,
            incremental: None,
            entity_type: None,
            entity_key_column: None,
            columns: vec![PolicyColumnRule {
                column: "admitted_at".to_owned(),
                output_name: None,
                action: ColumnAction::RandomTimestamp,
                classification: Some(ClassificationLabel::PhiDirect),
                key_name: Some("clinical-staging-hmac".to_owned()),
                entity_type: None,
                comment: None,
                transform_params: Some(TransformParams {
                    start_timestamp: Some("2024-01-01T00:00:00Z".to_owned()),
                    end_timestamp: Some("2026-01-01T00:00:00Z".to_owned()),
                    consistent: Some(true),
                    preserve_nulls: Some(true),
                    ..Default::default()
                }),
                preset_id: None,
                fk_override: false,
                locked_for_children: false,
            }],
            rows: vec![],
            where_filter: None,
        };

        let mut catalog_columns = BTreeMap::new();
        catalog_columns.insert(
            "admitted_at".to_owned(),
            CatalogColumnDto {
                id: Uuid::new_v4(),
                ordinal: 0,
                name: "admitted_at".to_owned(),
                native_type: "timestamptz".to_owned(),
                logical_type: "timestamp[us]".to_owned(),
                nullable: true,
                is_primary_key: false,
                unsupported_reason: None,
                classification_label: Some("phi.direct".to_owned()),
                description: None,
            },
        );

        let mut column_samples = BTreeMap::new();
        column_samples.insert(
            "admitted_at".to_owned(),
            ColumnCachedSamples {
                source: PreviewSampleSource::Synthetic,
                values: Sensitive::new(Zeroizing::new(vec![
                    "2025-07-14T09:18:42Z".to_owned(),
                    "2025-11-02T16:44:10Z".to_owned(),
                    "2025-07-14T09:18:42Z".to_owned(),
                ])),
            },
        );

        let ctx = PolicyPreviewContext {
            policy_id,
            environment: PolicyEnvironment::LowerEnv,
            snapshot_id: None,
            audit_entry_id: None,
            catalog_columns,
            catalog_classifications: BTreeMap::new(),
            column_samples,
            table_rows: None,
        };

        let req = PolicyPreviewRequest {
            table_rule,
            column: None,
            row_rule_index: None,
            row_filter: None,
            snapshot_id: None,
            use_unmasked: false,
            reason: None,
        };

        let resp = execute_policy_preview(&req, &ctx).expect("preview must succeed");
        let ts_col = resp
            .columns
            .iter()
            .find(|c| c.column == "admitted_at")
            .expect("admitted_at preview");
        assert!(
            ts_col.warnings.is_empty(),
            "unexpected warnings: {:?}",
            ts_col.warnings
        );
        let o0 = ts_col.samples[0].output.as_deref().unwrap();
        let o1 = ts_col.samples[1].output.as_deref().unwrap();
        let o2 = ts_col.samples[2].output.as_deref().unwrap();
        assert!(
            o0.starts_with("2024-") || o0.starts_with("2025-"),
            "output {o0} outside [2024, 2026)"
        );
        assert!(
            o1.starts_with("2024-") || o1.starts_with("2025-"),
            "output {o1} outside [2024, 2026)"
        );
        assert_eq!(
            o0, o2,
            "consistent=true preview must repeat identical timestamp for identical input"
        );
    }

    #[test]
    fn partitioned_categorical_preview_separates_groups_and_emits_scrubbed_summary() {
        let mut ctx = sample_context(PolicyEnvironment::LowerEnv);
        let columns = vec!["department".to_owned(), "diagnosis_code".to_owned()];
        let rows = vec![
            vec![Some("Cardiology".to_owned()), Some("I10".to_owned())],
            vec![Some("Cardiology".to_owned()), Some("I20".to_owned())],
            vec![Some("Cardiology".to_owned()), Some("I10".to_owned())],
            vec![Some("Oncology".to_owned()), Some("C50".to_owned())],
            vec![Some("Oncology".to_owned()), Some("C51".to_owned())],
        ];
        let shared = Arc::new(StoredTableSampleRows {
            columns,
            rows: Sensitive::new(Zeroizing::new(rows)),
        });
        ctx.table_rows = Some(TableCachedRows::from_shared(
            PreviewSampleSource::CatalogUnmasked,
            shared,
        ));
        ctx.catalog_columns = BTreeMap::from([
            (
                "department".to_owned(),
                CatalogColumnDto {
                    id: Uuid::new_v4(),
                    name: "department".to_owned(),
                    ordinal: 0,
                    native_type: "varchar(64)".to_owned(),
                    logical_type: "utf8".to_owned(),
                    nullable: false,
                    is_primary_key: false,
                    unsupported_reason: None,
                    classification_label: Some("public".to_owned()),
                    description: None,
                },
            ),
            (
                "diagnosis_code".to_owned(),
                CatalogColumnDto {
                    id: Uuid::new_v4(),
                    name: "diagnosis_code".to_owned(),
                    ordinal: 1,
                    native_type: "varchar(32)".to_owned(),
                    logical_type: "utf8".to_owned(),
                    nullable: false,
                    is_primary_key: false,
                    unsupported_reason: None,
                    classification_label: Some("phi.quasi".to_owned()),
                    description: None,
                },
            ),
        ]);

        let req = PolicyPreviewRequest {
            snapshot_id: None,
            table_rule: PolicyTableRule {
                mode: crate::models::TableMode::DeIdentify,
                incremental: None,
                schema_name: "dbo".to_owned(),
                table_name: "Encounters".to_owned(),
                entity_type: Some("patient".to_owned()),
                entity_key_column: None,
                columns: vec![
                    PolicyColumnRule {
                        column: "department".to_owned(),
                        output_name: None,
                        classification: Some(ClassificationLabel::Public),
                        action: ColumnAction::Keep,
                        entity_type: None,
                        key_name: None,
                        transform_params: None,
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    },
                    PolicyColumnRule {
                        column: "diagnosis_code".to_owned(),
                        output_name: None,
                        classification: Some(ClassificationLabel::PhiQuasi),
                        action: ColumnAction::Categorical,
                        entity_type: None,
                        key_name: None,
                        transform_params: Some(TransformParams {
                            partition_by: Some(vec!["department".to_owned()]),
                            max_partitions: Some(2),
                            ..Default::default()
                        }),
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    },
                ],
                rows: Vec::new(),
                where_filter: None,
            },
            column: None,
            row_rule_index: None,
            row_filter: None,
            use_unmasked: true,
            reason: Some("partition preview verification".to_owned()),
        };

        let resp = execute_policy_preview(&req, &ctx).expect("preview succeeds");
        let diag_col = resp
            .columns
            .iter()
            .find(|c| c.column == "diagnosis_code")
            .expect("diagnosis_code result");

        let summary = diag_col
            .partition_summary
            .expect("partition_summary must be populated");
        assert_eq!(summary.observed_partitions, 2);
        assert_eq!(summary.max_partitions, 2);
        assert_eq!(summary.largest_group_size, 3);
        assert_eq!(summary.smallest_group_size, 2);

        // 2 / 2 == 100% >= 80% cap triggers a scrubbed warning without raw values.
        assert!(
            diag_col
                .warnings
                .iter()
                .any(|w| w.contains("observed 2 of 2 max_partitions")),
            "expected near-cap warning, got {:?}",
            diag_col.warnings
        );
        for w in &diag_col.warnings {
            assert!(!w.contains("Cardiology"));
            assert!(!w.contains("Oncology"));
            assert!(!w.contains("I10"));
            assert!(!w.contains("C50"));
        }

        // Partitioned outputs stay within each row's department diagnosis domain.
        for (idx, sample) in diag_col.samples.iter().enumerate().take(3) {
            let out = sample.output.as_deref().expect("output");
            assert!(out == "I10" || out == "I20", "row {idx} got {out}");
        }
        for (idx, sample) in diag_col.samples.iter().enumerate().take(5).skip(3) {
            let out = sample.output.as_deref().expect("output");
            assert!(out == "C50" || out == "C51", "row {idx} got {out}");
        }
    }

    #[test]
    fn execute_policy_preview_continuous_linked_partitioned_scrubbed_summary() {
        let mut ctx = sample_context(PolicyEnvironment::LowerEnv);
        let columns = vec![
            "department".to_owned(),
            "salary".to_owned(),
            "bonus".to_owned(),
        ];
        let mut rows = Vec::new();
        for i in 0..240 {
            let dept = if i % 2 == 0 {
                "SecretDeptAlpha"
            } else {
                "SecretDeptBeta"
            };
            let salary = if i % 2 == 0 {
                100_000.0 + ((i / 2 % 12) as f64) * 2_000.0
            } else {
                60_000.0 + ((i / 2 % 12) as f64) * 1_500.0
            };
            let bonus = salary * 0.15 + 1_000.0;
            rows.push(vec![
                Some(dept.to_owned()),
                Some(format!("{salary:.2}")),
                Some(format!("{bonus:.2}")),
            ]);
        }
        let shared = Arc::new(StoredTableSampleRows {
            columns,
            rows: Sensitive::new(Zeroizing::new(rows)),
        });
        ctx.table_rows = Some(TableCachedRows::from_shared(
            PreviewSampleSource::CatalogUnmasked,
            shared,
        ));
        ctx.catalog_columns = BTreeMap::from([
            (
                "department".to_owned(),
                CatalogColumnDto {
                    id: Uuid::new_v4(),
                    name: "department".to_owned(),
                    ordinal: 0,
                    native_type: "varchar(64)".to_owned(),
                    logical_type: "utf8".to_owned(),
                    nullable: false,
                    is_primary_key: false,
                    unsupported_reason: None,
                    classification_label: Some("public".to_owned()),
                    description: None,
                },
            ),
            (
                "salary".to_owned(),
                CatalogColumnDto {
                    id: Uuid::new_v4(),
                    name: "salary".to_owned(),
                    ordinal: 1,
                    native_type: "float8".to_owned(),
                    logical_type: "float64".to_owned(),
                    nullable: true,
                    is_primary_key: false,
                    unsupported_reason: None,
                    classification_label: Some("confidential".to_owned()),
                    description: None,
                },
            ),
            (
                "bonus".to_owned(),
                CatalogColumnDto {
                    id: Uuid::new_v4(),
                    name: "bonus".to_owned(),
                    ordinal: 2,
                    native_type: "float8".to_owned(),
                    logical_type: "float64".to_owned(),
                    nullable: true,
                    is_primary_key: false,
                    unsupported_reason: None,
                    classification_label: Some("confidential".to_owned()),
                    description: None,
                },
            ),
        ]);

        let make_col = |name: &str, min: f64, max: f64| PolicyColumnRule {
            column: name.to_owned(),
            output_name: None,
            classification: Some(ClassificationLabel::Confidential),
            action: ColumnAction::Continuous,
            key_name: None,
            entity_type: None,
            transform_params: Some(TransformParams {
                link_group: Some("comp_pair".to_owned()),
                partition_by: Some(vec!["department".to_owned()]),
                max_partitions: Some(16),
                min: Some(unbak_policy::FiniteF64::new(min).expect("min")),
                max: Some(unbak_policy::FiniteF64::new(max).expect("max")),
                differential_privacy: Some(true),
                epsilon: Some(unbak_policy::FiniteF64::new(2.0).expect("eps")),
                min_partition_size: Some(2),
                preserve_nulls: Some(true),
                ..Default::default()
            }),
            preset_id: None,
            comment: None,
            fk_override: false,
            locked_for_children: false,
        };

        let req = PolicyPreviewRequest {
            snapshot_id: None,
            table_rule: PolicyTableRule {
                mode: crate::models::TableMode::DeIdentify,
                incremental: None,
                schema_name: "hr".to_owned(),
                table_name: "employees".to_owned(),
                entity_key_column: None,
                entity_type: None,
                columns: vec![
                    PolicyColumnRule {
                        column: "department".to_owned(),
                        output_name: None,
                        classification: Some(ClassificationLabel::Public),
                        action: ColumnAction::Keep,
                        key_name: None,
                        entity_type: None,
                        transform_params: None,
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    },
                    make_col("salary", 30_000.0, 400_000.0),
                    make_col("bonus", 0.0, 100_000.0),
                ],
                rows: Vec::new(),
                where_filter: None,
            },
            column: None,
            row_rule_index: None,
            row_filter: None,
            use_unmasked: true,
            reason: Some("continuous preview verification".to_owned()),
        };

        let resp = execute_policy_preview(&req, &ctx).expect("continuous preview succeeds");
        let salary_col = resp
            .columns
            .iter()
            .find(|c| c.column == "salary")
            .expect("salary result");
        let summary = salary_col
            .continuous_summary
            .as_ref()
            .expect("continuous_summary must be populated");
        assert!(summary.observed_partitions <= summary.max_partitions);
        assert_eq!(summary.max_partitions, 16);
        assert!(summary.suppressed_partitions <= summary.observed_partitions);
        assert!(summary.differential_privacy);
        assert!(summary.mean.is_some());
        assert!(summary.std_dev.is_some());
        assert_eq!(summary.correlations.len(), 1);
        assert_eq!(summary.correlations[0].column_a, "salary");
        assert_eq!(summary.correlations[0].column_b, "bonus");
        assert!(
            summary.correlations[0].correlation.get() >= -1.0
                && summary.correlations[0].correlation.get() <= 1.0
        );

        // Serialized continuous_summary and warnings must NEVER contain raw partition keys.
        let summary_json = serde_json::to_string(summary).expect("serialize summary");
        assert!(!summary_json.contains("SecretDeptAlpha"));
        assert!(!summary_json.contains("SecretDeptBeta"));
        for w in &salary_col.warnings {
            assert!(!w.contains("SecretDeptAlpha"));
            assert!(!w.contains("SecretDeptBeta"));
        }

        // When differential_privacy is false, preview must NOT leak un-noised mean, std_dev,
        // or correlations.
        let mut non_dp_req = req.clone();
        for col in &mut non_dp_req.table_rule.columns {
            if let Some(params) = col.transform_params.as_mut() {
                params.differential_privacy = Some(false);
                params.epsilon = None;
                params.min_partition_size = None;
            }
        }
        let non_dp_resp =
            execute_policy_preview(&non_dp_req, &ctx).expect("non-DP continuous preview succeeds");
        let non_dp_summary = non_dp_resp
            .columns
            .iter()
            .find(|c| c.column == "bonus")
            .and_then(|c| c.continuous_summary.as_ref())
            .expect("non-DP continuous_summary present");
        assert!(!non_dp_summary.differential_privacy);
        assert_eq!(non_dp_summary.observed_partitions, 2);
        assert_eq!(non_dp_summary.suppressed_partitions, 0);
        assert!(non_dp_summary.mean.is_none());
        assert!(non_dp_summary.std_dev.is_none());
        assert!(non_dp_summary.correlations.is_empty());

        // All emitted DP synthetic samples must stay within [min, max] (suppressed partitions emit NULL).
        for sample in &salary_col.samples {
            if let Some(raw) = sample.output.as_deref() {
                let val: f64 = raw.parse().expect("numeric sample");
                assert!(
                    (30_000.0..=400_000.0).contains(&val),
                    "out of bounds: {val}"
                );
            }
        }

        // All non-DP synthetic samples must be non-null and within [min, max].
        let non_dp_salary_col = non_dp_resp
            .columns
            .iter()
            .find(|c| c.column == "salary")
            .expect("non-DP salary result");
        assert!(!non_dp_salary_col.samples.is_empty());
        for sample in &non_dp_salary_col.samples {
            let val: f64 = sample
                .output
                .as_deref()
                .expect("non-null non-DP sample")
                .parse()
                .expect("numeric sample");
            assert!(
                (30_000.0..=400_000.0).contains(&val),
                "out of bounds: {val}"
            );
        }
    }

    #[test]
    fn event_timestamps_sequence_preview_preserves_order_and_emits_partition_summary() {
        let mut ctx = sample_context(PolicyEnvironment::LowerEnv);
        let shared = Arc::new(StoredTableSampleRows {
            columns: vec![
                "department".to_owned(),
                "admitted_at".to_owned(),
                "triage_at".to_owned(),
                "discharged_at".to_owned(),
            ],
            rows: Sensitive::new(Zeroizing::new(vec![
                vec![
                    Some("ED".to_owned()),
                    Some("2025-02-14T08:00:00Z".to_owned()),
                    Some("2025-02-14T08:15:00Z".to_owned()),
                    Some("2025-02-14T11:30:00Z".to_owned()),
                ],
                vec![
                    Some("ED".to_owned()),
                    Some("2025-02-14T09:00:00Z".to_owned()),
                    Some("2025-02-14T09:20:00Z".to_owned()),
                    Some("2025-02-14T13:00:00Z".to_owned()),
                ],
                vec![
                    Some("ICU".to_owned()),
                    Some("2025-02-15T06:00:00Z".to_owned()),
                    Some("2025-02-15T07:00:00Z".to_owned()),
                    Some("2025-02-16T14:00:00Z".to_owned()),
                ],
                vec![
                    Some("ICU".to_owned()),
                    Some("2025-02-15T10:00:00Z".to_owned()),
                    None,
                    Some("2025-02-17T12:00:00Z".to_owned()),
                ],
            ])),
        });
        ctx.table_rows = Some(TableCachedRows::from_shared(
            PreviewSampleSource::CatalogUnmasked,
            shared,
        ));
        let ts_col = |name: &str, ordinal: u32| {
            (
                name.to_owned(),
                CatalogColumnDto {
                    id: Uuid::new_v4(),
                    name: name.to_owned(),
                    ordinal,
                    native_type: "datetime2".to_owned(),
                    logical_type: "timestamp_microsecond".to_owned(),
                    nullable: true,
                    is_primary_key: false,
                    unsupported_reason: None,
                    classification_label: Some("phi.quasi".to_owned()),
                    description: None,
                },
            )
        };
        ctx.catalog_columns = BTreeMap::from([
            (
                "department".to_owned(),
                CatalogColumnDto {
                    id: Uuid::new_v4(),
                    name: "department".to_owned(),
                    ordinal: 0,
                    native_type: "varchar(32)".to_owned(),
                    logical_type: "utf8".to_owned(),
                    nullable: false,
                    is_primary_key: false,
                    unsupported_reason: None,
                    classification_label: Some("public".to_owned()),
                    description: None,
                },
            ),
            ts_col("admitted_at", 1),
            ts_col("triage_at", 2),
            ts_col("discharged_at", 3),
        ]);

        let make_stage = |col: &str, order: u16| PolicyColumnRule {
            column: col.to_owned(),
            output_name: None,
            classification: Some(ClassificationLabel::PhiQuasi),
            action: ColumnAction::EventTimestamps,
            entity_type: None,
            key_name: Some("enc_key".to_owned()),
            transform_params: Some(TransformParams {
                sequence_group: Some("encounter_flow".to_owned()),
                sequence_order: Some(order),
                partition_by: Some(vec!["department".to_owned()]),
                max_partitions: Some(16),
                consistent: Some(true),
                preserve_nulls: Some(true),
                ..Default::default()
            }),
            preset_id: None,
            comment: None,
            fk_override: false,
            locked_for_children: false,
        };

        let req = PolicyPreviewRequest {
            snapshot_id: None,
            table_rule: PolicyTableRule {
                mode: crate::models::TableMode::DeIdentify,
                incremental: None,
                schema_name: "dbo".to_owned(),
                table_name: "Encounters".to_owned(),
                entity_type: Some("patient".to_owned()),
                entity_key_column: None,
                columns: vec![
                    PolicyColumnRule {
                        column: "department".to_owned(),
                        output_name: None,
                        classification: Some(ClassificationLabel::Public),
                        action: ColumnAction::Keep,
                        entity_type: None,
                        key_name: None,
                        transform_params: None,
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    },
                    make_stage("admitted_at", 1),
                    make_stage("triage_at", 2),
                    make_stage("discharged_at", 3),
                ],
                rows: Vec::new(),
                where_filter: None,
            },
            column: None,
            row_rule_index: None,
            row_filter: None,
            use_unmasked: true,
            reason: Some("event timestamps sequence preview verification".to_owned()),
        };

        let resp = execute_policy_preview(&req, &ctx).expect("sequence preview succeeds");
        let admit_col = resp
            .columns
            .iter()
            .find(|c| c.column == "admitted_at")
            .expect("admitted_at");
        let summary = admit_col
            .partition_summary
            .expect("partition_summary populated");
        assert_eq!(summary.observed_partitions, 2);
        assert_eq!(summary.max_partitions, 16);

        for row in &resp.rows {
            let a = row.cells["admitted_at"].output.as_deref();
            let t = row.cells["triage_at"].output.as_deref();
            let d = row.cells["discharged_at"].output.as_deref();
            if let (Some(av), Some(tv)) = (a, t) {
                assert!(
                    av <= tv,
                    "row {}: admitted {av} > triage {tv}",
                    row.row_index
                );
            }
            if let (Some(tv), Some(dv)) = (t, d) {
                assert!(
                    tv <= dv,
                    "row {}: triage {tv} > discharged {dv}",
                    row.row_index
                );
            }
            if let (Some(av), Some(dv)) = (a, d) {
                assert!(
                    av <= dv,
                    "row {}: admitted {av} > discharged {dv}",
                    row.row_index
                );
            }
        }
        // Row 3 has null triage_at and preserve_nulls: true -> remains null.
        assert!(resp.rows[3].cells["triage_at"].output.is_none());
    }

    #[test]
    fn categorical_dp_preview_reports_suppression_summary_and_suitability_warning() {
        let mut rows: Vec<Vec<Option<String>>> = Vec::new();
        // 40 rows of COMMON_DX (reliably survives noisy threshold=15), plus 3 rare categories (1 row each) -> 1 surviving category (unsuitable).
        for _ in 0..40 {
            rows.push(vec![Some("COMMON_DX".to_owned())]);
        }
        rows.push(vec![Some("RARE_DX_1".to_owned())]);
        rows.push(vec![Some("RARE_DX_2".to_owned())]);
        rows.push(vec![Some("RARE_DX_3".to_owned())]);

        let mut ctx = sample_context(PolicyEnvironment::LowerEnv);
        let shared = Arc::new(StoredTableSampleRows {
            columns: vec!["diagnosis_category".to_owned()],
            rows: Sensitive::new(Zeroizing::new(rows)),
        });
        ctx.table_rows = Some(TableCachedRows::from_shared(
            PreviewSampleSource::CatalogUnmasked,
            shared,
        ));
        ctx.catalog_columns = BTreeMap::from([(
            "diagnosis_category".to_owned(),
            CatalogColumnDto {
                id: Uuid::new_v4(),
                name: "diagnosis_category".to_owned(),
                ordinal: 0,
                native_type: "varchar(64)".to_owned(),
                logical_type: "utf8".to_owned(),
                nullable: true,
                is_primary_key: false,
                unsupported_reason: None,
                classification_label: Some("phi.direct".to_owned()),
                description: None,
            },
        )]);

        let req = PolicyPreviewRequest {
            snapshot_id: None,
            table_rule: PolicyTableRule {
                mode: crate::models::TableMode::DeIdentify,
                incremental: None,
                schema_name: "dbo".to_owned(),
                table_name: "patients".to_owned(),
                entity_type: Some("patient".to_owned()),
                entity_key_column: None,
                columns: vec![PolicyColumnRule {
                    column: "diagnosis_category".to_owned(),
                    output_name: None,
                    classification: Some(ClassificationLabel::PhiDirect),
                    action: ColumnAction::Categorical,
                    entity_type: None,
                    key_name: None,
                    transform_params: Some(TransformParams {
                        differential_privacy: Some(true),
                        dp_epsilon: Some(FiniteF64::new(1.0).expect("finite")),
                        dp_min_category_count: Some(15),
                        ..Default::default()
                    }),
                    preset_id: None,
                    comment: None,
                    fk_override: false,
                    locked_for_children: false,
                }],
                rows: Vec::new(),
                where_filter: None,
            },
            column: None,
            row_rule_index: None,
            row_filter: None,
            use_unmasked: true,
            reason: Some("dp preview verification".to_owned()),
        };

        let resp = execute_policy_preview(&req, &ctx).expect("preview succeeds");
        let col = resp
            .columns
            .iter()
            .find(|c| c.column == "diagnosis_category")
            .expect("diagnosis_category result");

        let dp = col.dp_summary.expect("dp_summary must be populated");
        assert_eq!(dp.surviving_categories, 1);
        assert_eq!(dp.min_category_count, 15);
        assert_eq!(dp.effective_threshold, 15);
        assert!(dp.unsuitable);
        assert!(
            col.warnings
                .iter()
                .any(|w| w.contains("only 1 surviving category") && w.contains("tokenize")),
            "expected DP suitability warning without exact pre-noise counts, got {:?}",
            col.warnings
        );
        // Warnings must never leak exact pre-noise observed/suppressed counts.
        assert!(
            !col.warnings.iter().any(|w| w.contains("3 of 4")),
            "warning leaked exact pre-noise category counts: {:?}",
            col.warnings
        );
        // No lower-env forbidden warning since DP satisfies lower-env guardrails.
        assert!(
            !col.warnings.iter().any(|w| w.contains("lower-env")),
            "unexpected lower-env warning: {:?}",
            col.warnings
        );
        // Rare categories never appear in output.
        for sample in &col.samples {
            if let Some(out) = sample.output.as_deref() {
                assert_eq!(out, "COMMON_DX");
            }
        }
    }

    #[test]
    fn preview_categorical_dp_populates_dp_summary_on_synthetic_fallback() {
        let ctx = sample_context(PolicyEnvironment::LowerEnv);
        let req = PolicyPreviewRequest {
            snapshot_id: None,
            table_rule: PolicyTableRule {
                mode: crate::models::TableMode::DeIdentify,
                incremental: None,
                schema_name: "dbo".to_owned(),
                table_name: "patients".to_owned(),
                entity_type: Some("patient".to_owned()),
                entity_key_column: None,
                columns: vec![PolicyColumnRule {
                    column: "diagnosis_category".to_owned(),
                    output_name: None,
                    classification: Some(ClassificationLabel::PhiDirect),
                    action: ColumnAction::Categorical,
                    entity_type: None,
                    key_name: None,
                    transform_params: Some(TransformParams {
                        differential_privacy: Some(true),
                        dp_epsilon: Some(FiniteF64::new(1.0).expect("finite")),
                        dp_min_category_count: Some(15),
                        ..Default::default()
                    }),
                    preset_id: None,
                    comment: None,
                    fk_override: false,
                    locked_for_children: false,
                }],
                rows: Vec::new(),
                where_filter: None,
            },
            column: Some("diagnosis_category".to_owned()),
            row_rule_index: None,
            row_filter: None,
            use_unmasked: false,
            reason: None,
        };

        let resp = execute_policy_preview(&req, &ctx).expect("synthetic preview succeeds");
        let col = resp
            .columns
            .iter()
            .find(|c| c.column == "diagnosis_category")
            .expect("diagnosis_category result");
        let dp = col
            .dp_summary
            .expect("dp_summary must be wired in synthetic/single-column preview");
        assert_eq!(dp.surviving_categories, 0);
        assert_eq!(dp.effective_threshold, 15);
        assert!(dp.unsuitable);
        assert!(
            col.warnings
                .iter()
                .any(|w| w.contains("suppressed all categories") && w.contains("tokenize")),
            "expected all-suppressed warning, got {:?}",
            col.warnings
        );
    }

    #[test]
    fn preview_geo_paired_columns_returns_qualifying_and_fallback_rows() {
        let ctx = sample_context(PolicyEnvironment::LowerEnv);
        let req = PolicyPreviewRequest {
            snapshot_id: None,
            table_rule: PolicyTableRule {
                mode: crate::models::TableMode::DeIdentify,
                incremental: None,
                schema_name: "dbo".to_owned(),
                table_name: "patients".to_owned(),
                entity_type: Some("patient".to_owned()),
                entity_key_column: None,
                columns: vec![
                    PolicyColumnRule {
                        column: "home_lat".to_owned(),
                        output_name: None,
                        classification: Some(ClassificationLabel::PhiDirect),
                        action: ColumnAction::Geo,
                        entity_type: None,
                        key_name: Some("geo-hmac-v1".to_owned()),
                        transform_params: Some(TransformParams {
                            role: Some(GeoRole::Latitude),
                            geo_group: Some("patient_home".to_owned()),
                            grid_size_km: Some(FiniteF64::new(4.9).expect("finite")),
                            min_cell_count: Some(15),
                            consistent: Some(true),
                            preserve_nulls: Some(true),
                            ..Default::default()
                        }),
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    },
                    PolicyColumnRule {
                        column: "home_lon".to_owned(),
                        output_name: None,
                        classification: Some(ClassificationLabel::PhiDirect),
                        action: ColumnAction::Geo,
                        entity_type: None,
                        key_name: Some("geo-hmac-v1".to_owned()),
                        transform_params: Some(TransformParams {
                            role: Some(GeoRole::Longitude),
                            geo_group: Some("patient_home".to_owned()),
                            grid_size_km: Some(FiniteF64::new(4.9).expect("finite")),
                            min_cell_count: Some(15),
                            consistent: Some(true),
                            preserve_nulls: Some(true),
                            ..Default::default()
                        }),
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    },
                ],
                rows: Vec::new(),
                where_filter: None,
            },
            column: Some("home_lat".to_owned()),
            row_rule_index: None,
            row_filter: None,
            use_unmasked: false,
            reason: None,
        };

        let resp1 = execute_policy_preview(&req, &ctx).expect("geo preview 1 succeeds");
        let resp2 = execute_policy_preview(&req, &ctx).expect("geo preview 2 succeeds");
        assert_eq!(resp1.geo_previews, resp2.geo_previews);
        assert!(!resp1.geo_previews.is_empty());
        assert!(
            resp1
                .geo_previews
                .iter()
                .any(|r| !r.is_fallback && r.cell_status.starts_with("Qualifying cell")),
            "expected qualifying cell row, got {:?}",
            resp1.geo_previews
        );
        assert!(
            resp1
                .geo_previews
                .iter()
                .any(|r| r.is_fallback && r.cell_status.starts_with("Nearest grid fallback")),
            "expected fallback row, got {:?}",
            resp1.geo_previews
        );
    }

    fn make_catalog_col(
        name: &str,
        ordinal: u32,
        native_type: &str,
        logical_type: &str,
        label: &str,
    ) -> CatalogColumnDto {
        CatalogColumnDto {
            id: Uuid::new_v4(),
            name: name.to_owned(),
            ordinal,
            native_type: native_type.to_owned(),
            logical_type: logical_type.to_owned(),
            nullable: ordinal > 0,
            is_primary_key: false,
            unsupported_reason: None,
            classification_label: Some(label.to_owned()),
            description: None,
        }
    }

    fn build_linked_continuous_preview_fixture(
        num_cols: usize,
        num_rows: usize,
        link_group: &str,
        partition_by: Vec<String>,
        key_name: Option<&str>,
        differential_privacy: bool,
    ) -> (PolicyPreviewContext, PolicyPreviewRequest) {
        let mut ctx = sample_context(PolicyEnvironment::LowerEnv);
        let mut col_names = vec!["department".to_owned()];
        for c in 0..num_cols {
            col_names.push(format!("metric_{c}"));
        }

        let mut rows = Vec::with_capacity(num_rows);
        for i in 0..num_rows {
            let base = 50_000.0 + ((i % 4) as f64) * 15_000.0 + ((i % 20) as f64) * 500.0;
            let mut row = Vec::with_capacity(col_names.len());
            row.push(Some(format!("dept_{}", i % 4)));
            for c in 0..num_cols {
                let val = base * (1.0 + (c as f64) * 0.1) + ((i * (c + 1)) % 17) as f64 * 25.0;
                let cell = if c == 1 {
                    format!("{}", val.round() as i64)
                } else {
                    format!("{val:.2}")
                };
                row.push(Some(cell));
            }
            rows.push(row);
        }

        ctx.table_rows = Some(TableCachedRows::from_shared(
            PreviewSampleSource::CatalogUnmasked,
            Arc::new(StoredTableSampleRows {
                columns: col_names,
                rows: Sensitive::new(Zeroizing::new(rows)),
            }),
        ));

        let mut catalog = BTreeMap::from([(
            "department".to_owned(),
            make_catalog_col("department", 0, "varchar(64)", "utf8", "public"),
        )]);
        let mut rule_cols = vec![PolicyColumnRule {
            column: "department".to_owned(),
            output_name: None,
            classification: Some(ClassificationLabel::Public),
            action: ColumnAction::Keep,
            key_name: None,
            entity_type: None,
            transform_params: None,
            preset_id: None,
            comment: None,
            fk_override: false,
            locked_for_children: false,
        }];
        for c in 0..num_cols {
            let name = format!("metric_{c}");
            let (native, logical) = if c == 1 {
                ("bigint", "int64")
            } else {
                ("float8", "float64")
            };
            catalog.insert(
                name.clone(),
                make_catalog_col(&name, (c + 1) as u32, native, logical, "confidential"),
            );
            rule_cols.push(PolicyColumnRule {
                column: name,
                output_name: None,
                classification: Some(ClassificationLabel::Confidential),
                action: ColumnAction::Continuous,
                key_name: key_name.map(str::to_owned),
                entity_type: None,
                transform_params: Some(TransformParams {
                    link_group: Some(link_group.to_owned()),
                    partition_by: Some(partition_by.clone()),
                    max_partitions: Some(16),
                    min: Some(FiniteF64::new(0.0).expect("min")),
                    max: Some(FiniteF64::new(500_000.0).expect("max")),
                    differential_privacy: Some(differential_privacy),
                    epsilon: differential_privacy.then(|| FiniteF64::new(2.0).expect("epsilon")),
                    min_partition_size: differential_privacy.then_some(2),
                    preserve_nulls: Some(true),
                    ..Default::default()
                }),
                preset_id: None,
                comment: None,
                fk_override: false,
                locked_for_children: false,
            });
        }
        ctx.catalog_columns = catalog;

        let req = PolicyPreviewRequest {
            snapshot_id: None,
            table_rule: PolicyTableRule {
                mode: crate::models::TableMode::DeIdentify,
                incremental: None,
                schema_name: "hr".to_owned(),
                table_name: "compensation".to_owned(),
                entity_key_column: None,
                entity_type: None,
                columns: rule_cols,
                rows: Vec::new(),
                where_filter: None,
            },
            column: None,
            row_rule_index: None,
            row_filter: None,
            use_unmasked: true,
            reason: Some("continuous link-group cache test".to_owned()),
        };

        (ctx, req)
    }

    #[test]
    fn continuous_link_group_preview_caches_single_pass_profile_and_outputs() {
        let (ctx, req) = build_linked_continuous_preview_fixture(
            4,
            120,
            "comp_bundle",
            vec!["department".to_owned(), "missing_part_col".to_owned()],
            Some("comp_key"),
            true,
        );

        let resp = execute_policy_preview(&req, &ctx).expect("linked continuous preview succeeds");
        assert_eq!(
            last_continuous_group_computations(),
            1,
            "4-column continuous link_group must profile and transform once"
        );

        let metric_cols: Vec<&ColumnPreviewResult> = resp
            .columns
            .iter()
            .filter(|c| c.column.starts_with("metric_"))
            .collect();
        assert_eq!(metric_cols.len(), 4);

        let first_summary = metric_cols[0]
            .continuous_summary
            .as_ref()
            .expect("summary present");
        assert_eq!(first_summary.correlations.len(), 6);
        let expected_missing_warning = "preview partition column `missing_part_col` is not available in cached sample rows; using synthetic partition values";

        for col in &metric_cols {
            let summary = col
                .continuous_summary
                .as_ref()
                .expect("every linked column gets a summary");
            assert_eq!(
                summary.observed_partitions,
                first_summary.observed_partitions
            );
            assert_eq!(
                summary.suppressed_partitions,
                first_summary.suppressed_partitions
            );
            assert_eq!(summary.correlations, first_summary.correlations);
            assert!(summary.mean.is_some());
            assert!(summary.std_dev.is_some());
            assert_eq!(
                col.warnings
                    .iter()
                    .filter(|w| w.as_str() == expected_missing_warning)
                    .count(),
                1,
                "column {} must receive missing partition warning once: {:?}",
                col.column,
                col.warnings
            );
        }

        // Verify int64 sibling preserved integer Arrow output formatting.
        let int_col = metric_cols
            .iter()
            .find(|c| c.column == "metric_1")
            .expect("metric_1 present");
        for sample in &int_col.samples {
            if let Some(out) = sample.output.as_deref() {
                assert!(
                    out.parse::<i64>().is_ok(),
                    "int64 sibling output should format as i64, got {out}"
                );
            }
        }
    }

    #[test]
    fn continuous_link_group_cache_isolates_unlinked_null_mismatch_and_param_overrides() {
        let (mut ctx, mut req) = build_linked_continuous_preview_fixture(
            4,
            60,
            "comp_bundle",
            vec!["department".to_owned()],
            Some("comp_key"),
            false,
        );

        // Inject a null in metric_2 row 0 (different base_row_positions) and append an unlinked column.
        let orig = ctx.table_rows.as_ref().expect("table_rows");
        let mut rows: Vec<Vec<Option<String>>> = orig.data.rows.expose_secret().to_vec();
        rows[0][3] = None; // index 3 = metric_2
        for (i, r) in rows.iter_mut().enumerate() {
            r.push(Some(format!("{:.2}", 1_000.0 + i as f64 * 10.0)));
        }
        let mut col_names = orig.data.columns.clone();
        col_names.push("standalone_metric".to_owned());
        ctx.table_rows = Some(TableCachedRows::from_shared(
            PreviewSampleSource::CatalogUnmasked,
            Arc::new(StoredTableSampleRows {
                columns: col_names,
                rows: Sensitive::new(Zeroizing::new(rows)),
            }),
        ));
        ctx.catalog_columns.insert(
            "standalone_metric".to_owned(),
            make_catalog_col("standalone_metric", 5, "float8", "float64", "confidential"),
        );

        // Give metric_3 a different max_partitions so its cache key differs.
        req.table_rule.columns[4]
            .transform_params
            .as_mut()
            .expect("params")
            .max_partitions = Some(8);
        req.table_rule.columns.push(PolicyColumnRule {
            column: "standalone_metric".to_owned(),
            output_name: None,
            classification: Some(ClassificationLabel::Confidential),
            action: ColumnAction::Continuous,
            key_name: Some("standalone_key".to_owned()),
            entity_type: None,
            transform_params: Some(TransformParams {
                link_group: None,
                partition_by: Some(vec!["department".to_owned()]),
                max_partitions: Some(16),
                min: Some(FiniteF64::new(0.0).expect("min")),
                max: Some(FiniteF64::new(50_000.0).expect("max")),
                differential_privacy: Some(false),
                preserve_nulls: Some(true),
                ..Default::default()
            }),
            preset_id: None,
            comment: None,
            fk_override: false,
            locked_for_children: false,
        });

        let resp = execute_policy_preview(&req, &ctx).expect("isolated preview succeeds");
        // Expected computations:
        // 1: metric_0 + metric_1 (shared cache entry)
        // 2: metric_2 (different base_row_positions due to null at row 0)
        // 3: metric_3 (different max_partitions = 8)
        // 4: standalone_metric (unlinked -> bypasses cache)
        assert_eq!(last_continuous_group_computations(), 4);
        assert!(
            resp.rows[0].cells["metric_2"].output.is_none(),
            "null row in metric_2 must stay aligned as None"
        );
        assert!(
            resp.rows[0].cells["metric_0"].output.is_some(),
            "non-null row in metric_0 must remain populated"
        );
    }

    struct LinkedContinuousBenchInputs<'a> {
        ctx: &'a PolicyPreviewContext,
        table_rule: &'a PolicyTableRule,
        col_inputs: &'a [(String, LogicalType, Vec<String>)],
        filtered_rows: &'a [&'a Vec<Option<String>>],
        source_col_index: &'a BTreeMap<&'a str, usize>,
        row_positions: &'a [usize],
        entity_keys: &'a [Option<Sensitive<String>>],
    }

    fn run_linked_continuous_bench_pass(
        bench: &LinkedContinuousBenchInputs<'_>,
        use_shared_cache: bool,
    ) -> Vec<Vec<Option<String>>> {
        let partition_by = vec!["department".to_owned()];
        let entity_type = EntityType::Patient;
        let bounds = (
            Some(FiniteF64::new(0.0).expect("min")),
            Some(FiniteF64::new(500_000.0).expect("max")),
        );
        let mut shared_cache = ContinuousLinkGroupCache::default();
        let mut out = Vec::with_capacity(bench.col_inputs.len());
        for (name, lt, vals) in bench.col_inputs {
            let mut warnings = Vec::new();
            let params = ContinuousPreviewParams {
                policy_id: bench.ctx.policy_id,
                table_ref: "hr.compensation",
                column: name,
                logical_type: lt,
                entity_type: &entity_type,
                link_group: Some("bench_group"),
                partition_by: &partition_by,
                max_partitions: Some(16),
                bounds,
                differential_privacy: false,
                epsilon: None,
                min_partition_size: None,
                key_ref: Some("bench_key"),
                preserve_nulls: true,
                table_rule: bench.table_rule,
                catalog_columns: &bench.ctx.catalog_columns,
                row_rule_index: None,
                inputs: vals,
                entity_keys: bench.entity_keys,
                row_positions: bench.row_positions,
                filtered_rows: bench.filtered_rows,
                source_col_index: bench.source_col_index,
            };
            let mut ephemeral_cache = ContinuousLinkGroupCache::default();
            let cache = if use_shared_cache {
                &mut shared_cache
            } else {
                &mut ephemeral_cache
            };
            let (pairs, _) =
                apply_continuous_preview(&params, cache, &mut warnings).expect("preview ok");
            assert!(warnings.is_empty(), "unexpected warnings: {warnings:?}");
            out.push(pairs.into_iter().map(|p| p.output).collect());
        }
        out
    }

    #[test]
    fn continuous_link_group_preview_cache_matches_uncached_single_pass() {
        const NUM_COLS: usize = 8;
        const NUM_ROWS: usize = 256;

        let (ctx, req) = build_linked_continuous_preview_fixture(
            NUM_COLS,
            NUM_ROWS,
            "bench_group",
            vec!["department".to_owned()],
            Some("bench_key"),
            false,
        );

        let table_rows = ctx.table_rows.as_ref().expect("table_rows");
        let raw_rows = table_rows.data.rows.expose_secret();
        let filtered_rows: Vec<&Vec<Option<String>>> = raw_rows.iter().collect();
        let source_col_index: BTreeMap<&str, usize> = table_rows
            .data
            .columns
            .iter()
            .enumerate()
            .map(|(idx, name)| (name.as_str(), idx))
            .collect();
        let row_positions: Vec<usize> = (0..NUM_ROWS).collect();
        let entity_keys: Vec<Option<Sensitive<String>>> = (0..NUM_ROWS)
            .map(|r| Some(Sensitive::new(format!("ent-{r}"))))
            .collect();
        let col_inputs: Vec<(String, LogicalType, Vec<String>)> = (0..NUM_COLS)
            .map(|c| {
                let name = format!("metric_{c}");
                let ci = source_col_index[name.as_str()];
                let lt = if c == 1 {
                    LogicalType::Int64
                } else {
                    LogicalType::Float64
                };
                let vals = filtered_rows
                    .iter()
                    .map(|r| r[ci].clone().expect("non-null"))
                    .collect();
                (name, lt, vals)
            })
            .collect();

        let bench = LinkedContinuousBenchInputs {
            ctx: &ctx,
            table_rule: &req.table_rule,
            col_inputs: &col_inputs,
            filtered_rows: &filtered_rows,
            source_col_index: &source_col_index,
            row_positions: &row_positions,
            entity_keys: &entity_keys,
        };

        // Verify exact output parity and computation counts first.
        reset_continuous_group_compute_count();
        let uncached_out = run_linked_continuous_bench_pass(&bench, false);
        assert_eq!(last_continuous_group_computations(), NUM_COLS);

        reset_continuous_group_compute_count();
        let cached_out = run_linked_continuous_bench_pass(&bench, true);
        assert_eq!(last_continuous_group_computations(), 1);
        assert_eq!(
            cached_out, uncached_out,
            "cached and uncached linked continuous outputs must match identically"
        );

        // Also verify end-to-end execute_policy_preview uses single-pass caching.
        let e2e = execute_policy_preview(&req, &ctx).expect("e2e preview succeeds");
        assert_eq!(last_continuous_group_computations(), 1);
        assert_eq!(e2e.columns.len(), NUM_COLS + 1);
    }

    #[test]
    fn preview_unique_email_and_custom_email_domain() {
        let ctx = sample_context(PolicyEnvironment::LowerEnv);
        let run_preview = |kind: FakeKind, email_domain: Option<&str>| {
            let req = PolicyPreviewRequest {
                snapshot_id: None,
                table_rule: PolicyTableRule {
                    mode: crate::models::TableMode::DeIdentify,
                    incremental: None,
                    schema_name: "dbo".to_owned(),
                    table_name: "patients".to_owned(),
                    entity_type: Some("patient".to_owned()),
                    entity_key_column: None,
                    columns: vec![PolicyColumnRule {
                        column: "email".to_owned(),
                        output_name: None,
                        classification: Some(ClassificationLabel::PhiDirect),
                        action: ColumnAction::Fake,
                        entity_type: None,
                        key_name: None,
                        transform_params: Some(TransformParams {
                            kind: Some(kind),
                            email_domain: email_domain.map(str::to_owned),
                            ..Default::default()
                        }),
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    }],
                    rows: Vec::new(),
                    where_filter: None,
                },
                column: Some("email".to_owned()),
                row_rule_index: None,
                row_filter: None,
                use_unmasked: false,
                reason: None,
            };
            execute_policy_preview(&req, &ctx)
                .expect("preview succeeds")
                .columns
                .into_iter()
                .find(|c| c.column == "email")
                .expect("email column")
        };

        let default_unique = run_preview(FakeKind::UniqueEmail, None);
        let custom_unique = run_preview(FakeKind::UniqueEmail, Some("QA.Example.Test"));
        assert!(!default_unique.samples.is_empty());
        assert_eq!(default_unique.samples.len(), custom_unique.samples.len());
        for (def_s, cust_s) in default_unique
            .samples
            .iter()
            .zip(custom_unique.samples.iter())
        {
            let def_out = def_s.output.as_deref().expect("output");
            let cust_out = cust_s.output.as_deref().expect("output");
            let (def_local, def_dom) = def_out.split_once('@').expect("at sign");
            let (cust_local, cust_dom) = cust_out.split_once('@').expect("at sign");
            assert_eq!(def_dom, "synthetic.invalid");
            assert_eq!(cust_dom, "qa.example.test");
            assert_eq!(def_local, cust_local);
            assert_eq!(def_local.len(), 36);
        }

        let custom_email = run_preview(FakeKind::Email, Some("qa.example.test"));
        for sample in &custom_email.samples {
            let out = sample.output.as_deref().expect("output");
            assert!(out.ends_with("@qa.example.test"), "got {out}");
        }
    }

    #[test]
    fn array_map_preview_transforms_elements_and_preserves_nulls() {
        use crate::models::ArrayElementRuleParam;

        let mut ctx = sample_context(PolicyEnvironment::LowerEnv);
        ctx.catalog_columns.insert(
            "contact_tags".to_owned(),
            CatalogColumnDto {
                id: Uuid::new_v4(),
                ordinal: 10,
                name: "contact_tags".to_owned(),
                native_type: "text[]".to_owned(),
                logical_type: "list<utf8>".to_owned(),
                nullable: true,
                is_primary_key: false,
                unsupported_reason: None,
                classification_label: Some("phi.direct".to_owned()),
                description: None,
            },
        );
        ctx.column_samples.insert(
            "contact_tags".to_owned(),
            ColumnCachedSamples {
                source: PreviewSampleSource::CatalogMasked,
                values: Sensitive::new(Zeroizing::new(vec![
                    r#"["Alice-123",null,"Bob-456"]"#.to_owned(),
                    r#"[]"#.to_owned(),
                ])),
            },
        );

        let req = PolicyPreviewRequest {
            snapshot_id: None,
            table_rule: PolicyTableRule {
                mode: crate::models::TableMode::DeIdentify,
                incremental: None,
                schema_name: "dbo".to_owned(),
                table_name: "patients".to_owned(),
                entity_type: Some("patient".to_owned()),
                entity_key_column: None,
                columns: vec![PolicyColumnRule {
                    column: "contact_tags".to_owned(),
                    output_name: None,
                    classification: Some(ClassificationLabel::PhiDirect),
                    action: ColumnAction::ArrayMap,
                    entity_type: None,
                    key_name: None,
                    transform_params: Some(TransformParams {
                        element_rule: Some(Box::new(ArrayElementRuleParam {
                            action: ColumnAction::CharacterScramble,
                            key_name: None,
                            transform_params: Some(Box::new(TransformParams {
                                preserve_case: Some(true),
                                consistent: Some(true),
                                ..Default::default()
                            })),
                        })),
                        preserve_null_elements: Some(true),
                        on_element_error: Some(unbak_policy::ParseErrorFallback::Null),
                        ..Default::default()
                    }),
                    preset_id: None,
                    comment: None,
                    fk_override: false,
                    locked_for_children: false,
                }],
                rows: Vec::new(),
                where_filter: None,
            },
            column: Some("contact_tags".to_owned()),
            row_rule_index: None,
            row_filter: None,
            use_unmasked: false,
            reason: None,
        };

        let col = execute_policy_preview(&req, &ctx)
            .expect("array_map preview succeeds")
            .columns
            .into_iter()
            .find(|c| c.column == "contact_tags")
            .expect("contact_tags column");
        assert_eq!(col.samples.len(), 2);

        let first_out: Vec<Option<String>> =
            serde_json::from_str(col.samples[0].output.as_deref().expect("first output"))
                .expect("valid JSON array");
        assert_eq!(first_out.len(), 3);
        assert_ne!(first_out[0].as_deref(), Some("Alice-123"));
        assert_eq!(first_out[1], None);
        assert_ne!(first_out[2].as_deref(), Some("Bob-456"));

        assert_eq!(col.samples[1].output.as_deref(), Some("[]"));
    }

    #[test]
    fn parse_logical_type_rejects_nested_lists_without_recursion() {
        let (ty1, warn1) = parse_logical_type("list<list<utf8>>");
        assert_eq!(ty1, LogicalType::Utf8);
        assert!(warn1.is_some());

        let (ty2, warn2) = parse_logical_type("text[][]");
        assert_eq!(ty2, LogicalType::Utf8);
        assert!(warn2.is_some());

        let (ty3, warn3) = parse_logical_type("list<utf8>");
        assert_eq!(ty3, LogicalType::list(LogicalType::Utf8).unwrap());
        assert!(warn3.is_none());
    }

    #[test]
    fn array_map_preview_honors_on_element_error_per_element() {
        use crate::models::{ArrayElementRuleParam, PathRuleParam};

        let mut ctx = sample_context(PolicyEnvironment::ProdAnalytics);
        ctx.catalog_columns.insert(
            "payloads".to_owned(),
            CatalogColumnDto {
                id: Uuid::new_v4(),
                ordinal: 11,
                name: "payloads".to_owned(),
                native_type: "text[]".to_owned(),
                logical_type: "list<utf8>".to_owned(),
                nullable: true,
                is_primary_key: false,
                unsupported_reason: None,
                classification_label: Some("phi.direct".to_owned()),
                description: None,
            },
        );
        ctx.column_samples.insert(
            "payloads".to_owned(),
            ColumnCachedSamples {
                source: PreviewSampleSource::CatalogMasked,
                values: Sensitive::new(Zeroizing::new(vec![
                    r#"["{\"mrn\":\"MRN-1001\"}","bad-json"]"#.to_owned(),
                ])),
            },
        );

        let run_with_fallback = |fallback: unbak_policy::ParseErrorFallback| {
            let req = PolicyPreviewRequest {
                snapshot_id: None,
                table_rule: PolicyTableRule {
                    mode: crate::models::TableMode::DeIdentify,
                    incremental: None,
                    schema_name: "dbo".to_owned(),
                    table_name: "patients".to_owned(),
                    entity_type: Some("patient".to_owned()),
                    entity_key_column: None,
                    columns: vec![PolicyColumnRule {
                        column: "payloads".to_owned(),
                        output_name: None,
                        classification: Some(ClassificationLabel::PhiDirect),
                        action: ColumnAction::ArrayMap,
                        entity_type: None,
                        key_name: None,
                        transform_params: Some(TransformParams {
                            element_rule: Some(Box::new(ArrayElementRuleParam {
                                action: ColumnAction::JsonMask,
                                key_name: None,
                                transform_params: Some(Box::new(TransformParams {
                                    path_rules: Some(vec![PathRuleParam {
                                        path: "$.mrn".to_owned(),
                                        action: ColumnAction::Redact,
                                        key_name: None,
                                        transform_params: Some(Box::new(TransformParams {
                                            mask_char: Some("*".to_owned()),
                                            keep_last: Some(0),
                                            ..Default::default()
                                        })),
                                    }]),
                                    on_parse_error: Some(unbak_policy::ParseErrorFallback::FailRun),
                                    ..Default::default()
                                })),
                            })),
                            preserve_null_elements: Some(true),
                            on_element_error: Some(fallback),
                            ..Default::default()
                        }),
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    }],
                    rows: Vec::new(),
                    where_filter: None,
                },
                column: Some("payloads".to_owned()),
                row_rule_index: None,
                row_filter: None,
                use_unmasked: false,
                reason: None,
            };
            execute_policy_preview(&req, &ctx)
                .expect("preview succeeds")
                .columns
                .into_iter()
                .find(|c| c.column == "payloads")
                .expect("payloads col")
        };

        let keep_col = run_with_fallback(unbak_policy::ParseErrorFallback::Keep);
        let keep_out: Vec<Option<String>> =
            serde_json::from_str(keep_col.samples[0].output.as_deref().unwrap()).unwrap();
        assert!(!keep_out[0].as_deref().unwrap().contains("MRN-1001"));
        assert_eq!(keep_out[1].as_deref(), Some("bad-json"));

        let redact_col = run_with_fallback(unbak_policy::ParseErrorFallback::Redact);
        let redact_out: Vec<Option<String>> =
            serde_json::from_str(redact_col.samples[0].output.as_deref().unwrap()).unwrap();
        assert!(!redact_out[0].as_deref().unwrap().contains("MRN-1001"));
        assert_eq!(redact_out[1].as_deref(), Some("***-****"));

        let fail_col = run_with_fallback(unbak_policy::ParseErrorFallback::FailRun);
        assert!(fail_col.samples[0].output.is_none());
        assert!(
            fail_col
                .warnings
                .iter()
                .any(|w| w.contains("on_element_error: fail_run"))
        );
    }
}
