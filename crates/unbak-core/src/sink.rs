//! Sink schema, staging, per-partition write manifest, commit metadata types, and shared
//! validation/commit helpers.

use std::collections::BTreeSet;
use std::time::Duration;

use arrow_schema::SchemaRef;

use crate::catalog::TableId;
use crate::ctx::Ctx;
use crate::error::{Error, Result};
use crate::plan::PartitionId;

/// Maximum permitted byte length for a sink namespace, database, table, or column identifier.
pub const MAX_IDENT_LEN: usize = 255;

/// Interpolation placeholder supported in [`DestinationNamingConfig::namespace_format`] when
/// [`DestinationNamespaceMode::Custom`] is active.
pub const SOURCE_NAMESPACE_TOKEN: &str = "${SOURCE_NAMESPACE}";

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

impl ResolvedDestination {
    /// Convert this resolved destination into a [`TableId`].
    #[must_use]
    pub fn to_table_id(&self) -> TableId {
        TableId::new(self.namespace.clone(), self.table.clone())
    }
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

    let mut cut = 0usize;
    let max_prefix = MAX_SANITIZED_SQL_ERROR_LEN.saturating_sub(3);
    for (idx, ch) in trimmed.char_indices() {
        let next_end = idx.saturating_add(ch.len_utf8());
        if next_end > max_prefix {
            break;
        }
        cut = next_end;
    }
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

    let mode = naming.map_or_else(
        || match sink_kind {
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

        assert_eq!(sanitize_sql_error("   \n\t  "), "SQL execution failed");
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
}
