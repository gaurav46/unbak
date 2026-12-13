//! Worker-side asynchronous source catalog discovery and bounded classification sampling.
//!
//! Keeps source I/O (`source-mssql-bak`, `source-postgres`) and `unbak-classify` sampling strictly
//! inside the data-plane worker so `unbak-server` never reads backup files or raw sample values.

use std::future::Future;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use arrow_array::RecordBatch;
use futures::StreamExt;
use source_mssql_bak::MssqlBakSource;
use tokio_util::sync::CancellationToken;
use unbak_classify::{Classifier, SampleMasker, SensitivityLabel};
use unbak_core::{
    BudgetPermit, ByteBudget, Catalog, Ctx, Projection, RunId, SampleRequest, Source,
};
use unbak_server::models::{
    CatalogColumnDto, CatalogFkDto, CatalogTableDto, ClassificationLabel,
    CompleteDiscoveryJobRequest, Connection, LeasedDiscoveryJob, ReportedClassificationSuggestion,
};
use uuid::Uuid;

use crate::client::DiscoveryLeaseClient;
use crate::error::{Result, WorkerError};

/// Default maximum rows sampled per table during worker-driven discovery.
pub const DEFAULT_DISCOVERY_SAMPLE_ROWS: usize = 256;

/// Maximum masked sample previews attached to each reported classification suggestion.
const MAX_MASKED_SAMPLES_PER_COLUMN: usize = 3;

/// Maximum length of sanitized failure detail reported to `unbak-server`.
const MAX_SANITIZED_ERROR_LEN: usize = 200;

/// Execute a leased discovery job against the registered source under `budget` and `cancel`,
/// returning a [`CompleteDiscoveryJobRequest`] populated with catalog metadata and masked-only
/// classification suggestions.
///
/// # Errors
/// Returns [`WorkerError`] if the connection configuration is invalid, the backup file cannot be
/// read or decoded, or the `ByteBudget` / cancellation token aborts execution.
pub async fn execute_discovery_job(
    worker_id: &str,
    connection: &Connection,
    budget: Arc<ByteBudget>,
    cancel: CancellationToken,
) -> Result<CompleteDiscoveryJobRequest> {
    let ctx = Ctx::new(
        RunId::new(format!("discovery-{}", connection.id)),
        budget,
        cancel,
    );
    match connection.kind.as_str() {
        "mssql-bak" => {
            let path = resolve_local_bak_path(&connection.config)?;
            let source = MssqlBakSource::from_path(&path);
            discover_and_classify_source(&ctx, worker_id, connection, &source).await
        }
        "postgres" => Err(WorkerError::InvalidConfig(
            "postgres live discovery requires a configured PostgresBackend driver".to_owned(),
        )),
        other => Err(WorkerError::InvalidConfig(format!(
            "unsupported source kind `{other}` for snapshot discovery"
        ))),
    }
}

/// Discover catalog metadata and run bounded [`Classifier`] + [`SampleMasker`] profiling over any
/// [`Source`] implementation under `ctx.budget()`.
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
) -> Result<CompleteDiscoveryJobRequest> {
    let catalog = source.discover(ctx).await?;
    let classifier = Classifier::with_builtin_packs().map_err(|_| {
        WorkerError::InvalidConfig("failed to initialize built-in classification packs".to_owned())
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
                suggested_label: map_sensitivity_label(suggestion.suggested_label),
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
) -> Result<bool> {
    poll_discovery_once_with(
        client,
        worker_id,
        lease_ttl_secs,
        budget,
        cancel,
        |wid, conn, b, c| async move { execute_discovery_job(&wid, &conn, b, c).await },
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
    F: FnOnce(String, Connection, Arc<ByteBudget>, CancellationToken) -> Fut,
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
    F: FnOnce(String, Connection, Arc<ByteBudget>, CancellationToken) -> Fut,
    Fut: Future<Output = Result<CompleteDiscoveryJobRequest>>,
{
    let job_id = leased.job.id;
    tracing::info!(
        job_id = %job_id,
        connection_id = %leased.connection.id,
        source_kind = %leased.connection.kind,
        "leased snapshot discovery job"
    );

    let exec_fut = executor(
        worker_id.to_owned(),
        leased.connection,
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
                        error_kind = hb_err.kind_label(),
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
            let _ = client.fail_discovery(job_id, worker_id, &safe_msg).await;
        }
    }

    Ok(())
}

/// Convert a [`WorkerError`] into a short, value-free, credential-free diagnostic message safe
/// for persistence in `DiscoveryJob.error_detail` and display in the UI.
#[must_use]
pub fn sanitize_discovery_error(err: &WorkerError) -> String {
    let raw = match err {
        WorkerError::InvalidConfig(msg) => msg.clone(),
        WorkerError::ControlPlaneHttp { context, detail } => {
            format!("control-plane {context} failed: {detail}")
        }
        WorkerError::TaskJoin(_) => "discovery worker task failed unexpectedly".to_owned(),
        WorkerError::Core(core_err) => match core_err {
            unbak_core::Error::Cancelled => "discovery scan cancelled".to_owned(),
            unbak_core::Error::BudgetExceeded { .. } => {
                "discovery scan exceeded worker memory budget".to_owned()
            }
            other => match other.kind() {
                unbak_core::ErrorKind::Data => {
                    "failed to decode source backup or catalog metadata".to_owned()
                }
                unbak_core::ErrorKind::Transient => {
                    "failed to read source due to a transient I/O error".to_owned()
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

/// Parse a local backup path from connection config without performing blocking filesystem
/// metadata calls on the async executor or exposing a path-existence oracle.
fn resolve_local_bak_path(config: &serde_json::Value) -> Result<PathBuf> {
    let raw = config
        .get("uri")
        .or_else(|| config.get("path"))
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            WorkerError::InvalidConfig(
                "connection config must specify a non-empty `uri` or `path`".to_owned(),
            )
        })?;

    let local_str = if let Some(rest) = raw.strip_prefix("file://") {
        rest.trim()
    } else if raw.contains("://") {
        return Err(WorkerError::InvalidConfig(
            "remote object-store URIs are not readable locally; configure a local file:// backup path"
                .to_owned(),
        ));
    } else {
        raw
    };

    if local_str.is_empty() {
        return Err(WorkerError::InvalidConfig(
            "connection config must specify a non-empty `uri` or `path`".to_owned(),
        ));
    }
    Ok(PathBuf::from(local_str))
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

const fn map_sensitivity_label(label: SensitivityLabel) -> ClassificationLabel {
    match label {
        SensitivityLabel::PhiDirect => ClassificationLabel::PhiDirect,
        SensitivityLabel::PhiQuasi => ClassificationLabel::PhiQuasi,
        SensitivityLabel::Pii => ClassificationLabel::Pii,
        SensitivityLabel::Secret => ClassificationLabel::Secret,
        SensitivityLabel::Confidential => ClassificationLabel::Confidential,
        SensitivityLabel::Public => ClassificationLabel::Public,
        SensitivityLabel::FreeTextPossiblePhi => ClassificationLabel::FreeTextPossiblePhi,
    }
}
