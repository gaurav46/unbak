//! Async worker-leased snapshot discovery execution and control-plane client.
//!
//! Workers lease queued discovery jobs from `unbak-server`, execute source-specific catalog scans
//! (`source-mssql-bak` or `source-postgres`) under a bounded [`unbak_core::ByteBudget`], and
//! report discovered snapshots or sanitized failures back to the control plane.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use async_trait::async_trait;
use source_mssql_bak::MssqlBakSource;
use source_postgres::{PostgresBackend, PostgresSource};
use tokio_util::sync::CancellationToken;
use unbak_core::{ByteBudget, Catalog, Ctx, RunId, Source};
use unbak_server::models::{
    CatalogColumnDto, CatalogFkDto, CatalogTableDto, CompleteDiscoveryJobRequest, Connection,
    DiscoveredSnapshotInput, DiscoveryJob, FailDiscoveryJobRequest, LeaseDiscoveryJobRequest,
    LeaseDiscoveryJobResponse, LeasedDiscoveryJob,
};
use unbak_server::store::sanitize_discovery_error_detail;
use uuid::Uuid;

use crate::client::HttpLeaseClient;
use crate::error::{Result, WorkerError};

/// Default discovery job lease duration in seconds.
pub const DEFAULT_DISCOVERY_LEASE_TTL_SECS: i64 = 120;

/// Control-plane discovery job lease API client contract.
#[async_trait]
pub trait DiscoveryLeaseClient: Send + Sync {
    /// Lease the next available queued (or expired) discovery job for `worker_id`.
    async fn lease_next_discovery(
        &self,
        worker_id: &str,
        lease_ttl_secs: i64,
    ) -> Result<Option<LeasedDiscoveryJob>>;

    /// Report successful discovery completion with all discovered snapshots and catalog tables.
    async fn complete_discovery(
        &self,
        job_id: Uuid,
        worker_id: &str,
        snapshots: Vec<DiscoveredSnapshotInput>,
    ) -> Result<DiscoveryJob>;

    /// Report a discovery failure with a sanitized, value-free error summary.
    async fn fail_discovery(
        &self,
        job_id: Uuid,
        worker_id: &str,
        error_detail: &str,
        retryable: bool,
    ) -> Result<DiscoveryJob>;
}

#[async_trait]
impl DiscoveryLeaseClient for HttpLeaseClient {
    async fn lease_next_discovery(
        &self,
        worker_id: &str,
        lease_ttl_secs: i64,
    ) -> Result<Option<LeasedDiscoveryJob>> {
        let req = LeaseDiscoveryJobRequest {
            worker_id: worker_id.to_owned(),
            connection_id: None,
            lease_ttl_secs: Some(lease_ttl_secs),
        };
        let resp: LeaseDiscoveryJobResponse = self
            .post_json("lease_next_discovery", "/api/worker/discovery/lease", &req)
            .await?;
        Ok(resp.job)
    }

    async fn complete_discovery(
        &self,
        job_id: Uuid,
        worker_id: &str,
        snapshots: Vec<DiscoveredSnapshotInput>,
    ) -> Result<DiscoveryJob> {
        let req = CompleteDiscoveryJobRequest {
            worker_id: worker_id.to_owned(),
            snapshots,
        };
        self.post_json(
            "complete_discovery",
            &format!("/api/worker/discovery/{job_id}/complete"),
            &req,
        )
        .await
    }

    async fn fail_discovery(
        &self,
        job_id: Uuid,
        worker_id: &str,
        error_detail: &str,
        retryable: bool,
    ) -> Result<DiscoveryJob> {
        let req = FailDiscoveryJobRequest {
            worker_id: worker_id.to_owned(),
            error_detail: sanitize_discovery_error_detail(error_detail),
            retryable,
        };
        self.post_json(
            "fail_discovery",
            &format!("/api/worker/discovery/{job_id}/fail"),
            &req,
        )
        .await
    }
}

/// Convert a core [`Catalog`] into control-plane [`CatalogTableDto`] records.
#[must_use]
pub fn catalog_to_dtos(catalog: &Catalog) -> Vec<CatalogTableDto> {
    catalog
        .tables
        .iter()
        .map(|table| CatalogTableDto {
            id: Uuid::new_v4(),
            schema_name: table.id.schema.clone(),
            table_name: table.id.name.clone(),
            primary_key: table.primary_key.clone(),
            estimated_rows: table.estimated_rows,
            estimated_bytes: table.estimated_bytes,
            description: None,
            columns: table
                .columns
                .iter()
                .map(|col| CatalogColumnDto {
                    id: Uuid::new_v4(),
                    ordinal: col.ordinal,
                    name: col.name.clone(),
                    native_type: col.native_type.name.clone(),
                    logical_type: col.logical_type.to_string(),
                    nullable: col.nullable,
                    is_primary_key: col.is_primary_key,
                    unsupported_reason: None,
                    classification_label: None,
                    description: None,
                })
                .collect(),
            foreign_keys: table
                .foreign_keys
                .iter()
                .map(|fk| CatalogFkDto {
                    constraint_name: fk.name.clone(),
                    columns: fk.columns.clone(),
                    referenced_schema: fk.referenced_table.schema.clone(),
                    referenced_table: fk.referenced_table.name.clone(),
                    referenced_columns: fk.referenced_columns.clone(),
                })
                .collect(),
        })
        .collect()
}

/// Factory closure producing a [`PostgresBackend`] for a PostgreSQL [`Connection`].
pub type PostgresBackendFactory =
    Arc<dyn Fn(&Connection) -> Result<Arc<dyn PostgresBackend>> + Send + Sync>;

/// Source-connector discovery executor invoked by a worker after leasing a discovery job.
#[async_trait]
pub trait SnapshotDiscoverer: Send + Sync {
    /// Discover snapshots and table catalogs for `connection` under bounded `ctx`.
    async fn discover(
        &self,
        connection: &Connection,
        ctx: &Ctx,
    ) -> Result<Vec<DiscoveredSnapshotInput>>;
}

/// Default [`SnapshotDiscoverer`] dispatching `"mssql-bak"` to [`MssqlBakSource`] and `"postgres"`
/// to [`PostgresSource`].
#[derive(Default)]
pub struct DefaultSnapshotDiscoverer {
    postgres_backend_factory: Option<PostgresBackendFactory>,
}

impl std::fmt::Debug for DefaultSnapshotDiscoverer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DefaultSnapshotDiscoverer")
            .field(
                "has_postgres_backend_factory",
                &self.postgres_backend_factory.is_some(),
            )
            .finish()
    }
}

impl DefaultSnapshotDiscoverer {
    /// Create a new [`DefaultSnapshotDiscoverer`] without a live PostgreSQL backend factory.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Attach a [`PostgresBackendFactory`] for discovering `"postgres"` connections.
    #[must_use]
    pub fn with_postgres_backend_factory(mut self, factory: PostgresBackendFactory) -> Self {
        self.postgres_backend_factory = Some(factory);
        self
    }

    async fn discover_mssql_bak(
        &self,
        connection: &Connection,
        ctx: &Ctx,
    ) -> Result<Vec<DiscoveredSnapshotInput>> {
        let raw_uri = connection
            .config
            .get("uri")
            .or_else(|| connection.config.get("path"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                WorkerError::InvalidConfig(
                    "mssql-bak connection config must include a non-empty `uri` or `path`"
                        .to_owned(),
                )
            })?;

        let local_path = resolve_local_bak_path(raw_uri)?;
        let bak_files = collect_bak_files(&local_path)?;
        if bak_files.is_empty() {
            return Ok(Vec::new());
        }

        let mut snapshots = Vec::with_capacity(bak_files.len());
        for file_path in bak_files {
            let source = MssqlBakSource::from_path(&file_path);
            let catalog = source.discover(ctx).await?;
            let snapshot_key = file_path
                .file_name()
                .and_then(|n| n.to_str())
                .map_or_else(|| "snapshot.bak".to_owned(), ToOwned::to_owned);
            let fallback_db = file_path
                .file_stem()
                .and_then(|n| n.to_str())
                .map(ToOwned::to_owned);
            snapshots.push(DiscoveredSnapshotInput {
                snapshot_key,
                database_name: catalog.database_name.clone().or(fallback_db),
                backup_lsn: catalog.snapshot_id.clone(),
                tables: catalog_to_dtos(&catalog),
            });
        }
        Ok(snapshots)
    }

    async fn discover_postgres(
        &self,
        connection: &Connection,
        ctx: &Ctx,
    ) -> Result<Vec<DiscoveredSnapshotInput>> {
        let database = connection
            .config
            .get("database")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let host = connection
            .config
            .get("host")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let uri = connection
            .config
            .get("uri")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());

        if host.is_none() && uri.is_none() {
            return Err(WorkerError::InvalidConfig(
                "postgres connection config must include `host` or `uri`".to_owned(),
            ));
        }

        let factory = self.postgres_backend_factory.as_ref().ok_or_else(|| {
            WorkerError::InvalidConfig(
                "no PostgreSQL transport backend is configured on this worker".to_owned(),
            )
        })?;
        let backend = factory(connection)?;
        let source = PostgresSource::new(backend);
        let catalog = source.discover(ctx).await?;

        let db_name = catalog
            .database_name
            .clone()
            .or(database)
            .unwrap_or_else(|| "postgres".to_owned());
        let snapshot_key = catalog
            .snapshot_id
            .clone()
            .unwrap_or_else(|| format!("pg-live-{db_name}"));

        Ok(vec![DiscoveredSnapshotInput {
            snapshot_key,
            database_name: Some(db_name),
            backup_lsn: catalog.snapshot_id.clone(),
            tables: catalog_to_dtos(&catalog),
        }])
    }
}

#[async_trait]
impl SnapshotDiscoverer for DefaultSnapshotDiscoverer {
    async fn discover(
        &self,
        connection: &Connection,
        ctx: &Ctx,
    ) -> Result<Vec<DiscoveredSnapshotInput>> {
        match connection.kind.as_str() {
            "mssql-bak" => self.discover_mssql_bak(connection, ctx).await,
            "postgres" => self.discover_postgres(connection, ctx).await,
            other => Err(WorkerError::InvalidConfig(format!(
                "unsupported source connector kind `{other}` for snapshot discovery"
            ))),
        }
    }
}

fn resolve_local_bak_path(raw_uri: &str) -> Result<PathBuf> {
    if let Some(rest) = raw_uri.strip_prefix("file://") {
        if rest.is_empty() {
            return Err(WorkerError::InvalidConfig(
                "mssql-bak file:// URI must specify a path".to_owned(),
            ));
        }
        return Ok(PathBuf::from(rest));
    }
    if raw_uri.contains("://") {
        let scheme = raw_uri.split("://").next().unwrap_or("remote");
        return Err(WorkerError::InvalidConfig(format!(
            "remote backup URI scheme `{scheme}://` requires an object-store worker adapter"
        )));
    }
    Ok(PathBuf::from(raw_uri))
}

fn collect_bak_files(path: &Path) -> Result<Vec<PathBuf>> {
    let meta = std::fs::metadata(path).map_err(|e| {
        WorkerError::Core(unbak_core::Error::transient(
            "discover_mssql_bak",
            format!("unable to access backup path ({})", e.kind()),
        ))
    })?;

    if meta.is_file() {
        return Ok(vec![path.to_path_buf()]);
    }
    if !meta.is_dir() {
        return Err(WorkerError::InvalidConfig(
            "mssql-bak path must be a regular file or directory".to_owned(),
        ));
    }

    let entries = std::fs::read_dir(path).map_err(|e| {
        WorkerError::Core(unbak_core::Error::transient(
            "discover_mssql_bak",
            format!("unable to list backup directory ({})", e.kind()),
        ))
    })?;

    let mut files = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|e| {
            WorkerError::Core(unbak_core::Error::transient(
                "discover_mssql_bak",
                format!("unable to read backup directory entry ({})", e.kind()),
            ))
        })?;
        let p = entry.path();
        let is_bak = p
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("bak"));
        if is_bak && p.is_file() {
            files.push(p);
        }
    }
    files.sort();
    Ok(files)
}

/// Lease at most one queued discovery job, execute source discovery, and report completion or
/// sanitized failure back to `unbak-server`.
///
/// Returns `Ok(None)` when no discovery job is available to lease.
///
/// # Errors
/// Returns [`WorkerError`] if leasing or reporting completion/failure to the control plane fails.
pub async fn poll_discovery_once<C, D>(
    client: &C,
    discoverer: &D,
    worker_id: &str,
    lease_ttl_secs: i64,
    byte_budget: Arc<ByteBudget>,
    cancel: CancellationToken,
) -> Result<Option<DiscoveryJob>>
where
    C: DiscoveryLeaseClient + ?Sized,
    D: SnapshotDiscoverer + ?Sized,
{
    let Some(leased) = client
        .lease_next_discovery(worker_id, lease_ttl_secs)
        .await?
    else {
        return Ok(None);
    };

    let job_id = leased.job.id;
    let ctx = Ctx::new(
        RunId::new(format!("discovery-{job_id}")),
        byte_budget,
        cancel,
    );

    match discoverer.discover(&leased.connection, &ctx).await {
        Ok(snapshots) => {
            let completed = client
                .complete_discovery(job_id, worker_id, snapshots)
                .await?;
            Ok(Some(completed))
        }
        Err(err) => {
            let sanitized = sanitize_discovery_error_detail(&err.to_string());
            let failed = client
                .fail_discovery(job_id, worker_id, &sanitized, err.is_retryable())
                .await?;
            Ok(Some(failed))
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use source_postgres::InMemoryPostgresBackend;
    use tokio::net::TcpListener;
    use unbak_core::{ColumnMeta, Sensitive, TableId, TableMeta, Zeroizing};
    use unbak_server::AppState;
    use unbak_server::models::{CreateConnectionRequest, DiscoveryJobStatus, LoginResponse, Role};
    use unbak_server::store::{MetadataStore, NewUser};
    use unbak_server::store_memory::InMemoryStore;
    use unbak_server::{AuthUser, hash_password_async, secret_string};
    use unbak_types::{LogicalType, NativeType};

    use super::*;
    use crate::runner::DEFAULT_BYTE_BUDGET;

    async fn spawn_control_plane() -> (String, Arc<InMemoryStore>, AuthUser, String) {
        let store = Arc::new(InMemoryStore::new());
        let pw_hash = hash_password_async(secret_string("pw-worker-op"))
            .await
            .expect("hash password");
        let _user = store
            .create_user(NewUser {
                username: "worker-op".to_owned(),
                display_name: "Worker Operator".to_owned(),
                password_hash: pw_hash,
                roles: vec![Role::Operator],
            })
            .await
            .expect("create user");
        let state = AppState::new(store.clone());

        let app = unbak_server::build_router(state);
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind test server");
        let addr = listener.local_addr().expect("local addr");
        tokio::spawn(async move {
            axum::serve(listener, app).await.expect("serve router");
        });

        let base_url = format!("http://{addr}");
        let login_resp: LoginResponse = reqwest::Client::new()
            .post(format!("{base_url}/api/auth/login"))
            .json(&serde_json::json!({
                "username": "worker-op",
                "password": "pw-worker-op"
            }))
            .send()
            .await
            .expect("login request")
            .json()
            .await
            .expect("login response");
        let actor = AuthUser {
            profile: login_resp.user,
        };

        (base_url, store, actor, login_resp.access_token)
    }

    #[tokio::test]
    async fn worker_leases_and_completes_postgres_discovery_end_to_end() {
        let (base_url, store, actor, token) = spawn_control_plane().await;
        let conn = store
            .create_connection(
                &actor,
                CreateConnectionRequest {
                    name: "pg-warehouse".to_owned(),
                    kind: "postgres".to_owned(),
                    config: serde_json::json!({
                        "host": "pg.internal",
                        "port": 5432,
                        "database": "clinical_db"
                    }),
                    secret_id: None,
                },
            )
            .await
            .expect("create connection");

        let queued = store
            .enqueue_discovery_job(&actor, conn.id)
            .await
            .expect("enqueue discovery");
        assert_eq!(queued.status, DiscoveryJobStatus::Queued);

        let table = TableMeta {
            id: TableId::new("public", "patients"),
            columns: vec![
                ColumnMeta {
                    name: "patient_id".to_owned(),
                    ordinal: 0,
                    native_type: NativeType::new("int8"),
                    logical_type: LogicalType::Int64,
                    nullable: false,
                    is_primary_key: true,
                },
                ColumnMeta {
                    name: "mrn".to_owned(),
                    ordinal: 1,
                    native_type: NativeType::new("text"),
                    logical_type: LogicalType::Utf8,
                    nullable: false,
                    is_primary_key: false,
                },
            ],
            primary_key: vec!["patient_id".to_owned()],
            foreign_keys: vec![],
            estimated_rows: Some(42),
            estimated_bytes: Some(8192),
        };
        let mut empty_pgcopy = Vec::with_capacity(source_postgres::PGCOPY_HEADER_LEN + 2);
        empty_pgcopy.extend_from_slice(source_postgres::PGCOPY_SIGNATURE);
        empty_pgcopy.extend_from_slice(&[0u8; 8]); // flags (4B) + header extension length (4B)
        empty_pgcopy.extend_from_slice(&(-1i16).to_be_bytes()); // trailer
        let mut backend = InMemoryPostgresBackend::new();
        backend
            .add_table_pgcopy(table, empty_pgcopy)
            .expect("add table pgcopy");
        let backend = Arc::new(backend);

        let discoverer = DefaultSnapshotDiscoverer::new().with_postgres_backend_factory(Arc::new(
            move |_conn| Ok(Arc::clone(&backend) as Arc<dyn PostgresBackend>),
        ));

        let client = HttpLeaseClient::new(base_url, Sensitive::new(Zeroizing::new(token)))
            .expect("lease client");

        let completed = poll_discovery_once(
            &client,
            &discoverer,
            "worker-discovery-1",
            DEFAULT_DISCOVERY_LEASE_TTL_SECS,
            Arc::new(ByteBudget::new(DEFAULT_BYTE_BUDGET).expect("budget")),
            CancellationToken::new(),
        )
        .await
        .expect("poll discovery once")
        .expect("leased job");

        assert_eq!(completed.id, queued.id);
        assert_eq!(completed.status, DiscoveryJobStatus::Completed);
        assert_eq!(completed.snapshots_discovered, 1);

        let snapshots = store.list_snapshots(conn.id).await.expect("list snapshots");
        assert_eq!(snapshots.len(), 1);
        assert_eq!(snapshots[0].snapshot_key, "pg-live-clinical_db");

        let catalog = store
            .get_catalog(snapshots[0].id)
            .await
            .expect("get catalog");
        assert_eq!(catalog.tables.len(), 1);
        assert_eq!(catalog.tables[0].table_name, "patients");
        assert_eq!(catalog.tables[0].columns.len(), 2);

        // Queue is now empty.
        let none = poll_discovery_once(
            &client,
            &discoverer,
            "worker-discovery-1",
            DEFAULT_DISCOVERY_LEASE_TTL_SECS,
            Arc::new(ByteBudget::new(DEFAULT_BYTE_BUDGET).expect("budget")),
            CancellationToken::new(),
        )
        .await
        .expect("second poll");
        assert!(none.is_none());
    }

    #[tokio::test]
    async fn worker_reports_sanitized_failure_when_discovery_errors() {
        let (base_url, store, actor, token) = spawn_control_plane().await;
        let conn = store
            .create_connection(
                &actor,
                CreateConnectionRequest {
                    name: "bad-remote-bak".to_owned(),
                    kind: "mssql-bak".to_owned(),
                    config: serde_json::json!({
                        "uri": "s3://bucket/secret.bak"
                    }),
                    secret_id: None,
                },
            )
            .await
            .expect("create connection");

        let queued = store
            .enqueue_discovery_job(&actor, conn.id)
            .await
            .expect("enqueue");

        let discoverer = DefaultSnapshotDiscoverer::new();
        let client = HttpLeaseClient::new(base_url, Sensitive::new(Zeroizing::new(token)))
            .expect("lease client");

        let failed = poll_discovery_once(
            &client,
            &discoverer,
            "worker-discovery-2",
            DEFAULT_DISCOVERY_LEASE_TTL_SECS,
            Arc::new(ByteBudget::new(DEFAULT_BYTE_BUDGET).expect("budget")),
            CancellationToken::new(),
        )
        .await
        .expect("poll discovery once")
        .expect("leased job");

        assert_eq!(failed.id, queued.id);
        assert_eq!(failed.status, DiscoveryJobStatus::Failed);
        assert!(
            failed
                .error_detail
                .as_deref()
                .unwrap_or_default()
                .contains("s3://")
        );
    }

    #[tokio::test]
    async fn worker_scans_empty_mssql_bak_directory_and_completes_with_zero_snapshots() {
        let (base_url, store, actor, token) = spawn_control_plane().await;
        let dir = std::env::temp_dir().join(format!("unbak-disc-empty-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("create temp dir");

        let conn = store
            .create_connection(
                &actor,
                CreateConnectionRequest {
                    name: "local-bak-empty-dir".to_owned(),
                    kind: "mssql-bak".to_owned(),
                    config: serde_json::json!({
                        "uri": format!("file://{}", dir.display())
                    }),
                    secret_id: None,
                },
            )
            .await
            .expect("create connection");
        store
            .enqueue_discovery_job(&actor, conn.id)
            .await
            .expect("enqueue");

        let discoverer = DefaultSnapshotDiscoverer::new();
        let client = HttpLeaseClient::new(base_url, Sensitive::new(Zeroizing::new(token)))
            .expect("lease client");

        let completed = poll_discovery_once(
            &client,
            &discoverer,
            "worker-discovery-bak",
            DEFAULT_DISCOVERY_LEASE_TTL_SECS,
            Arc::new(ByteBudget::new(DEFAULT_BYTE_BUDGET).expect("budget")),
            CancellationToken::new(),
        )
        .await
        .expect("poll discovery once")
        .expect("leased job");

        let _ = std::fs::remove_dir_all(&dir);

        assert_eq!(completed.status, DiscoveryJobStatus::Completed);
        assert_eq!(completed.snapshots_discovered, 0);

        let snapshots = store.list_snapshots(conn.id).await.expect("list snapshots");
        assert!(snapshots.is_empty());
    }
}
