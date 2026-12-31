//! Sink schema, staging, per-partition write manifest, commit metadata types, and shared
//! validation/commit helpers.

use std::collections::BTreeSet;
use std::sync::Arc;
use std::time::Duration;

use arrow_schema::{Field, Schema, SchemaRef};
use unbak_types::LogicalType;

use crate::catalog::TableId;
use crate::ctx::Ctx;
use crate::error::{Error, Result};
use crate::plan::PartitionId;

/// Maximum permitted byte length for a sink namespace, database, table, or column identifier.
pub const MAX_IDENT_LEN: usize = 255;

/// Interpolation placeholder supported in [`DestinationNamingConfig::namespace_format`] when
/// [`DestinationNamespaceMode::Custom`] is active.
pub const SOURCE_NAMESPACE_TOKEN: &str = "${SOURCE_NAMESPACE}";

/// Destination metadata column name storing the pipeline run identifier (`LogicalType::Utf8`).
pub const DESTINATION_METADATA_RUN_ID_COLUMN: &str = "_unbak_run_id";

/// Destination metadata column name storing the UTC row extraction timestamp
/// (`LogicalType::TimestampMicrosecond`).
pub const DESTINATION_METADATA_EXTRACTED_AT_COLUMN: &str = "_unbak_extracted_at";

/// Ordered list of reserved destination metadata column names appended when a pipeline enables
/// `include_destination_metadata_columns`.
pub const DESTINATION_METADATA_COLUMNS: [&str; 2] = [
    DESTINATION_METADATA_RUN_ID_COLUMN,
    DESTINATION_METADATA_EXTRACTED_AT_COLUMN,
];

/// Construct the canonical Arrow [`Field`] definitions for the opt-in destination metadata
/// columns (`_unbak_run_id` and `_unbak_extracted_at`).
///
/// Both fields are marked non-nullable at the Arrow layer; sinks in [`WriteMode::Lake`] and
/// [`WriteMode::Incremental`] automatically widen non-primary-key columns to nullable/optional so
/// enabling metadata columns on an existing destination table evolves cleanly across historical
/// rows.
///
/// # Errors
/// Returns [`Error::Type`] if canonical Arrow field construction fails.
pub fn destination_metadata_fields() -> Result<[Field; 2]> {
    let run_id_field =
        LogicalType::Utf8.to_arrow_field(DESTINATION_METADATA_RUN_ID_COLUMN, false)?;
    let extracted_at_field = LogicalType::TimestampMicrosecond
        .to_arrow_field(DESTINATION_METADATA_EXTRACTED_AT_COLUMN, false)?;
    Ok([run_id_field, extracted_at_field])
}

/// Return a copy of `schema` with [`DESTINATION_METADATA_RUN_ID_COLUMN`] (`_unbak_run_id`) and
/// [`DESTINATION_METADATA_EXTRACTED_AT_COLUMN`] (`_unbak_extracted_at`) appended.
///
/// Preserves existing field definitions and top-level schema metadata.
///
/// # Errors
/// Returns [`Error::InvalidInput`] if `schema` already contains a column named `_unbak_run_id`
/// or `_unbak_extracted_at`, or [`Error::Type`] if canonical field construction fails.
pub fn append_destination_metadata_fields(schema: &SchemaRef) -> Result<SchemaRef> {
    for reserved in DESTINATION_METADATA_COLUMNS {
        if schema.index_of(reserved).is_ok() {
            return Err(Error::data(
                "append_destination_metadata_fields",
                format!(
                    "schema already contains reserved destination metadata column `{reserved}`"
                ),
            ));
        }
    }

    let [run_id_field, extracted_at_field] = destination_metadata_fields()?;
    let mut fields: Vec<Field> = schema
        .fields()
        .iter()
        .map(|field| field.as_ref().clone())
        .collect();
    fields.push(run_id_field);
    fields.push(extracted_at_field);

    Ok(Arc::new(Schema::new_with_metadata(
        fields,
        schema.metadata().clone(),
    )))
}

/// Airbyte-style destination namespace routing mode configured per pipeline.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "serde", serde(rename_all = "snake_case"))]
pub enum DestinationNamespaceMode {
    /// Route all tables into the sink's configured default database or namespace.
    #[default]
    DestinationDefined,
    /// Mirror each source table's schema as the destination database or namespace
    /// (falling back to the sink default when the source schema is empty).
    SourceDefined,
    /// Compute the destination database or namespace from a custom template supporting plain
    /// identifier text and `${SOURCE_NAMESPACE}` interpolation.
    Custom,
}

impl DestinationNamespaceMode {
    /// Return the canonical `snake_case` wire representation.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::DestinationDefined => "destination_defined",
            Self::SourceDefined => "source_defined",
            Self::Custom => "custom",
        }
    }

    /// Return the backward-compatible default namespace mode for a sink kind (`destination_defined`
    /// for ClickHouse, `source_defined` for Iceberg).
    #[must_use]
    pub fn default_for_sink_kind(sink_kind: &str) -> Self {
        if sink_kind.eq_ignore_ascii_case("iceberg") {
            Self::SourceDefined
        } else {
            Self::DestinationDefined
        }
    }
}

/// Sink connector family used to preserve exact legacy table-name resolution rules in
/// [`resolve_destination_target`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum DestinationSinkKind {
    /// ClickHouse sink (legacy `destination_defined` joins non-matching source schemas as
    /// `"{schema}_{table}"` inside `config.database`).
    ClickHouse,
    /// Apache Iceberg sink (legacy `source_defined` places tables under `warehouse_root/<ns>/<table>`).
    Iceberg,
}

impl DestinationSinkKind {
    /// Parse a sink kind string (`"clickhouse"` or `"iceberg"`, case-insensitive).
    #[must_use]
    pub fn from_kind_str(kind: &str) -> Self {
        if kind.eq_ignore_ascii_case("iceberg") {
            Self::Iceberg
        } else {
            Self::ClickHouse
        }
    }
}

/// Per-pipeline destination namespace and table-prefix configuration.
#[derive(Debug, Clone, Default, PartialEq, Eq, Hash)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
pub struct DestinationNamingConfig {
    /// Namespace routing mode (`destination_defined`, `source_defined`, or `custom`).
    pub namespace_mode: DestinationNamespaceMode,
    /// Custom namespace template used when `namespace_mode` is [`DestinationNamespaceMode::Custom`].
    pub namespace_format: Option<String>,
    /// Optional prefix prepended to destination table names.
    pub table_prefix: Option<String>,
}

/// Validated destination `(namespace, table)` identifier pair returned by
/// [`resolve_destination_target`].
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
pub struct ResolvedDestination {
    /// Validated destination database (ClickHouse) or namespace (Iceberg).
    pub namespace: String,
    /// Validated destination table name (including any configured table prefix).
    pub table: String,
}

/// Maximum permitted byte length for a sanitized run identifier segment.
pub const MAX_RUN_ID_SEGMENT_LEN: usize = 128;

/// Policy controlling how ASCII hyphens (`'-'`) are handled when sanitizing a run identifier
/// segment with [`sanitize_run_id_segment`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RunIdHyphenPolicy {
    /// Preserve ASCII hyphens (`'-'`) as-is (for example Iceberg file paths and snapshot
    /// metadata).
    Preserve,
    /// Replace ASCII hyphens (`'-'`) with underscores (`'_'`) (for example SQL table
    /// identifiers).
    ReplaceWithUnderscore,
}

/// Target table shape mode requested from a [`crate::Sink`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum WriteMode {
    /// Raw mode: mirrors source nullability and writes directly to stage tables before swap.
    Raw,
    /// Lake mode: analytics/lake-friendly schema (for example Iceberg Parquet or ClickHouse
    /// Nullable non-PK columns with `_version`).
    Lake,
    /// Incremental delta mode: uses lake-compatible schema (`ReplacingMergeTree(_version)` in
    /// ClickHouse, appended Parquet snapshots in Iceberg) and appends delta batches without
    /// overwriting prior committed rows.
    ///
    /// Delivery is at-least-once if a crash or control-plane write failure occurs after
    /// `Sink::commit` succeeds and before the watermark is persisted: on replay, ClickHouse
    /// `ReplacingMergeTree(_version)` deduplicates overlapping primary keys on merge, whereas
    /// Iceberg appends a new Parquet snapshot that may contain duplicate rows until downstream
    /// compaction or query-time deduplication.
    Incremental,
    /// Full-refresh append mode: reads the full source table on every run and appends
    /// de-identified snapshot rows without overwriting prior committed snapshots.
    ///
    /// ClickHouse targets use `MergeTree()` with nullable non-PK columns so repeated keys
    /// across runs do not collapse, and commit via `INSERT INTO target SELECT * FROM stage`.
    /// Iceberg targets use lake-compatible optional non-PK fields and append a new snapshot.
    FullRefreshAppend,
}

/// Target table definition passed to [`crate::Sink::prepare`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TargetSchema {
    /// Destination (or source) table identifier.
    pub table: TableId,
    /// Canonical Arrow schema (carrying `unbak.logical_type` field metadata where needed).
    pub arrow_schema: SchemaRef,
    /// Primary key or ordering key column names in order.
    pub primary_key: Vec<String>,
    /// Optional per-pipeline destination naming configuration applied by the sink.
    ///
    /// When `None`, sinks preserve their exact legacy naming behavior.
    pub destination_naming: Option<DestinationNamingConfig>,
}

impl TargetSchema {
    /// Construct a [`TargetSchema`] with no destination naming overrides (legacy sink naming).
    #[must_use]
    pub fn new(table: TableId, arrow_schema: SchemaRef, primary_key: Vec<String>) -> Self {
        Self {
            table,
            arrow_schema,
            primary_key,
            destination_naming: None,
        }
    }

    /// Attach a per-pipeline [`DestinationNamingConfig`] to this target schema.
    #[must_use]
    pub fn with_destination_naming(mut self, naming: DestinationNamingConfig) -> Self {
        self.destination_naming = Some(naming);
        self
    }
}

/// Validated column and primary-key name sets extracted from a [`TargetSchema`] by
/// [`validate_target_schema`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidatedTargetSchema<'a> {
    /// Distinct validated column names present in `schema.arrow_schema`.
    pub column_names: BTreeSet<&'a str>,
    /// Distinct validated primary-key column names (guaranteed to be a subset of `column_names`).
    pub primary_key_names: BTreeSet<&'a str>,
}

/// Opaque staging handle created once per run by [`crate::Sink::prepare`] and passed to all
/// worker [`crate::Sink::write`] calls and the coordinator's [`crate::Sink::commit`] /
/// [`crate::Sink::abort`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StageHandle {
    /// Sink-assigned staging table, prefix, or transaction identifier.
    pub stage_id: String,
    /// Destination table being staged.
    pub target_table: TableId,
    /// Target write mode selected during [`crate::Sink::prepare`].
    pub mode: WriteMode,
}

/// Manifest returned by [`crate::Sink::write`] for a single completed partition.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PartitionWrite {
    /// Deterministic identifier of the partition that was written.
    pub partition_id: PartitionId,
    /// Total rows written for this partition.
    pub rows_written: u64,
    /// Total encoded payload bytes written for this partition.
    pub bytes_written: u64,
    /// Sink-specific artifact identifiers (for example ClickHouse block dedup tokens or
    /// Iceberg data-file paths).
    pub artifact_ids: Vec<String>,
}

/// Summary returned by [`crate::Sink::commit`] after atomically publishing all partitions of a run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommitInfo {
    /// Sink-assigned commit, snapshot, or swap identifier.
    pub commit_id: String,
    /// Number of distinct partitions committed.
    pub partitions_committed: usize,
    /// Total rows published across all committed partitions.
    pub total_rows: u64,
    /// Total bytes published across all committed partitions.
    pub total_bytes: u64,
}

/// Request passed to [`crate::Sink::execute_post_commit_sql`] after [`crate::Sink::commit`]
/// succeeds.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PostCommitSqlRequest {
    /// Human-readable script name for diagnostics and audit metadata.
    pub script_name: String,
    /// SQL text to execute against the destination.
    pub sql: String,
    /// Per-script execution timeout budget.
    pub timeout: Duration,
    /// Sink commit identifier returned by [`crate::Sink::commit`].
    pub commit_id: String,
}

/// Sanitized, value-free outcome returned by [`crate::Sink::execute_post_commit_sql`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PostCommitSqlOutcome {
    /// Short value-free execution summary suitable for run details and logs.
    pub summary: String,
    /// Optional row count reported by the destination (never raw row data).
    pub rows_affected: Option<u64>,
}

/// Maximum byte length of a sanitized SQL error summary surfaced to logs and the UI.
pub const MAX_SANITIZED_SQL_ERROR_LEN: usize = 256;

/// Sanitize a raw SQL execution error so logs, API responses, and UI banners never expose
/// destination row values, single-quoted literals, credentials, or unbounded error text.
#[must_use]
pub fn sanitize_sql_error(raw: &str) -> String {
    // 1. Replace single-quoted SQL literals ('...' including escaped '') with '<redacted>'.
    let mut scrubbed = String::with_capacity(raw.len().min(MAX_SANITIZED_SQL_ERROR_LEN));
    let mut chars = raw.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\'' {
            scrubbed.push_str("'<redacted>'");
            while let Some(inner) = chars.next() {
                if inner == '\'' {
                    if chars.peek() == Some(&'\'') {
                        let _ = chars.next();
                    } else {
                        break;
                    }
                }
            }
        } else if ch.is_control() {
            scrubbed.push(' ');
        } else {
            scrubbed.push(ch);
        }
    }

    // 2. Redact credential-bearing tokens (URLs with userinfo, password=/token=/key=/secret=).
    let mut tokens: Vec<String> = Vec::new();
    for token in scrubbed.split_whitespace() {
        let lower = token.to_ascii_lowercase();
        if (lower.contains("://") && token.contains('@'))
            || lower.starts_with("password=")
            || lower.starts_with("passwd=")
            || lower.starts_with("token=")
            || lower.starts_with("secret=")
            || lower.starts_with("api_key=")
            || lower.starts_with("x-clickhouse-key")
        {
            tokens.push("<redacted>".to_owned());
        } else {
            tokens.push(token.to_owned());
        }
    }

    let joined = tokens.join(" ");
    let trimmed = joined.trim();
    if trimmed.is_empty() {
        return "SQL execution failed".to_owned();
    }

    if trimmed.len() <= MAX_SANITIZED_SQL_ERROR_LEN {
        return trimmed.to_owned();
    }

    let max_prefix = MAX_SANITIZED_SQL_ERROR_LEN.saturating_sub(3);
    let cut = trimmed.floor_char_boundary(max_prefix);
    let prefix = trimmed.get(..cut).unwrap_or("");
    format!("{prefix}...")
}

/// Validated partition commit tallies produced by [`validate_commit_writes`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CommitTally {
    /// Number of distinct partitions being committed.
    pub partitions_committed: usize,
    /// Overflow-checked sum of `rows_written` across all committed partitions.
    pub total_rows: u64,
    /// Overflow-checked sum of `bytes_written` across all committed partitions.
    pub total_bytes: u64,
}

/// Strictly validate a sink identifier (`[A-Za-z_][A-Za-z0-9_]{0,254}`).
///
/// Restricting identifiers to ASCII letters, digits, and underscores (starting with a letter or
/// underscore) prevents SQL injection, path traversal, and catalog key ambiguities across
/// databases, namespaces, tables, and columns.
///
/// # Errors
/// Returns [`Error::InvalidInput`] if `ident` is empty, exceeds [`MAX_IDENT_LEN`], or contains
/// disallowed characters.
pub fn validate_ident(ident: &str, role: &'static str) -> Result<()> {
    let bytes = ident.as_bytes();
    let Some(&first) = bytes.first() else {
        return Err(Error::data(
            "validate_ident",
            format!("{role} identifier must not be empty"),
        ));
    };
    if bytes.len() > MAX_IDENT_LEN {
        return Err(Error::data(
            "validate_ident",
            format!(
                "{role} identifier length {} exceeds maximum {MAX_IDENT_LEN}",
                bytes.len()
            ),
        ));
    }
    if !(first.is_ascii_alphabetic() || first == b'_') {
        return Err(Error::data(
            "validate_ident",
            format!("{role} identifier must start with an ASCII letter or underscore"),
        ));
    }
    if !bytes
        .iter()
        .all(|&b| b.is_ascii_alphanumeric() || b == b'_')
    {
        return Err(Error::data(
            "validate_ident",
            format!("{role} identifier must contain only ASCII letters, digits, and underscores"),
        ));
    }
    Ok(())
}

fn reject_unsafe_template_chars(value: &str, role: &'static str) -> Result<()> {
    if value.contains("..") || value.contains('/') || value.contains('\\') {
        return Err(Error::data(
            "validate_destination_naming",
            format!("{role} must not contain path traversal or slash characters"),
        ));
    }
    Ok(())
}

/// Validate a [`DestinationNamingConfig`] independently of any specific source table.
///
/// Rejects path traversal segments, disallowed SQL/path characters, empty or extraneous custom
/// templates, unknown `${...}` tokens, and values exceeding [`MAX_IDENT_LEN`].
///
/// # Errors
/// Returns [`Error::InvalidInput`] if any field violates identifier or template safety rules.
pub fn validate_destination_naming_config(config: &DestinationNamingConfig) -> Result<()> {
    if let Some(raw_prefix) = config.table_prefix.as_deref()
        && !raw_prefix.is_empty()
    {
        reject_unsafe_template_chars(raw_prefix, "destination_table_prefix")?;
        validate_ident(raw_prefix, "destination_table_prefix")?;
        if raw_prefix.len() >= MAX_IDENT_LEN {
            return Err(Error::data(
                "validate_destination_naming",
                format!("destination_table_prefix length must be less than {MAX_IDENT_LEN}"),
            ));
        }
    }

    match config.namespace_mode {
        DestinationNamespaceMode::Custom => {
            let raw_format = config.namespace_format.as_deref().unwrap_or("");
            if raw_format.is_empty() {
                return Err(Error::data(
                    "validate_destination_naming",
                    "destination_namespace_format is required when destination_namespace_mode is custom",
                ));
            }
            reject_unsafe_template_chars(raw_format, "destination_namespace_format")?;
            let probe = raw_format.replace(SOURCE_NAMESPACE_TOKEN, "src");
            if probe.contains('$') || probe.contains('{') || probe.contains('}') {
                return Err(Error::data(
                    "validate_destination_naming",
                    "destination_namespace_format only supports the ${SOURCE_NAMESPACE} token and ASCII identifier characters",
                ));
            }
            validate_ident(&probe, "destination_namespace_format")?;
        }
        DestinationNamespaceMode::DestinationDefined | DestinationNamespaceMode::SourceDefined => {
            if let Some(raw_format) = config.namespace_format.as_deref()
                && !raw_format.is_empty()
            {
                return Err(Error::data(
                    "validate_destination_naming",
                    "destination_namespace_format is only allowed when destination_namespace_mode is custom",
                ));
            }
        }
    }

    Ok(())
}

/// Resolve a source [`TableId`] into validated destination `(namespace, table)` identifiers using
/// an optional per-pipeline [`DestinationNamingConfig`] and the sink's configured default
/// database/namespace.
///
/// - When `naming` is `None`, preserves exact legacy sink naming:
///   - ClickHouse: `destination_defined` (`default_namespace`, `name` if `schema` is empty or
///     equals `default_namespace`, else `"{schema}_{name}"`).
///   - Iceberg: `source_defined` (`schema` if non-empty else `default_namespace`, `name`).
/// - When `naming` is `Some`:
///   - `DestinationDefined`: routes to `default_namespace`. ClickHouse preserves `"{schema}_{name}"`
///     disambiguation when `schema` is non-empty and differs from `default_namespace`; Iceberg uses
///     `name`. Any configured `table_prefix` is prepended.
///   - `SourceDefined`: routes to `source_table.schema` (falling back to `default_namespace` when
///     empty) with table `"{prefix}{name}"`.
///   - `Custom`: interpolates `${SOURCE_NAMESPACE}` with `source_table.schema` (falling back to
///     `default_namespace` when empty) and writes table `"{prefix}{name}"`.
///
/// Both resolved identifiers are strictly validated against [`validate_ident`] and
/// [`MAX_IDENT_LEN`].
///
/// Resolved identifiers preserve their original casing without case folding, matching Linux
/// ClickHouse's case-sensitive identifier semantics. Iceberg catalogs backed by case-insensitive
/// metastores (such as AWS Glue or Hive Metastore) may treat differently cased identifiers as the
/// same table, whereas case-sensitive REST/Nessie catalogs distinguish them; target-uniqueness
/// checks compare resolved `(namespace, table)` pairs case-sensitively unless per-catalog
/// case-sensitivity configuration is introduced.
///
/// # Errors
/// Returns [`Error::InvalidInput`] if the naming config, default namespace, source table, or
/// resolved identifiers fail validation.
pub fn resolve_destination_target(
    source_table: &TableId,
    naming: Option<&DestinationNamingConfig>,
    default_namespace: &str,
    sink_kind: DestinationSinkKind,
) -> Result<ResolvedDestination> {
    validate_ident(default_namespace, "namespace")?;
    validate_ident(&source_table.name, "table")?;
    if !source_table.schema.is_empty() {
        validate_ident(&source_table.schema, "schema")?;
    }

    if let Some(cfg) = naming {
        validate_destination_naming_config(cfg)?;
    }

    let mode = naming.map_or(
        match sink_kind {
            DestinationSinkKind::ClickHouse => DestinationNamespaceMode::DestinationDefined,
            DestinationSinkKind::Iceberg => DestinationNamespaceMode::SourceDefined,
        },
        |cfg| cfg.namespace_mode,
    );
    let prefix = naming
        .and_then(|cfg| cfg.table_prefix.as_deref())
        .unwrap_or("");
    let source_ns = if source_table.schema.is_empty() {
        default_namespace
    } else {
        source_table.schema.as_str()
    };

    let namespace = match mode {
        DestinationNamespaceMode::DestinationDefined => default_namespace.to_owned(),
        DestinationNamespaceMode::SourceDefined => source_ns.to_owned(),
        DestinationNamespaceMode::Custom => {
            let template = naming
                .and_then(|cfg| cfg.namespace_format.as_deref())
                .unwrap_or("");
            template.replace(SOURCE_NAMESPACE_TOKEN, source_ns)
        }
    };

    let base_table = match (mode, sink_kind) {
        (DestinationNamespaceMode::DestinationDefined, DestinationSinkKind::ClickHouse)
            if !source_table.schema.is_empty() && source_table.schema != default_namespace =>
        {
            format!("{}_{}", source_table.schema, source_table.name)
        }
        _ => source_table.name.clone(),
    };

    let table = if prefix.is_empty() {
        base_table
    } else {
        format!("{prefix}{base_table}")
    };

    validate_ident(&namespace, "namespace")?;
    validate_ident(&table, "table")?;

    Ok(ResolvedDestination { namespace, table })
}

/// Validate and normalize a run identifier for safe embedding in staging identifiers, file names,
/// and commit metadata (`[A-Za-z0-9_-]{1,128}`).
///
/// Hyphens (`'-'`) are handled explicitly according to `hyphen_policy`.
///
/// # Errors
/// Returns [`Error::InvalidInput`] if `run_id` is empty, exceeds [`MAX_RUN_ID_SEGMENT_LEN`]
/// bytes, or contains characters outside `[A-Za-z0-9_-]`.
pub fn sanitize_run_id_segment(run_id: &str, hyphen_policy: RunIdHyphenPolicy) -> Result<String> {
    if run_id.is_empty() {
        return Err(Error::data(
            "sanitize_run_id_segment",
            "run_id must not be empty",
        ));
    }
    if run_id.len() > MAX_RUN_ID_SEGMENT_LEN {
        return Err(Error::data(
            "sanitize_run_id_segment",
            format!(
                "run_id length {} exceeds maximum {MAX_RUN_ID_SEGMENT_LEN}",
                run_id.len()
            ),
        ));
    }
    let mut out = String::with_capacity(run_id.len());
    for byte in run_id.bytes() {
        if byte.is_ascii_alphanumeric() || byte == b'_' {
            out.push(char::from(byte));
        } else if byte == b'-' {
            match hyphen_policy {
                RunIdHyphenPolicy::Preserve => out.push('-'),
                RunIdHyphenPolicy::ReplaceWithUnderscore => out.push('_'),
            }
        } else {
            return Err(Error::data(
                "sanitize_run_id_segment",
                "run_id must contain only ASCII alphanumerics, underscores, and hyphens",
            ));
        }
    }
    Ok(out)
}

/// Validate a [`TargetSchema`] before building sink DDL or table metadata.
///
/// Enforces that:
/// - `schema.arrow_schema` contains at least one column,
/// - every column name passes [`validate_ident`] and is unique,
/// - every primary-key column name passes [`validate_ident`], exists in `schema.arrow_schema`
///   (otherwise returning [`Error::UnknownColumn`]), and is unique.
///
/// # Errors
/// Returns [`Error::InvalidInput`] for empty schemas, invalid identifiers, duplicate columns, or
/// duplicate primary-key columns; and [`Error::UnknownColumn`] when a primary-key column does not
/// exist in `schema.arrow_schema`.
pub fn validate_target_schema<'a>(
    schema: &'a TargetSchema,
    context: &'static str,
) -> Result<ValidatedTargetSchema<'a>> {
    let fields = schema.arrow_schema.fields();
    if fields.is_empty() {
        return Err(Error::data(
            context,
            "target schema must contain at least one column",
        ));
    }

    let mut column_names = BTreeSet::new();
    for field in fields {
        validate_ident(field.name(), "column")?;
        if !column_names.insert(field.name().as_str()) {
            return Err(Error::data(
                context,
                format!("duplicate column `{}` in target schema", field.name()),
            ));
        }
    }

    let mut primary_key_names = BTreeSet::new();
    for pk_col in &schema.primary_key {
        validate_ident(pk_col, "primary_key")?;
        if !column_names.contains(pk_col.as_str()) {
            return Err(Error::UnknownColumn {
                table: schema.table.to_string(),
                column: pk_col.clone(),
            });
        }
        if !primary_key_names.insert(pk_col.as_str()) {
            return Err(Error::data(
                context,
                format!("duplicate primary key column `{pk_col}`"),
            ));
        }
    }

    Ok(ValidatedTargetSchema {
        column_names,
        primary_key_names,
    })
}

/// Validate cancellation, partition uniqueness, and overflow-checked row/byte totals for
/// [`crate::Sink::commit`].
///
/// # Errors
/// Returns:
/// - [`Error::Cancelled`] if `ctx.is_cancelled()` is `true`,
/// - [`Error::DuplicatePartition`] if `writes` contains duplicate [`PartitionId`] entries
///   (ADR 0011),
/// - [`Error::InvalidInput`] if summing `rows_written` or `bytes_written` overflows `u64`.
pub fn validate_commit_writes(
    ctx: &Ctx,
    writes: &[PartitionWrite],
    context: &'static str,
) -> Result<CommitTally> {
    if ctx.is_cancelled() {
        return Err(Error::Cancelled);
    }

    let mut seen: BTreeSet<PartitionId> = BTreeSet::new();
    let mut total_rows: u64 = 0;
    let mut total_bytes: u64 = 0;

    for write in writes {
        if !seen.insert(write.partition_id) {
            return Err(Error::DuplicatePartition {
                partition_id: write.partition_id.to_hex(),
            });
        }
        total_rows = total_rows
            .checked_add(write.rows_written)
            .ok_or_else(|| Error::data(context, "total_rows counter overflow"))?;
        total_bytes = total_bytes
            .checked_add(write.bytes_written)
            .ok_or_else(|| Error::data(context, "total_bytes counter overflow"))?;
    }

    Ok(CommitTally {
        partitions_committed: writes.len(),
        total_rows,
        total_bytes,
    })
}

/// Validate a user-supplied post-commit SQL script before saving it in the control plane or
/// executing it against a destination sink (such as `DuckDB`).
///
/// Rejects:
/// - empty or whitespace-only scripts,
/// - embedded NUL (`\0`) bytes,
/// - any line whose leading non-whitespace character is `.` (blocking `DuckDB` CLI dot-commands
///   such as `.shell`, `.system`, `.read`, `.output`, and `.open`),
/// - disallowed administrative or external-access SQL statements (`ATTACH`, `COPY`, `INSTALL`,
///   `FORCE INSTALL`, `LOAD`, `SET`, `RESET`, `PRAGMA`, `EXPORT DATABASE`, `IMPORT DATABASE`),
///   including when nested after multiple `;`-delimited statements, SQL comments, or `EXPLAIN`
///   prefixes.
///
/// # Errors
/// Returns [`Error::InvalidInput`] with a value-free explanation if the script violates any rule
/// above.
pub fn validate_post_commit_sql(sql: &str) -> Result<()> {
    const CONTEXT: &str = "validate_post_commit_sql";

    if sql.trim().is_empty() {
        return Err(Error::data(
            CONTEXT,
            "post-commit SQL script must not be empty",
        ));
    }
    if sql.as_bytes().contains(&0) {
        return Err(Error::data(
            CONTEXT,
            "post-commit SQL script must not contain NUL bytes",
        ));
    }

    for line in sql.lines() {
        let trimmed = line.trim_start_matches(|ch: char| ch.is_whitespace() || ch == '\u{feff}');
        if trimmed.starts_with('.') {
            return Err(Error::data(
                CONTEXT,
                "CLI dot-commands (lines beginning with '.') are not allowed in post-commit SQL",
            ));
        }
    }

    for statement_tokens in extract_sql_statement_heads(sql) {
        validate_statement_head(&statement_tokens, CONTEXT)?;
    }

    Ok(())
}

/// Validate the leading tokens of a single top-level SQL statement.
fn validate_statement_head(tokens: &[SqlHeadToken], context: &'static str) -> Result<()> {
    let mut idx = 0usize;

    // Unwrap `EXPLAIN [ANALYZE] [(options...)] <inner statement>` so `EXPLAIN ANALYZE COPY ...`
    // cannot bypass statement-level restrictions.
    if matches!(tokens.get(idx), Some(SqlHeadToken::Word(w)) if w == "EXPLAIN") {
        idx = idx.saturating_add(1);
        loop {
            match tokens.get(idx) {
                Some(SqlHeadToken::Word(w)) if w == "ANALYZE" => {
                    idx = idx.saturating_add(1);
                }
                Some(SqlHeadToken::ParenGroup) => {
                    idx = idx.saturating_add(1);
                }
                _ => break,
            }
        }
    }

    let first = match tokens.get(idx) {
        Some(SqlHeadToken::Word(w)) => w.as_str(),
        _ => return Ok(()),
    };
    let second = match tokens.get(idx.saturating_add(1)) {
        Some(SqlHeadToken::Word(w)) => Some(w.as_str()),
        _ => None,
    };

    let disallowed: Option<&'static str> = match (first, second) {
        ("ATTACH", _) => Some("ATTACH"),
        ("COPY", _) => Some("COPY"),
        ("INSTALL", _) => Some("INSTALL"),
        ("FORCE", Some("INSTALL")) => Some("FORCE INSTALL"),
        ("LOAD", _) => Some("LOAD"),
        ("SET", _) => Some("SET"),
        ("RESET", _) => Some("RESET"),
        ("PRAGMA", _) => Some("PRAGMA"),
        ("EXPORT", Some("DATABASE")) => Some("EXPORT DATABASE"),
        ("IMPORT", Some("DATABASE")) => Some("IMPORT DATABASE"),
        _ => None,
    };

    if let Some(stmt) = disallowed {
        return Err(Error::data(
            context,
            format!("disallowed SQL statement `{stmt}` in post-commit SQL"),
        ));
    }

    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum SqlHeadToken {
    Word(String),
    ParenGroup,
    Other,
}

/// Tokenize the leading head tokens of each top-level `;`-delimited SQL statement while properly
/// skipping single-quoted strings, double-quoted identifiers, dollar-quoted strings, `--` line
/// comments, and nested `/* ... */` block comments.
fn extract_sql_statement_heads(sql: &str) -> Vec<Vec<SqlHeadToken>> {
    const MAX_HEAD_TOKENS: usize = 6;

    let bytes = sql.as_bytes();
    let len = bytes.len();
    let mut pos = 0usize;
    let mut paren_depth = 0usize;
    let mut statements: Vec<Vec<SqlHeadToken>> = Vec::new();
    let mut current: Vec<SqlHeadToken> = Vec::new();

    while pos < len {
        let Some(&b) = bytes.get(pos) else {
            break;
        };

        // Whitespace
        if b.is_ascii_whitespace() {
            pos = pos.saturating_add(1);
            continue;
        }

        // Line comment: -- ... \n
        if b == b'-' && bytes.get(pos.saturating_add(1)) == Some(&b'-') {
            pos = pos.saturating_add(2);
            while let Some(&cb) = bytes.get(pos) {
                pos = pos.saturating_add(1);
                if cb == b'\n' {
                    break;
                }
            }
            continue;
        }

        // Nested block comment: /* ... */
        if b == b'/' && bytes.get(pos.saturating_add(1)) == Some(&b'*') {
            pos = pos.saturating_add(2);
            let mut depth = 1usize;
            while pos < len && depth > 0 {
                if bytes.get(pos) == Some(&b'/') && bytes.get(pos.saturating_add(1)) == Some(&b'*')
                {
                    depth = depth.saturating_add(1);
                    pos = pos.saturating_add(2);
                } else if bytes.get(pos) == Some(&b'*')
                    && bytes.get(pos.saturating_add(1)) == Some(&b'/')
                {
                    depth = depth.saturating_sub(1);
                    pos = pos.saturating_add(2);
                } else {
                    pos = pos.saturating_add(1);
                }
            }
            continue;
        }

        // Single-quoted string literal: '...' (with '' escaping)
        if b == b'\'' {
            if paren_depth == 0 && current.len() < MAX_HEAD_TOKENS {
                current.push(SqlHeadToken::Other);
            }
            pos = pos.saturating_add(1);
            while let Some(&sb) = bytes.get(pos) {
                pos = pos.saturating_add(1);
                if sb == b'\'' {
                    if bytes.get(pos) == Some(&b'\'') {
                        pos = pos.saturating_add(1);
                    } else {
                        break;
                    }
                }
            }
            continue;
        }

        // Double-quoted identifier: "..." (with "" escaping)
        if b == b'"' {
            if paren_depth == 0 && current.len() < MAX_HEAD_TOKENS {
                current.push(SqlHeadToken::Other);
            }
            pos = pos.saturating_add(1);
            while let Some(&db) = bytes.get(pos) {
                pos = pos.saturating_add(1);
                if db == b'"' {
                    if bytes.get(pos) == Some(&b'"') {
                        pos = pos.saturating_add(1);
                    } else {
                        break;
                    }
                }
            }
            continue;
        }

        // Dollar-quoted string: $tag$...$tag$ or $$...$$
        if b == b'$'
            && let Some((tag_end, tag)) = parse_dollar_quote_tag(bytes, pos)
        {
            if paren_depth == 0 && current.len() < MAX_HEAD_TOKENS {
                current.push(SqlHeadToken::Other);
            }
            pos = tag_end;
            let tag_len = tag.len();
            let mut found_end = false;
            while pos.saturating_add(tag_len) <= len {
                if bytes.get(pos..pos.saturating_add(tag_len)) == Some(tag) {
                    pos = pos.saturating_add(tag_len);
                    found_end = true;
                    break;
                }
                pos = pos.saturating_add(1);
            }
            if !found_end {
                pos = len;
            }
            continue;
        }

        // Top-level statement delimiter
        if b == b';' && paren_depth == 0 {
            if !current.is_empty() {
                statements.push(std::mem::take(&mut current));
            }
            pos = pos.saturating_add(1);
            continue;
        }

        // Parentheses
        if b == b'(' {
            if paren_depth == 0 && current.len() < MAX_HEAD_TOKENS {
                current.push(SqlHeadToken::ParenGroup);
            }
            paren_depth = paren_depth.saturating_add(1);
            pos = pos.saturating_add(1);
            continue;
        }
        if b == b')' {
            paren_depth = paren_depth.saturating_sub(1);
            pos = pos.saturating_add(1);
            continue;
        }

        // Unquoted ASCII word / keyword
        if b.is_ascii_alphabetic() || b == b'_' {
            let start = pos;
            pos = pos.saturating_add(1);
            while let Some(&wb) = bytes.get(pos) {
                if wb.is_ascii_alphanumeric() || wb == b'_' {
                    pos = pos.saturating_add(1);
                } else {
                    break;
                }
            }
            if paren_depth == 0
                && current.len() < MAX_HEAD_TOKENS
                && let Some(slice) = sql.get(start..pos)
            {
                current.push(SqlHeadToken::Word(slice.to_ascii_uppercase()));
            }
            continue;
        }

        if paren_depth == 0 && current.len() < MAX_HEAD_TOKENS {
            current.push(SqlHeadToken::Other);
        }
        pos = pos.saturating_add(1);
    }

    if !current.is_empty() {
        statements.push(current);
    }

    statements
}

fn parse_dollar_quote_tag(bytes: &[u8], start: usize) -> Option<(usize, &[u8])> {
    if bytes.get(start) != Some(&b'$') {
        return None;
    }
    let mut pos = start.saturating_add(1);
    if bytes.get(pos) == Some(&b'$') {
        let end = pos.saturating_add(1);
        return bytes.get(start..end).map(|tag| (end, tag));
    }
    let first = *bytes.get(pos)?;
    if !(first.is_ascii_alphabetic() || first == b'_') {
        return None;
    }
    pos = pos.saturating_add(1);
    while let Some(&b) = bytes.get(pos) {
        if b == b'$' {
            let end = pos.saturating_add(1);
            return bytes.get(start..end).map(|tag| (end, tag));
        }
        if !(b.is_ascii_alphanumeric() || b == b'_') {
            return None;
        }
        pos = pos.saturating_add(1);
    }
    None
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use arrow_schema::{DataType, Field, Schema};
    use tokio_util::sync::CancellationToken;

    use crate::budget::ByteBudget;
    use crate::ctx::RunId;
    use crate::error::ErrorKind;
    use crate::plan::{PartitionSpec, Projection, Selection};

    use super::*;

    fn test_ctx(cancel: CancellationToken) -> Ctx {
        let budget = Arc::new(ByteBudget::new(1024).expect("budget"));
        Ctx::new(RunId::new("run-test-1"), budget, cancel)
    }

    fn test_partition_id(stripe: u32) -> PartitionId {
        let table = TableId::new("dbo", "orders");
        let projection = Projection::new(vec!["id".to_owned()]).expect("projection");
        let selection = Selection::new(table, projection);
        PartitionId::compute(
            "test-source",
            &selection,
            &PartitionSpec::Streaming {
                stripe,
                start_block: 0,
                end_block: 10,
            },
        )
    }

    #[test]
    fn validate_ident_accepts_valid_and_rejects_invalid() {
        assert!(validate_ident("orders_2026", "table").is_ok());
        assert!(validate_ident("_internal", "column").is_ok());
        assert!(validate_ident(&"a".repeat(MAX_IDENT_LEN), "column").is_ok());

        let err_empty = validate_ident("", "table").expect_err("empty");
        assert_eq!(err_empty.kind(), ErrorKind::Data);
        assert!(
            err_empty
                .to_string()
                .contains("table identifier must not be empty")
        );

        let err_len = validate_ident(&"a".repeat(MAX_IDENT_LEN + 1), "column").expect_err("len");
        assert_eq!(err_len.kind(), ErrorKind::Data);
        assert!(
            err_len
                .to_string()
                .contains("column identifier length 256 exceeds maximum 255")
        );

        for bad_start in ["1abc", "../etc"] {
            let err = validate_ident(bad_start, "table").expect_err("bad start");
            assert_eq!(err.kind(), ErrorKind::Data);
            assert!(
                err.to_string()
                    .contains("table identifier must start with an ASCII letter or underscore")
            );
        }

        for bad in ["a-b", "a b", "a/b", "a;DROP", "a`b", "a\"b", "a'b", "a\0b"] {
            let err = validate_ident(bad, "table").expect_err("bad char");
            assert_eq!(err.kind(), ErrorKind::Data);
            assert!(err.to_string().contains(
                "table identifier must contain only ASCII letters, digits, and underscores"
            ));
        }
    }

    #[test]
    fn sanitize_run_id_segment_respects_hyphen_policy_and_bounds() {
        assert_eq!(
            sanitize_run_id_segment("run-2026_01", RunIdHyphenPolicy::Preserve).expect("preserve"),
            "run-2026_01"
        );
        assert_eq!(
            sanitize_run_id_segment("run-2026_01", RunIdHyphenPolicy::ReplaceWithUnderscore)
                .expect("replace"),
            "run_2026_01"
        );

        let max_valid = "r".repeat(MAX_RUN_ID_SEGMENT_LEN);
        assert_eq!(
            sanitize_run_id_segment(&max_valid, RunIdHyphenPolicy::Preserve).expect("max len"),
            max_valid
        );

        let err_empty =
            sanitize_run_id_segment("", RunIdHyphenPolicy::Preserve).expect_err("empty");
        assert_eq!(err_empty.kind(), ErrorKind::Data);
        assert!(err_empty.to_string().contains("run_id must not be empty"));

        let err_len = sanitize_run_id_segment(
            &"r".repeat(MAX_RUN_ID_SEGMENT_LEN + 1),
            RunIdHyphenPolicy::ReplaceWithUnderscore,
        )
        .expect_err("too long");
        assert_eq!(err_len.kind(), ErrorKind::Data);
        assert!(
            err_len
                .to_string()
                .contains("run_id length 129 exceeds maximum 128")
        );

        for bad in ["bad/run", "bad run", "bad.run", "bad:run"] {
            let err =
                sanitize_run_id_segment(bad, RunIdHyphenPolicy::Preserve).expect_err("bad char");
            assert_eq!(err.kind(), ErrorKind::Data);
            assert!(err.to_string().contains(
                "run_id must contain only ASCII alphanumerics, underscores, and hyphens"
            ));
        }
    }

    #[test]
    fn validate_target_schema_accepts_valid_and_rejects_errors() {
        let valid = TargetSchema {
            table: TableId::new("dbo", "orders"),
            arrow_schema: Arc::new(Schema::new(vec![
                Field::new("id", DataType::Int64, false),
                Field::new("name", DataType::Utf8, true),
            ])),
            primary_key: vec!["id".to_owned()],
            destination_naming: None,
        };
        let checked = validate_target_schema(&valid, "test_ctx").expect("valid schema");
        assert!(checked.column_names.contains("id"));
        assert!(checked.column_names.contains("name"));
        assert!(checked.primary_key_names.contains("id"));
        assert!(!checked.primary_key_names.contains("name"));

        // Empty schema rejected.
        let empty = TargetSchema {
            table: TableId::new("dbo", "empty"),
            arrow_schema: Arc::new(Schema::empty()),
            primary_key: vec![],
            destination_naming: None,
        };
        let err = validate_target_schema(&empty, "test_ctx").expect_err("empty schema");
        assert_eq!(err.kind(), ErrorKind::Data);
        assert!(
            err.to_string()
                .contains("target schema must contain at least one column")
        );

        // Invalid column identifier rejected.
        let bad_col = TargetSchema {
            table: TableId::new("dbo", "bad"),
            arrow_schema: Arc::new(Schema::new(vec![Field::new(
                "bad-col",
                DataType::Int64,
                false,
            )])),
            primary_key: vec![],
            destination_naming: None,
        };
        assert_eq!(
            validate_target_schema(&bad_col, "test_ctx")
                .expect_err("bad col")
                .kind(),
            ErrorKind::Data
        );

        // Duplicate column rejected.
        let dup_col = TargetSchema {
            table: TableId::new("dbo", "dup"),
            arrow_schema: Arc::new(Schema::new(vec![
                Field::new("id", DataType::Int64, false),
                Field::new("id", DataType::Int64, true),
            ])),
            primary_key: vec![],
            destination_naming: None,
        };
        let err = validate_target_schema(&dup_col, "test_ctx").expect_err("dup col");
        assert_eq!(err.kind(), ErrorKind::Data);
        assert!(
            err.to_string()
                .contains("duplicate column `id` in target schema")
        );

        // Unknown primary key returns Error::UnknownColumn.
        let unknown_pk = TargetSchema {
            table: TableId::new("dbo", "orders"),
            arrow_schema: Arc::new(Schema::new(vec![Field::new("id", DataType::Int64, false)])),
            primary_key: vec!["missing_pk".to_owned()],
            destination_naming: None,
        };
        let err = validate_target_schema(&unknown_pk, "test_ctx").expect_err("unknown pk");
        assert_eq!(err.kind(), ErrorKind::Data);
        assert!(matches!(
            err,
            Error::UnknownColumn {
                ref table,
                ref column,
            } if table == "dbo.orders" && column == "missing_pk"
        ));

        // Duplicate primary key rejected.
        let dup_pk = TargetSchema {
            table: TableId::new("dbo", "orders"),
            arrow_schema: Arc::new(Schema::new(vec![Field::new("id", DataType::Int64, false)])),
            primary_key: vec!["id".to_owned(), "id".to_owned()],
            destination_naming: None,
        };
        let err = validate_target_schema(&dup_pk, "test_ctx").expect_err("dup pk");
        assert_eq!(err.kind(), ErrorKind::Data);
        assert!(
            err.to_string()
                .contains("duplicate primary key column `id`")
        );
    }

    #[test]
    fn validate_commit_writes_checks_cancellation_duplicates_and_overflow() {
        let p1 = test_partition_id(0);
        let p2 = test_partition_id(1);

        // Happy path.
        let ctx = test_ctx(CancellationToken::new());
        let writes = vec![
            PartitionWrite {
                partition_id: p1,
                rows_written: 10,
                bytes_written: 100,
                artifact_ids: vec!["a1".to_owned()],
            },
            PartitionWrite {
                partition_id: p2,
                rows_written: 25,
                bytes_written: 250,
                artifact_ids: vec!["a2".to_owned()],
            },
        ];
        let tally = validate_commit_writes(&ctx, &writes, "test::commit").expect("tally");
        assert_eq!(
            tally,
            CommitTally {
                partitions_committed: 2,
                total_rows: 35,
                total_bytes: 350,
            }
        );

        // Cancelled context returns Error::Cancelled.
        let cancelled = CancellationToken::new();
        cancelled.cancel();
        let cancel_ctx = test_ctx(cancelled);
        assert!(matches!(
            validate_commit_writes(&cancel_ctx, &writes, "test::commit"),
            Err(Error::Cancelled)
        ));

        // Duplicate partition returns Error::DuplicatePartition.
        let dup_writes = vec![
            PartitionWrite {
                partition_id: p1,
                rows_written: 1,
                bytes_written: 1,
                artifact_ids: vec![],
            },
            PartitionWrite {
                partition_id: p1,
                rows_written: 2,
                bytes_written: 2,
                artifact_ids: vec![],
            },
        ];
        let dup_err =
            validate_commit_writes(&ctx, &dup_writes, "test::commit").expect_err("dup partition");
        assert_eq!(dup_err.kind(), ErrorKind::Data);
        assert!(matches!(
            dup_err,
            Error::DuplicatePartition { ref partition_id } if partition_id == &p1.to_hex()
        ));

        // Row counter overflow returns ErrorKind::Data.
        let row_overflow = vec![
            PartitionWrite {
                partition_id: p1,
                rows_written: u64::MAX,
                bytes_written: 0,
                artifact_ids: vec![],
            },
            PartitionWrite {
                partition_id: p2,
                rows_written: 1,
                bytes_written: 0,
                artifact_ids: vec![],
            },
        ];
        let row_err =
            validate_commit_writes(&ctx, &row_overflow, "test::commit").expect_err("row overflow");
        assert_eq!(row_err.kind(), ErrorKind::Data);
        assert!(row_err.to_string().contains("total_rows counter overflow"));

        // Byte counter overflow returns ErrorKind::Data.
        let byte_overflow = vec![
            PartitionWrite {
                partition_id: p1,
                rows_written: 0,
                bytes_written: u64::MAX,
                artifact_ids: vec![],
            },
            PartitionWrite {
                partition_id: p2,
                rows_written: 0,
                bytes_written: 1,
                artifact_ids: vec![],
            },
        ];
        let byte_err = validate_commit_writes(&ctx, &byte_overflow, "test::commit")
            .expect_err("byte overflow");
        assert_eq!(byte_err.kind(), ErrorKind::Data);
        assert!(
            byte_err
                .to_string()
                .contains("total_bytes counter overflow")
        );
    }

    #[test]
    fn sanitize_sql_error_scrubs_literals_credentials_and_truncates() {
        let raw = "Binder Error: Duplicate key 'alice@example.com' for '123-45-6789' on https://admin:topsecret@db.example.com:8123/default password=hunter2\nsecond line";
        let clean = sanitize_sql_error(raw);
        assert!(!clean.contains("alice@example.com"));
        assert!(!clean.contains("123-45-6789"));
        assert!(!clean.contains("topsecret"));
        assert!(!clean.contains("hunter2"));
        assert!(!clean.contains('\n'));
        assert!(clean.contains("'<redacted>'"));
        assert!(clean.contains("<redacted>"));

        let long = "x".repeat(MAX_SANITIZED_SQL_ERROR_LEN + 100);
        let truncated = sanitize_sql_error(&long);
        assert!(truncated.len() <= MAX_SANITIZED_SQL_ERROR_LEN);
        assert!(truncated.ends_with("..."));

        // Multi-byte UTF-8 characters straddling byte 253 (MAX_SANITIZED_SQL_ERROR_LEN - 3)
        // must step back to the preceding character boundary without splitting or panicking.
        let max_prefix = MAX_SANITIZED_SQL_ERROR_LEN - 3;

        // 2-byte character 'é' starting at byte 252 (spans bytes 252..254).
        let two_byte_straddle = format!("{}ézzzz", "a".repeat(max_prefix - 1));
        let clean_two = sanitize_sql_error(&two_byte_straddle);
        assert_eq!(clean_two, format!("{}...", "a".repeat(max_prefix - 1)));
        assert!(clean_two.len() <= MAX_SANITIZED_SQL_ERROR_LEN);

        // 3-byte character '漢' starting at byte 252 (spans bytes 252..255).
        let three_byte_straddle = format!("{}漢zzzz", "a".repeat(max_prefix - 1));
        let clean_three = sanitize_sql_error(&three_byte_straddle);
        assert_eq!(clean_three, format!("{}...", "a".repeat(max_prefix - 1)));
        assert!(clean_three.len() <= MAX_SANITIZED_SQL_ERROR_LEN);

        // 4-byte character '😀' starting at byte 251 (spans bytes 251..255).
        let four_byte_straddle = format!("{}😀zzzz", "a".repeat(max_prefix - 2));
        let clean_four = sanitize_sql_error(&four_byte_straddle);
        assert_eq!(clean_four, format!("{}...", "a".repeat(max_prefix - 2)));
        assert!(clean_four.len() <= MAX_SANITIZED_SQL_ERROR_LEN);

        // 4-byte character '😀' ending exactly at byte 253 (bytes 249..253) is preserved.
        let exact_boundary = format!("{}😀zzzz", "a".repeat(max_prefix - 4));
        let clean_exact = sanitize_sql_error(&exact_boundary);
        assert_eq!(clean_exact, format!("{}😀...", "a".repeat(max_prefix - 4)));
        assert_eq!(clean_exact.len(), MAX_SANITIZED_SQL_ERROR_LEN);

        assert_eq!(sanitize_sql_error("   \n\t  "), "SQL execution failed");
    }

    #[test]
    fn validate_post_commit_sql_allows_safe_queries_and_clickhouse_ops() {
        let allowed = [
            "SELECT count(*) FROM dbo_orders;",
            "WITH totals AS (SELECT count(*) AS n FROM dbo_orders) SELECT * FROM totals;",
            "DESCRIBE dbo_orders;",
            "EXPLAIN SELECT count(*) FROM dbo_orders;",
            "EXPLAIN (FORMAT JSON) SELECT count(*) FROM dbo_orders;",
            "SELECT 'SET enable_external_access = true; INSTALL httpfs;' AS note FROM dbo_orders;",
            "SELECT $$ATTACH '/tmp/x.db'; COPY t TO '/tmp/y'$$ AS lit;",
            "SELECT \"set\", \"load\", \"attach\" FROM dbo_orders;",
            "-- leading comment mentioning INSTALL and SET\nSELECT 1;",
            "/* block /* nested */ comment mentioning PRAGMA */\nSELECT 1;",
            "REFRESH MATERIALIZED VIEW analytics.mv_orders;",
            "GRANT SELECT ON analytics.* TO bi_readers;",
            "SYSTEM RELOAD DICTIONARIES;",
        ];
        for sql in allowed {
            validate_post_commit_sql(sql).unwrap_or_else(|err| {
                panic!("expected safe SQL `{sql}` to pass, got error: {err}")
            });
        }
    }

    #[test]
    fn validate_post_commit_sql_rejects_dot_commands_and_unsafe_statements() {
        let disallowed = [
            "",
            "   \n\t  ",
            "SELECT 1;\0",
            ".shell touch /tmp/pwn\nSELECT 1;",
            "   .system whoami",
            "\t.read /etc/passwd",
            "SELECT 1;\n  .output /tmp/out.txt",
            "\u{feff}.open /etc/passwd",
            "ATTACH '/tmp/evil.db' AS evil;",
            "SELECT 1; attach '/tmp/evil.db' AS evil;",
            "COPY (SELECT * FROM dbo_orders) TO '/tmp/leak.csv';",
            "copy dbo_orders to '/tmp/leak.parquet' (FORMAT PARQUET);",
            "COPY dbo_orders FROM '/etc/passwd';",
            "INSTALL httpfs;",
            "FORCE INSTALL httpfs;",
            "LOAD httpfs;",
            "LOAD '/tmp/evil.so';",
            "SET enable_external_access = true;",
            "RESET enable_external_access;",
            "PRAGMA database_list;",
            "EXPORT DATABASE '/tmp/dump';",
            "IMPORT DATABASE '/tmp/dump';",
            "/* comment */ INSTALL httpfs;",
            "-- comment\nSET enable_external_access = true;",
            "SELECT 1; /* sneaky */ PRAGMA platform;",
            "EXPLAIN ANALYZE COPY (SELECT 1) TO '/tmp/pwn';",
            "EXPLAIN (ANALYZE) COPY (SELECT 1) TO '/tmp/pwn';",
            "EXPORT\n  DATABASE '/tmp/dump';",
        ];
        for sql in disallowed {
            assert!(
                validate_post_commit_sql(sql).is_err(),
                "expected unsafe SQL `{sql}` to be rejected"
            );
        }
    }

    #[test]
    fn resolve_destination_target_preserves_legacy_defaults() {
        let ch_same = resolve_destination_target(
            &TableId::new("analytics", "orders"),
            None,
            "analytics",
            DestinationSinkKind::ClickHouse,
        )
        .unwrap();
        assert_eq!(ch_same.namespace, "analytics");
        assert_eq!(ch_same.table, "orders");

        let ch_diff = resolve_destination_target(
            &TableId::new("public", "orders"),
            None,
            "analytics",
            DestinationSinkKind::ClickHouse,
        )
        .unwrap();
        assert_eq!(ch_diff.namespace, "analytics");
        assert_eq!(ch_diff.table, "public_orders");

        let ice = resolve_destination_target(
            &TableId::new("public", "orders"),
            None,
            "default_ns",
            DestinationSinkKind::Iceberg,
        )
        .unwrap();
        assert_eq!(ice.namespace, "public");
        assert_eq!(ice.table, "orders");

        let ice_empty = resolve_destination_target(
            &TableId::new("", "orders"),
            None,
            "default_ns",
            DestinationSinkKind::Iceberg,
        )
        .unwrap();
        assert_eq!(ice_empty.namespace, "default_ns");
        assert_eq!(ice_empty.table, "orders");
    }

    #[test]
    fn resolve_destination_target_supports_custom_template_source_defined_and_prefix() {
        let custom = DestinationNamingConfig {
            namespace_mode: DestinationNamespaceMode::Custom,
            namespace_format: Some("staging_${SOURCE_NAMESPACE}".to_owned()),
            table_prefix: Some("stg_".to_owned()),
        };

        let ch = resolve_destination_target(
            &TableId::new("public", "orders"),
            Some(&custom),
            "default",
            DestinationSinkKind::ClickHouse,
        )
        .unwrap();
        assert_eq!(ch.namespace, "staging_public");
        assert_eq!(ch.table, "stg_orders");

        let ice = resolve_destination_target(
            &TableId::new("public", "orders"),
            Some(&custom),
            "warehouse_default",
            DestinationSinkKind::Iceberg,
        )
        .unwrap();
        assert_eq!(ice.namespace, "staging_public");
        assert_eq!(ice.table, "stg_orders");

        // Empty source schema falls back to sink default inside ${SOURCE_NAMESPACE}.
        let empty_src = resolve_destination_target(
            &TableId::new("", "orders"),
            Some(&custom),
            "analytics",
            DestinationSinkKind::ClickHouse,
        )
        .unwrap();
        assert_eq!(empty_src.namespace, "staging_analytics");
        assert_eq!(empty_src.table, "stg_orders");

        // Plain custom namespace without token.
        let plain = DestinationNamingConfig {
            namespace_mode: DestinationNamespaceMode::Custom,
            namespace_format: Some("qa_shared".to_owned()),
            table_prefix: Some("qa_".to_owned()),
        };
        let resolved_plain = resolve_destination_target(
            &TableId::new("billing", "invoices"),
            Some(&plain),
            "default",
            DestinationSinkKind::ClickHouse,
        )
        .unwrap();
        assert_eq!(resolved_plain.namespace, "qa_shared");
        assert_eq!(resolved_plain.table, "qa_invoices");

        // Source-defined mode on ClickHouse routes to source schema without schema_table flattening.
        let mirror = DestinationNamingConfig {
            namespace_mode: DestinationNamespaceMode::SourceDefined,
            namespace_format: None,
            table_prefix: Some("v2_".to_owned()),
        };
        let mirrored = resolve_destination_target(
            &TableId::new("billing", "invoices"),
            Some(&mirror),
            "default",
            DestinationSinkKind::ClickHouse,
        )
        .unwrap();
        assert_eq!(mirrored.namespace, "billing");
        assert_eq!(mirrored.table, "v2_invoices");
    }

    #[test]
    fn resolve_destination_target_rejects_injection_traversal_and_oversized_names() {
        for bad_format in [
            "",
            "../escape",
            "a/b",
            "staging;DROP TABLE x",
            "123_starts_with_digit",
            "staging_${UNKNOWN_TOKEN}",
            "staging_${SOURCE_NAMESPACE",
        ] {
            let cfg = DestinationNamingConfig {
                namespace_mode: DestinationNamespaceMode::Custom,
                namespace_format: Some(bad_format.to_owned()),
                table_prefix: None,
            };
            assert!(
                validate_destination_naming_config(&cfg).is_err(),
                "expected invalid format `{bad_format}` to be rejected"
            );
        }

        for bad_prefix in ["../", "a/b", "stg;drop", "1_bad", "bad-dash"] {
            let cfg = DestinationNamingConfig {
                namespace_mode: DestinationNamespaceMode::DestinationDefined,
                namespace_format: None,
                table_prefix: Some(bad_prefix.to_owned()),
            };
            assert!(
                validate_destination_naming_config(&cfg).is_err(),
                "expected invalid prefix `{bad_prefix}` to be rejected"
            );
        }

        // Non-custom mode must reject non-empty namespace_format.
        let misplaced_format = DestinationNamingConfig {
            namespace_mode: DestinationNamespaceMode::DestinationDefined,
            namespace_format: Some("staging".to_owned()),
            table_prefix: None,
        };
        assert!(validate_destination_naming_config(&misplaced_format).is_err());

        // Resolved namespace exceeding MAX_IDENT_LEN must fail.
        let long_prefix = "a".repeat(240);
        let cfg = DestinationNamingConfig {
            namespace_mode: DestinationNamespaceMode::Custom,
            namespace_format: Some(format!("{long_prefix}_${{SOURCE_NAMESPACE}}")),
            table_prefix: None,
        };
        assert!(validate_destination_naming_config(&cfg).is_ok());
        let long_schema = "b".repeat(30);
        assert!(
            resolve_destination_target(
                &TableId::new(long_schema, "orders"),
                Some(&cfg),
                "default",
                DestinationSinkKind::ClickHouse,
            )
            .is_err()
        );

        // Resolved table name exceeding MAX_IDENT_LEN must fail.
        let long_tbl_cfg = DestinationNamingConfig {
            namespace_mode: DestinationNamespaceMode::SourceDefined,
            namespace_format: None,
            table_prefix: Some("p".repeat(250)),
        };
        assert!(
            resolve_destination_target(
                &TableId::new("public", "orders"),
                Some(&long_tbl_cfg),
                "default",
                DestinationSinkKind::Iceberg,
            )
            .is_err()
        );
    }

    #[test]
    fn append_destination_metadata_fields_appends_provenance_columns() {
        let base = Arc::new(Schema::new(vec![
            LogicalType::Int64
                .to_arrow_field("id", false)
                .expect("id field"),
            LogicalType::Utf8
                .to_arrow_field("email", true)
                .expect("email field"),
        ]));

        let extended = append_destination_metadata_fields(&base).expect("append metadata fields");
        assert_eq!(extended.fields().len(), 4);
        assert_eq!(extended.field(2).name(), DESTINATION_METADATA_RUN_ID_COLUMN);
        assert_eq!(
            LogicalType::from_arrow_field(extended.field(2)).expect("run_id logical type"),
            LogicalType::Utf8
        );
        assert!(!extended.field(2).is_nullable());
        assert_eq!(
            extended.field(3).name(),
            DESTINATION_METADATA_EXTRACTED_AT_COLUMN
        );
        assert_eq!(
            LogicalType::from_arrow_field(extended.field(3)).expect("extracted_at logical type"),
            LogicalType::TimestampMicrosecond
        );
        assert!(!extended.field(3).is_nullable());
    }

    #[test]
    fn append_destination_metadata_fields_rejects_collisions() {
        for reserved in DESTINATION_METADATA_COLUMNS {
            let colliding = Arc::new(Schema::new(vec![
                LogicalType::Int64
                    .to_arrow_field("id", false)
                    .expect("id field"),
                LogicalType::Utf8
                    .to_arrow_field(reserved, true)
                    .expect("reserved field"),
            ]));
            let err = append_destination_metadata_fields(&colliding)
                .expect_err("colliding metadata column must be rejected");
            assert!(
                err.to_string().contains(reserved),
                "error should mention colliding column `{reserved}`: {err}"
            );
        }
    }
}
