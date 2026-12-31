//! Worker-side asynchronous source catalog discovery and bounded classification sampling.
//!
//! Keeps source I/O (`source-mssql-bak`, `source-postgres`) and `unbak-classify` sampling strictly
//! inside the data-plane worker so `unbak-server` never reads backup files or raw sample values.

use std::collections::BTreeMap;
use std::future::Future;
use std::path::Path;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use arrow_array::{
    Array, BooleanArray, Date32Array, Float32Array, Float64Array, Int8Array, Int16Array,
    Int32Array, Int64Array, LargeStringArray, RecordBatch, StringArray, TimestampMicrosecondArray,
    UInt8Array,
};
use arrow_schema::DataType;
use futures::StreamExt;
use futures::stream::FuturesUnordered;
use source_mssql_bak::{BakReader, MssqlBakSource};
use tokio::sync::OnceCell;
use tokio_util::sync::CancellationToken;
use unbak_classify::{Classifier, ClassifierConfig, RulePack, SampleMasker};
use unbak_core::{
    BudgetPermit, ByteBudget, Catalog, Ctx, Projection, RunId, SampleRequest, Sensitive, Source,
    TableMeta,
};
use unbak_server::models::{
    CatalogColumnDto, CatalogFkDto, CatalogTableDto, ClassificationLabel,
    CompleteDiscoveryJobRequest, Connection, DiscoveryJob, JsonColumnSchemaDto, LeasedDiscoveryJob,
    MAX_DISCOVERY_JSON_SCHEMAS_BYTES, MAX_DISCOVERY_TABLE_SAMPLES_BYTES,
    MAX_JSON_SCHEMA_COLUMN_BYTES, MAX_PREVIEW_ROWS, MAX_SAMPLE_CELL_BYTES, MAX_TABLE_SAMPLE_BYTES,
    ReportedClassificationSuggestion, ReportedTableSampleRows, bound_discovery_table_samples,
    bound_json_column_schema, estimated_sample_row_json_bytes,
    estimated_table_sample_header_json_bytes, truncate_utf8_bytes,
};
use uuid::Uuid;

use crate::client::DiscoveryLeaseClient;
use crate::error::{Result, WorkerError};
use crate::local_path::{LocalPathError, LocalPathTarget, confine_local_path};

/// Default maximum rows sampled per table during worker-driven discovery.
pub const DEFAULT_DISCOVERY_SAMPLE_ROWS: usize = 256;

/// Default maximum number of tables sampled and classified concurrently during discovery.
///
/// At runtime this default is further capped by host parallelism and [`ByteBudget`] headroom.
pub const DEFAULT_DISCOVERY_TABLE_CONCURRENCY: usize = 4;

/// Hard upper bound on concurrent table sampling tasks during a single discovery job to avoid
/// exhausting OS file descriptors or database connection pools.
pub const MAX_DISCOVERY_TABLE_CONCURRENCY: usize = 16;

/// Maximum masked sample previews attached to each reported classification suggestion.
const MAX_MASKED_SAMPLES_PER_COLUMN: usize = 3;

/// Maximum length of sanitized failure detail reported to `unbak-server`.
const MAX_SANITIZED_ERROR_LEN: usize = 200;

/// Uniform sanitized error message returned for local backup path-confinement, I/O open,
/// non-regular file, and backup decode failures so discovery status cannot act as a
/// file-existence oracle.
pub const UNIFORM_LOCAL_SOURCE_ERROR: &str = "failed to read or decode source backup";

/// Lazily initialized shared [`Classifier`] for the built-in `hipaa-18` and `secrets` rule packs.
static BUILTIN_CLASSIFIER: OnceCell<Arc<Classifier>> = OnceCell::const_new();

/// Options for executing worker-driven snapshot discovery jobs.
#[derive(Debug, Clone, Copy, Default)]
pub struct DiscoveryOptions<'a> {
    /// Optional root directory that local `mssql-bak` backup paths must be confined within.
    ///
    /// Local `mssql-bak` discovery fails closed when `None`.
    pub allowed_backup_dir: Option<&'a Path>,
    /// Optional override for the maximum number of tables sampled and classified concurrently.
    ///
    /// When `None`, defaults to [`DEFAULT_DISCOVERY_TABLE_CONCURRENCY`] capped by host
    /// parallelism and [`ByteBudget`] headroom.
    pub table_concurrency: Option<usize>,
}

pub(crate) async fn execute_discovery_job_with_options(
    worker_id: &str,
    connection: &Connection,
    custom_rule_packs: &[RulePack],
    budget: Arc<ByteBudget>,
    cancel: CancellationToken,
    options: DiscoveryOptions<'_>,
) -> Result<CompleteDiscoveryJobRequest> {
    let ctx = Ctx::new(
        RunId::new(format!("discovery-{}", connection.id)),
        budget,
        cancel,
    );
    let concurrency = resolve_discovery_table_concurrency(options.table_concurrency);
    match connection.kind.as_str() {
        "mssql-bak" => {
            let reader =
                open_confined_local_bak(&connection.config, options.allowed_backup_dir).await?;
            let source = MssqlBakSource::from_reader(Arc::new(reader));
            discover_and_classify_source_with_concurrency(
                &ctx,
                worker_id,
                connection,
                &source,
                custom_rule_packs,
                concurrency,
            )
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

/// Discover catalog metadata and run bounded concurrent [`Classifier`] + [`SampleMasker`]
/// profiling over any [`Source`] implementation with an explicit `max_table_concurrency` cap.
///
/// `max_table_concurrency` is clamped to `1..=MAX_DISCOVERY_TABLE_CONCURRENCY` and automatically
/// reduced (down to `1`) when [`ByteBudget`] headroom cannot safely hold multiple sampled tables
/// concurrently, preventing FIFO semaphore hold-and-wait deadlocks.
///
/// # Errors
/// Returns [`WorkerError`] on source discovery, sampling, budget exhaustion, cancellation, or
/// classifier initialization failures.
pub async fn discover_and_classify_source_with_concurrency(
    ctx: &Ctx,
    worker_id: &str,
    connection: &Connection,
    source: &dyn Source,
    custom_rule_packs: &[RulePack],
    max_table_concurrency: usize,
) -> Result<CompleteDiscoveryJobRequest> {
    let catalog = source.discover(ctx).await?;
    if ctx.is_cancelled() {
        return Err(WorkerError::Core(unbak_core::Error::Cancelled));
    }
    let classifier = resolve_classifier(custom_rule_packs).await?;
    let masker = SampleMasker::new();

    let requested_concurrency = max_table_concurrency.clamp(1, MAX_DISCOVERY_TABLE_CONCURRENCY);
    let (suggestions, table_samples, json_schemas) = sample_and_classify_tables(
        ctx,
        source,
        &catalog.tables,
        &classifier,
        &masker,
        requested_concurrency,
    )
    .await?;

    let (snapshot_key, backup_lsn) = derive_snapshot_identity(connection, &catalog);
    let tables = catalog_to_dtos(&catalog);

    Ok(CompleteDiscoveryJobRequest {
        worker_id: worker_id.to_owned(),
        snapshot_key,
        database_name: catalog.database_name,
        backup_lsn,
        tables,
        suggestions,
        table_samples,
        json_schemas,
    })
}

fn default_discovery_table_concurrency() -> usize {
    let parallelism = std::thread::available_parallelism().map_or(1, std::num::NonZeroUsize::get);
    DEFAULT_DISCOVERY_TABLE_CONCURRENCY.min(parallelism).max(1)
}

fn resolve_discovery_table_concurrency(configured: Option<usize>) -> usize {
    configured.map_or_else(default_discovery_table_concurrency, |limit| {
        limit.clamp(1, MAX_DISCOVERY_TABLE_CONCURRENCY)
    })
}

struct CancelOnDrop(CancellationToken);

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.cancel();
    }
}

type TableDiscoveryOutput = (
    Vec<ReportedClassificationSuggestion>,
    Option<ReportedTableSampleRows>,
    Vec<JsonColumnSchemaDto>,
);

/// Incremental cross-table accumulator enforcing [`MAX_DISCOVERY_JSON_SCHEMAS_BYTES`] per table
/// and accounting retained [`JsonColumnSchemaDto`] payloads in [`ByteBudget`].
struct BoundedJsonSchemasAccumulator {
    schemas: Vec<JsonColumnSchemaDto>,
    used_bytes: usize,
    max_total_bytes: usize,
    permits: Vec<BudgetPermit>,
}

impl BoundedJsonSchemasAccumulator {
    const fn new(max_total_bytes: usize) -> Self {
        Self {
            schemas: Vec::new(),
            used_bytes: 2, // outer `[]`
            max_total_bytes,
            permits: Vec::new(),
        }
    }

    const fn remaining_bytes(&self) -> usize {
        self.max_total_bytes
            .saturating_sub(self.used_bytes)
            .saturating_sub(if self.schemas.is_empty() { 0 } else { 1 })
    }

    const fn is_full(&self) -> bool {
        self.remaining_bytes() < 64
    }

    fn push_table_schemas(&mut self, table_schemas: Vec<JsonColumnSchemaDto>, budget: &ByteBudget) {
        for schema in table_schemas {
            let remaining = self.remaining_bytes();
            if remaining < 64 {
                break;
            }
            let cap = remaining.min(MAX_JSON_SCHEMA_COLUMN_BYTES);
            let Some(bounded) = bound_json_column_schema(schema, cap) else {
                continue;
            };
            let entry_bytes = serde_json::to_vec(&bounded).map_or(usize::MAX, |v| v.len());
            let additional = entry_bytes.saturating_add(usize::from(!self.schemas.is_empty()));
            if self.used_bytes.saturating_add(additional) > self.max_total_bytes {
                continue;
            }
            match budget.try_acquire(entry_bytes.max(1)) {
                Ok(Some(permit)) => {
                    self.permits.push(permit);
                    self.used_bytes = self.used_bytes.saturating_add(additional);
                    self.schemas.push(bounded);
                }
                Ok(None) | Err(_) => break,
            }
        }
    }

    fn into_schemas(self) -> Vec<JsonColumnSchemaDto> {
        drop(self.permits);
        self.schemas
    }
}

async fn sample_and_classify_single_table(
    ctx: &Ctx,
    source: &dyn Source,
    table: &TableMeta,
    classifier: &Arc<Classifier>,
    masker: &SampleMasker,
    max_json_schema_bytes: usize,
) -> Result<(TableDiscoveryOutput, usize)> {
    if ctx.is_cancelled() {
        return Err(WorkerError::Core(unbak_core::Error::Cancelled));
    }

    let (batches, permits) =
        sample_table_batches(ctx, source, table, DEFAULT_DISCOVERY_SAMPLE_ROWS).await?;
    let permit_bytes: usize = permits
        .iter()
        .fold(0usize, |acc, p| acc.saturating_add(p.bytes()));
    let output = classify_and_mask_table_blocking(
        Arc::clone(classifier),
        masker.clone(),
        table.clone(),
        batches,
        permits,
        ByteBudget::clone(ctx.budget()),
        max_json_schema_bytes,
        ctx.cancel().clone(),
    )
    .await?;
    Ok((output, permit_bytes))
}

fn compute_budget_gated_concurrency(
    budget: &ByteBudget,
    observed_table_peak: usize,
    probed_cols: usize,
    remaining_tables: &[TableMeta],
    requested_concurrency: usize,
) -> usize {
    if requested_concurrency <= 1 || remaining_tables.len() <= 1 || observed_table_peak == 0 {
        return 1;
    }

    let max_remaining_cols = remaining_tables
        .iter()
        .map(|t| t.columns.len())
        .max()
        .unwrap_or(1)
        .max(1);
    let base_cols = probed_cols.max(1);
    let estimated_table_peak = if max_remaining_cols > base_cols {
        observed_table_peak
            .saturating_mul(max_remaining_cols)
            .div_ceil(base_cols)
    } else {
        observed_table_peak
    };

    let headroom = budget.capacity().min(budget.available());
    let budget_limit = headroom.checked_div(estimated_table_peak).unwrap_or(1);
    if budget_limit < 2 {
        return 1;
    }

    requested_concurrency
        .min(budget_limit)
        .min(remaining_tables.len())
        .max(1)
}

async fn sample_and_classify_tables(
    ctx: &Ctx,
    source: &dyn Source,
    tables: &[TableMeta],
    classifier: &Arc<Classifier>,
    masker: &SampleMasker,
    requested_concurrency: usize,
) -> Result<(
    Vec<ReportedClassificationSuggestion>,
    Vec<ReportedTableSampleRows>,
    Vec<JsonColumnSchemaDto>,
)> {
    if tables.is_empty() {
        return Ok((Vec::new(), Vec::new(), Vec::new()));
    }

    let mut suggestions = Vec::new();
    let mut table_samples = Vec::new();
    let mut json_schemas_acc = BoundedJsonSchemasAccumulator::new(MAX_DISCOVERY_JSON_SCHEMAS_BYTES);
    let mut next_idx = 0usize;
    let mut run_concurrency = 1usize;

    // When concurrency > 1 is requested across multiple tables, probe tables serially until the
    // first non-empty table establishes a real ByteBudget footprint, then gate concurrent
    // execution on budget headroom so multi-batch tables cannot deadlock on FIFO permits.
    if requested_concurrency > 1 && tables.len() > 1 {
        while next_idx < tables.len() {
            let table = &tables[next_idx];
            let peak_before = ctx.budget().stats().peak_in_use;
            let ((table_suggestions, maybe_rows, table_json_schemas), permit_bytes) =
                sample_and_classify_single_table(
                    ctx,
                    source,
                    table,
                    classifier,
                    masker,
                    json_schemas_acc.remaining_bytes(),
                )
                .await?;
            suggestions.extend(table_suggestions);
            if let Some(rows) = maybe_rows {
                table_samples.push(rows);
            }
            json_schemas_acc.push_table_schemas(table_json_schemas, ctx.budget());
            next_idx += 1;

            let peak_after = ctx.budget().stats().peak_in_use;
            let observed_peak = if peak_before == 0 {
                permit_bytes.max(peak_after)
            } else {
                permit_bytes
            };

            if observed_peak > 0 {
                run_concurrency = compute_budget_gated_concurrency(
                    ctx.budget(),
                    observed_peak,
                    table.columns.len(),
                    &tables[next_idx..],
                    requested_concurrency,
                );
                break;
            }
        }
    }

    if next_idx >= tables.len() {
        let bounded_samples =
            bound_discovery_table_samples(table_samples, MAX_DISCOVERY_TABLE_SAMPLES_BYTES);
        return Ok((
            suggestions,
            bounded_samples,
            json_schemas_acc.into_schemas(),
        ));
    }

    if run_concurrency <= 1 {
        for table in &tables[next_idx..] {
            let ((table_suggestions, maybe_rows, table_json_schemas), _) =
                sample_and_classify_single_table(
                    ctx,
                    source,
                    table,
                    classifier,
                    masker,
                    json_schemas_acc.remaining_bytes(),
                )
                .await?;
            suggestions.extend(table_suggestions);
            if let Some(rows) = maybe_rows {
                table_samples.push(rows);
            }
            json_schemas_acc.push_table_schemas(table_json_schemas, ctx.budget());
        }
        let bounded_samples =
            bound_discovery_table_samples(table_samples, MAX_DISCOVERY_TABLE_SAMPLES_BYTES);
        return Ok((
            suggestions,
            bounded_samples,
            json_schemas_acc.into_schemas(),
        ));
    }

    let remaining = &tables[next_idx..];
    let child_ctx = ctx.child();
    let _cancel_guard = CancelOnDrop(child_ctx.cancel().clone());
    let shared_remaining_json_bytes =
        Arc::new(AtomicUsize::new(json_schemas_acc.remaining_bytes()));

    let mut ordered_results: Vec<Option<TableDiscoveryOutput>> = vec![None; remaining.len()];
    let mut next_flush_idx = 0usize;
    let mut in_flight = FuturesUnordered::new();
    let mut cursor = 0usize;
    let mut first_err: Option<WorkerError> = None;

    loop {
        while first_err.is_none()
            && !child_ctx.is_cancelled()
            && cursor < remaining.len()
            && in_flight.len() < run_concurrency
        {
            let rel_idx = cursor;
            let table = &remaining[rel_idx];
            let task_ctx = &child_ctx;
            let task_json_budget = shared_remaining_json_bytes.load(Ordering::Relaxed);
            cursor += 1;
            in_flight.push(async move {
                let res = sample_and_classify_single_table(
                    task_ctx,
                    source,
                    table,
                    classifier,
                    masker,
                    task_json_budget,
                )
                .await
                .map(|(out, _)| out);
                (rel_idx, res)
            });
        }

        let Some((rel_idx, res)) = in_flight.next().await else {
            break;
        };

        match res {
            Ok(mut table_out) => {
                if first_err.is_none() {
                    if json_schemas_acc.is_full() {
                        table_out.2.clear();
                    }
                    ordered_results[rel_idx] = Some(table_out);
                    // Flush completed tables in deterministic order immediately so cross-table
                    // JSON schema payloads are bounded incrementally rather than buffered across
                    // the entire database.
                    while next_flush_idx < ordered_results.len() {
                        let Some((table_suggestions, maybe_rows, table_json_schemas)) =
                            ordered_results[next_flush_idx].take()
                        else {
                            break;
                        };
                        suggestions.extend(table_suggestions);
                        if let Some(rows) = maybe_rows {
                            table_samples.push(rows);
                        }
                        json_schemas_acc.push_table_schemas(table_json_schemas, ctx.budget());
                        shared_remaining_json_bytes
                            .store(json_schemas_acc.remaining_bytes(), Ordering::Relaxed);
                        next_flush_idx += 1;
                    }
                }
            }
            Err(err) => {
                child_ctx.cancel().cancel();
                match &first_err {
                    None => first_err = Some(err),
                    Some(WorkerError::Core(unbak_core::Error::Cancelled))
                        if !ctx.is_cancelled()
                            && !matches!(err, WorkerError::Core(unbak_core::Error::Cancelled)) =>
                    {
                        first_err = Some(err);
                    }
                    Some(_) => {}
                }
            }
        }
    }

    if let Some(err) = first_err {
        if ctx.is_cancelled() {
            return Err(WorkerError::Core(unbak_core::Error::Cancelled));
        }
        return Err(err);
    }

    if ctx.is_cancelled() {
        return Err(WorkerError::Core(unbak_core::Error::Cancelled));
    }

    for (table_suggestions, maybe_rows, table_json_schemas) in ordered_results.into_iter().flatten()
    {
        suggestions.extend(table_suggestions);
        if let Some(rows) = maybe_rows {
            table_samples.push(rows);
        }
        json_schemas_acc.push_table_schemas(table_json_schemas, ctx.budget());
    }

    let bounded_samples =
        bound_discovery_table_samples(table_samples, MAX_DISCOVERY_TABLE_SAMPLES_BYTES);
    Ok((
        suggestions,
        bounded_samples,
        json_schemas_acc.into_schemas(),
    ))
}

async fn resolve_classifier(custom_rule_packs: &[RulePack]) -> Result<Arc<Classifier>> {
    if custom_rule_packs.is_empty() {
        BUILTIN_CLASSIFIER
            .get_or_try_init(|| async {
                tokio::task::spawn_blocking(|| {
                    let packs = [RulePack::hipaa_18(), RulePack::secrets()];
                    Classifier::new(&packs, ClassifierConfig::default())
                        .map(Arc::new)
                        .map_err(|err| {
                            WorkerError::InvalidConfig(format!(
                                "failed to initialize classification packs: {err}"
                            ))
                        })
                })
                .await
                .map_err(|err| WorkerError::TaskJoin(err.to_string()))?
            })
            .await
            .map(Arc::clone)
    } else {
        let custom = custom_rule_packs.to_vec();
        tokio::task::spawn_blocking(move || {
            let mut packs = Vec::with_capacity(2 + custom.len());
            packs.push(RulePack::hipaa_18());
            packs.push(RulePack::secrets());
            packs.extend(custom);
            Classifier::new(&packs, ClassifierConfig::default())
                .map(Arc::new)
                .map_err(|err| {
                    WorkerError::InvalidConfig(format!(
                        "failed to initialize classification packs: {err}"
                    ))
                })
        })
        .await
        .map_err(|err| WorkerError::TaskJoin(err.to_string()))?
    }
}

#[expect(clippy::too_many_arguments)]
async fn classify_and_mask_table_blocking(
    classifier: Arc<Classifier>,
    masker: SampleMasker,
    table: TableMeta,
    batches: Vec<RecordBatch>,
    permits: Vec<BudgetPermit>,
    budget: ByteBudget,
    max_json_schema_bytes: usize,
    cancel: CancellationToken,
) -> Result<TableDiscoveryOutput> {
    tokio::task::spawn_blocking(move || {
        // Keep ByteBudget permits attached to the blocking task so they cannot be released early
        // if the caller future is dropped before `batches` are freed.
        let _permits = permits;
        classify_and_mask_table(
            &classifier,
            &masker,
            table,
            batches,
            &budget,
            max_json_schema_bytes,
            &cancel,
        )
    })
    .await
    .map_err(|err| WorkerError::TaskJoin(err.to_string()))?
}

fn classify_and_mask_table(
    classifier: &Classifier,
    masker: &SampleMasker,
    table: TableMeta,
    batches: Vec<RecordBatch>,
    budget: &ByteBudget,
    max_json_schema_bytes: usize,
    cancel: &CancellationToken,
) -> Result<TableDiscoveryOutput> {
    if cancel.is_cancelled() {
        drop(batches);
        return Err(WorkerError::Core(unbak_core::Error::Cancelled));
    }

    let table_ref = format!("{}.{}", table.id.schema, table.id.name);
    let col_names: Vec<String> = table.columns.iter().map(|c| c.name.clone()).collect();

    let Some(table_suggestions) =
        classifier.classify_table_cancellable(&table, &batches, || cancel.is_cancelled())
    else {
        drop(batches);
        return Err(WorkerError::Core(unbak_core::Error::Cancelled));
    };

    // Track highest-confidence detected label per column so row-aligned table samples mask
    // sensitive columns before leaving the worker.
    let mut best_label_by_col: BTreeMap<String, (f32, ClassificationLabel)> = BTreeMap::new();
    for suggestion in &table_suggestions {
        let entry = best_label_by_col
            .entry(suggestion.column.clone())
            .or_insert((suggestion.score, suggestion.suggested_label));
        if suggestion.score > entry.0 {
            *entry = (suggestion.score, suggestion.suggested_label);
        }
    }

    let mut reported = Vec::with_capacity(table_suggestions.len());
    for suggestion in table_suggestions {
        if cancel.is_cancelled() {
            drop(batches);
            return Err(WorkerError::Core(unbak_core::Error::Cancelled));
        }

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

        reported.push(ReportedClassificationSuggestion {
            table_ref: suggestion.table,
            column_name: suggestion.column,
            suggested_label: suggestion.suggested_label,
            detector: suggestion.detector,
            score: f64::from(suggestion.score),
            match_rate: Some(f64::from(suggestion.match_rate)),
            masked_samples,
        });
    }

    let table_sample_rows =
        capture_masked_table_rows(&table_ref, &col_names, &batches, &best_label_by_col, masker);
    let json_schemas = crate::json_schema::extract_table_json_schemas(
        &table_ref,
        &table.columns,
        &batches,
        &best_label_by_col,
        masker,
        budget,
        max_json_schema_bytes,
    );

    drop(batches);
    Ok((reported, table_sample_rows, json_schemas))
}

fn capture_masked_table_rows(
    table_ref: &str,
    col_names: &[String],
    batches: &[RecordBatch],
    best_label_by_col: &BTreeMap<String, (f32, ClassificationLabel)>,
    masker: &SampleMasker,
) -> Option<ReportedTableSampleRows> {
    if col_names.is_empty() {
        return None;
    }
    let mut table_bytes = estimated_table_sample_header_json_bytes(table_ref, col_names);
    if table_bytes > MAX_TABLE_SAMPLE_BYTES {
        return None;
    }
    let mut masked_rows: Vec<Vec<Option<String>>> = Vec::new();
    'batches: for batch in batches {
        if masked_rows.len() >= MAX_PREVIEW_ROWS {
            break;
        }
        let schema = batch.schema();
        let col_indices: Vec<Option<usize>> = col_names
            .iter()
            .map(|name| schema.index_of(name).ok())
            .collect();
        let take_rows = batch
            .num_rows()
            .min(MAX_PREVIEW_ROWS.saturating_sub(masked_rows.len()));
        for row_idx in 0..take_rows {
            let mut tuple = Vec::with_capacity(col_names.len());
            for (ci, col_name) in col_names.iter().enumerate() {
                let effective_label = best_label_by_col
                    .get(col_name)
                    .map_or(ClassificationLabel::Confidential, |(_, label)| *label);
                let cell = col_indices[ci]
                    .and_then(|arr_idx| format_batch_cell(batch.column(arr_idx).as_ref(), row_idx))
                    .map(|raw| {
                        let masked =
                            masker.mask_value(&Sensitive::new(raw.as_str()), effective_label);
                        if masked.len() <= MAX_SAMPLE_CELL_BYTES {
                            masked
                        } else {
                            truncate_utf8_bytes(&masked, MAX_SAMPLE_CELL_BYTES).to_owned()
                        }
                    });
                tuple.push(cell);
            }
            let row_bytes = estimated_sample_row_json_bytes(&tuple)
                .saturating_add(usize::from(!masked_rows.is_empty()));
            if table_bytes.saturating_add(row_bytes) > MAX_TABLE_SAMPLE_BYTES {
                break 'batches;
            }
            table_bytes = table_bytes.saturating_add(row_bytes);
            masked_rows.push(tuple);
        }
    }
    if masked_rows.is_empty() {
        None
    } else {
        Some(ReportedTableSampleRows {
            table_ref: table_ref.to_owned(),
            columns: col_names.to_vec(),
            masked_rows,
        })
    }
}

fn format_batch_cell(array: &dyn Array, index: usize) -> Option<String> {
    if index >= array.len() || array.is_null(index) {
        return None;
    }
    match array.data_type() {
        DataType::Utf8 => array
            .as_any()
            .downcast_ref::<StringArray>()
            .map(|a| truncate_utf8_bytes(a.value(index), MAX_SAMPLE_CELL_BYTES).to_owned()),
        DataType::LargeUtf8 => array
            .as_any()
            .downcast_ref::<LargeStringArray>()
            .map(|a| truncate_utf8_bytes(a.value(index), MAX_SAMPLE_CELL_BYTES).to_owned()),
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
            .map(|a| a.value(index).to_string()),
        DataType::Float64 => array
            .as_any()
            .downcast_ref::<Float64Array>()
            .map(|a| a.value(index).to_string()),
        DataType::Date32 => array
            .as_any()
            .downcast_ref::<Date32Array>()
            .map(|a| a.value(index).to_string()),
        DataType::Timestamp(_, _) => array
            .as_any()
            .downcast_ref::<TimestampMicrosecondArray>()
            .map(|a| a.value(index).to_string()),
        _ => None,
    }
}

/// Poll `client` once for a pending discovery job, execute it under `budget`, `cancel`, and
/// `options` with periodic lease heartbeats, and report completion or sanitized failure back to
/// `unbak-server`.
///
/// Returns `Ok(true)` if a discovery job was leased and processed (whether it completed, failed,
/// or was interrupted by graceful cancellation), or `Ok(false)` when no discovery job was
/// available.
///
/// # Errors
/// Returns [`WorkerError`] only if control-plane HTTP communication fails while leasing or
/// reporting completion.
pub async fn poll_discovery_once_with_options<C: DiscoveryLeaseClient>(
    client: &C,
    worker_id: &str,
    lease_ttl_secs: i64,
    budget: Arc<ByteBudget>,
    cancel: CancellationToken,
    options: DiscoveryOptions<'_>,
) -> Result<bool> {
    let allowed_dir = options.allowed_backup_dir.map(Path::to_path_buf);
    let table_concurrency = options.table_concurrency;
    poll_discovery_once_with(
        client,
        worker_id,
        lease_ttl_secs,
        budget,
        cancel,
        move |wid, conn, custom_packs, b, c| async move {
            execute_discovery_job_with_options(
                &wid,
                &conn,
                &custom_packs,
                b,
                c,
                DiscoveryOptions {
                    allowed_backup_dir: allowed_dir.as_deref(),
                    table_concurrency,
                },
            )
            .await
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

/// Execute an already-leased snapshot discovery job with periodic lease heartbeats.
pub(crate) async fn execute_leased_discovery<C: DiscoveryLeaseClient>(
    client: &C,
    worker_id: &str,
    lease_ttl_secs: i64,
    leased: LeasedDiscoveryJob,
    budget: Arc<ByteBudget>,
    cancel: CancellationToken,
    options: DiscoveryOptions<'_>,
) -> Result<()> {
    let allowed_dir = options.allowed_backup_dir.map(Path::to_path_buf);
    let table_concurrency = options.table_concurrency;
    process_leased_discovery(
        client,
        worker_id,
        lease_ttl_secs,
        leased,
        budget,
        cancel,
        move |wid, conn, custom_packs, b, c| async move {
            execute_discovery_job_with_options(
                &wid,
                &conn,
                &custom_packs,
                b,
                c,
                DiscoveryOptions {
                    allowed_backup_dir: allowed_dir.as_deref(),
                    table_concurrency,
                },
            )
            .await
        },
    )
    .await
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

    let mut pending_hb: Option<Pin<Box<dyn Future<Output = Result<DiscoveryJob>> + Send + '_>>> =
        None;

    let outcome = loop {
        tokio::select! {
            biased;
            res = &mut exec_fut => break res,
            hb_res = async {
                match pending_hb.as_mut() {
                    Some(fut) => fut.await,
                    None => std::future::pending().await,
                }
            }, if pending_hb.is_some() => {
                pending_hb = None;
                if let Err(hb_err) = hb_res {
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
            _ = ticker.tick(), if pending_hb.is_none() => {
                pending_hb = Some(Box::pin(client.heartbeat_discovery(
                    job_id,
                    worker_id,
                    lease_ttl_secs,
                )));
            }
        }
    };
    drop(pending_hb);

    match outcome {
        Ok(complete_req) => {
            let resp = match client.complete_discovery(job_id, complete_req).await {
                Ok(resp) => resp,
                Err(err) if rejects_discovery_result(&err) => {
                    // Scanning again would produce the same result, so end the job.
                    let safe_msg = sanitize_discovery_error(&err);
                    tracing::error!(
                        job_id = %job_id,
                        status = err.http_status(),
                        "server rejected the discovery result: {safe_msg}"
                    );
                    client.fail_discovery(job_id, worker_id, &safe_msg).await?;
                    return Ok(());
                }
                Err(err) => return Err(err),
            };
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
                cause = discovery_error_cause(&err).as_deref(),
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

/// Whether the server refused the content of a discovery result, so that retrying cannot help.
fn rejects_discovery_result(err: &WorkerError) -> bool {
    matches!(err, WorkerError::ControlPlaneHttp { .. })
        && matches!(err.http_status(), Some(400 | 413 | 422))
}

/// Decoder detail for the worker's own log when [`sanitize_discovery_error`] hides it.
///
/// Source errors never contain row values. `LocalSourceUnavailable` is left out because it can
/// carry a path, and the API still receives only the uniform message.
fn discovery_error_cause(err: &WorkerError) -> Option<String> {
    match err {
        WorkerError::Core(source) | WorkerError::Stage { source, .. } => Some(
            source
                .to_string()
                .chars()
                .take(MAX_SANITIZED_ERROR_LEN)
                .collect(),
        ),
        _ => None,
    }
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
        WorkerError::ControlPlaneLeaseLost {
            context,
            status,
            detail,
        } => {
            format!("control-plane {context} lease lost (HTTP {status}): {detail}")
        }
        WorkerError::TaskJoin(_) => "discovery worker task failed unexpectedly".to_owned(),
        WorkerError::DeadLetterThresholdExceeded(_) => {
            "dead-letter rejection threshold exceeded".to_owned()
        }
        WorkerError::Core(core_err)
        | WorkerError::Stage {
            source: core_err, ..
        } => match core_err {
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
    let mut stream = tokio::select! {
        biased;
        () = ctx.cancel().cancelled() => {
            return Err(WorkerError::Core(unbak_core::Error::Cancelled));
        }
        res = source.sample(ctx, req) => res?,
    };

    let mut batches = Vec::new();
    let mut permits = Vec::new();
    let mut rows_collected = 0usize;
    loop {
        let next_item = tokio::select! {
            biased;
            () = ctx.cancel().cancelled() => {
                return Err(WorkerError::Core(unbak_core::Error::Cancelled));
            }
            item = stream.next() => item,
        };
        let Some(item) = next_item else {
            break;
        };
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

    #[tokio::test]
    async fn resolve_classifier_caches_builtin_packs_and_compiles_custom_packs_separately() {
        let first = resolve_classifier(&[]).await.expect("builtin classifier");
        let second = resolve_classifier(&[])
            .await
            .expect("cached builtin classifier");
        assert!(
            Arc::ptr_eq(&first, &second),
            "empty custom_rule_packs must reuse the cached built-in Arc<Classifier>"
        );

        let custom_pack = RulePack {
            name: "synthetic-custom-pack".to_owned(),
            version: "1.0.0".to_owned(),
            description: "Synthetic unit test custom pack".to_owned(),
            rules: vec![unbak_classify::ColumnRule {
                id: "custom.unit_chart_id".to_owned(),
                description: "Synthetic unit chart identifier".to_owned(),
                label: unbak_classify::SensitivityLabel::PhiDirect,
                name_pattern: "(?:^|_)unit_chart_id(?:$|_)".to_owned(),
                preferred_types: vec![unbak_classify::ColumnTypeClass::String],
                required_types: Vec::new(),
                base_score: 0.9,
                type_match_bonus: 0.05,
                recommended_preset_id: None,
            }],
        };
        let custom = resolve_classifier(&[custom_pack])
            .await
            .expect("custom classifier");
        assert!(
            !Arc::ptr_eq(&first, &custom),
            "custom rule packs must compile a distinct Classifier instance"
        );
        assert_eq!(custom.rule_packs().len(), first.rule_packs().len() + 1);

        let invalid_pack = RulePack {
            name: "invalid-regex-pack".to_owned(),
            version: "1.0.0".to_owned(),
            description: "Invalid regex".to_owned(),
            rules: vec![unbak_classify::ColumnRule {
                id: "custom.broken".to_owned(),
                description: "Broken regex".to_owned(),
                label: unbak_classify::SensitivityLabel::Pii,
                name_pattern: "[unclosed".to_owned(),
                preferred_types: Vec::new(),
                required_types: Vec::new(),
                base_score: 0.8,
                type_match_bonus: 0.0,
                recommended_preset_id: None,
            }],
        };
        let err = resolve_classifier(&[invalid_pack])
            .await
            .expect_err("invalid custom rule pack must fail");
        assert!(matches!(err, WorkerError::InvalidConfig(_)));
    }

    #[test]
    fn classify_and_mask_table_matches_direct_classifier_and_honors_cancellation() {
        use arrow_array::{Int64Array, StringArray};
        use arrow_schema::{DataType, Field, Schema};
        use unbak_core::{ColumnMeta, TableId};
        use unbak_types::{LogicalType, NativeType};

        let table = TableMeta {
            id: TableId::new("dbo", "synthetic_members"),
            columns: vec![
                ColumnMeta {
                    name: "email".to_owned(),
                    ordinal: 0,
                    native_type: NativeType::new("varchar"),
                    logical_type: LogicalType::Utf8,
                    nullable: true,
                    is_primary_key: false,
                },
                ColumnMeta {
                    name: "member_id".to_owned(),
                    ordinal: 1,
                    native_type: NativeType::new("bigint"),
                    logical_type: LogicalType::Int64,
                    nullable: false,
                    is_primary_key: true,
                },
                ColumnMeta {
                    name: "ssn".to_owned(),
                    ordinal: 2,
                    native_type: NativeType::new("varchar"),
                    logical_type: LogicalType::Utf8,
                    nullable: true,
                    is_primary_key: false,
                },
            ],
            primary_key: vec!["member_id".to_owned()],
            foreign_keys: Vec::new(),
            estimated_rows: Some(2),
            estimated_bytes: Some(128),
        };
        let schema = Arc::new(Schema::new(vec![
            Field::new("email", DataType::Utf8, true),
            Field::new("member_id", DataType::Int64, false),
            Field::new("ssn", DataType::Utf8, true),
        ]));
        let batch = RecordBatch::try_new(
            schema,
            vec![
                Arc::new(StringArray::from(vec![
                    Some("alex.synthetic@example.invalid"),
                    Some("pat.synthetic@example.invalid"),
                ])),
                Arc::new(Int64Array::from(vec![1, 2])),
                Arc::new(StringArray::from(vec![
                    Some("900-12-3456"),
                    Some("900-98-7654"),
                ])),
            ],
        )
        .expect("batch");

        let classifier = Classifier::with_builtin_packs().expect("builtin classifier");
        let masker = SampleMasker::new();

        // Reference output from direct classify_table + mask_column.
        let expected: Vec<ReportedClassificationSuggestion> = classifier
            .classify_table(&table, std::slice::from_ref(&batch))
            .into_iter()
            .map(|suggestion| {
                let masked_samples = masker
                    .mask_column(
                        &batch,
                        &suggestion.column,
                        suggestion.suggested_label,
                        MAX_MASKED_SAMPLES_PER_COLUMN,
                    )
                    .into_iter()
                    .flatten()
                    .collect();
                ReportedClassificationSuggestion {
                    table_ref: suggestion.table,
                    column_name: suggestion.column,
                    suggested_label: suggestion.suggested_label,
                    detector: suggestion.detector,
                    score: f64::from(suggestion.score),
                    match_rate: Some(f64::from(suggestion.match_rate)),
                    masked_samples,
                }
            })
            .collect();

        let test_budget = ByteBudget::new(8 * 1024 * 1024).expect("test budget");
        let (actual, sample_rows, _json_schemas) = classify_and_mask_table(
            &classifier,
            &masker,
            table.clone(),
            vec![batch.clone()],
            &test_budget,
            MAX_DISCOVERY_JSON_SCHEMAS_BYTES,
            &CancellationToken::new(),
        )
        .expect("classify_and_mask_table");

        assert_eq!(actual.len(), expected.len());
        let sample_rows = sample_rows.expect("row-aligned masked table samples captured");
        assert_eq!(
            sample_rows.table_ref,
            format!("{}.{}", table.id.schema, table.id.name)
        );
        assert_eq!(sample_rows.columns.len(), table.columns.len());
        assert_eq!(sample_rows.masked_rows.len(), batch.num_rows());
        for (a, e) in actual.iter().zip(expected.iter()) {
            assert_eq!(a.table_ref, e.table_ref);
            assert_eq!(a.column_name, e.column_name);
            assert_eq!(a.suggested_label, e.suggested_label);
            assert_eq!(a.detector, e.detector);
            assert!((a.score - e.score).abs() < f64::EPSILON);
            assert_eq!(a.match_rate, e.match_rate);
            assert_eq!(a.masked_samples, e.masked_samples);
        }

        // Pre-cancelled token must abort immediately with Error::Cancelled.
        let cancelled = CancellationToken::new();
        cancelled.cancel();
        let err = classify_and_mask_table(
            &classifier,
            &masker,
            table,
            vec![batch],
            &test_budget,
            MAX_DISCOVERY_JSON_SCHEMAS_BYTES,
            &cancelled,
        )
        .expect_err("cancelled token must abort");
        assert!(matches!(
            err,
            WorkerError::Core(unbak_core::Error::Cancelled)
        ));
    }

    #[test]
    fn capture_masked_table_rows_masks_unflagged_and_public_suggested_columns_fail_closed() {
        use arrow_array::{Int64Array, StringArray};
        use arrow_schema::{DataType, Field, Schema};

        let schema = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int64, true),
            Field::new("custom_note", DataType::Utf8, true),
            Field::new("unflagged_note", DataType::Utf8, true),
            Field::new("ssn", DataType::Utf8, true),
        ]));
        let batch = RecordBatch::try_new(
            schema,
            vec![
                Arc::new(Int64Array::from(vec![Some(1001), None])),
                Arc::new(StringArray::from(vec![Some("SYNTH-PHI-001"), None])),
                Arc::new(StringArray::from(vec![
                    Some("SYNTH-UNCLASSIFIED-002"),
                    Some("SYNTH-EXTRA-003"),
                ])),
                Arc::new(StringArray::from(vec![Some("900-12-3456"), None])),
            ],
        )
        .expect("batch");

        let col_names = vec![
            "id".to_owned(),
            "custom_note".to_owned(),
            "unflagged_note".to_owned(),
            "ssn".to_owned(),
        ];
        let mut best_label_by_col = BTreeMap::new();
        best_label_by_col.insert(
            "custom_note".to_owned(),
            (0.95_f32, ClassificationLabel::Public),
        );
        best_label_by_col.insert("ssn".to_owned(), (0.99_f32, ClassificationLabel::PhiDirect));

        let masker = SampleMasker::new();
        let captured = capture_masked_table_rows(
            "dbo.patients",
            &col_names,
            &[batch],
            &best_label_by_col,
            &masker,
        )
        .expect("captured rows");

        assert_eq!(captured.masked_rows.len(), 2);
        let row0 = &captured.masked_rows[0];
        assert_eq!(row0[0].as_deref(), Some("<redacted:4 chars>"));
        assert_eq!(row0[1].as_deref(), Some("<redacted:13 chars>"));
        assert_eq!(row0[2].as_deref(), Some("<redacted:22 chars>"));
        assert_eq!(row0[3].as_deref(), Some("***-**-3456"));

        let row1 = &captured.masked_rows[1];
        assert_eq!(row1[0], None);
        assert_eq!(row1[1], None);
        assert_eq!(row1[2].as_deref(), Some("<redacted:15 chars>"));
        assert_eq!(row1[3], None);
    }

    #[test]
    fn format_batch_cell_bounds_large_and_multibyte_utf8_cells() {
        let huge_ascii = "A".repeat(2 * 1024 * 1024);
        // 4-byte emoji repeated so MAX_SAMPLE_CELL_BYTES + 1 lands mid-codepoint.
        let prefix_plus_emoji = format!("x{}", "🧪".repeat(MAX_SAMPLE_CELL_BYTES));
        // 3-byte CJK characters.
        let cjk = "漢".repeat(MAX_SAMPLE_CELL_BYTES);
        // 2-byte accented characters.
        let accented = "é".repeat(MAX_SAMPLE_CELL_BYTES);

        let utf8_arr = StringArray::from(vec![
            Some(huge_ascii.as_str()),
            Some(prefix_plus_emoji.as_str()),
            Some(cjk.as_str()),
            Some(accented.as_str()),
            None,
        ]);
        for i in 0..4 {
            let cell = format_batch_cell(&utf8_arr, i).expect("non-null cell");
            assert!(
                cell.len() <= MAX_SAMPLE_CELL_BYTES,
                "Utf8 cell {i} exceeded cap: {} > {MAX_SAMPLE_CELL_BYTES}",
                cell.len()
            );
            assert!(
                !cell.is_empty(),
                "Utf8 cell {i} should retain bounded prefix"
            );
        }
        assert!(format_batch_cell(&utf8_arr, 4).is_none());

        // Verify exact char-boundary truncation: `x` (1B) + 63 * 4B emoji = 253B <= 256B.
        let emoji_cell = format_batch_cell(&utf8_arr, 1).expect("emoji cell");
        assert_eq!(emoji_cell.len(), 1 + ((MAX_SAMPLE_CELL_BYTES - 1) / 4) * 4);
        assert!(emoji_cell.starts_with('x'));

        let large_utf8_arr = LargeStringArray::from(vec![
            Some(huge_ascii.as_str()),
            Some(prefix_plus_emoji.as_str()),
        ]);
        for i in 0..2 {
            let cell = format_batch_cell(&large_utf8_arr, i).expect("non-null LargeUtf8 cell");
            assert!(
                cell.len() <= MAX_SAMPLE_CELL_BYTES,
                "LargeUtf8 cell {i} exceeded cap: {} > {MAX_SAMPLE_CELL_BYTES}",
                cell.len()
            );
        }
    }

    #[test]
    fn capture_masked_table_rows_enforces_table_byte_budget_and_masks_after_truncation() {
        use arrow_schema::{Field, Schema};

        let col_count = 160usize;
        let col_names: Vec<String> = (0..col_count).map(|c| format!("col_{c:03}")).collect();
        let fields: Vec<Field> = col_names
            .iter()
            .map(|c| Field::new(c, DataType::LargeUtf8, true))
            .collect();
        let long_public = "p".repeat(64 * 1024);
        let long_secret_phi = format!("SYNTHETIC-PHI-TOKEN-{}", "s".repeat(64 * 1024));
        let arrays: Vec<Arc<dyn Array>> = (0..col_count)
            .map(|c| {
                let val = if c == 0 {
                    long_secret_phi.as_str()
                } else {
                    long_public.as_str()
                };
                Arc::new(LargeStringArray::from(vec![Some(val); MAX_PREVIEW_ROWS]))
                    as Arc<dyn Array>
            })
            .collect();
        let batch = RecordBatch::try_new(Arc::new(Schema::new(fields)), arrays).expect("batch");

        let mut best_label_by_col = BTreeMap::new();
        best_label_by_col.insert("col_000".to_owned(), (0.99, ClassificationLabel::PhiDirect));
        let masker = SampleMasker::new();

        let captured = capture_masked_table_rows(
            "dbo.WideNotes",
            &col_names,
            &[batch],
            &best_label_by_col,
            &masker,
        )
        .expect("bounded rows captured");

        // Must be strictly under per-table byte cap and fewer than 25 rows under fail-closed masking.
        assert!(captured.masked_rows.len() < MAX_PREVIEW_ROWS);
        let serialized_len = serde_json::to_vec(&captured).expect("serialize").len();
        assert!(
            serialized_len <= MAX_TABLE_SAMPLE_BYTES,
            "captured table JSON {serialized_len} exceeded MAX_TABLE_SAMPLE_BYTES ({MAX_TABLE_SAMPLE_BYTES})"
        );
        for row in &captured.masked_rows {
            let masked_phi = row[0].as_deref().expect("masked phi cell");
            assert!(
                !masked_phi.contains("SYNTHETIC-PHI-TOKEN"),
                "raw unmasked PHI must never leave worker: {masked_phi}"
            );
            let masked_unflagged = row[1].as_deref().expect("masked unflagged cell");
            assert!(
                !masked_unflagged.contains("pppp"),
                "unflagged column must remain masked fail-closed: {masked_unflagged}"
            );
            for cell in row.iter().flatten() {
                assert!(cell.len() <= MAX_SAMPLE_CELL_BYTES);
            }
        }
    }

    #[tokio::test]
    async fn sample_and_classify_tables_enforces_total_table_samples_budget() {
        use arrow_schema::{Field, Schema};
        use unbak_core::{ColumnMeta, TableId};

        struct WideLargeUtf8Source {
            catalog: Catalog,
            cell_value: String,
        }

        #[async_trait::async_trait]
        impl Source for WideLargeUtf8Source {
            fn kind(&self) -> &'static str {
                "synthetic-wide-test"
            }

            async fn discover(&self, _ctx: &Ctx) -> unbak_core::Result<Catalog> {
                Ok(self.catalog.clone())
            }

            async fn sample(
                &self,
                _ctx: &Ctx,
                req: SampleRequest,
            ) -> unbak_core::Result<unbak_core::SendableBatchStream> {
                let table = self
                    .catalog
                    .tables
                    .iter()
                    .find(|t| t.id == req.table)
                    .expect("table exists");
                let n_rows = MAX_PREVIEW_ROWS.min(req.max_rows);
                let fields: Vec<Field> = table
                    .columns
                    .iter()
                    .map(|c| Field::new(&c.name, DataType::LargeUtf8, true))
                    .collect();
                let vals = vec![Some(self.cell_value.as_str()); n_rows];
                let arrays: Vec<Arc<dyn Array>> = table
                    .columns
                    .iter()
                    .map(|_| Arc::new(LargeStringArray::from(vals.clone())) as Arc<dyn Array>)
                    .collect();
                let batch = RecordBatch::try_new(Arc::new(Schema::new(fields)), arrays)
                    .expect("record batch");
                Ok(Box::pin(futures::stream::iter(vec![Ok(batch)])))
            }

            async fn plan(
                &self,
                _ctx: &Ctx,
                _sel: &unbak_core::Selection,
            ) -> unbak_core::Result<unbak_core::ReadPlan> {
                unimplemented!()
            }

            async fn read(
                &self,
                _ctx: &Ctx,
                _part: &unbak_core::Partition,
            ) -> unbak_core::Result<unbak_core::SendableBatchStream> {
                Ok(Box::pin(futures::stream::empty()))
            }

            fn capabilities(&self) -> unbak_core::SourceCaps {
                unbak_core::SourceCaps::default()
            }
        }

        let mut tables = Vec::with_capacity(50);
        for t in 0..50 {
            let columns: Vec<ColumnMeta> = (0..20)
                .map(|c| ColumnMeta {
                    name: format!("col_{c:02}"),
                    ordinal: c as u32,
                    logical_type: unbak_types::LogicalType::Utf8,
                    nullable: true,
                    native_type: unbak_types::NativeType::new("nvarchar(max)"),
                    is_primary_key: false,
                })
                .collect();
            tables.push(TableMeta {
                id: TableId {
                    schema: "dbo".to_owned(),
                    name: format!("wide_table_{t:02}"),
                },
                columns,
                primary_key: Vec::new(),
                foreign_keys: Vec::new(),
                estimated_rows: Some(MAX_PREVIEW_ROWS as u64),
                estimated_bytes: None,
            });
        }

        let source = WideLargeUtf8Source {
            catalog: Catalog {
                source_kind: "mssql-bak".to_owned(),
                database_name: Some("wide_test_db".to_owned()),
                tables,
                snapshot_id: Some("00000001:00000001:0001".to_owned()),
            },
            cell_value: "w".repeat(64 * 1024),
        };
        let conn = Connection {
            id: Uuid::new_v4(),
            workspace_id: unbak_server::models::DEFAULT_WORKSPACE_ID,
            name: "wide-test-conn".to_owned(),
            kind: "mssql-bak".to_owned(),
            config: serde_json::json!({"path": "wide.bak"}),
            secret_id: None,
            ssh_tunnel_secret_id: None,
            created_by: Some(Uuid::new_v4()),
            created_at: jiff::Timestamp::now(),
            latest_snapshot_id: None,
            is_sample: false,
            worker_zone: None,
        };
        let ctx = Ctx::new(
            RunId::new("wide-budget-test"),
            Arc::new(ByteBudget::new(512 * 1024 * 1024).expect("budget")),
            CancellationToken::new(),
        );

        let req =
            discover_and_classify_source_with_concurrency(&ctx, "worker-1", &conn, &source, &[], 1)
                .await
                .expect("wide discovery succeeds");

        assert_eq!(req.table_samples.len(), 50);
        let samples_json_len = serde_json::to_vec(&req.table_samples)
            .expect("serialize table_samples")
            .len();
        assert!(
            samples_json_len <= MAX_DISCOVERY_TABLE_SAMPLES_BYTES,
            "table_samples JSON ({samples_json_len}) exceeded MAX_DISCOVERY_TABLE_SAMPLES_BYTES ({MAX_DISCOVERY_TABLE_SAMPLES_BYTES})"
        );
        let total_json_len = serde_json::to_vec(&req).expect("serialize request").len();
        assert!(
            total_json_len < 2 * 1024 * 1024,
            "CompleteDiscoveryJobRequest JSON ({total_json_len}) exceeded 2 MiB default HTTP body limit"
        );
        for table_sample in &req.table_samples {
            assert!(!table_sample.masked_rows.is_empty());
            for row in &table_sample.masked_rows {
                for cell in row.iter().flatten() {
                    assert!(cell.len() <= MAX_SAMPLE_CELL_BYTES);
                }
            }
        }
    }

    struct InFlightGuard {
        in_flight: Arc<std::sync::atomic::AtomicUsize>,
    }

    impl Drop for InFlightGuard {
        fn drop(&mut self) {
            self.in_flight
                .fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
        }
    }

    enum HeartbeatBehavior {
        BlockUntilNotified {
            started: Arc<tokio::sync::Notify>,
            release: Arc<tokio::sync::Notify>,
        },
        Delayed {
            delay: Duration,
            fail_first: bool,
        },
    }

    struct ScriptedDiscoveryClient {
        leased: std::sync::Mutex<Option<LeasedDiscoveryJob>>,
        behavior: HeartbeatBehavior,
        hb_started_count: std::sync::atomic::AtomicUsize,
        hb_completed_count: std::sync::atomic::AtomicUsize,
        in_flight: Arc<std::sync::atomic::AtomicUsize>,
        max_in_flight: std::sync::atomic::AtomicUsize,
        completed: std::sync::Mutex<Option<CompleteDiscoveryJobRequest>>,
        failed: std::sync::Mutex<Option<String>>,
        complete_status: Option<u16>,
    }

    impl ScriptedDiscoveryClient {
        fn new(leased: LeasedDiscoveryJob, behavior: HeartbeatBehavior) -> Self {
            Self {
                leased: std::sync::Mutex::new(Some(leased)),
                behavior,
                hb_started_count: std::sync::atomic::AtomicUsize::new(0),
                hb_completed_count: std::sync::atomic::AtomicUsize::new(0),
                in_flight: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
                max_in_flight: std::sync::atomic::AtomicUsize::new(0),
                completed: std::sync::Mutex::new(None),
                failed: std::sync::Mutex::new(None),
                complete_status: None,
            }
        }
    }

    impl DiscoveryLeaseClient for ScriptedDiscoveryClient {
        async fn lease_next_discovery(
            &self,
            _worker_id: &str,
            _lease_ttl_secs: i64,
        ) -> Result<Option<LeasedDiscoveryJob>> {
            Ok(self.leased.lock().expect("leased lock").take())
        }

        async fn heartbeat_discovery(
            &self,
            job_id: Uuid,
            worker_id: &str,
            _lease_ttl_secs: i64,
        ) -> Result<unbak_server::models::DiscoveryJob> {
            use std::sync::atomic::Ordering;

            let attempt = self.hb_started_count.fetch_add(1, Ordering::SeqCst) + 1;
            let active = self.in_flight.fetch_add(1, Ordering::SeqCst) + 1;
            self.max_in_flight.fetch_max(active, Ordering::SeqCst);
            let _guard = InFlightGuard {
                in_flight: Arc::clone(&self.in_flight),
            };

            match &self.behavior {
                HeartbeatBehavior::BlockUntilNotified { started, release } => {
                    started.notify_one();
                    release.notified().await;
                }
                HeartbeatBehavior::Delayed { delay, fail_first } => {
                    tokio::time::sleep(*delay).await;
                    self.hb_completed_count.fetch_add(1, Ordering::SeqCst);
                    if *fail_first && attempt == 1 {
                        return Err(WorkerError::ControlPlaneHttp {
                            context: "heartbeat_discovery",
                            detail: "simulated transient 503".to_owned(),
                        });
                    }
                }
            }

            let now = jiff::Timestamp::now();
            Ok(unbak_server::models::DiscoveryJob {
                id: job_id,
                connection_id: Uuid::new_v4(),
                status: unbak_server::models::DiscoveryJobStatus::Leased,
                trigger_source: unbak_server::models::DiscoveryJobTrigger::Manual,
                requested_by: None,
                lease_owner: Some(worker_id.to_owned()),
                lease_expires_at: None,
                snapshot_id: None,
                tables_discovered: 0,
                suggestions_registered: 0,
                error_detail: None,
                created_at: now,
                started_at: Some(now),
                finished_at: None,
                worker_zone: None,
            })
        }

        async fn complete_discovery(
            &self,
            job_id: Uuid,
            req: CompleteDiscoveryJobRequest,
        ) -> Result<unbak_server::models::CompleteDiscoveryJobResponse> {
            if let Some(status) = self.complete_status {
                return Err(WorkerError::ControlPlaneHttp {
                    context: "complete_discovery",
                    detail: format!("unexpected HTTP status {status}"),
                });
            }
            let now = jiff::Timestamp::now();
            let snap_id = Uuid::new_v4();
            let conn_id = Uuid::new_v4();
            let snapshot_key = req.snapshot_key.clone();
            let database_name = req.database_name.clone();
            let backup_lsn = req.backup_lsn.clone();
            *self.completed.lock().expect("completed lock") = Some(req);
            Ok(unbak_server::models::CompleteDiscoveryJobResponse {
                job: unbak_server::models::DiscoveryJob {
                    id: job_id,
                    connection_id: conn_id,
                    status: unbak_server::models::DiscoveryJobStatus::Completed,
                    trigger_source: unbak_server::models::DiscoveryJobTrigger::Manual,
                    requested_by: None,
                    lease_owner: Some("worker-hb-test".to_owned()),
                    lease_expires_at: None,
                    snapshot_id: Some(snap_id),
                    tables_discovered: 0,
                    suggestions_registered: 0,
                    error_detail: None,
                    created_at: now,
                    started_at: Some(now),
                    finished_at: Some(now),
                    worker_zone: None,
                },
                snapshot: unbak_server::models::SourceSnapshot {
                    id: snap_id,
                    connection_id: conn_id,
                    snapshot_key,
                    database_name,
                    backup_lsn,
                    content_hash: None,
                    discovered_at: now,
                    is_sample: false,
                },
                schema_changes_detected: 0,
                breaking_changes_detected: 0,
                idempotent_retry: false,
            })
        }

        async fn fail_discovery(
            &self,
            job_id: Uuid,
            worker_id: &str,
            error_detail: &str,
        ) -> Result<unbak_server::models::DiscoveryJob> {
            let now = jiff::Timestamp::now();
            *self.failed.lock().expect("failed lock") = Some(error_detail.to_owned());
            Ok(unbak_server::models::DiscoveryJob {
                id: job_id,
                connection_id: Uuid::new_v4(),
                status: unbak_server::models::DiscoveryJobStatus::Failed,
                trigger_source: unbak_server::models::DiscoveryJobTrigger::Manual,
                requested_by: None,
                lease_owner: Some(worker_id.to_owned()),
                lease_expires_at: None,
                snapshot_id: None,
                tables_discovered: 0,
                suggestions_registered: 0,
                error_detail: Some(error_detail.to_owned()),
                created_at: now,
                started_at: Some(now),
                finished_at: Some(now),
                worker_zone: None,
            })
        }
    }

    fn sample_leased_discovery_job() -> LeasedDiscoveryJob {
        let now = jiff::Timestamp::now();
        let conn_id = Uuid::new_v4();
        LeasedDiscoveryJob {
            job: unbak_server::models::DiscoveryJob {
                id: Uuid::new_v4(),
                connection_id: conn_id,
                status: unbak_server::models::DiscoveryJobStatus::Leased,
                trigger_source: unbak_server::models::DiscoveryJobTrigger::Manual,
                requested_by: None,
                lease_owner: Some("worker-hb-test".to_owned()),
                lease_expires_at: None,
                snapshot_id: None,
                tables_discovered: 0,
                suggestions_registered: 0,
                error_detail: None,
                created_at: now,
                started_at: Some(now),
                finished_at: None,
                worker_zone: None,
            },
            connection: Connection {
                id: conn_id,
                workspace_id: unbak_server::models::DEFAULT_WORKSPACE_ID,
                name: "synthetic-hb-conn".to_owned(),
                kind: "postgres".to_owned(),
                config: json!({ "host": "db.example.invalid" }),
                secret_id: None,
                ssh_tunnel_secret_id: None,
                created_by: None,
                created_at: now,
                latest_snapshot_id: None,
                is_sample: false,
                worker_zone: None,
            },
            custom_rule_packs: Vec::new(),
        }
    }

    fn sample_complete_discovery_request(worker_id: String) -> CompleteDiscoveryJobRequest {
        CompleteDiscoveryJobRequest {
            worker_id,
            snapshot_key: "synthetic-hb-snap".to_owned(),
            database_name: None,
            backup_lsn: None,
            tables: Vec::new(),
            suggestions: Vec::new(),
            table_samples: Vec::new(),
            json_schemas: Vec::new(),
        }
    }

    #[tokio::test]
    async fn rejected_discovery_result_fails_the_job_but_outages_are_retried() {
        for (status, ends_job) in [(413, true), (422, true), (503, false)] {
            let mut client = ScriptedDiscoveryClient::new(
                sample_leased_discovery_job(),
                HeartbeatBehavior::Delayed {
                    delay: Duration::ZERO,
                    fail_first: false,
                },
            );
            client.complete_status = Some(status);
            let result = poll_discovery_once_with(
                &client,
                "worker-hb-test",
                60,
                Arc::new(ByteBudget::new(1024).expect("budget")),
                CancellationToken::new(),
                |wid, _conn, _packs, _budget, _cancel| async move {
                    Ok(sample_complete_discovery_request(wid))
                },
            )
            .await;
            let failed = client.failed.lock().expect("failed lock").clone();
            assert_eq!(result.is_ok(), ends_job, "{status}");
            assert_eq!(
                failed.is_some_and(|msg| msg.contains(&status.to_string())),
                ends_job,
                "{status}"
            );
        }
    }

    #[tokio::test]
    async fn process_leased_discovery_does_not_stall_on_blocked_heartbeat() {
        use std::sync::atomic::Ordering;

        fn assert_send<T: Send>(_: &T) {}

        let hb_started = Arc::new(tokio::sync::Notify::new());
        let hb_release = Arc::new(tokio::sync::Notify::new());
        let client = ScriptedDiscoveryClient::new(
            sample_leased_discovery_job(),
            HeartbeatBehavior::BlockUntilNotified {
                started: Arc::clone(&hb_started),
                release: Arc::clone(&hb_release),
            },
        );
        let budget = Arc::new(ByteBudget::new(1024 * 1024).expect("budget"));
        let cancel = CancellationToken::new();

        let hb_started_exec = Arc::clone(&hb_started);
        let poll_fut = poll_discovery_once_with(
            &client,
            "worker-hb-test",
            2,
            budget,
            cancel,
            move |wid, _conn, _packs, _budget, _cancel| async move {
                // Wait until the first heartbeat is actively in flight, then finish immediately.
                hb_started_exec.notified().await;
                Ok(sample_complete_discovery_request(wid))
            },
        );
        assert_send(&poll_fut);

        let result = tokio::time::timeout(Duration::from_secs(3), poll_fut)
            .await
            .expect("exec_fut must complete promptly without waiting for blocked heartbeat")
            .expect("poll_discovery_once_with should succeed");

        assert!(result, "expected a leased discovery job to be processed");
        assert_eq!(client.hb_started_count.load(Ordering::SeqCst), 1);
        assert_eq!(
            client.in_flight.load(Ordering::SeqCst),
            0,
            "in-flight heartbeat future must be dropped immediately when exec_fut completes"
        );
        assert!(client.completed.lock().expect("completed lock").is_some());
        assert!(client.failed.lock().expect("failed lock").is_none());
    }

    #[tokio::test]
    async fn process_leased_discovery_overlaps_slow_heartbeats_without_stalling_execution() {
        use std::sync::atomic::Ordering;

        let client = ScriptedDiscoveryClient::new(
            sample_leased_discovery_job(),
            HeartbeatBehavior::Delayed {
                delay: Duration::from_secs(2),
                fail_first: false,
            },
        );
        let budget = Arc::new(ByteBudget::new(1024 * 1024).expect("budget"));
        let cancel = CancellationToken::new();

        let started = std::time::Instant::now();
        let processed = poll_discovery_once_with(
            &client,
            "worker-hb-test",
            2,
            budget,
            cancel,
            |wid, _conn, _packs, _budget, _cancel| async move {
                // 5 sequential 500ms steps = 2.5s total work.
                // Inline heartbeat awaits would stall at t=1.0s and t=4.0s (>= 6.5s total).
                for _ in 0..5 {
                    tokio::time::sleep(Duration::from_millis(500)).await;
                }
                Ok(sample_complete_discovery_request(wid))
            },
        )
        .await
        .expect("poll_discovery_once_with should succeed");
        let elapsed = started.elapsed();

        assert!(processed);
        assert!(client.completed.lock().expect("completed lock").is_some());
        assert_eq!(client.max_in_flight.load(Ordering::SeqCst), 1);
        assert_eq!(client.in_flight.load(Ordering::SeqCst), 0);
        assert!(
            elapsed < Duration::from_secs(4),
            "expected concurrent heartbeats to overlap with 2.5s execution, took {elapsed:?}"
        );
    }

    #[tokio::test]
    async fn process_leased_discovery_serializes_slow_heartbeats_and_continues_on_error() {
        use std::sync::atomic::Ordering;

        let client = ScriptedDiscoveryClient::new(
            sample_leased_discovery_job(),
            HeartbeatBehavior::Delayed {
                delay: Duration::from_millis(1200),
                fail_first: true,
            },
        );
        let budget = Arc::new(ByteBudget::new(1024 * 1024).expect("budget"));
        let cancel = CancellationToken::new();

        let processed = poll_discovery_once_with(
            &client,
            "worker-hb-test",
            2,
            budget,
            cancel,
            |wid, _conn, _packs, _budget, _cancel| async move {
                // Run for 2.6s so heartbeat #1 (starts at 1.0s, errors at 2.2s) finishes
                // and heartbeat #2 starts immediately afterwards without overlapping #1.
                for _ in 0..13 {
                    tokio::time::sleep(Duration::from_millis(200)).await;
                }
                Ok(sample_complete_discovery_request(wid))
            },
        )
        .await
        .expect("poll_discovery_once_with should succeed despite heartbeat error");

        assert!(processed);
        assert!(
            client.hb_started_count.load(Ordering::SeqCst) >= 2,
            "expected at least 2 heartbeat attempts, got {}",
            client.hb_started_count.load(Ordering::SeqCst)
        );
        assert!(
            client.hb_completed_count.load(Ordering::SeqCst) >= 1,
            "expected first heartbeat error to resolve before completion"
        );
        assert_eq!(
            client.max_in_flight.load(Ordering::SeqCst),
            1,
            "at most one discovery heartbeat may be in flight at a time"
        );
        assert_eq!(client.in_flight.load(Ordering::SeqCst), 0);
        assert!(client.completed.lock().expect("completed lock").is_some());
        assert!(client.failed.lock().expect("failed lock").is_none());
    }
}
