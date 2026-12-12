//! Worker-side asynchronous source catalog discovery and bounded classification sampling.
//!
//! Keeps source I/O (`source-mssql-bak`, `source-postgres`) and `unbak-classify` sampling strictly
//! inside the data-plane worker so `unbak-server` never reads backup files or raw sample values.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use arrow_array::RecordBatch;
use futures::StreamExt;
use source_mssql_bak::MssqlBakSource;
use source_postgres::{InMemoryPostgresBackend, PostgresSource};
use tokio_util::sync::CancellationToken;
use unbak_classify::{Classifier, SampleMasker, SensitivityLabel};
use unbak_core::{ByteBudget, Catalog, Ctx, Projection, RunId, SampleRequest, Source};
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
        "postgres" => {
            let mode = connection
                .config
                .get("mode")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("");
            if mode == "in-memory-empty" {
                let backend = Arc::new(InMemoryPostgresBackend::new());
                let source = PostgresSource::new(backend);
                discover_and_classify_source(&ctx, worker_id, connection, &source).await
            } else {
                Err(WorkerError::InvalidConfig(
                    "postgres live discovery requires a configured PostgresBackend driver"
                        .to_owned(),
                ))
            }
        }
        other => Err(WorkerError::InvalidConfig(format!(
            "unsupported source kind `{other}` for snapshot discovery"
        ))),
    }
}

/// Discover catalog metadata and run bounded [`Classifier`] + [`SampleMasker`] profiling over any
/// [`Source`] implementation under `ctx.budget()`.
///
/// Raw sample values are dropped after masking and are never included in the returned request.
///
/// # Errors
/// Returns [`WorkerError`] on source discovery, sampling, or classifier initialization failures.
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

        let batches = sample_table_batches(ctx, source, table, DEFAULT_DISCOVERY_SAMPLE_ROWS).await;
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

/// Poll `client` once for a pending discovery job, execute it under `budget` and `cancel`, and
/// report completion or sanitized failure back to `unbak-server`.
///
/// Returns `Ok(true)` if a discovery job was leased and processed (whether it completed or failed),
/// or `Ok(false)` when no discovery job was available.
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
    let Some(leased) = client
        .lease_next_discovery(worker_id, lease_ttl_secs)
        .await?
    else {
        return Ok(false);
    };

    process_leased_discovery(client, worker_id, leased, budget, cancel).await?;
    Ok(true)
}

async fn process_leased_discovery<C: DiscoveryLeaseClient>(
    client: &C,
    worker_id: &str,
    leased: LeasedDiscoveryJob,
    budget: Arc<ByteBudget>,
    cancel: CancellationToken,
) -> Result<()> {
    let job_id = leased.job.id;
    tracing::info!(
        job_id = %job_id,
        connection_id = %leased.connection.id,
        source_kind = %leased.connection.kind,
        "leased snapshot discovery job"
    );

    match execute_discovery_job(worker_id, &leased.connection, budget, cancel).await {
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
        rest
    } else if raw.contains("://") {
        return Err(WorkerError::InvalidConfig(
            "remote object-store URIs are not readable locally; configure a local file:// backup path"
                .to_owned(),
        ));
    } else {
        raw
    };

    let path = Path::new(local_str);
    if !path.is_file() {
        return Err(WorkerError::InvalidConfig(
            "configured backup path does not exist or is not a readable file".to_owned(),
        ));
    }
    Ok(path.to_path_buf())
}

async fn sample_table_batches(
    ctx: &Ctx,
    source: &dyn Source,
    table: &unbak_core::TableMeta,
    max_rows: usize,
) -> Vec<RecordBatch> {
    if table.columns.is_empty() || max_rows == 0 {
        return Vec::new();
    }
    let col_names: Vec<String> = table.columns.iter().map(|c| c.name.clone()).collect();
    let Ok(projection) = Projection::for_table(&table.id, col_names) else {
        return Vec::new();
    };
    let req = SampleRequest {
        table: table.id.clone(),
        projection,
        max_rows,
    };
    let Ok(mut stream) = source.sample(ctx, req).await else {
        return Vec::new();
    };

    let mut batches = Vec::new();
    let mut rows_collected = 0usize;
    while let Some(item) = stream.next().await {
        if ctx.is_cancelled() || rows_collected >= max_rows {
            break;
        }
        let Ok(batch) = item else {
            break;
        };
        rows_collected = rows_collected.saturating_add(batch.num_rows());
        batches.push(batch);
    }
    batches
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
