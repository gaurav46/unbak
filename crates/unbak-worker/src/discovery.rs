//! Worker-side asynchronous source catalog discovery and bounded classification sampling.
//!
//! Keeps source I/O (`source-mssql-bak`, `source-postgres`) and `unbak-classify` sampling strictly
//! inside the data-plane worker so `unbak-server` never reads backup files or raw sample values.

use std::future::Future;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use arrow_array::RecordBatch;
use futures::StreamExt;
use source_mssql_bak::{BakReader, MssqlBakSource};
use tokio_util::sync::CancellationToken;
use unbak_classify::{Classifier, ClassifierConfig, RulePack, SampleMasker};
use unbak_core::{
    BudgetPermit, ByteBudget, Catalog, Ctx, Projection, RunId, SampleRequest, Source,
};
use unbak_server::models::{
    CatalogColumnDto, CatalogFkDto, CatalogTableDto, CompleteDiscoveryJobRequest, Connection,
    LeasedDiscoveryJob, ReportedClassificationSuggestion,
};
use uuid::Uuid;

use crate::client::DiscoveryLeaseClient;
use crate::error::{Result, WorkerError};
use crate::local_path::{LocalPathError, LocalPathTarget, confine_local_path};

/// Default maximum rows sampled per table during worker-driven discovery.
pub const DEFAULT_DISCOVERY_SAMPLE_ROWS: usize = 256;

/// Maximum masked sample previews attached to each reported classification suggestion.
const MAX_MASKED_SAMPLES_PER_COLUMN: usize = 3;

/// Maximum length of sanitized failure detail reported to `unbak-server`.
const MAX_SANITIZED_ERROR_LEN: usize = 200;

/// Uniform sanitized error message returned for local backup path-confinement, I/O open,
/// non-regular file, and backup decode failures so discovery status cannot act as a
/// file-existence oracle.
pub const UNIFORM_LOCAL_SOURCE_ERROR: &str = "failed to read or decode source backup";

/// Execute a leased discovery job against the registered source under `budget` and `cancel`,
/// returning a [`CompleteDiscoveryJobRequest`] populated with catalog metadata and masked-only
/// classification suggestions.
///
/// Local `mssql-bak` discovery requires an explicit `allowed_backup_dir` root and fails closed
/// when `None`.
///
/// # Errors
/// Returns [`WorkerError`] if the connection configuration is invalid, the backup path cannot be
/// confined within `allowed_backup_dir`, the backup file cannot be read or decoded, or the
/// `ByteBudget` / cancellation token aborts execution.
pub async fn execute_discovery_job(
    worker_id: &str,
    connection: &Connection,
    custom_rule_packs: &[RulePack],
    budget: Arc<ByteBudget>,
    cancel: CancellationToken,
    allowed_backup_dir: Option<&Path>,
) -> Result<CompleteDiscoveryJobRequest> {
    let ctx = Ctx::new(
        RunId::new(format!("discovery-{}", connection.id)),
        budget,
        cancel,
    );
    match connection.kind.as_str() {
        "mssql-bak" => {
            let reader = open_confined_local_bak(&connection.config, allowed_backup_dir).await?;
            let source = MssqlBakSource::from_reader(Arc::new(reader));
            discover_and_classify_source(&ctx, worker_id, connection, &source, custom_rule_packs)
                .await
        }
        "postgres" => Err(WorkerError::InvalidConfig(
            "unbak-worker currently discovers local .bak files only; live PostgreSQL discovery is not yet enabled"
                .to_owned(),
        )),
        other => Err(WorkerError::InvalidConfig(format!(
            "unsupported source kind `{other}` for snapshot discovery"
        ))),
    }
}

/// Discover catalog metadata and run bounded [`Classifier`] + [`SampleMasker`] profiling over any
/// [`Source`] implementation under `ctx.budget()`.
///
/// Built-in packs (`hipaa-18`, `secrets`) are always loaded alongside any enabled
/// `custom_rule_packs` dispatched by `unbak-server`.
///
/// Raw sample values are budgeted via [`ByteBudget`] permits while retained for classification and
/// masking, dropped immediately after masking each table, and never included in the returned
/// request.
///
/// # Errors
/// Returns [`WorkerError`] on source discovery, sampling, budget exhaustion, cancellation, or
/// classifier initialization failures.
pub async fn discover_and_classify_source(
    ctx: &Ctx,
    worker_id: &str,
    connection: &Connection,
    source: &dyn Source,
    custom_rule_packs: &[RulePack],
) -> Result<CompleteDiscoveryJobRequest> {
    let catalog = source.discover(ctx).await?;
    let mut packs = Vec::with_capacity(2 + custom_rule_packs.len());
    packs.push(RulePack::hipaa_18());
    packs.push(RulePack::secrets());
    packs.extend(custom_rule_packs.iter().cloned());
    let classifier = Classifier::new(&packs, ClassifierConfig::default()).map_err(|err| {
        WorkerError::InvalidConfig(format!("failed to initialize classification packs: {err}"))
    })?;
    let masker = SampleMasker::new();

    let mut suggestions = Vec::new();
    for table in &catalog.tables {
        if ctx.is_cancelled() {
            return Err(WorkerError::Core(unbak_core::Error::Cancelled));
        }

        let (batches, _permits) =
            sample_table_batches(ctx, source, table, DEFAULT_DISCOVERY_SAMPLE_ROWS).await?;
        let table_suggestions = classifier.classify_table(table, &batches);

        for suggestion in table_suggestions {
            let mut masked_samples = Vec::new();
            for batch in &batches {
                if masked_samples.len() >= MAX_MASKED_SAMPLES_PER_COLUMN {
                    break;
                }
                let remaining = MAX_MASKED_SAMPLES_PER_COLUMN.saturating_sub(masked_samples.len());
                for preview in masker
                    .mask_column(
                        batch,
                        &suggestion.column,
                        suggestion.suggested_label,
                        remaining,
                    )
                    .into_iter()
                    .flatten()
                {
                    if masked_samples.len() >= MAX_MASKED_SAMPLES_PER_COLUMN {
                        break;
                    }
                    masked_samples.push(preview);
                }
            }

            suggestions.push(ReportedClassificationSuggestion {
                table_ref: suggestion.table,
                column_name: suggestion.column,
                suggested_label: suggestion.suggested_label,
                detector: suggestion.detector,
                score: f64::from(suggestion.score),
                match_rate: Some(f64::from(suggestion.match_rate)),
                masked_samples,
            });
        }
        // `_permits` and `batches` drop here, releasing ByteBudget capacity before the next table.
    }

    let (snapshot_key, backup_lsn) = derive_snapshot_identity(connection, &catalog);
    let tables = catalog_to_dtos(&catalog);

    Ok(CompleteDiscoveryJobRequest {
        worker_id: worker_id.to_owned(),
        snapshot_key,
        database_name: catalog.database_name,
        backup_lsn,
        tables,
        suggestions,
    })
}

/// Poll `client` once for a pending discovery job, execute it under `budget` and `cancel` with
/// periodic lease heartbeats, and report completion or sanitized failure back to `unbak-server`.
///
/// Returns `Ok(true)` if a discovery job was leased and processed (whether it completed, failed,
/// or was interrupted by graceful cancellation), or `Ok(false)` when no discovery job was
/// available.
///
/// # Errors
/// Returns [`WorkerError`] only if control-plane HTTP communication fails while leasing or
/// reporting completion.
pub async fn poll_discovery_once<C: DiscoveryLeaseClient>(
    client: &C,
    worker_id: &str,
    lease_ttl_secs: i64,
    budget: Arc<ByteBudget>,
    cancel: CancellationToken,
    allowed_backup_dir: Option<&Path>,
) -> Result<bool> {
    let allowed_dir = allowed_backup_dir.map(Path::to_path_buf);
    poll_discovery_once_with(
        client,
        worker_id,
        lease_ttl_secs,
        budget,
        cancel,
        move |wid, conn, custom_packs, b, c| async move {
            execute_discovery_job(&wid, &conn, &custom_packs, b, c, allowed_dir.as_deref()).await
        },
    )
    .await
}

/// Poll `client` once for a pending discovery job and execute it with a caller-supplied executor
/// while periodically renewing the discovery lease via `heartbeat_discovery`.
///
/// Useful for injecting synthetic or custom [`Source`] implementations in tests without adding
/// test-only branches to production discovery code.
///
/// # Errors
/// Returns [`WorkerError`] if leasing or reporting completion fails over HTTP.
pub async fn poll_discovery_once_with<C, F, Fut>(
    client: &C,
    worker_id: &str,
    lease_ttl_secs: i64,
    budget: Arc<ByteBudget>,
    cancel: CancellationToken,
    executor: F,
) -> Result<bool>
where
    C: DiscoveryLeaseClient,
    F: FnOnce(String, Connection, Vec<RulePack>, Arc<ByteBudget>, CancellationToken) -> Fut,
    Fut: Future<Output = Result<CompleteDiscoveryJobRequest>>,
{
    let Some(leased) = client
        .lease_next_discovery(worker_id, lease_ttl_secs)
        .await?
    else {
        return Ok(false);
    };

    process_leased_discovery(
        client,
        worker_id,
        lease_ttl_secs,
        leased,
        budget,
        cancel,
        executor,
    )
    .await?;
    Ok(true)
}

async fn process_leased_discovery<C, F, Fut>(
    client: &C,
    worker_id: &str,
    lease_ttl_secs: i64,
    leased: LeasedDiscoveryJob,
    budget: Arc<ByteBudget>,
    cancel: CancellationToken,
    executor: F,
) -> Result<()>
where
    C: DiscoveryLeaseClient,
    F: FnOnce(String, Connection, Vec<RulePack>, Arc<ByteBudget>, CancellationToken) -> Fut,
    Fut: Future<Output = Result<CompleteDiscoveryJobRequest>>,
{
    let job_id = leased.job.id;
    tracing::info!(
        job_id = %job_id,
        connection_id = %leased.connection.id,
        source_kind = %leased.connection.kind,
        custom_rule_packs = leased.custom_rule_packs.len(),
        "leased snapshot discovery job"
    );

    let exec_fut = executor(
        worker_id.to_owned(),
        leased.connection,
        leased.custom_rule_packs,
        budget,
        cancel.clone(),
    );
    tokio::pin!(exec_fut);

    let heartbeat_secs = u64::try_from((lease_ttl_secs / 2).max(1)).unwrap_or(1);
    let mut ticker = tokio::time::interval(Duration::from_secs(heartbeat_secs));
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    // Consume the immediate first tick so the first renewal fires after `heartbeat_secs`.
    ticker.tick().await;

    let outcome = loop {
        tokio::select! {
            res = &mut exec_fut => break res,
            _ = ticker.tick() => {
                if let Err(hb_err) = client
                    .heartbeat_discovery(job_id, worker_id, lease_ttl_secs)
                    .await
                {
                    tracing::warn!(
                        job_id = %job_id,
                        operation = hb_err.operation_context().unwrap_or("heartbeat_discovery"),
                        status = hb_err.http_status(),
                        detail = hb_err.detail_label(),
                        error_kind = hb_err.kind_label(),
                        error = %hb_err,
                        "discovery lease heartbeat failed"
                    );
                }
            }
        }
    };

    match outcome {
        Ok(complete_req) => {
            let resp = client.complete_discovery(job_id, complete_req).await?;
            tracing::info!(
                job_id = %job_id,
                snapshot_id = %resp.snapshot.id,
                tables = resp.job.tables_discovered,
                suggestions = resp.job.suggestions_registered,
                "completed snapshot discovery job"
            );
        }
        Err(WorkerError::Core(unbak_core::Error::Cancelled)) => {
            // Leave the lease to expire so another active worker can reclaim and finish the scan
            // instead of permanently marking a gracefully interrupted job as Failed.
            tracing::info!(
                job_id = %job_id,
                "snapshot discovery interrupted by cancellation; releasing lease for reclaim"
            );
        }
        Err(err) => {
            let safe_msg = sanitize_discovery_error(&err);
            tracing::warn!(
                job_id = %job_id,
                error_kind = err.kind_label(),
                "snapshot discovery job failed: {safe_msg}"
            );
            if let Err(fail_err) = client.fail_discovery(job_id, worker_id, &safe_msg).await
                && fail_err.is_fatal_auth()
            {
                return Err(fail_err);
            }
        }
    }

    Ok(())
}

/// Convert a [`WorkerError`] into a short, value-free, credential-free diagnostic message safe
/// for persistence in `DiscoveryJob.error_detail` and display in the UI.
///
/// Collapses local path-confinement, I/O open, non-regular file, and backup decode failures into
/// [`UNIFORM_LOCAL_SOURCE_ERROR`] so discovery job status cannot act as a file-existence oracle.
#[must_use]
pub fn sanitize_discovery_error(err: &WorkerError) -> String {
    let raw = match err {
        WorkerError::InvalidConfig(msg) => msg.clone(),
        WorkerError::LocalSourceUnavailable(_) => UNIFORM_LOCAL_SOURCE_ERROR.to_owned(),
        WorkerError::ControlPlaneHttp { context, detail } => {
            format!("control-plane {context} failed: {detail}")
        }
        WorkerError::ControlPlaneAuth {
            context,
            status,
            detail,
        } => {
            format!("control-plane {context} auth failed (HTTP {status}): {detail}")
        }
        WorkerError::TaskJoin(_) => "discovery worker task failed unexpectedly".to_owned(),
        WorkerError::Core(core_err) => match core_err {
            unbak_core::Error::Cancelled => "discovery scan cancelled".to_owned(),
            unbak_core::Error::BudgetExceeded { .. } => {
                "discovery scan exceeded worker memory budget".to_owned()
            }
            other => match other.kind() {
                unbak_core::ErrorKind::Data | unbak_core::ErrorKind::Transient => {
                    UNIFORM_LOCAL_SOURCE_ERROR.to_owned()
                }
                unbak_core::ErrorKind::Bug => "internal discovery worker error".to_owned(),
            },
        },
    };

    let cleaned: String = raw
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        return "source discovery failed".to_owned();
    }
    collapsed.chars().take(MAX_SANITIZED_ERROR_LEN).collect()
}

fn map_local_path_error(err: LocalPathError) -> WorkerError {
    match err {
        LocalPathError::AllowedDirNotConfigured => WorkerError::InvalidConfig(
            "local backup discovery is disabled until worker --allowed-backup-dir is configured"
                .to_owned(),
        ),
        LocalPathError::EmptyPath => WorkerError::InvalidConfig(
            "connection config requires a non-empty `uri` or `path`".to_owned(),
        ),
        LocalPathError::ControlCharacters => WorkerError::InvalidConfig(
            "backup URI contains invalid control characters".to_owned(),
        ),
        LocalPathError::MalformedFileUri => WorkerError::InvalidConfig(
            "malformed `file:` URI; use `file:///...` or a relative path inside --allowed-backup-dir"
                .to_owned(),
        ),
        LocalPathError::UnsupportedScheme(scheme) => WorkerError::InvalidConfig(format!(
            "unbak-worker currently discovers local .bak files only; `{scheme}://` URIs are not supported yet"
        )),
        LocalPathError::InvalidFileUri => WorkerError::InvalidConfig(
            "invalid `file://` backup URI; omit query parameters and fragments".to_owned(),
        ),
        LocalPathError::MalformedPercentEncoding => WorkerError::InvalidConfig(
            "malformed percent-encoding in backup URI".to_owned(),
        ),
        LocalPathError::InvalidUtf8 => WorkerError::InvalidConfig(
            "backup URI is not valid UTF-8 after percent-decoding".to_owned(),
        ),
        LocalPathError::NonLocalhostAuthority => WorkerError::LocalSourceUnavailable(
            "backup URI has non-localhost authority".to_owned(),
        ),
        LocalPathError::BackslashNotAllowed => {
            WorkerError::LocalSourceUnavailable("backup path contains backslashes".to_owned())
        }
        LocalPathError::TraversalNotAllowed => WorkerError::LocalSourceUnavailable(
            "backup path contains parent-directory traversal".to_owned(),
        ),
        LocalPathError::PrefixNotAllowed => WorkerError::LocalSourceUnavailable(
            "backup path contains platform prefix".to_owned(),
        ),
        LocalPathError::NoPathComponent => WorkerError::LocalSourceUnavailable(
            "backup path has no file component".to_owned(),
        ),
        LocalPathError::AllowedDirUnavailable => WorkerError::LocalSourceUnavailable(
            "allowed backup directory unavailable".to_owned(),
        ),
        LocalPathError::CanonicalizeFailed => WorkerError::LocalSourceUnavailable(
            "backup candidate path could not be resolved".to_owned(),
        ),
        LocalPathError::EscapesAllowedDir | LocalPathError::TargetIsRootDir => {
            WorkerError::LocalSourceUnavailable(
                "backup candidate escapes allowed backup directory".to_owned(),
            )
        }
        LocalPathError::NotADirectory => WorkerError::LocalSourceUnavailable(
            "backup candidate path is not a directory".to_owned(),
        ),
        LocalPathError::TaskJoin(detail) => WorkerError::TaskJoin(detail),
    }
}

/// Parse, validate, canonically confine, and open a local backup regular file inside
/// `allowed_backup_dir`.
///
/// Fails closed when `allowed_backup_dir` is `None`. Returns [`WorkerError::InvalidConfig`] when
/// `allowed_backup_dir` is unset, a non-`file://` URI scheme is used, or the URI is empty or
/// malformed. Keeps path-confinement escapes, non-localhost authorities, canonicalization,
/// symlink, non-regular file, and `.bak` decode failures in
/// [`WorkerError::LocalSourceUnavailable`] so [`sanitize_discovery_error`] collapses them to
/// [`UNIFORM_LOCAL_SOURCE_ERROR`].
async fn open_confined_local_bak(
    config: &serde_json::Value,
    allowed_backup_dir: Option<&Path>,
) -> Result<BakReader> {
    if allowed_backup_dir.is_none() {
        return Err(map_local_path_error(
            LocalPathError::AllowedDirNotConfigured,
        ));
    }

    let raw = config
        .get("uri")
        .or_else(|| config.get("path"))
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| map_local_path_error(LocalPathError::EmptyPath))?;

    let canonical_candidate = confine_local_path(raw, allowed_backup_dir, LocalPathTarget::File)
        .await
        .map_err(map_local_path_error)?;

    tokio::task::spawn_blocking(move || -> Result<BakReader> {
        BakReader::open_path_nofollow(&canonical_candidate).map_err(|_| {
            WorkerError::LocalSourceUnavailable(
                "backup candidate could not be opened as a regular file".to_owned(),
            )
        })
    })
    .await
    .map_err(|e| WorkerError::TaskJoin(e.to_string()))?
}

async fn sample_table_batches(
    ctx: &Ctx,
    source: &dyn Source,
    table: &unbak_core::TableMeta,
    max_rows: usize,
) -> Result<(Vec<RecordBatch>, Vec<BudgetPermit>)> {
    if table.columns.is_empty() || max_rows == 0 {
        return Ok((Vec::new(), Vec::new()));
    }
    let col_names: Vec<String> = table.columns.iter().map(|c| c.name.clone()).collect();
    let projection = Projection::for_table(&table.id, col_names)?;
    let req = SampleRequest {
        table: table.id.clone(),
        projection,
        max_rows,
    };
    let mut stream = source.sample(ctx, req).await?;

    let mut batches = Vec::new();
    let mut permits = Vec::new();
    let mut rows_collected = 0usize;
    while let Some(item) = stream.next().await {
        if ctx.is_cancelled() {
            return Err(WorkerError::Core(unbak_core::Error::Cancelled));
        }
        if rows_collected >= max_rows {
            break;
        }
        let batch = item?;
        let batch_bytes = batch.get_array_memory_size().max(1);
        let permit = ctx
            .budget()
            .acquire_cancellable(batch_bytes, ctx.cancel())
            .await?;
        rows_collected = rows_collected.saturating_add(batch.num_rows());
        batches.push(batch);
        permits.push(permit);
    }
    Ok((batches, permits))
}

fn derive_snapshot_identity(
    connection: &Connection,
    catalog: &Catalog,
) -> (String, Option<String>) {
    let lsn = catalog
        .snapshot_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let snapshot_key = match &lsn {
        Some(id) => format!("{}-{id}", connection.name),
        None => format!(
            "{}-snap-{}",
            connection.name,
            &Uuid::new_v4().to_string()[..8]
        ),
    };
    (snapshot_key, lsn)
}

fn catalog_to_dtos(catalog: &Catalog) -> Vec<CatalogTableDto> {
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
                    logical_type: format!("{:?}", col.logical_type),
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

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn sanitize_discovery_error_collapses_local_confinement_io_and_decode_failures() {
        let confinement = WorkerError::LocalSourceUnavailable("escaped root".to_owned());
        let io_err = WorkerError::Core(unbak_core::Error::Io(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "no such file /outside/canary.txt",
        )));
        let decode_err = WorkerError::Core(unbak_core::Error::data(
            "source_mssql_bak",
            "invalid MTF header",
        ));

        assert_eq!(
            sanitize_discovery_error(&confinement),
            UNIFORM_LOCAL_SOURCE_ERROR
        );
        assert_eq!(
            sanitize_discovery_error(&io_err),
            UNIFORM_LOCAL_SOURCE_ERROR
        );
        assert_eq!(
            sanitize_discovery_error(&decode_err),
            UNIFORM_LOCAL_SOURCE_ERROR
        );

        // Non-oracle operational errors retain distinct messages.
        assert_eq!(
            sanitize_discovery_error(&WorkerError::Core(unbak_core::Error::Cancelled)),
            "discovery scan cancelled"
        );
        assert_eq!(
            sanitize_discovery_error(&WorkerError::Core(unbak_core::Error::BudgetExceeded {
                requested: 10,
                capacity: 5,
            })),
            "discovery scan exceeded worker memory budget"
        );
    }

    #[tokio::test]
    async fn open_confined_local_bak_enforces_root_confinement_and_rejects_escapes() {
        use source_mssql_bak::BakReadAt as _;

        let base = std::env::temp_dir().join(format!("unbak-disc-confine-{}", Uuid::new_v4()));
        let backups = base.join("backups");
        let outside = base.join("outside");
        let nested_dir = backups.join("subdir");
        std::fs::create_dir_all(&nested_dir).expect("mkdir backups/subdir");
        std::fs::create_dir_all(&outside).expect("mkdir outside");

        let inside_file = backups.join("valid.bak");
        let outside_file = outside.join("canary.txt");
        std::fs::write(&inside_file, b"synthetic").expect("write inside");
        std::fs::write(&outside_file, b"canary").expect("write outside");

        // Fails closed with InvalidConfig when allowed_backup_dir is None.
        let no_root = open_confined_local_bak(&json!({"uri": "valid.bak"}), None)
            .await
            .expect_err("must fail closed without allowed_backup_dir");
        assert!(matches!(no_root, WorkerError::InvalidConfig(_)));
        assert!(
            sanitize_discovery_error(&no_root).contains("--allowed-backup-dir"),
            "unset root should produce an actionable InvalidConfig message"
        );

        // Relative path inside allowed root opens cleanly as a BakReader.
        let reader = open_confined_local_bak(&json!({"uri": "valid.bak"}), Some(&backups))
            .await
            .expect("relative valid.bak should open");
        let mut buf = [0u8; 9];
        reader
            .read_exact_at(0, &mut buf)
            .expect("read opened BakReader");
        assert_eq!(&buf, b"synthetic");

        // Absolute file:// URI inside allowed root opens cleanly (including redundant slashes).
        let abs_uri = format!("file:////{}", inside_file.display());
        let reader_abs = open_confined_local_bak(&json!({"uri": abs_uri}), Some(&backups))
            .await
            .expect("absolute inside backups should open");
        assert_eq!(reader_abs.len(), 9);

        // Configuration errors (non-file schemes, malformed URIs, empty/control bytes) return
        // InvalidConfig with actionable diagnostics.
        for bad_config_cfg in [
            json!({"uri": ""}),
            json!({}),
            json!({"uri": "s3://bucket/a.bak"}),
            json!({"uri": "gs://bucket/a.bak"}),
            json!({"uri": "valid.bak\0.txt"}),
            json!({"uri": "FILE:/etc/passwd"}),
            json!({"uri": "file:///var/lib/unbak/backups/a.bak?foo=bar"}),
            json!({"uri": "file:///var/lib/unbak/backups/%ZZ.bak"}),
        ] {
            let err = open_confined_local_bak(&bad_config_cfg, Some(&backups))
                .await
                .expect_err("expected InvalidConfig rejection");
            assert!(
                matches!(err, WorkerError::InvalidConfig(_)),
                "expected InvalidConfig for {bad_config_cfg}, got {err:?}"
            );
        }

        // Traversal (`..`), percent-encoded traversal, outside absolute path, directories, and
        // missing files are rejected as LocalSourceUnavailable (uniform anti-oracle error).
        for bad_cfg in [
            json!({"uri": "../outside/canary.txt"}),
            json!({"uri": format!("{}/../outside/canary.txt", backups.display())}),
            json!({"uri": format!("file://{}/%2e%2e/outside/canary.txt", backups.display())}),
            json!({"uri": outside_file.display().to_string()}),
            json!({"uri": "does_not_exist.bak"}),
            json!({"uri": "subdir"}),
            json!({"uri": "."}),
            json!({"uri": "🔥🔥"}),
            json!({"uri": "file://🔥🔥🔥/a.bak"}),
        ] {
            let err = open_confined_local_bak(&bad_cfg, Some(&backups))
                .await
                .expect_err("expected confinement rejection");
            assert!(
                matches!(err, WorkerError::LocalSourceUnavailable(_)),
                "expected LocalSourceUnavailable for {bad_cfg}, got {err:?}"
            );
        }

        // Symlink inside backups/ pointing outside backups/ must be rejected.
        #[cfg(unix)]
        {
            let link_path = backups.join("escape.bak");
            std::os::unix::fs::symlink(&outside_file, &link_path).expect("create symlink");
            let sym_err = open_confined_local_bak(&json!({"uri": "escape.bak"}), Some(&backups))
                .await
                .expect_err("symlink escape must be rejected");
            assert!(matches!(sym_err, WorkerError::LocalSourceUnavailable(_)));
        }

        let _ = std::fs::remove_dir_all(&base);
    }
}
