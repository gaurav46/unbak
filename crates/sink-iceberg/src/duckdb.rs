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
use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use unbak_core::{
    Ctx, Error, PostCommitSqlOutcome, Result, sanitize_sql_error, validate_post_commit_sql,
};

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

/// Default [`DuckDbSqlExecutor`] invoking a configured local `duckdb` binary in isolated
/// `:memory:` mode (`-safe`, `-bail`, no shell interpolation, `kill_on_drop(true)`), locking
/// external access and configuration before running validated user SQL.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CliDuckDbExecutor {
    binary_path: PathBuf,
    allowed_directories: Vec<String>,
}

impl CliDuckDbExecutor {
    /// Construct a [`CliDuckDbExecutor`] targeting `binary_path` (for example `"duckdb"` or
    /// `"/usr/bin/duckdb"`) with no allowed external directories.
    #[must_use]
    pub fn new(binary_path: impl Into<PathBuf>) -> Self {
        Self {
            binary_path: binary_path.into(),
            allowed_directories: Vec::new(),
        }
    }

    /// Scope `DuckDB` `allowed_directories` to the given warehouse or object-store root paths
    /// before setting `enable_external_access = false` and `lock_configuration = true`.
    ///
    /// This allows lazy `iceberg_scan(...)` views created by [`render_duckdb_views_sql`] to read
    /// committed Parquet and metadata files inside the Iceberg warehouse while blocking arbitrary
    /// local file reads, writes, extension installs, and outbound HTTP requests.
    #[must_use]
    pub fn with_allowed_directories<I, S>(mut self, dirs: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        self.allowed_directories = dirs.into_iter().map(Into::into).collect();
        self
    }

    /// Borrow the configured `DuckDB` binary path.
    #[must_use]
    pub fn binary_path(&self) -> &std::path::Path {
        &self.binary_path
    }

    /// Borrow the configured `DuckDB` `allowed_directories` prefixes.
    #[must_use]
    pub fn allowed_directories(&self) -> &[String] {
        &self.allowed_directories
    }
}

impl Default for CliDuckDbExecutor {
    fn default() -> Self {
        Self::new("duckdb")
    }
}

/// Render `DuckDB` session lockdown statements emitted after trusted `views_sql` and strictly
/// before untrusted `script_sql`.
fn render_duckdb_lockdown_sql(allowed_directories: &[String]) -> Result<String> {
    let mut sql = String::new();
    let mut escaped_dirs = BTreeSet::new();
    for dir in allowed_directories {
        let trimmed = dir.trim();
        if trimmed.is_empty() {
            continue;
        }
        escaped_dirs.insert(escape_sql_string_literal(trimmed)?);
    }
    if !escaped_dirs.is_empty() {
        sql.push_str("SET allowed_directories = [");
        for (idx, dir) in escaped_dirs.iter().enumerate() {
            if idx > 0 {
                sql.push_str(", ");
            }
            sql.push('\'');
            sql.push_str(dir);
            sql.push('\'');
        }
        sql.push_str("];\n");
    }
    sql.push_str("SET enable_external_access = false;\n");
    sql.push_str("SET lock_configuration = true;\n");
    Ok(sql)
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
        validate_post_commit_sql(script_sql)?;

        let lockdown_sql = render_duckdb_lockdown_sql(&self.allowed_directories)?;
        let mut combined =
            String::with_capacity(views_sql.len() + lockdown_sql.len() + script_sql.len() + 3);
        if !views_sql.trim().is_empty() {
            combined.push_str(views_sql);
            if !views_sql.ends_with('\n') {
                combined.push('\n');
            }
        }
        combined.push_str(&lockdown_sql);
        combined.push_str(script_sql);
        combined.push('\n');

        let mut child = Command::new(&self.binary_path)
            .arg(":memory:")
            .arg("-safe")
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

        if let Some(mut stdin) = child.stdin.take() {
            stdin
                .write_all(combined.as_bytes())
                .await
                .map_err(Error::Io)?;
            stdin.shutdown().await.map_err(Error::Io)?;
        }

        let wait_fut = async {
            tokio::select! {
                biased;
                () = ctx.cancel().cancelled() => Err(Error::Cancelled),
                output = child.wait_with_output() => output.map_err(Error::Io),
            }
        };

        let output = match tokio::time::timeout(timeout, wait_fut).await {
            Ok(res) => res?,
            Err(_) => {
                return Err(Error::transient(
                    CONTEXT,
                    "DuckDB post-commit SQL script timed out",
                ));
            }
        };

        if !output.status.success() {
            let raw_err = String::from_utf8_lossy(&output.stderr);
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

    #[tokio::test]
    async fn cli_executor_rejects_dot_commands_and_unsafe_sql_before_spawning() {
        use std::sync::Arc;
        use tokio_util::sync::CancellationToken;
        use unbak_core::{ByteBudget, RunId};

        let budget = Arc::new(ByteBudget::new(1024 * 1024).expect("budget"));
        let ctx = Ctx::new(
            RunId::new("duckdb-reject"),
            budget,
            CancellationToken::new(),
        );
        // Intentionally point to a nonexistent binary: validation must fail before spawn.
        let executor = CliDuckDbExecutor::new("/nonexistent/duckdb-binary-for-test");

        let bad_scripts = [
            ".shell touch /tmp/pwn\nSELECT 1;",
            "  .system id",
            "\t.read /etc/passwd",
            "COPY (SELECT 1) TO '/tmp/out.csv';",
            "INSTALL httpfs;",
            "LOAD httpfs;",
            "SET enable_external_access = true;",
            "PRAGMA database_list;",
            "ATTACH '/tmp/evil.db' AS evil;",
            "EXPORT DATABASE '/tmp/dump';",
        ];

        for script in bad_scripts {
            let err = executor
                .execute(&ctx, "", script, Duration::from_secs(5))
                .await
                .expect_err("unsafe script must be rejected");
            assert!(
                !err.to_string()
                    .contains("failed to start DuckDB executable"),
                "unsafe script `{script}` must be rejected before spawning DuckDB, got: {err}"
            );
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cli_executor_passes_safe_flag_and_locks_external_access_before_user_sql() {
        use std::os::unix::fs::PermissionsExt;
        use std::sync::Arc;
        use tokio_util::sync::CancellationToken;
        use unbak_core::{ByteBudget, RunId};

        let temp_dir = std::env::temp_dir().join(format!(
            "unbak_duckdb_cli_hardening_{}_{}",
            std::process::id(),
            crate::metadata::current_timestamp_ms()
        ));
        std::fs::create_dir_all(&temp_dir).expect("create temp dir");
        let argv_file = temp_dir.join("argv.txt");
        let stdin_file = temp_dir.join("stdin.sql");
        let recorder = temp_dir.join("fake_duckdb.sh");
        let script_body = format!(
            "#!/bin/sh\nprintf '%s\\n' \"$@\" > '{}'\ncat > '{}'\n",
            argv_file.display(),
            stdin_file.display()
        );
        std::fs::write(&recorder, script_body).expect("write recorder");
        let mut perms = std::fs::metadata(&recorder)
            .expect("metadata")
            .permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&recorder, perms).expect("chmod");

        let budget = Arc::new(ByteBudget::new(1024 * 1024).expect("budget"));
        let ctx = Ctx::new(RunId::new("duckdb-safe"), budget, CancellationToken::new());

        let views_sql = render_duckdb_views_sql(&[
            DuckDbViewSpec::new(
                "dbo",
                "orders",
                "/lake/dbo/orders/metadata/v1.metadata.json",
            ),
            DuckDbViewSpec::new(
                "analytics",
                "o_brien",
                "s3://bucket/o'brien/metadata/v1.metadata.json",
            ),
        ])
        .expect("render views");
        let user_sql = "SELECT count(*) FROM dbo_orders;";

        let executor = CliDuckDbExecutor::new(&recorder)
            .with_allowed_directories(["/lake", "s3://bucket/o'brien"]);
        let outcome = executor
            .execute(&ctx, &views_sql, user_sql, Duration::from_secs(5))
            .await
            .expect("valid SQL succeeds");
        assert!(outcome.summary.contains("2 committed view(s)"));

        let recorded_argv = std::fs::read_to_string(&argv_file).expect("read argv");
        let args: Vec<&str> = recorded_argv.lines().collect();
        assert_eq!(args, vec![":memory:", "-safe", "-bail"]);

        let recorded_stdin = std::fs::read_to_string(&stdin_file).expect("read stdin");
        let view_pos = recorded_stdin
            .find("CREATE OR REPLACE VIEW \"dbo_orders\"")
            .expect("view SQL present");
        let allowed_pos = recorded_stdin
            .find("SET allowed_directories = ['/lake', 's3://bucket/o''brien'];")
            .expect("allowed_directories present and escaped");
        let disable_ext_pos = recorded_stdin
            .find("SET enable_external_access = false;")
            .expect("enable_external_access = false present");
        let lock_cfg_pos = recorded_stdin
            .find("SET lock_configuration = true;")
            .expect("lock_configuration = true present");
        let user_pos = recorded_stdin.find(user_sql).expect("user SQL present");

        assert!(view_pos < allowed_pos);
        assert!(allowed_pos < disable_ext_pos);
        assert!(disable_ext_pos < lock_cfg_pos);
        assert!(lock_cfg_pos < user_pos);

        let _ = std::fs::remove_dir_all(&temp_dir);
    }
}
