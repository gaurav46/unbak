//! Safe `DuckDB` SQL view generator over Apache Iceberg v2 `metadata.json` files (ADR 0004).
//!
//! Produces `CREATE OR REPLACE VIEW "<ns>_<table>" AS SELECT * FROM iceberg_scan('<metadata>');`
//! statements with strict identifier validation and SQL single-quote escaping to prevent SQL
//! injection.

use std::collections::BTreeSet;
use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use async_trait::async_trait;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use unbak_core::{Ctx, Error, PostCommitSqlOutcome, Result, sanitize_sql_error};

use crate::catalog::{CatalogTableEntry, LakeCatalog};
use crate::type_mapper::{MAX_IDENT_LEN, validate_ident};

/// Descriptor for a single Iceberg table exposed as a `DuckDB` view.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DuckDbViewSpec {
    /// Iceberg namespace (strictly validated SQL identifier).
    pub namespace: String,
    /// Iceberg table name (strictly validated SQL identifier).
    pub table: String,
    /// Current Iceberg v2 `metadata.json` path or object-store URL.
    pub metadata_location: String,
}

impl DuckDbViewSpec {
    /// Construct a [`DuckDbViewSpec`] from explicit namespace, table, and metadata location.
    pub fn new(
        namespace: impl Into<String>,
        table: impl Into<String>,
        metadata_location: impl Into<String>,
    ) -> Self {
        Self {
            namespace: namespace.into(),
            table: table.into(),
            metadata_location: metadata_location.into(),
        }
    }

    /// Construct a [`DuckDbViewSpec`] from a [`CatalogTableEntry`].
    #[must_use]
    pub fn from_catalog_entry(entry: &CatalogTableEntry) -> Self {
        Self {
            namespace: entry.namespace.clone(),
            table: entry.table_name.clone(),
            metadata_location: entry.metadata_location.clone(),
        }
    }
}

impl From<&CatalogTableEntry> for DuckDbViewSpec {
    fn from(entry: &CatalogTableEntry) -> Self {
        Self::from_catalog_entry(entry)
    }
}

/// Escape a string for safe inclusion inside a single-quoted SQL string literal by doubling any
/// `'` characters (`'` -> `''`), after rejecting empty strings and ASCII control characters
/// (`\0`, `\r`, `\n`, etc.).
///
/// # Errors
/// Returns [`Error::InvalidInput`] if `value` is empty or contains ASCII control characters.
pub fn escape_sql_string_literal(value: &str) -> Result<String> {
    if value.is_empty() {
        return Err(Error::data(
            "escape_sql_string_literal",
            "metadata location must not be empty",
        ));
    }
    if value.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err(Error::data(
            "escape_sql_string_literal",
            "metadata location must not contain ASCII control characters",
        ));
    }
    Ok(value.replace('\'', "''"))
}

/// Render a safe `DuckDB` SQL script creating one view per Iceberg table:
///
/// ```sql
/// CREATE OR REPLACE VIEW "<ns>_<table>" AS SELECT * FROM iceberg_scan('<current_metadata_json>');
/// ```
///
/// Every `namespace` and `table` is strictly validated against `[A-Za-z_][A-Za-z0-9_]{0,254}`,
/// the combined `<ns>_<table>` view name is checked for length and uniqueness, and every
/// `metadata_location` is validated against control characters and single-quote escaped.
///
/// # Errors
/// Returns [`Error::InvalidInput`] if any identifier is invalid, any combined view name exceeds
/// [`MAX_IDENT_LEN`] or collides with another view, or any `metadata_location` is empty or
/// contains control characters.
pub fn render_duckdb_views_sql(views: &[DuckDbViewSpec]) -> Result<String> {
    let mut seen_views: BTreeSet<String> = BTreeSet::new();
    let mut lines: Vec<String> = Vec::with_capacity(views.len());

    for spec in views {
        validate_ident(&spec.namespace, "namespace")?;
        validate_ident(&spec.table, "table")?;

        let view_name = format!("{}_{}", spec.namespace, spec.table);
        if view_name.len() > MAX_IDENT_LEN {
            return Err(Error::data(
                "render_duckdb_views_sql",
                format!(
                    "combined view identifier length {} exceeds maximum {MAX_IDENT_LEN}",
                    view_name.len()
                ),
            ));
        }
        if !seen_views.insert(view_name.clone()) {
            return Err(Error::data(
                "render_duckdb_views_sql",
                format!("duplicate DuckDB view name `{view_name}`"),
            ));
        }

        let escaped_location = escape_sql_string_literal(&spec.metadata_location)?;
        lines.push(format!(
            "CREATE OR REPLACE VIEW \"{view_name}\" AS SELECT * FROM iceberg_scan('{escaped_location}');"
        ));
    }

    if lines.is_empty() {
        Ok(String::new())
    } else {
        let mut out = lines.join("\n");
        out.push('\n');
        Ok(out)
    }
}

/// Load all tables from `catalog` in deterministic `(namespace, table)` order and render their
/// `DuckDB` views SQL via [`render_duckdb_views_sql`].
///
/// # Errors
/// Returns [`Error`] on catalog lookup failure or view validation failure.
pub async fn render_duckdb_views_from_catalog(catalog: &dyn LakeCatalog) -> Result<String> {
    let entries = catalog.list_tables().await?;
    let specs: Vec<DuckDbViewSpec> = entries.iter().map(DuckDbViewSpec::from).collect();
    render_duckdb_views_sql(&specs)
}

/// Asynchronous executor for running `DuckDB` post-commit SQL scripts against committed Iceberg
/// views rendered by [`render_duckdb_views_sql`].
#[async_trait]
pub trait DuckDbSqlExecutor: Send + Sync {
    /// Execute `views_sql` followed by `script_sql` inside an isolated `DuckDB` session,
    /// respecting `ctx.cancel()` and `timeout`.
    ///
    /// Implementations must sanitize any SQL error message with [`sanitize_sql_error`] so raw
    /// destination row values are never leaked.
    async fn execute(
        &self,
        ctx: &Ctx,
        views_sql: &str,
        script_sql: &str,
        timeout: Duration,
    ) -> Result<PostCommitSqlOutcome>;
}

/// Maximum stderr bytes buffered from a `DuckDB` CLI invocation before truncation.
const MAX_DUCKDB_STDERR_BYTES: u64 = 64 * 1024;

/// Default [`DuckDbSqlExecutor`] invoking a configured local `duckdb` binary in isolated
/// `:memory:` mode (`-bail`, no shell interpolation, `kill_on_drop(true)`).
///
/// By default, external access and extension auto-install/auto-load are disabled
/// (`enable_external_access = false`) so scripts cannot read arbitrary host files or download
/// remote extensions unless explicitly opted in.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CliDuckDbExecutor {
    binary_path: PathBuf,
    enable_external_access: bool,
}

impl CliDuckDbExecutor {
    /// Construct a [`CliDuckDbExecutor`] targeting `binary_path` (for example `"duckdb"` or
    /// `"/usr/bin/duckdb"`), with external access disabled by default.
    #[must_use]
    pub fn new(binary_path: impl Into<PathBuf>) -> Self {
        Self {
            binary_path: binary_path.into(),
            enable_external_access: false,
        }
    }

    /// Control whether `SET enable_external_access = false` is prepended (defaults to `false`,
    /// i.e. external access is disabled).
    #[must_use]
    pub const fn with_enable_external_access(mut self, enabled: bool) -> Self {
        self.enable_external_access = enabled;
        self
    }

    /// Borrow the configured `DuckDB` binary path.
    #[must_use]
    pub fn binary_path(&self) -> &std::path::Path {
        &self.binary_path
    }

    /// Build the combined SQL payload sent to `DuckDB`'s stdin, prepending sandbox directives.
    #[must_use]
    pub fn build_payload(&self, views_sql: &str, script_sql: &str) -> String {
        let mut combined = String::with_capacity(views_sql.len() + script_sql.len() + 192);
        combined.push_str("SET autoinstall_known_extensions = false;\n");
        combined.push_str("SET autoload_known_extensions = false;\n");
        if !self.enable_external_access {
            combined.push_str("SET enable_external_access = false;\n");
        }
        if !views_sql.trim().is_empty() {
            combined.push_str(views_sql);
            combined.push('\n');
        }
        combined.push_str(script_sql);
        combined.push('\n');
        combined
    }
}

impl Default for CliDuckDbExecutor {
    fn default() -> Self {
        Self::new("duckdb")
    }
}

async fn run_duckdb_io(
    mut child: tokio::process::Child,
    payload: &[u8],
) -> std::io::Result<(std::process::ExitStatus, Vec<u8>)> {
    let stdin = child.stdin.take();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let write_fut = async move {
        if let Some(mut stdin) = stdin {
            if let Err(err) = stdin.write_all(payload).await
                && err.kind() != std::io::ErrorKind::BrokenPipe
            {
                return Err(err);
            }
            let _ = stdin.shutdown().await;
        }
        Ok::<(), std::io::Error>(())
    };
    let stdout_fut = async move {
        if let Some(mut stdout) = stdout {
            let mut sink = tokio::io::sink();
            let _ = tokio::io::copy(&mut stdout, &mut sink).await?;
        }
        Ok::<(), std::io::Error>(())
    };
    let stderr_fut = async move {
        let mut buf = Vec::new();
        if let Some(stderr) = stderr {
            let mut limited = stderr.take(MAX_DUCKDB_STDERR_BYTES);
            limited.read_to_end(&mut buf).await?;
            let mut sink = tokio::io::sink();
            let _ = tokio::io::copy(&mut limited.into_inner(), &mut sink).await;
        }
        Ok::<Vec<u8>, std::io::Error>(buf)
    };

    let ((), (), stderr_buf, status) =
        tokio::try_join!(write_fut, stdout_fut, stderr_fut, child.wait())?;
    Ok((status, stderr_buf))
}

#[async_trait]
impl DuckDbSqlExecutor for CliDuckDbExecutor {
    async fn execute(
        &self,
        ctx: &Ctx,
        views_sql: &str,
        script_sql: &str,
        timeout: Duration,
    ) -> Result<PostCommitSqlOutcome> {
        const CONTEXT: &str = "sink-iceberg::duckdb_post_commit_sql";
        if ctx.is_cancelled() {
            return Err(Error::Cancelled);
        }
        let combined = self.build_payload(views_sql, script_sql);

        let child = Command::new(&self.binary_path)
            .arg(":memory:")
            .arg("-bail")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|err| {
                Error::data(
                    CONTEXT,
                    format!("failed to start DuckDB executable: {}", err.kind()),
                )
            })?;

        let wait_fut = async {
            tokio::select! {
                biased;
                () = ctx.cancel().cancelled() => Err(Error::Cancelled),
                res = run_duckdb_io(child, combined.as_bytes()) => res.map_err(Error::Io),
            }
        };

        let (status, stderr_bytes) = match tokio::time::timeout(timeout, wait_fut).await {
            Ok(res) => res?,
            Err(_) => {
                return Err(Error::transient(
                    CONTEXT,
                    "DuckDB post-commit SQL script timed out",
                ));
            }
        };

        if !status.success() {
            let raw_err = String::from_utf8_lossy(&stderr_bytes);
            let sanitized = sanitize_sql_error(&raw_err);
            return Err(Error::data(CONTEXT, sanitized));
        }

        let view_count = views_sql
            .lines()
            .filter(|line| !line.trim().is_empty())
            .count();
        Ok(PostCommitSqlOutcome {
            summary: format!("DuckDB script executed against {view_count} committed view(s)"),
            rows_affected: None,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_clean_duckdb_views_and_escapes_single_quotes() {
        let specs = vec![
            DuckDbViewSpec::new(
                "dbo",
                "p0_types_matrix",
                "/lake/dbo/p0_types_matrix/metadata/v1-abcd.metadata.json",
            ),
            DuckDbViewSpec::new(
                "analytics",
                "o_brien_patients",
                "s3://bucket/o'brien/metadata/v2-ef01.metadata.json",
            ),
        ];

        let sql = render_duckdb_views_sql(&specs).expect("valid SQL");
        let expected = "\
CREATE OR REPLACE VIEW \"dbo_p0_types_matrix\" AS SELECT * FROM iceberg_scan('/lake/dbo/p0_types_matrix/metadata/v1-abcd.metadata.json');
CREATE OR REPLACE VIEW \"analytics_o_brien_patients\" AS SELECT * FROM iceberg_scan('s3://bucket/o''brien/metadata/v2-ef01.metadata.json');
";
        assert_eq!(sql, expected);
    }

    #[test]
    fn rejects_sqli_identifiers_and_control_chars_in_paths() {
        let bad_ns = vec![DuckDbViewSpec::new(
            "dbo\"; DROP TABLE users; --",
            "patients",
            "/lake/v1.metadata.json",
        )];
        assert!(render_duckdb_views_sql(&bad_ns).is_err());

        let bad_table = vec![DuckDbViewSpec::new(
            "dbo",
            "patients; SELECT 1",
            "/lake/v1.metadata.json",
        )];
        assert!(render_duckdb_views_sql(&bad_table).is_err());

        let newline_path = vec![DuckDbViewSpec::new(
            "dbo",
            "patients",
            "/lake/v1.metadata.json\nDROP TABLE x;",
        )];
        assert!(render_duckdb_views_sql(&newline_path).is_err());

        let nul_path = vec![DuckDbViewSpec::new(
            "dbo",
            "patients",
            "/lake/v1\0.metadata.json",
        )];
        assert!(render_duckdb_views_sql(&nul_path).is_err());

        let dup_views = vec![
            DuckDbViewSpec::new("a", "b_c", "/lake/v1.metadata.json"),
            DuckDbViewSpec::new("a_b", "c", "/lake/v2.metadata.json"),
        ];
        assert!(render_duckdb_views_sql(&dup_views).is_err());

        // Empty list renders empty SQL script.
        assert_eq!(render_duckdb_views_sql(&[]).expect("empty views"), "");

        // Combined `<ns>_<table>` exceeding MAX_IDENT_LEN is rejected even if each part fits.
        let overlong = vec![DuckDbViewSpec::new(
            "a".repeat(200),
            "b".repeat(60),
            "/lake/v1.metadata.json",
        )];
        assert!(render_duckdb_views_sql(&overlong).is_err());

        // Empty location and DEL (0x7f) control character rejected.
        assert!(escape_sql_string_literal("").is_err());
        assert!(escape_sql_string_literal("/lake/v1\x7f.json").is_err());

        // Direct conversion from CatalogTableEntry.
        let entry = CatalogTableEntry {
            catalog_name: "lake".to_owned(),
            namespace: "dbo".to_owned(),
            table_name: "events".to_owned(),
            metadata_location: "/lake/v1.metadata.json".to_owned(),
            previous_metadata_location: None,
        };
        let spec = DuckDbViewSpec::from(&entry);
        assert_eq!(spec.namespace, "dbo");
        assert_eq!(spec.table, "events");
        assert_eq!(spec.metadata_location, "/lake/v1.metadata.json");
    }

    #[test]
    fn cli_duckdb_executor_prepends_sandbox_directives_by_default() {
        let exec = CliDuckDbExecutor::default();
        let payload = exec.build_payload("CREATE VIEW v AS SELECT 1;", "SELECT * FROM v;");
        assert!(payload.contains("SET autoinstall_known_extensions = false;"));
        assert!(payload.contains("SET autoload_known_extensions = false;"));
        assert!(payload.contains("SET enable_external_access = false;"));

        let opt_in = CliDuckDbExecutor::default().with_enable_external_access(true);
        let opt_in_payload = opt_in.build_payload("", "SELECT 1;");
        assert!(opt_in_payload.contains("SET autoinstall_known_extensions = false;"));
        assert!(!opt_in_payload.contains("SET enable_external_access = false;"));
    }
}
