//! Partition-aware [`unbak_core::Source`] implementation for PostgreSQL (`PostgresSource`),
//! pluggable [`PostgresBackend`] driver hook, and deterministic [`InMemoryPostgresBackend`].
//!
//! # Architecture (Goal G5)
//!
//! `PostgresSource` implements [`unbak_core::Source`] (`kind() == "postgres"`) with zero
//! modifications to `unbak-core` or `unbak-types`. It declares:
//! - `projection_pushdown: true` (mandatory per ADR 0006)
//! - `predicate_pushdown: true`
//! - `partitionable: true` (deterministic key-range partitions via `PartitionSpec::Range`)
//! - `selective_read: true`
//!
//! Live PostgreSQL wire/driver implementations plug in by implementing [`PostgresBackend`] and
//! executing `CopyRequest::query().sql()` over `COPY ... TO STDOUT (FORMAT binary)`.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use arrow_array::builder::BooleanBuilder;
use arrow_array::{Array, BooleanArray, Int16Array, Int32Array, Int64Array, RecordBatch};
use arrow_schema::DataType;
use arrow_select::filter::filter_record_batch;
use async_trait::async_trait;
use futures::stream;
use unbak_core::{
    BudgetPermit, Catalog, Ctx, Error as CoreError, Partition, PartitionSpec, Projection, ReadMode,
    ReadPlan, Result as CoreResult, SampleRequest, Selection, SendableBatchStream, Source,
    SourceCaps, TableId, TableMeta,
};
use unbak_types::LogicalType;

use crate::copy_binary::{
    CopyBinaryConfig, DEFAULT_TARGET_BATCH_BYTES, MAX_FIELD_BYTES, PGCOPY_HEADER_LEN,
    PGCOPY_SIGNATURE, decode_copy_binary, decode_copy_binary_budgeted, encode_copy_binary,
};
use crate::error::{PgResult, PgSourceError};
use crate::query::{CopyQuery, KeyRangeFilter, ParsedPredicate, build_copy_query};

/// Default target number of deterministic key-range partitions per table.
pub const DEFAULT_TARGET_PARTITIONS: usize = 4;

/// Configuration parameters for [`PostgresSource`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PostgresConfig {
    /// Target Arrow `RecordBatch` payload size in bytes before flushing.
    pub target_batch_bytes: usize,
    /// Bomb-protection cap on any single `PGCOPY` field payload in bytes.
    pub max_field_bytes: usize,
    /// Target number of deterministic key-range partitions planned for tables with an integer key.
    pub target_partitions: usize,
    /// Optional override for the integer partition key column name (defaults to single-column
    /// integer primary key when present).
    pub partition_key_override: Option<String>,
}

impl Default for PostgresConfig {
    fn default() -> Self {
        Self {
            target_batch_bytes: DEFAULT_TARGET_BATCH_BYTES,
            max_field_bytes: MAX_FIELD_BYTES,
            target_partitions: DEFAULT_TARGET_PARTITIONS,
            partition_key_override: None,
        }
    }
}

/// Inclusive `[min, max]` integer key bounds discovered from a PostgreSQL table for deterministic
/// key-range partitioning.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct KeyBounds {
    /// Minimum observed key value (inclusive).
    pub min: i64,
    /// Maximum observed key value (inclusive).
    pub max: i64,
}

/// Structured request handed to [`PostgresBackend::copy_to_stdout`].
///
/// Live PostgreSQL driver implementations execute `query.sql()` directly over the Postgres wire
/// protocol (`COPY ... TO STDOUT (FORMAT binary)`). Offline/mock backends may also inspect
/// `projection`, `key_range`, `parsed_predicate`, and `limit`.
#[derive(Debug, Clone)]
pub struct CopyRequest {
    /// Generated injection-safe `COPY (SELECT ...) TO STDOUT (FORMAT binary)` SQL query.
    pub query: CopyQuery,
    /// Target schema-qualified table identifier.
    pub table: TableId,
    /// Mandatory non-empty projection (ADR 0006).
    pub projection: Projection,
    /// Optional half-open key-range partition filter.
    pub key_range: Option<KeyRangeFilter>,
    /// Optional AST-validated row predicate pushed down to SQL.
    pub parsed_predicate: Option<ParsedPredicate>,
    /// Optional row cap (used for [`Source::sample`]).
    pub limit: Option<usize>,
}

/// Pluggable PostgreSQL transport backend for [`PostgresSource`].
///
/// Live driver adapters (for example `tokio-postgres` with `rustls` or a clean-room `PGv3` wire
/// client) implement this trait to serve catalog discovery, integer key bounds (`SELECT MIN(k),
/// MAX(k)`), and raw `COPY (...) TO STDOUT (FORMAT binary)` byte streams.
#[async_trait]
pub trait PostgresBackend: Send + Sync {
    /// Discover schemas, tables, columns, primary keys, foreign keys, and optional size estimates.
    async fn discover(&self, ctx: &Ctx) -> PgResult<Catalog>;

    /// Query inclusive `[min, max]` bounds of integer column `key_column` on `table`.
    ///
    /// Returns `Ok(None)` when the table has zero rows (or all key values are `NULL`).
    async fn key_bounds(
        &self,
        ctx: &Ctx,
        table: &TableId,
        key_column: &str,
    ) -> PgResult<Option<KeyBounds>>;

    /// Execute `request.query.sql()` (`COPY (SELECT ...) TO STDOUT (FORMAT binary)`) and return
    /// the raw `PGCOPY` binary stream bytes.
    async fn copy_to_stdout(&self, ctx: &Ctx, request: CopyRequest) -> PgResult<Vec<u8>>;
}

/// PostgreSQL connector implementing [`unbak_core::Source`] (`kind() == "postgres"`).
pub struct PostgresSource {
    backend: Arc<dyn PostgresBackend>,
    config: PostgresConfig,
}

impl std::fmt::Debug for PostgresSource {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PostgresSource")
            .field("config", &self.config)
            .finish_non_exhaustive()
    }
}

impl PostgresSource {
    /// Construct a new [`PostgresSource`] backed by `backend` with default [`PostgresConfig`].
    #[must_use]
    pub fn new(backend: Arc<dyn PostgresBackend>) -> Self {
        Self {
            backend,
            config: PostgresConfig::default(),
        }
    }

    /// Override configuration parameters on this source.
    #[must_use]
    pub fn with_config(mut self, config: PostgresConfig) -> Self {
        self.config = config;
        self
    }

    /// Borrow the active [`PostgresConfig`].
    #[must_use]
    pub fn config(&self) -> &PostgresConfig {
        &self.config
    }

    fn resolve_partition_key<'a>(&self, table: &'a TableMeta) -> PgResult<Option<&'a str>> {
        if let Some(ref key_override) = self.config.partition_key_override {
            let col = table
                .columns
                .iter()
                .find(|c| c.name == *key_override)
                .ok_or_else(|| {
                    PgSourceError::Core(CoreError::UnknownColumn {
                        table: table.id.to_string(),
                        column: key_override.clone(),
                    })
                })?;
            if !is_integer_partition_key(&col.logical_type) {
                return Err(PgSourceError::InvalidPartition {
                    reason: format!(
                        "configured partition key `{}` must be Int16, Int32, or Int64",
                        col.name
                    ),
                });
            }
            return Ok(Some(col.name.as_str()));
        }

        if table.primary_key.len() == 1 {
            let pk_name = &table.primary_key[0];
            if let Some(col) = table.columns.iter().find(|c| c.name == *pk_name)
                && is_integer_partition_key(&col.logical_type)
            {
                return Ok(Some(col.name.as_str()));
            }
        }

        Ok(None)
    }

    async fn execute_copy(
        &self,
        ctx: &Ctx,
        selection: &Selection,
        spec: Option<&PartitionSpec>,
        limit: Option<usize>,
    ) -> CoreResult<(Vec<RecordBatch>, BudgetPermit)> {
        if ctx.is_cancelled() {
            return Err(CoreError::Cancelled);
        }

        let catalog = self.backend.discover(ctx).await.map_err(CoreError::from)?;
        let table_meta = catalog.table(&selection.table).ok_or_else(|| {
            CoreError::from(PgSourceError::UnknownTable {
                table: selection.table.to_string(),
            })
        })?;

        let resolved_projection = selection.projection.resolve(table_meta)?;
        let resolved_selection = Selection {
            table: selection.table.clone(),
            projection: resolved_projection.clone(),
            row_predicate: selection.row_predicate.clone(),
        };
        let projected_schema = table_meta.projected_arrow_schema(&resolved_projection)?;

        let partition_key = self
            .resolve_partition_key(table_meta)
            .map_err(CoreError::from)?;

        let key_range = resolve_key_range(spec, partition_key).map_err(CoreError::from)?;
        let order_by = partition_key.or_else(|| table_meta.primary_key.first().map(String::as_str));

        let (query, parsed_predicate) = build_copy_query(
            table_meta,
            &resolved_selection,
            key_range.as_ref(),
            order_by,
            limit,
        )
        .map_err(CoreError::from)?;

        let copy_req = CopyRequest {
            query,
            table: table_meta.id.clone(),
            projection: resolved_projection,
            key_range,
            parsed_predicate,
            limit,
        };

        let wire_bytes = self
            .backend
            .copy_to_stdout(ctx, copy_req)
            .await
            .map_err(CoreError::from)?;

        let cfg = CopyBinaryConfig {
            target_batch_bytes: self.config.target_batch_bytes,
            max_field_bytes: self.config.max_field_bytes,
            max_rows: limit,
            max_decoded_bytes: Some(ctx.budget().capacity()),
        };
        let (batches, out_permit) = decode_copy_binary_budgeted(
            Arc::from(wire_bytes),
            projected_schema,
            cfg,
            ctx.budget(),
            ctx.cancel(),
        )
        .await
        .map_err(CoreError::from)?;

        let total_rows: usize = batches.iter().map(RecordBatch::num_rows).sum();
        tracing::debug!(
            table = %table_meta.id,
            projected_columns = selection.projection.len(),
            rows = total_rows,
            batches = batches.len(),
            "decoded PostgreSQL COPY binary partition"
        );

        Ok((batches, out_permit))
    }
}

#[async_trait]
impl Source for PostgresSource {
    fn kind(&self) -> &'static str {
        "postgres"
    }

    fn capabilities(&self) -> SourceCaps {
        SourceCaps {
            projection_pushdown: true,
            predicate_pushdown: true,
            partitionable: true,
            selective_read: true,
            columnstore: false,
            incremental: false,
        }
    }

    async fn discover(&self, ctx: &Ctx) -> CoreResult<Catalog> {
        if ctx.is_cancelled() {
            return Err(CoreError::Cancelled);
        }
        let catalog = self.backend.discover(ctx).await.map_err(CoreError::from)?;
        tracing::debug!(
            database = catalog.database_name.as_deref().unwrap_or("<unknown>"),
            tables = catalog.tables.len(),
            "discovered PostgreSQL catalog"
        );
        Ok(catalog)
    }

    async fn sample(&self, ctx: &Ctx, req: SampleRequest) -> CoreResult<SendableBatchStream> {
        let sel = Selection::new(req.table, req.projection);
        let (batches, permit) = self
            .execute_copy(ctx, &sel, None, Some(req.max_rows))
            .await?;
        Ok(budgeted_batch_stream(batches, permit))
    }

    async fn plan(&self, ctx: &Ctx, sel: &Selection) -> CoreResult<ReadPlan> {
        if ctx.is_cancelled() {
            return Err(CoreError::Cancelled);
        }

        let catalog = self.backend.discover(ctx).await.map_err(CoreError::from)?;
        let table_meta = catalog.table(&sel.table).ok_or_else(|| {
            CoreError::from(PgSourceError::UnknownTable {
                table: sel.table.to_string(),
            })
        })?;

        // Enforce deny-by-default projection validation at plan time (ADR 0006).
        let resolved_projection = sel.projection.resolve(table_meta)?;
        let resolved_sel = Selection {
            table: sel.table.clone(),
            projection: resolved_projection,
            row_predicate: sel.row_predicate.clone(),
        };

        // Validate row_predicate AST and referenced columns eagerly at plan time.
        if let Some(ref pred) = resolved_sel.row_predicate {
            let _ = ParsedPredicate::parse(pred, table_meta).map_err(CoreError::from)?;
        }

        let partition_key = self
            .resolve_partition_key(table_meta)
            .map_err(CoreError::from)?;
        let target_parts = self.config.target_partitions.max(1);
        let mut warnings = Vec::new();

        if let Some(key_col) = partition_key {
            let bounds = self
                .backend
                .key_bounds(ctx, &sel.table, key_col)
                .await
                .map_err(CoreError::from)?;

            if let Some(KeyBounds { min, max }) = bounds {
                if min >= 0 && max >= min && max < i64::MAX {
                    let partitions = plan_key_range_partitions(
                        self.kind(),
                        &resolved_sel,
                        min,
                        max,
                        target_parts,
                        table_meta.estimated_bytes,
                    )
                    .map_err(CoreError::from)?;
                    return Ok(ReadPlan {
                        mode: ReadMode::Selective,
                        partitions,
                        estimated_bytes: table_meta.estimated_bytes,
                        estimated_rows: table_meta.estimated_rows,
                        warnings,
                    });
                }
                warnings.push(
                    "partition key contains negative or boundary i64 values; falling back to single streaming partition"
                        .to_owned(),
                );
            }
        } else if target_parts > 1 {
            warnings.push(
                "table has no single-column integer primary key; falling back to single streaming partition"
                    .to_owned(),
            );
        }

        let spec = PartitionSpec::Streaming {
            stripe: 0,
            start_block: 0,
            end_block: 1,
        };
        let part = Partition::new(self.kind(), resolved_sel, spec, table_meta.estimated_bytes);
        Ok(ReadPlan {
            mode: ReadMode::Streaming,
            partitions: vec![part],
            estimated_bytes: table_meta.estimated_bytes,
            estimated_rows: table_meta.estimated_rows,
            warnings,
        })
    }

    async fn read(&self, ctx: &Ctx, part: &Partition) -> CoreResult<SendableBatchStream> {
        let (batches, permit) = self
            .execute_copy(ctx, &part.selection, Some(&part.spec), None)
            .await?;
        Ok(budgeted_batch_stream(batches, permit))
    }
}

fn is_integer_partition_key(logical: &LogicalType) -> bool {
    matches!(
        logical,
        LogicalType::Int16 | LogicalType::Int32 | LogicalType::Int64
    )
}

fn plan_key_range_partitions(
    source_kind: &str,
    selection: &Selection,
    min_inclusive: i64,
    max_inclusive: i64,
    target_partitions: usize,
    total_estimated_bytes: Option<u64>,
) -> PgResult<Vec<Partition>> {
    let min_u64 = u64::try_from(min_inclusive).map_err(|_| PgSourceError::InvalidPartition {
        reason: "negative min key bound cannot map to PartitionSpec::Range".to_owned(),
    })?;
    let end_exclusive_i64 =
        max_inclusive
            .checked_add(1)
            .ok_or_else(|| PgSourceError::InvalidPartition {
                reason: "max key bound overflowed exclusive upper bound".to_owned(),
            })?;
    let end_u64 =
        u64::try_from(end_exclusive_i64).map_err(|_| PgSourceError::InvalidPartition {
            reason: "max key bound conversion to u64 failed".to_owned(),
        })?;
    let span = end_u64
        .checked_sub(min_u64)
        .filter(|&s| s > 0)
        .ok_or_else(|| PgSourceError::InvalidPartition {
            reason: "inverted key bounds (max < min)".to_owned(),
        })?;

    let target_u64 = u64::try_from(target_partitions.max(1)).unwrap_or(u64::MAX);
    let num_parts = target_u64.min(span);
    let base_width = span / num_parts;
    let remainder = span % num_parts;

    let per_part_est = total_estimated_bytes.map(|b| b / num_parts);
    let num_parts_usize =
        usize::try_from(num_parts).map_err(|_| PgSourceError::InvalidPartition {
            reason: "partition count exceeds usize".to_owned(),
        })?;

    let mut partitions = Vec::with_capacity(num_parts_usize);
    let mut cursor = min_u64;

    for ordinal in 0..num_parts {
        let width = base_width + u64::from(ordinal < remainder);
        let next = cursor
            .checked_add(width)
            .ok_or_else(|| PgSourceError::InvalidPartition {
                reason: "partition boundary overflowed u64".to_owned(),
            })?;
        let spec = PartitionSpec::Range {
            ordinal,
            start_offset: cursor,
            end_offset: next,
        };
        partitions.push(Partition::new(
            source_kind,
            selection.clone(),
            spec,
            per_part_est,
        ));
        cursor = next;
    }

    Ok(partitions)
}

fn resolve_key_range(
    spec: Option<&PartitionSpec>,
    partition_key: Option<&str>,
) -> PgResult<Option<KeyRangeFilter>> {
    let Some(spec) = spec else {
        return Ok(None);
    };

    match *spec {
        PartitionSpec::Range {
            start_offset,
            end_offset,
            ..
        } => {
            let key_col = partition_key.ok_or_else(|| PgSourceError::InvalidPartition {
                reason: "PartitionSpec::Range requires an integer partition key column".to_owned(),
            })?;
            let start_i64 =
                i64::try_from(start_offset).map_err(|_| PgSourceError::InvalidPartition {
                    reason: "PartitionSpec::Range start_offset exceeds i64::MAX".to_owned(),
                })?;
            let end_i64 =
                i64::try_from(end_offset).map_err(|_| PgSourceError::InvalidPartition {
                    reason: "PartitionSpec::Range end_offset exceeds i64::MAX".to_owned(),
                })?;
            Ok(Some(KeyRangeFilter::new(
                key_col,
                start_i64,
                Some(end_i64),
            )?))
        }
        PartitionSpec::Streaming {
            stripe: 0,
            start_block: 0,
            end_block: 1,
        } => Ok(None),
        _ => Err(PgSourceError::InvalidPartition {
            reason: "source-postgres supports only PartitionSpec::Range or single-block Streaming"
                .to_owned(),
        }),
    }
}

fn budgeted_batch_stream(batches: Vec<RecordBatch>, permit: BudgetPermit) -> SendableBatchStream {
    let s = stream::unfold(
        (batches.into_iter(), Some(permit)),
        |(mut iter, mut held_permit)| async move {
            if let Some(batch) = iter.next() {
                Some((Ok(batch), (iter, held_permit)))
            } else {
                drop(held_permit.take());
                None
            }
        },
    );
    Box::pin(s)
}

#[derive(Debug, Clone)]
struct InMemoryPgTable {
    meta: TableMeta,
    pgcopy_bytes: Arc<[u8]>,
}

/// Deterministic offline [`PostgresBackend`] storing each table as genuine PostgreSQL `PGCOPY`
/// binary bytes.
///
/// Simulates a live PostgreSQL server's `COPY (SELECT <projected> FROM <table> WHERE <range> AND
/// <predicate>) TO STDOUT (FORMAT binary)` execution: on every [`PostgresBackend::copy_to_stdout`]
/// call, it filters and projects strictly according to the request and returns genuine `PGCOPY`
/// binary wire bytes containing only the projected columns and matching rows.
#[derive(Debug, Default)]
pub struct InMemoryPostgresBackend {
    database_name: Option<String>,
    snapshot_id: Option<String>,
    tables: BTreeMap<TableId, InMemoryPgTable>,
    executed_queries: Mutex<Vec<String>>,
}

impl InMemoryPostgresBackend {
    /// Construct an empty in-memory PostgreSQL backend.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Set the reported database name in discovered [`Catalog`] metadata.
    #[must_use]
    pub fn with_database_name(mut self, name: impl Into<String>) -> Self {
        self.database_name = Some(name.into());
        self
    }

    /// Set the reported snapshot identifier (for example an LSN or transaction snapshot id).
    #[must_use]
    pub fn with_snapshot_id(mut self, snapshot_id: impl Into<String>) -> Self {
        self.snapshot_id = Some(snapshot_id.into());
        self
    }

    /// Register a table backed directly by genuine PostgreSQL `PGCOPY` binary bytes.
    ///
    /// # Errors
    /// Returns [`PgSourceError::InvalidCopyHeader`] if `pgcopy_bytes` does not start with the
    /// official `PGCOPY\n\xff\r\n\0` signature.
    pub fn add_table_pgcopy(
        &mut self,
        meta: TableMeta,
        pgcopy_bytes: impl Into<Arc<[u8]>>,
    ) -> PgResult<()> {
        let bytes: Arc<[u8]> = pgcopy_bytes.into();
        if bytes.len() < PGCOPY_HEADER_LEN || &bytes[..PGCOPY_SIGNATURE.len()] != PGCOPY_SIGNATURE {
            return Err(PgSourceError::InvalidCopyHeader {
                offset: 0,
                reason: "table bytes do not start with PGCOPY binary signature",
            });
        }
        self.tables.insert(
            meta.id.clone(),
            InMemoryPgTable {
                meta,
                pgcopy_bytes: bytes,
            },
        );
        Ok(())
    }

    /// Encode Arrow [`RecordBatch`]es into genuine PostgreSQL `PGCOPY` binary bytes and register
    /// the resulting table.
    ///
    /// # Errors
    /// Returns [`PgSourceError`] if encoding fails.
    pub fn add_table_batches(&mut self, meta: TableMeta, batches: &[RecordBatch]) -> PgResult<()> {
        let encoded = encode_copy_binary(batches)?;
        self.add_table_pgcopy(meta, encoded)
    }

    /// Return a snapshot of every `COPY (SELECT ...) TO STDOUT (FORMAT binary)` SQL query executed
    /// against this backend (useful for asserting SQL projection and predicate pushdown in tests).
    #[must_use]
    pub fn executed_queries(&self) -> Vec<String> {
        self.executed_queries
            .lock()
            .map_or_default(|guard| guard.clone())
    }
}

#[async_trait]
impl PostgresBackend for InMemoryPostgresBackend {
    async fn discover(&self, ctx: &Ctx) -> PgResult<Catalog> {
        if ctx.is_cancelled() {
            return Err(PgSourceError::Core(CoreError::Cancelled));
        }
        Ok(Catalog {
            source_kind: "postgres".to_owned(),
            database_name: self.database_name.clone(),
            snapshot_id: self.snapshot_id.clone(),
            tables: self.tables.values().map(|t| t.meta.clone()).collect(),
        })
    }

    async fn key_bounds(
        &self,
        ctx: &Ctx,
        table: &TableId,
        key_column: &str,
    ) -> PgResult<Option<KeyBounds>> {
        if ctx.is_cancelled() {
            return Err(PgSourceError::Core(CoreError::Cancelled));
        }
        let entry = self
            .tables
            .get(table)
            .ok_or_else(|| PgSourceError::UnknownTable {
                table: table.to_string(),
            })?;
        let full_schema = entry.meta.to_arrow_schema()?;
        let batches = decode_copy_binary(
            &entry.pgcopy_bytes,
            &full_schema,
            CopyBinaryConfig::default(),
            ctx.cancel(),
        )?;

        let mut min_val: Option<i64> = None;
        let mut max_val: Option<i64> = None;

        for batch in &batches {
            let col_idx = batch.schema().index_of(key_column).map_err(|_| {
                PgSourceError::Core(CoreError::UnknownColumn {
                    table: table.to_string(),
                    column: key_column.to_owned(),
                })
            })?;
            let arr = batch.column(col_idx);
            update_integer_bounds(arr.as_ref(), &mut min_val, &mut max_val, key_column)?;
        }

        Ok(match (min_val, max_val) {
            (Some(min), Some(max)) => Some(KeyBounds { min, max }),
            _ => None,
        })
    }

    async fn copy_to_stdout(&self, ctx: &Ctx, request: CopyRequest) -> PgResult<Vec<u8>> {
        if ctx.is_cancelled() {
            return Err(PgSourceError::Core(CoreError::Cancelled));
        }

        // Record executed SQL without holding the lock across any `.await`.
        if let Ok(mut log) = self.executed_queries.lock() {
            log.push(request.query.sql().to_owned());
        }

        let entry = self
            .tables
            .get(&request.table)
            .ok_or_else(|| PgSourceError::UnknownTable {
                table: request.table.to_string(),
            })?;

        let full_schema = entry.meta.to_arrow_schema()?;
        let raw_batches = decode_copy_binary(
            &entry.pgcopy_bytes,
            &full_schema,
            CopyBinaryConfig::default(),
            ctx.cancel(),
        )?;

        let projected_schema = entry.meta.projected_arrow_schema(&request.projection)?;
        let proj_indices: Vec<usize> = request
            .projection
            .columns()
            .iter()
            .map(|col_name| {
                full_schema.index_of(col_name).map_err(|_| {
                    PgSourceError::Core(CoreError::UnknownColumn {
                        table: request.table.to_string(),
                        column: col_name.clone(),
                    })
                })
            })
            .collect::<PgResult<Vec<_>>>()?;

        let mut out_batches = Vec::new();
        let mut remaining = request.limit;

        for batch in raw_batches {
            if ctx.is_cancelled() {
                return Err(PgSourceError::Core(CoreError::Cancelled));
            }
            if remaining == Some(0) {
                break;
            }

            let filtered = apply_filters(
                &batch,
                request.key_range.as_ref(),
                request.parsed_predicate.as_ref(),
                &request.table,
            )?;
            if filtered.num_rows() == 0 {
                continue;
            }

            let limited = match remaining {
                Some(rem) if filtered.num_rows() > rem => {
                    remaining = Some(0);
                    filtered.slice(0, rem)
                }
                Some(rem) => {
                    remaining = Some(rem - filtered.num_rows());
                    filtered
                }
                None => filtered,
            };

            let projected_cols = proj_indices
                .iter()
                .map(|&idx| Arc::clone(limited.column(idx)))
                .collect::<Vec<_>>();
            let projected_batch =
                RecordBatch::try_new(Arc::clone(&projected_schema), projected_cols)
                    .map_err(|e| PgSourceError::Core(CoreError::arrow("project_batch", &e)))?;
            out_batches.push(projected_batch);
        }

        encode_copy_binary(&out_batches)
    }
}

fn update_integer_bounds(
    arr: &dyn Array,
    min_val: &mut Option<i64>,
    max_val: &mut Option<i64>,
    key_column: &str,
) -> PgResult<()> {
    let mut record = |v: i64| {
        *min_val = Some(min_val.map_or(v, |cur| cur.min(v)));
        *max_val = Some(max_val.map_or(v, |cur| cur.max(v)));
    };

    match arr.data_type() {
        DataType::Int16 => {
            let typed = arr.as_any().downcast_ref::<Int16Array>().ok_or_else(|| {
                PgSourceError::InvalidPartition {
                    reason: format!("failed to downcast Int16 key column `{key_column}`"),
                }
            })?;
            for i in 0..typed.len() {
                if !typed.is_null(i) {
                    record(i64::from(typed.value(i)));
                }
            }
        }
        DataType::Int32 => {
            let typed = arr.as_any().downcast_ref::<Int32Array>().ok_or_else(|| {
                PgSourceError::InvalidPartition {
                    reason: format!("failed to downcast Int32 key column `{key_column}`"),
                }
            })?;
            for i in 0..typed.len() {
                if !typed.is_null(i) {
                    record(i64::from(typed.value(i)));
                }
            }
        }
        DataType::Int64 => {
            let typed = arr.as_any().downcast_ref::<Int64Array>().ok_or_else(|| {
                PgSourceError::InvalidPartition {
                    reason: format!("failed to downcast Int64 key column `{key_column}`"),
                }
            })?;
            for i in 0..typed.len() {
                if !typed.is_null(i) {
                    record(typed.value(i));
                }
            }
        }
        other => {
            return Err(PgSourceError::InvalidPartition {
                reason: format!("key column `{key_column}` has non-integer Arrow type `{other:?}`"),
            });
        }
    }

    Ok(())
}

fn apply_filters(
    batch: &RecordBatch,
    key_range: Option<&KeyRangeFilter>,
    predicate: Option<&ParsedPredicate>,
    table: &TableId,
) -> PgResult<RecordBatch> {
    let mask = match (key_range, predicate) {
        (None, None) => return Ok(batch.clone()),
        (Some(kr), None) => kr.evaluate_mask(batch)?,
        (None, Some(pred)) => pred.evaluate_mask(batch, table)?,
        (Some(kr), Some(pred)) => {
            let a = kr.evaluate_mask(batch)?;
            let b = pred.evaluate_mask(batch, table)?;
            and_masks(&a, &b)
        }
    };

    filter_record_batch(batch, &mask)
        .map_err(|e| PgSourceError::Core(CoreError::arrow("filter_record_batch", &e)))
}

fn and_masks(a: &BooleanArray, b: &BooleanArray) -> BooleanArray {
    let n = a.len().min(b.len());
    let mut builder = BooleanBuilder::with_capacity(n);
    for i in 0..n {
        let av = !a.is_null(i) && a.value(i);
        let bv = !b.is_null(i) && b.value(i);
        builder.append_value(av && bv);
    }
    builder.finish()
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use arrow_array::StringArray;
    use futures::TryStreamExt;
    use tokio_util::sync::CancellationToken;
    use unbak_core::{ByteBudget, ColumnMeta, ConnectorRegistry, RunId};
    use unbak_types::NativeType;

    use super::*;

    fn test_ctx() -> Ctx {
        Ctx::new(
            RunId::new("test-pg-run"),
            Arc::new(ByteBudget::new(16 * 1024 * 1024).expect("budget")),
            CancellationToken::new(),
        )
    }

    fn sample_table_and_batch() -> (TableMeta, RecordBatch) {
        let meta = TableMeta {
            id: TableId::new("public", "items"),
            columns: vec![
                ColumnMeta {
                    name: "id".to_owned(),
                    ordinal: 0,
                    native_type: NativeType::new("int4"),
                    logical_type: LogicalType::Int32,
                    nullable: false,
                    is_primary_key: true,
                },
                ColumnMeta {
                    name: "label".to_owned(),
                    ordinal: 1,
                    native_type: NativeType::new("text"),
                    logical_type: LogicalType::Utf8,
                    nullable: false,
                    is_primary_key: false,
                },
            ],
            primary_key: vec!["id".to_owned()],
            foreign_keys: vec![],
            estimated_rows: Some(10),
            estimated_bytes: Some(512),
        };
        let schema = meta.to_arrow_schema().expect("schema");
        let ids: Vec<i32> = (1..=10).collect();
        let labels: Vec<String> = ids.iter().map(|i| format!("item-{i}")).collect();
        let batch = RecordBatch::try_new(
            schema,
            vec![
                Arc::new(Int32Array::from(ids)),
                Arc::new(StringArray::from(labels)),
            ],
        )
        .expect("batch");
        (meta, batch)
    }

    #[tokio::test]
    async fn registers_into_connector_registry_and_plans_deterministically() {
        let (meta, batch) = sample_table_and_batch();
        let mut backend = InMemoryPostgresBackend::new().with_database_name("clinical_test");
        backend
            .add_table_batches(meta.clone(), &[batch])
            .expect("add table");
        let source = Arc::new(
            PostgresSource::new(Arc::new(backend)).with_config(PostgresConfig {
                target_partitions: 3,
                ..PostgresConfig::default()
            }),
        );

        let mut registry = ConnectorRegistry::new();
        assert!(registry.register_source(source).is_ok());

        let looked_up = registry.source("postgres").expect("registered postgres");
        let caps = looked_up.capabilities();
        assert!(caps.projection_pushdown);
        assert!(caps.predicate_pushdown);
        assert!(caps.partitionable);
        assert!(caps.selective_read);

        let ctx = test_ctx();
        let sel = Selection::new(
            meta.id.clone(),
            Projection::new(vec!["label".to_owned(), "id".to_owned()]).expect("proj"),
        );

        let plan1 = looked_up.plan(&ctx, &sel).await.expect("plan1");
        let plan2 = looked_up.plan(&ctx, &sel).await.expect("plan2");
        assert_eq!(plan1, plan2);
        assert_eq!(plan1.mode, ReadMode::Selective);
        assert_eq!(plan1.partitions.len(), 3);

        let mut total_rows = 0usize;
        for part in &plan1.partitions {
            let stream = looked_up.read(&ctx, part).await.expect("read");
            let batches: Vec<RecordBatch> = stream.try_collect().await.expect("collect");
            for b in batches {
                assert_eq!(b.schema().field(0).name(), "label");
                assert_eq!(b.schema().field(1).name(), "id");
                total_rows += b.num_rows();
            }
        }
        assert_eq!(total_rows, 10);
        assert_eq!(ctx.budget().stats().in_use, 0);
    }

    #[tokio::test]
    async fn sample_enforces_max_rows_and_projection() {
        let (meta, batch) = sample_table_and_batch();
        let mut backend = InMemoryPostgresBackend::new();
        backend
            .add_table_batches(meta.clone(), &[batch])
            .expect("add");
        let backend = Arc::new(backend);
        let source = PostgresSource::new(Arc::clone(&backend) as Arc<dyn PostgresBackend>);

        let ctx = test_ctx();
        let req = SampleRequest::new(
            meta.id.clone(),
            Projection::new(vec!["label".to_owned()]).expect("proj"),
            4,
        )
        .expect("sample req");

        let stream = source.sample(&ctx, req).await.expect("sample");
        let batches: Vec<RecordBatch> = stream.try_collect().await.expect("collect");
        let rows: usize = batches.iter().map(RecordBatch::num_rows).sum();
        assert_eq!(rows, 4);
        assert_eq!(batches[0].num_columns(), 1);
        assert_eq!(batches[0].schema().field(0).name(), "label");

        let queries = backend.executed_queries();
        assert_eq!(queries.len(), 1);
        assert!(queries[0].contains("LIMIT 4"));
        assert!(queries[0].contains("SELECT \"label\" FROM \"public\".\"items\""));
    }

    #[tokio::test]
    async fn tight_byte_budget_completes_without_deadlock_and_rejects_oversized_reads() {
        use std::time::Duration;

        let (meta, batch) = sample_table_and_batch();
        let wire_bytes = encode_copy_binary(std::slice::from_ref(&batch)).expect("encode");
        let wire_len = wire_bytes.len();
        let decoded_mem = batch.get_array_memory_size();

        let mut backend = InMemoryPostgresBackend::new();
        backend
            .add_table_pgcopy(meta.clone(), wire_bytes)
            .expect("add pgcopy");
        let source = PostgresSource::new(Arc::new(backend)).with_config(PostgresConfig {
            target_partitions: 1,
            // Default 4 MiB target_batch_bytes is FAR larger than our tight budget below!
            ..PostgresConfig::default()
        });

        let sel = Selection::new(
            meta.id.clone(),
            Projection::new(vec!["id".to_owned(), "label".to_owned()]).expect("proj"),
        );

        // 1. Tight budget (`max(wire_len, decoded_mem) + 1024`, orders of magnitude below 4 MiB):
        //    must complete promptly without self-deadlocking and release all permits.
        let tight_cap = wire_len.max(decoded_mem) + 1024;
        assert!(tight_cap < DEFAULT_TARGET_BATCH_BYTES);
        let tight_ctx = Ctx::new(
            RunId::new("tight-budget-ok"),
            Arc::new(ByteBudget::new(tight_cap).expect("tight budget")),
            CancellationToken::new(),
        );
        let plan = source.plan(&tight_ctx, &sel).await.expect("plan");
        assert_eq!(plan.partitions.len(), 1);

        let rows = tokio::time::timeout(Duration::from_secs(5), async {
            let stream = source.read(&tight_ctx, &plan.partitions[0]).await?;
            let batches: Vec<RecordBatch> = stream.try_collect().await?;
            Ok::<usize, CoreError>(batches.iter().map(RecordBatch::num_rows).sum())
        })
        .await
        .expect("read must not deadlock under tight ByteBudget")
        .expect("read must succeed under tight ByteBudget");
        assert_eq!(rows, 10);
        assert_eq!(tight_ctx.budget().stats().in_use, 0);

        // 2. Budget strictly smaller than `wire_len`: must fail fast with BudgetExceeded, not hang.
        let too_small_wire_ctx = Ctx::new(
            RunId::new("too-small-wire"),
            Arc::new(ByteBudget::new(wire_len.saturating_sub(1).max(1)).expect("tiny budget")),
            CancellationToken::new(),
        );
        let err = tokio::time::timeout(
            Duration::from_secs(5),
            source.read(&too_small_wire_ctx, &plan.partitions[0]),
        )
        .await
        .expect("oversized wire must not deadlock")
        .err()
        .expect("oversized wire must fail");
        assert!(
            matches!(err, CoreError::BudgetExceeded { .. }),
            "expected BudgetExceeded for wire > capacity, got {err:?}"
        );
        assert_eq!(too_small_wire_ctx.budget().stats().in_use, 0);

        // 3. Budget >= wire_len but smaller than decoded Arrow memory: must fail fast with
        //    BudgetExceeded inside decode_copy_binary, not hang.
        if decoded_mem > wire_len {
            let too_small_out_ctx = Ctx::new(
                RunId::new("too-small-out"),
                Arc::new(ByteBudget::new(wire_len).expect("wire-only budget")),
                CancellationToken::new(),
            );
            let err = tokio::time::timeout(
                Duration::from_secs(5),
                source.read(&too_small_out_ctx, &plan.partitions[0]),
            )
            .await
            .expect("oversized decoded output must not deadlock")
            .err()
            .expect("oversized decoded output must fail");
            assert!(
                matches!(err, CoreError::BudgetExceeded { .. }),
                "expected BudgetExceeded for decoded > capacity, got {err:?}"
            );
            assert_eq!(too_small_out_ctx.budget().stats().in_use, 0);
        }
    }

    #[tokio::test]
    async fn source_handles_debug_config_overrides_streaming_fallback_cancellation_and_errors() {
        let (meta, batch) = sample_table_and_batch();
        let mut backend = InMemoryPostgresBackend::new()
            .with_database_name("pg_edges")
            .with_snapshot_id("0/FF");

        // add_table_pgcopy rejects non-PGCOPY bytes.
        assert!(matches!(
            backend.add_table_pgcopy(meta.clone(), vec![1, 2, 3]),
            Err(PgSourceError::InvalidCopyHeader { .. })
        ));

        backend
            .add_table_batches(meta.clone(), &[batch])
            .expect("add items");

        let mk_col = |ordinal, name: &str, pg: &str, lt, nullable, pk| ColumnMeta {
            name: name.to_owned(),
            ordinal,
            native_type: NativeType::new(pg),
            logical_type: lt,
            nullable,
            is_primary_key: pk,
        };
        let multi_meta = TableMeta {
            id: TableId::new("public", "multi_keys"),
            columns: vec![
                mk_col(0, "k16", "int2", LogicalType::Int16, true, false),
                mk_col(1, "k64", "int8", LogicalType::Int64, true, false),
                mk_col(2, "tag", "text", LogicalType::Utf8, false, true),
            ],
            primary_key: vec!["tag".to_owned()],
            foreign_keys: vec![],
            estimated_rows: Some(3),
            estimated_bytes: Some(128),
        };
        let multi_batch = RecordBatch::try_new(
            multi_meta.to_arrow_schema().expect("schema"),
            vec![
                Arc::new(Int16Array::from(vec![Some(-2), None, Some(5)])),
                Arc::new(Int64Array::from(vec![Some(10), None, Some(30)])),
                Arc::new(StringArray::from(vec!["a", "b", "c"])),
            ],
        )
        .expect("multi batch");
        backend
            .add_table_batches(multi_meta.clone(), &[multi_batch])
            .expect("add multi");

        let backend = Arc::new(backend);
        let ctx = test_ctx();

        // 1. Debug & config accessor.
        let source = PostgresSource::new(Arc::clone(&backend) as Arc<dyn PostgresBackend>);
        assert_eq!(source.config().target_partitions, DEFAULT_TARGET_PARTITIONS);
        let dbg = format!("{source:?}");
        assert!(dbg.contains("PostgresSource"));

        // 2. Non-integer PK table falls back to ReadMode::Streaming with warning and reads with
        //    predicate pushdown (exercises `(None, Some(pred))` in apply_filters + Streaming spec).
        let sel_multi = Selection::new(
            multi_meta.id.clone(),
            Projection::new(vec!["tag".to_owned(), "k64".to_owned()]).expect("proj"),
        )
        .with_row_predicate("tag = 'b'");
        let plan_multi = source.plan(&ctx, &sel_multi).await.expect("plan multi");
        assert_eq!(plan_multi.mode, ReadMode::Streaming);
        assert_eq!(plan_multi.partitions.len(), 1);
        assert_eq!(plan_multi.warnings.len(), 1);
        let rows: Vec<RecordBatch> = source
            .read(&ctx, &plan_multi.partitions[0])
            .await
            .expect("read streaming")
            .try_collect()
            .await
            .expect("collect");
        assert_eq!(rows.iter().map(RecordBatch::num_rows).sum::<usize>(), 1);

        // 3. partition_key_override: valid Int64 column plans Selective; Int16 with negative min
        //    warns and falls back to Streaming; non-integer or unknown column fails cleanly.
        let source_k64 = PostgresSource::new(Arc::clone(&backend) as Arc<dyn PostgresBackend>)
            .with_config(PostgresConfig {
                partition_key_override: Some("k64".to_owned()),
                target_partitions: 2,
                ..PostgresConfig::default()
            });
        let plan_k64 = source_k64.plan(&ctx, &sel_multi).await.expect("plan k64");
        assert_eq!(plan_k64.mode, ReadMode::Selective);
        assert_eq!(plan_k64.partitions.len(), 2);

        let source_k16 = PostgresSource::new(Arc::clone(&backend) as Arc<dyn PostgresBackend>)
            .with_config(PostgresConfig {
                partition_key_override: Some("k16".to_owned()),
                target_partitions: 2,
                ..PostgresConfig::default()
            });
        let plan_k16 = source_k16.plan(&ctx, &sel_multi).await.expect("plan k16");
        assert_eq!(plan_k16.mode, ReadMode::Streaming);
        assert_eq!(plan_k16.warnings.len(), 1);

        let source_bad_col = PostgresSource::new(Arc::clone(&backend) as Arc<dyn PostgresBackend>)
            .with_config(PostgresConfig {
                partition_key_override: Some("tag".to_owned()),
                ..PostgresConfig::default()
            });
        assert!(source_bad_col.plan(&ctx, &sel_multi).await.is_err());

        let source_unknown_col = PostgresSource::new(
            Arc::clone(&backend) as Arc<dyn PostgresBackend>
        )
        .with_config(PostgresConfig {
            partition_key_override: Some("no_such_col".to_owned()),
            ..PostgresConfig::default()
        });
        assert!(source_unknown_col.plan(&ctx, &sel_multi).await.is_err());
    }

    #[tokio::test]
    async fn source_and_backend_handle_unknown_tables_columns_and_cancellation() {
        let (meta, batch) = sample_table_and_batch();
        let mut backend = InMemoryPostgresBackend::new();
        backend
            .add_table_batches(meta.clone(), &[batch])
            .expect("add items");
        let backend = Arc::new(backend);
        let source = PostgresSource::new(Arc::clone(&backend) as Arc<dyn PostgresBackend>);
        let ctx = test_ctx();
        let sel_items = Selection::new(
            meta.id.clone(),
            Projection::new(vec!["id".to_owned()]).expect("proj"),
        );

        let missing_sel = Selection::new(
            TableId::new("public", "missing"),
            Projection::new(vec!["id".to_owned()]).expect("proj"),
        );
        assert!(source.plan(&ctx, &missing_sel).await.is_err());
        let missing_part = Partition::new(
            "postgres",
            missing_sel.clone(),
            PartitionSpec::Streaming {
                stripe: 0,
                start_block: 0,
                end_block: 1,
            },
            None,
        );
        assert!(source.read(&ctx, &missing_part).await.is_err());

        let cancel = CancellationToken::new();
        cancel.cancel();
        let cancel_ctx = Ctx::new(
            RunId::new("cancelled"),
            Arc::new(ByteBudget::new(1024 * 1024).expect("budget")),
            cancel,
        );
        assert!(matches!(
            source.discover(&cancel_ctx).await,
            Err(CoreError::Cancelled)
        ));
        assert!(matches!(
            source.plan(&cancel_ctx, &sel_items).await,
            Err(CoreError::Cancelled)
        ));
        assert!(matches!(
            source.read(&cancel_ctx, &missing_part).await,
            Err(CoreError::Cancelled)
        ));
        assert!(matches!(
            backend.discover(&cancel_ctx).await,
            Err(PgSourceError::Core(CoreError::Cancelled))
        ));
        assert!(matches!(
            backend.key_bounds(&cancel_ctx, &meta.id, "id").await,
            Err(PgSourceError::Core(CoreError::Cancelled))
        ));
    }

    #[tokio::test]
    async fn backend_key_bounds_and_copy_to_stdout_validate_tables_columns_and_cancel() {
        let (meta, batch) = sample_table_and_batch();
        let mut backend = InMemoryPostgresBackend::new();
        backend
            .add_table_batches(meta.clone(), &[batch])
            .expect("add items");
        let ctx = test_ctx();
        let cancel = CancellationToken::new();
        cancel.cancel();
        let cancel_ctx = Ctx::new(
            RunId::new("cancelled"),
            Arc::new(ByteBudget::new(1024 * 1024).expect("budget")),
            cancel,
        );

        // Backend key_bounds & copy_to_stdout error branches directly.
        assert!(matches!(
            backend
                .key_bounds(&ctx, &TableId::new("public", "nope"), "id")
                .await,
            Err(PgSourceError::UnknownTable { .. })
        ));
        assert!(matches!(
            backend.key_bounds(&ctx, &meta.id, "missing_col").await,
            Err(PgSourceError::Core(CoreError::UnknownColumn { .. }))
        ));
        assert!(matches!(
            backend.key_bounds(&ctx, &meta.id, "label").await,
            Err(PgSourceError::InvalidPartition { .. })
        ));
        let (dummy_query, _) = build_copy_query(
            &meta,
            &Selection::new(
                meta.id.clone(),
                Projection::new(vec!["id".to_owned()]).expect("proj"),
            ),
            None,
            None,
            None,
        )
        .expect("query");
        let mk_req = |table: TableId, col: &str| CopyRequest {
            query: dummy_query.clone(),
            table,
            projection: Projection::new(vec![col.to_owned()]).expect("p"),
            key_range: None,
            parsed_predicate: None,
            limit: None,
        };
        assert!(matches!(
            backend
                .copy_to_stdout(&cancel_ctx, mk_req(meta.id.clone(), "id"))
                .await,
            Err(PgSourceError::Core(CoreError::Cancelled))
        ));
        assert!(matches!(
            backend
                .copy_to_stdout(&ctx, mk_req(TableId::new("public", "nope"), "id"))
                .await,
            Err(PgSourceError::UnknownTable { .. })
        ));
        assert!(matches!(
            backend
                .copy_to_stdout(&ctx, mk_req(meta.id.clone(), "missing"))
                .await,
            Err(PgSourceError::Core(CoreError::UnknownColumn { .. }))
        ));
    }

    #[test]
    fn partition_planning_and_resolve_key_range_reject_invalid_specs() {
        let sel = Selection::new(
            TableId::new("public", "t"),
            Projection::new(vec!["id".to_owned()]).expect("proj"),
        );

        assert!(plan_key_range_partitions("postgres", &sel, -1, 10, 2, None).is_err());
        assert!(plan_key_range_partitions("postgres", &sel, 0, i64::MAX, 2, None).is_err());
        assert!(plan_key_range_partitions("postgres", &sel, 10, 5, 2, None).is_err());

        // Range without partition key column.
        let range = PartitionSpec::Range {
            ordinal: 0,
            start_offset: 0,
            end_offset: 10,
        };
        assert!(resolve_key_range(Some(&range), None).is_err());

        // Range start/end exceeding i64::MAX.
        let bad_start = PartitionSpec::Range {
            ordinal: 0,
            start_offset: u64::MAX,
            end_offset: u64::MAX,
        };
        assert!(resolve_key_range(Some(&bad_start), Some("id")).is_err());
        let bad_end = PartitionSpec::Range {
            ordinal: 0,
            start_offset: 0,
            end_offset: u64::MAX,
        };
        assert!(resolve_key_range(Some(&bad_end), Some("id")).is_err());

        // Valid single-block streaming spec vs unsupported multi-block streaming spec.
        let ok_stream = PartitionSpec::Streaming {
            stripe: 0,
            start_block: 0,
            end_block: 1,
        };
        assert!(
            resolve_key_range(Some(&ok_stream), None)
                .expect("ok")
                .is_none()
        );
        let bad_stream = PartitionSpec::Streaming {
            stripe: 1,
            start_block: 0,
            end_block: 2,
        };
        assert!(resolve_key_range(Some(&bad_stream), None).is_err());
    }
}
