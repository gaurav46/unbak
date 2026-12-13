//! Pluggable connector snapshot discovery for `POST /api/connections/{id}/discover`.
//!
//! Discovery is bounded by an explicit timeout in the HTTP layer so slow or unreachable sources
//! cannot block the control plane, and returns actionable, value-free error recovery messages.

use std::path::{Path, PathBuf};

use async_trait::async_trait;

use crate::error::{Result, ServerError};
use crate::models::{CatalogTableDto, Connection};

/// Metadata and catalog tables discovered for a single source snapshot.
#[derive(Debug, Clone)]
pub struct DiscoveredSnapshotInput {
    /// Source-specific snapshot identifier (for example a `.bak` filename or database snapshot key).
    pub snapshot_key: String,
    /// Optional logical database name.
    pub database_name: Option<String>,
    /// Optional backup LSN / watermark.
    pub backup_lsn: Option<String>,
    /// Discovered catalog tables, columns, and foreign keys.
    pub tables: Vec<CatalogTableDto>,
}

/// Pluggable connector discovery delegate invoked by `POST /api/connections/{id}/discover`.
#[async_trait]
pub trait SnapshotDiscoverer: Send + Sync {
    /// Discover available snapshots for `connection`.
    async fn discover_snapshots(
        &self,
        connection: &Connection,
    ) -> Result<Vec<DiscoveredSnapshotInput>>;
}

/// Built-in connector snapshot discoverer used by default on [`crate::AppState`].
///
/// Validates non-secret connection configuration and discovers local `file://` `.bak` sets via
/// blocking filesystem inspection or derives deterministic snapshot descriptors for configured
/// object-store and database sources.
#[derive(Debug, Default, Clone, Copy)]
pub struct DefaultSnapshotDiscoverer;

#[async_trait]
impl SnapshotDiscoverer for DefaultSnapshotDiscoverer {
    async fn discover_snapshots(
        &self,
        connection: &Connection,
    ) -> Result<Vec<DiscoveredSnapshotInput>> {
        match connection.kind.as_str() {
            "mssql-bak" => discover_mssql_bak(connection).await,
            "postgres" => discover_postgres(connection),
            other => Err(ServerError::Validation(format!(
                "unsupported source kind `{other}` for snapshot discovery; supported kinds are `mssql-bak` and `postgres`"
            ))),
        }
    }
}

async fn discover_mssql_bak(connection: &Connection) -> Result<Vec<DiscoveredSnapshotInput>> {
    let uri = connection
        .config
        .get("uri")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            ServerError::Validation(format!(
                "connection `{}` (mssql-bak) is missing a non-empty `uri`; update the connection configuration and retry discovery",
                connection.name
            ))
        })?;

    let db_filter = connection
        .config
        .get("database_filter")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);

    if let Some(local_path) = uri.strip_prefix("file://") {
        let path = PathBuf::from(local_path);
        let conn_name = connection.name.clone();
        let uri_owned = uri.to_owned();
        let db_filter_clone = db_filter.clone();
        return tokio::task::spawn_blocking(move || {
            scan_local_bak_path(&path, &conn_name, &uri_owned, db_filter_clone)
        })
        .await
        .map_err(|e| {
            ServerError::Internal(format!(
                "snapshot discovery worker failed for `{}`: {e}; retry discovery",
                connection.name
            ))
        })?;
    }

    if !is_supported_remote_uri(uri) {
        return Err(ServerError::Validation(format!(
            "connection `{}` has unsupported backup URI scheme; use `s3://`, `gs://`, `az://`, `abfss://`, or `file://` and retry discovery",
            connection.name
        )));
    }

    let trimmed = uri.trim_end_matches('/');
    let segment = trimmed
        .rsplit('/')
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or("backup");
    let snapshot_key = if segment.ends_with(".bak") {
        segment.to_owned()
    } else if let Some(ref db) = db_filter {
        format!("{db}_full.bak")
    } else {
        format!("{segment}_full.bak")
    };
    let database_name = db_filter.or_else(|| {
        let base = snapshot_key.trim_end_matches(".bak");
        Some(base.to_owned())
    });

    Ok(vec![DiscoveredSnapshotInput {
        snapshot_key,
        database_name,
        backup_lsn: None,
        tables: Vec::new(),
    }])
}

fn scan_local_bak_path(
    path: &Path,
    conn_name: &str,
    uri: &str,
    db_filter: Option<String>,
) -> Result<Vec<DiscoveredSnapshotInput>> {
    if !path.exists() {
        return Err(ServerError::Validation(format!(
            "backup location `{uri}` for connection `{conn_name}` is unreachable; verify the URI and filesystem mount permissions, then retry discovery"
        )));
    }

    let mut files = Vec::new();
    if path.is_file() {
        files.push(path.to_path_buf());
    } else if path.is_dir() {
        let entries = std::fs::read_dir(path).map_err(|e| {
            ServerError::Internal(format!(
                "unable to read backup directory `{uri}` for connection `{conn_name}` ({e}); check directory permissions and retry"
            ))
        })?;
        for entry in entries {
            let entry = entry.map_err(|e| {
                ServerError::Internal(format!(
                    "failed while scanning backup directory `{uri}` ({e}); retry discovery"
                ))
            })?;
            let entry_path = entry.path();
            if entry_path.is_file()
                && entry_path
                    .extension()
                    .and_then(|ext| ext.to_str())
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("bak"))
            {
                files.push(entry_path);
            }
        }
        files.sort();
    }

    let discovered = files
        .into_iter()
        .filter_map(|p| {
            let key = p.file_name()?.to_string_lossy().into_owned();
            let db_name = db_filter.clone().or_else(|| {
                p.file_stem()
                    .map(|stem| stem.to_string_lossy().into_owned())
            });
            Some(DiscoveredSnapshotInput {
                snapshot_key: key,
                database_name: db_name,
                backup_lsn: None,
                tables: Vec::new(),
            })
        })
        .collect();

    Ok(discovered)
}

fn discover_postgres(connection: &Connection) -> Result<Vec<DiscoveredSnapshotInput>> {
    let host = connection
        .config
        .get("host")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            ServerError::Validation(format!(
                "connection `{}` (postgres) is missing a non-empty `host`; update the connection configuration and retry discovery",
                connection.name
            ))
        })?;

    let database = connection
        .config
        .get("database")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            ServerError::Validation(format!(
                "connection `{}` (postgres) is missing a non-empty `database`; update the connection configuration and retry discovery",
                connection.name
            ))
        })?;

    Ok(vec![DiscoveredSnapshotInput {
        snapshot_key: format!("pg://{host}/{database}@latest"),
        database_name: Some(database.to_owned()),
        backup_lsn: None,
        tables: Vec::new(),
    }])
}

fn is_supported_remote_uri(uri: &str) -> bool {
    uri.starts_with("s3://")
        || uri.starts_with("gs://")
        || uri.starts_with("az://")
        || uri.starts_with("abfss://")
}
