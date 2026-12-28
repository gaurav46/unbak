//! Partition-aware [`unbak_core::Source`] implementation for PostgreSQL (`PostgresSource`),
//! pluggable [`PostgresBackend`] driver hook, and deterministic `InMemoryPostgresBackend` (under
//! the `test-support` feature).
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
#[cfg(any(test, feature = "test-support"))]
use std::collections::BTreeSet;
use std::pin::Pin;
use std::sync::Arc;
#[cfg(any(test, feature = "test-support"))]
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

#[cfg(any(test, feature = "test-support"))]
use arrow_array::BooleanArray;
use arrow_array::RecordBatch;
#[cfg(any(test, feature = "test-support"))]
use arrow_array::builder::{BooleanBuilder, FixedSizeBinaryBuilder};
use arrow_array::{Array, FixedSizeBinaryArray, Int16Array, Int32Array, Int64Array};
use arrow_schema::{DataType, Field, Schema};
#[cfg(any(test, feature = "test-support"))]
use arrow_select::filter::filter_record_batch;
use async_trait::async_trait;
use futures::{FutureExt, Stream, StreamExt, stream};
use tokio::sync::{Mutex as AsyncMutex, RwLock as AsyncRwLock, mpsc};
use tokio_util::sync::CancellationToken;
use unbak_core::channel::{
    RecvOutcome, ReserveOutcome, SendOutcome, recv_cancellable, reserve_cancellable,
    send_cancellable,
};
use unbak_core::{
    BudgetPermit, ByteBudget, Catalog, CheckpointCursor, CheckpointTracker, Ctx,
    Error as CoreError, Partition, PartitionCheckpoint, PartitionSpec, Projection, ReadMode,
    ReadPlan, Result as CoreResult, SampleRequest, Selection, SendableBatchStream, Source,
    SourceCaps, TableId, TableMeta,
};
use unbak_types::LogicalType;

use crate::copy_binary::{
    CopyBinaryConfig, DEFAULT_TARGET_BATCH_BYTES, MAX_FIELD_BYTES, PgCopyStreamDecoder,
};
#[cfg(any(test, feature = "test-support"))]
use crate::copy_binary::{
    PGCOPY_HEADER_LEN, PGCOPY_SIGNATURE, decode_copy_binary, encode_copy_binary,
    encode_copy_binary_header, encode_copy_binary_trailer, encode_copy_binary_tuples,
};
use crate::error::{PgResult, PgSourceError};
#[cfg(any(test, feature = "test-support"))]
use crate::query::BoundParsedPredicate;
use crate::query::{
    CopyQuery, CtidFilter, KeyRangeFilter, ParsedPredicate, build_copy_query_with_ctid,
};
use crate::wal_cdc::{
    InitialSnapshotMode, PgWalByteStream, PgWalMessage, WalCdcBatchDecoder, WalCdcConfig,
    WalPreflightReport, WalRunSummary, WalSlotInfo, WalStreamRequest, attach_cdc_metadata_columns,
    build_wal_cdc_arrow_schema, validate_pg_snapshot_name,
};

/// Default target number of deterministic key-range partitions per table.
pub const DEFAULT_TARGET_PARTITIONS: usize = 4;

/// Default wire chunk size (`64 KiB`) emitted by chunked `PGCOPY` backend streams.
pub const DEFAULT_COPY_CHUNK_BYTES: usize = 64 * 1024;

/// Default bounded channel capacity between the incremental `PGCOPY` decoder task and the
/// consumer `SendableBatchStream`.
pub const DEFAULT_STREAM_CHANNEL_CAPACITY: usize = 2;

/// Default time-to-live (`300` seconds) for the in-memory PostgreSQL [`Catalog`] cache held by
/// [`PostgresSource`].
pub const DEFAULT_CATALOG_CACHE_TTL: Duration = Duration::from_secs(300);

/// Boxed, `Send` stream of raw `PGCOPY` binary wire chunks returned by
/// [`PostgresBackend::copy_to_stdout_stream`].
pub type PgCopyByteStream = Pin<Box<dyn Stream<Item = PgResult<Vec<u8>>> + Send>>;

/// Configuration parameters for [`PostgresSource`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PostgresConfig {
    /// Target Arrow `RecordBatch` payload size in bytes before flushing.
    pub target_batch_bytes: usize,
    /// Bomb-protection cap on any single `PGCOPY` field payload in bytes.
    pub max_field_bytes: usize,
    /// Target number of deterministic key-range partitions planned for tables with an integer key.
    pub target_partitions: usize,
    /// Bounded in-flight Arrow `RecordBatch` channel depth between the incremental decoder task
    /// and the consumer stream.
    pub channel_capacity: usize,
    /// Optional override for the integer partition key column name (defaults to single-column
    /// integer primary key when present).
    pub partition_key_override: Option<String>,
    /// Optional time-to-live for cached PostgreSQL [`Catalog`] metadata (defaults to
    /// `Some(DEFAULT_CATALOG_CACHE_TTL)` = 300 s).
    ///
    /// - `Some(ttl)` with `ttl > Duration::ZERO` reuses cached metadata until `ttl` elapses.
    /// - `None` disables TTL expiry (the cache remains valid until an explicit [`Source::discover`]
    ///   or [`PostgresSource::invalidate_catalog_cache`] call).
    /// - `Some(Duration::ZERO)` disables cache reuse so every `sample`, `plan`, and `read` queries
    ///   the backend directly.
    pub catalog_cache_ttl: Option<Duration>,
}

impl Default for PostgresConfig {
    fn default() -> Self {
        Self {
            target_batch_bytes: DEFAULT_TARGET_BATCH_BYTES,
            max_field_bytes: MAX_FIELD_BYTES,
            target_partitions: DEFAULT_TARGET_PARTITIONS,
            channel_capacity: DEFAULT_STREAM_CHANNEL_CAPACITY,
            partition_key_override: None,
            catalog_cache_ttl: Some(DEFAULT_CATALOG_CACHE_TTL),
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

/// Structured request handed to [`PostgresBackend::copy_to_stdout_stream`].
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
    /// Optional PostgreSQL `ctid` lower-bound filter used when resuming streaming partitions.
    pub ctid_after: Option<CtidFilter>,
    /// When `true`, the query selects the PostgreSQL `ctid` system column as a trailing 6-byte
    /// binary `tid` field so [`PostgresSource`] can track real physical tuple coordinates and
    /// strip the internal column before emitting Arrow batches.
    pub include_ctid: bool,
    /// Optional AST-validated row predicate pushed down to SQL.
    pub parsed_predicate: Option<ParsedPredicate>,
    /// Optional row cap (used for [`Source::sample`]).
    pub limit: Option<usize>,
    /// Optional exported PostgreSQL transaction snapshot identifier (`SET TRANSACTION SNAPSHOT`)
    /// binding initial WAL CDC `COPY` snapshots to the exact replication slot creation point.
    pub snapshot_name: Option<String>,
}

impl CopyRequest {
    /// Return the validated `SET TRANSACTION SNAPSHOT '<snapshot_name>'` SQL statement when this
    /// request is bound to an exported PostgreSQL replication slot snapshot.
    ///
    /// Live [`PostgresBackend`] drivers MUST execute this inside a `BEGIN TRANSACTION ISOLATION
    /// LEVEL REPEATABLE READ READ ONLY` transaction before running [`CopyQuery::sql`] so the
    /// initial snapshot is strictly consistent with the slot's `consistent_point_lsn`.
    ///
    /// # Errors
    /// Returns [`PgSourceError::InvalidIdentifier`] if `snapshot_name` fails strict validation.
    pub fn set_transaction_snapshot_sql(&self) -> PgResult<Option<String>> {
        let Some(ref name) = self.snapshot_name else {
            return Ok(None);
        };
        validate_pg_snapshot_name(name)?;
        Ok(Some(format!("SET TRANSACTION SNAPSHOT '{name}'")))
    }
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
    /// a bounded chunk stream of raw `PGCOPY` binary wire bytes.
    ///
    /// Live driver implementations yield wire chunks directly as they arrive from PostgreSQL
    /// without buffering the full partition.
    async fn copy_to_stdout_stream(
        &self,
        ctx: &Ctx,
        request: CopyRequest,
    ) -> PgResult<PgCopyByteStream>;

    /// Verify PostgreSQL logical replication prerequisites (`wal_level = logical`, `REPLICATION`
    /// role privilege, and publication existence).
    async fn wal_preflight(
        &self,
        _ctx: &Ctx,
        _slot: &str,
        _publication: &str,
    ) -> PgResult<WalPreflightReport> {
        Err(PgSourceError::WalNotSupported {
            operation: "wal_preflight",
        })
    }

    /// Ensure the logical replication slot exists (creating it if needed) and return its
    /// consistent snapshot LSN, confirmed flush LSN, and current WAL head LSN.
    async fn ensure_replication_slot(
        &self,
        _ctx: &Ctx,
        _slot: &str,
        _publication: &str,
    ) -> PgResult<WalSlotInfo> {
        Err(PgSourceError::WalNotSupported {
            operation: "ensure_replication_slot",
        })
    }

    /// Stream bounded `pgoutput` logical replication messages in `(start_lsn, target_lsn]`.
    async fn stream_wal_changes(
        &self,
        _ctx: &Ctx,
        _request: WalStreamRequest,
    ) -> PgResult<PgWalByteStream> {
        Err(PgSourceError::WalNotSupported {
            operation: "stream_wal_changes",
        })
    }

    /// Advance the PostgreSQL replication slot's confirmed flush LSN after durable sink commit.
    async fn advance_replication_slot(
        &self,
        _ctx: &Ctx,
        _slot: &str,
        _confirmed_lsn: u64,
    ) -> PgResult<()> {
        Err(PgSourceError::WalNotSupported {
            operation: "advance_replication_slot",
        })
    }
}

/// Immutable cached [`Catalog`] snapshot paired with an `O(log T)` [`TableId`] lookup index,
/// the ticket of the fetch that produced it, and the monotonic time that fetch began.
#[derive(Debug)]
struct CachedCatalog {
    catalog: Catalog,
    table_index: BTreeMap<TableId, usize>,
    /// Ticket taken before the backend query; higher tickets began later.
    ticket: u64,
    /// When the backend query began, so TTL never outlives what the query could have seen.
    fetched_at: Instant,
}

impl CachedCatalog {
    fn new(catalog: Catalog, ticket: u64, fetched_at: Instant) -> Self {
        let mut table_index = BTreeMap::new();
        for (idx, table) in catalog.tables.iter().enumerate() {
            // Preserve first-match semantics identical to `Catalog::table`.
            table_index.entry(table.id.clone()).or_insert(idx);
        }
        Self {
            catalog,
            table_index,
            ticket,
            fetched_at,
        }
    }

    fn is_fresh(&self, ttl: Option<Duration>, now: Instant) -> bool {
        ttl.is_none_or(|ttl| now.saturating_duration_since(self.fetched_at) < ttl)
    }

    fn table(&self, id: &TableId) -> Option<&TableMeta> {
        self.table_index
            .get(id)
            .and_then(|&idx| self.catalog.tables.get(idx))
    }
}

/// Cached catalog slot plus the oldest fetch ticket it may still accept.
#[derive(Debug, Default)]
struct CatalogCacheState {
    entry: Option<Arc<CachedCatalog>>,
    /// Fetches with a lower ticket began before the last invalidation and are never cached.
    min_ticket: u64,
}

/// PostgreSQL connector implementing [`unbak_core::Source`] (`kind() == "postgres"`).
pub struct PostgresSource {
    backend: Arc<dyn PostgresBackend>,
    config: PostgresConfig,
    catalog_cache: AsyncRwLock<CatalogCacheState>,
    next_fetch_ticket: AtomicU64,
    refresh_lock: AsyncMutex<()>,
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
            catalog_cache: AsyncRwLock::new(CatalogCacheState::default()),
            next_fetch_ticket: AtomicU64::new(0),
            refresh_lock: AsyncMutex::new(()),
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

    /// Clear any cached PostgreSQL [`Catalog`] snapshot so the next operation fetches fresh
    /// metadata from [`PostgresBackend::discover`].
    ///
    /// Catalog fetches already in flight when this is called still return their result to
    /// their caller, but are never cached.
    pub async fn invalidate_catalog_cache(&self) {
        let mut guard = self.catalog_cache.write().await;
        guard.entry = None;
        guard.min_ticket = self.next_fetch_ticket.load(Ordering::SeqCst);
    }

    async fn read_fresh_cached_catalog(&self) -> Option<Arc<CachedCatalog>> {
        let guard = self.catalog_cache.read().await;
        guard
            .entry
            .as_ref()
            .filter(|entry| entry.is_fresh(self.config.catalog_cache_ttl, Instant::now()))
            .map(Arc::clone)
    }

    /// Query the backend and offer the result to the cache.
    ///
    /// The ticket and start time are taken before the query, so a slow fetch that began before a
    /// newer fetch (or before an invalidation) can never replace the newer cached catalog.
    /// Returns the fetched catalog and the newest catalog known after the offer.
    async fn fetch_catalog(
        &self,
        ctx: &Ctx,
    ) -> CoreResult<(Arc<CachedCatalog>, Arc<CachedCatalog>)> {
        let ticket = self.next_fetch_ticket.fetch_add(1, Ordering::SeqCst);
        let started_at = Instant::now();
        let catalog = self.backend.discover(ctx).await.map_err(CoreError::from)?;
        let fetched = Arc::new(CachedCatalog::new(catalog, ticket, started_at));

        let mut guard = self.catalog_cache.write().await;
        let newer_cached = guard
            .entry
            .as_ref()
            .filter(|current| current.ticket > ticket)
            .map(Arc::clone);
        if let Some(newer) = newer_cached {
            return Ok((fetched, newer));
        }
        if ticket >= guard.min_ticket {
            guard.entry = Some(Arc::clone(&fetched));
        }
        Ok((Arc::clone(&fetched), fetched))
    }

    async fn cached_catalog(&self, ctx: &Ctx) -> CoreResult<Arc<CachedCatalog>> {
        if ctx.is_cancelled() {
            return Err(CoreError::Cancelled);
        }

        // Fast path: read lock only, released before any I/O.
        if let Some(cached) = self.read_fresh_cached_catalog().await {
            return Ok(cached);
        }

        // Slow path: single-flight refresh with cancellable wait on `refresh_lock`.
        let _refresh_guard = tokio::select! {
            biased;
            () = ctx.cancel().cancelled() => return Err(CoreError::Cancelled),
            guard = self.refresh_lock.lock() => guard,
        };

        if ctx.is_cancelled() {
            return Err(CoreError::Cancelled);
        }

        // Double-checked locking: another task may have populated the cache while we waited.
        if let Some(cached) = self.read_fresh_cached_catalog().await {
            return Ok(cached);
        }

        // Never hold `catalog_cache` read/write locks across backend I/O; never cache errors.
        let (_fetched, newest) = self.fetch_catalog(ctx).await?;
        Ok(newest)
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

    async fn stream_copy(
        &self,
        ctx: &Ctx,
        selection: &Selection,
        spec: Option<&PartitionSpec>,
        limit: Option<usize>,
    ) -> CoreResult<SendableBatchStream> {
        self.stream_copy_with_checkpoint(ctx, selection, spec, limit, None)
            .await
    }

    async fn stream_copy_with_checkpoint(
        &self,
        ctx: &Ctx,
        selection: &Selection,
        spec: Option<&PartitionSpec>,
        limit: Option<usize>,
        checkpoint: Option<&PartitionCheckpoint>,
    ) -> CoreResult<SendableBatchStream> {
        self.stream_copy_with_checkpoint_and_snapshot(ctx, selection, spec, limit, checkpoint, None)
            .await
    }

    async fn stream_copy_with_checkpoint_and_snapshot(
        &self,
        ctx: &Ctx,
        selection: &Selection,
        spec: Option<&PartitionSpec>,
        limit: Option<usize>,
        checkpoint: Option<&PartitionCheckpoint>,
        snapshot_name: Option<&str>,
    ) -> CoreResult<SendableBatchStream> {
        if ctx.is_cancelled() {
            return Err(CoreError::Cancelled);
        }

        if let Some(cp) = checkpoint {
            cp.validate()?;
        }
        if let Some(name) = snapshot_name {
            validate_pg_snapshot_name(name).map_err(CoreError::from)?;
        }

        let cached_catalog = self.cached_catalog(ctx).await?;
        let table_meta = cached_catalog.table(&selection.table).ok_or_else(|| {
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

        let resume_plan =
            resolve_resume_plan(spec, partition_key, checkpoint).map_err(CoreError::from)?;
        if resume_plan.exhausted {
            return Ok(Box::pin(stream::empty()));
        }

        let track_ctid = matches!(spec, Some(PartitionSpec::Streaming { .. }))
            && (ctx.checkpoint_tracker().is_some() || resume_plan.ctid_after.is_some());
        let order_by = if track_ctid {
            None
        } else {
            partition_key.or_else(|| table_meta.primary_key.first().map(String::as_str))
        };
        let wire_stream = self
            .open_copy_stream_with_ctid_fallback(
                ctx,
                table_meta,
                &resolved_selection,
                &resolved_projection,
                resume_plan.key_range,
                resume_plan.ctid_after,
                track_ctid,
                order_by,
                limit,
                snapshot_name,
            )
            .await?;

        let decode_schema = if track_ctid {
            append_ctid_field(&projected_schema)
        } else {
            Arc::clone(&projected_schema)
        };
        let cursor_mode = build_cursor_tracking_mode(
            spec,
            partition_key,
            &resolved_projection,
            track_ctid,
            projected_schema.fields().len(),
        );
        self.spawn_copy_decoder_stream(
            ctx,
            wire_stream,
            &decode_schema,
            &projected_schema,
            table_meta.id.clone(),
            selection.projection.len(),
            limit,
            cursor_mode,
        )
    }

    #[expect(clippy::too_many_arguments)]
    async fn open_copy_stream_with_ctid_fallback(
        &self,
        ctx: &Ctx,
        table_meta: &TableMeta,
        resolved_selection: &Selection,
        resolved_projection: &Projection,
        key_range: Option<KeyRangeFilter>,
        ctid_after: Option<CtidFilter>,
        include_ctid: bool,
        order_by: Option<&str>,
        limit: Option<usize>,
        snapshot_name: Option<&str>,
    ) -> CoreResult<PgCopyByteStream> {
        let (query, parsed_predicate) = build_copy_query_with_ctid(
            table_meta,
            resolved_selection,
            key_range.as_ref(),
            ctid_after.as_ref(),
            include_ctid,
            order_by,
            limit,
        )
        .map_err(CoreError::from)?;

        let copy_req = CopyRequest {
            query,
            table: table_meta.id.clone(),
            projection: resolved_projection.clone(),
            key_range: key_range.clone(),
            ctid_after,
            include_ctid,
            parsed_predicate,
            limit,
            snapshot_name: snapshot_name.map(str::to_owned),
        };

        match self.backend.copy_to_stdout_stream(ctx, copy_req).await {
            Ok(stream) => Ok(stream),
            Err(PgSourceError::InvalidCtidCursor { table, detail }) if ctid_after.is_some() => {
                tracing::warn!(
                    table = %table,
                    detail = %detail,
                    "PostgreSQL ctid checkpoint cursor invalidated; clearing staged artifacts and falling back to row 0"
                );
                if let Some(tracker) = ctx.checkpoint_tracker() {
                    tracker.mark_fallback_reset();
                }
                let (fallback_query, fallback_pred) = build_copy_query_with_ctid(
                    table_meta,
                    resolved_selection,
                    key_range.as_ref(),
                    None,
                    include_ctid,
                    order_by,
                    limit,
                )
                .map_err(CoreError::from)?;
                let fallback_req = CopyRequest {
                    query: fallback_query,
                    table: table_meta.id.clone(),
                    projection: resolved_projection.clone(),
                    key_range,
                    ctid_after: None,
                    include_ctid,
                    parsed_predicate: fallback_pred,
                    limit,
                    snapshot_name: snapshot_name.map(str::to_owned),
                };
                self.backend
                    .copy_to_stdout_stream(ctx, fallback_req)
                    .await
                    .map_err(CoreError::from)
            }
            Err(err) => Err(CoreError::from(err)),
        }
    }

    #[expect(clippy::too_many_arguments)]
    fn spawn_copy_decoder_stream(
        &self,
        ctx: &Ctx,
        wire_stream: PgCopyByteStream,
        decode_schema: &arrow_schema::SchemaRef,
        projected_schema: &arrow_schema::SchemaRef,
        table_id: TableId,
        projected_cols: usize,
        limit: Option<usize>,
        cursor_mode: Option<CursorTrackingMode>,
    ) -> CoreResult<SendableBatchStream> {
        let channel_cap = self.config.channel_capacity.max(1);
        let chunk_channel_cap = compute_chunk_channel_capacity(channel_cap);
        let effective_batch_bytes = compute_effective_batch_bytes(
            self.config.target_batch_bytes,
            ctx.budget(),
            channel_cap,
            chunk_channel_cap,
        );
        let cfg = CopyBinaryConfig {
            target_batch_bytes: effective_batch_bytes,
            max_field_bytes: self.config.max_field_bytes,
            max_rows: limit,
            max_decoded_bytes: None,
        };
        let decoder = PgCopyStreamDecoder::new(decode_schema, cfg).map_err(CoreError::from)?;

        let (tx, rx) = mpsc::channel::<CoreResult<(RecordBatch, BudgetPermit)>>(channel_cap);
        let budget = Arc::clone(ctx.budget());
        let task_cancel = ctx.cancel().child_token();
        let cancel_for_task = task_cancel.clone();

        let task_guard = AbortOnDrop::with_cancel(
            tokio::spawn(async move {
                let res = run_pgcopy_stream_decoder(
                    wire_stream,
                    decoder,
                    Arc::clone(&budget),
                    &cancel_for_task,
                    tx.clone(),
                    chunk_channel_cap,
                    (&table_id, projected_cols),
                )
                .await;
                if let Err(err) = res {
                    let _ = send_cancellable(&tx, &cancel_for_task, Err(err)).await;
                }
            }),
            task_cancel,
        );

        let tracker = ctx.checkpoint_tracker().cloned();
        Ok(channel_batch_stream(
            rx,
            ctx.cancel().clone(),
            task_guard,
            tracker,
            cursor_mode,
            Arc::clone(projected_schema),
        ))
    }

    /// Run a PostgreSQL logical replication preflight check (`wal_level = logical`, `REPLICATION`
    /// role privilege, and publication validity).
    ///
    /// # Errors
    /// Returns [`CoreError`] if preflight queries fail or any prerequisite is missing.
    pub async fn wal_preflight(
        &self,
        ctx: &Ctx,
        slot: &str,
        publication: &str,
    ) -> CoreResult<WalPreflightReport> {
        if ctx.is_cancelled() {
            return Err(CoreError::Cancelled);
        }
        let report = self
            .backend
            .wal_preflight(ctx, slot, publication)
            .await
            .map_err(CoreError::from)?;
        report.validate(publication).map_err(CoreError::from)?;
        Ok(report)
    }

    /// Perform a bounded WAL CDC (`pgoutput`) sync for `table` up to the run start WAL LSN.
    ///
    /// When `resume_lsn` is `None` (or `cdc.initial_snapshot_mode == InitialSnapshotMode::Always`)
    /// and `cdc.initial_snapshot_mode != InitialSnapshotMode::Never`, performs a consistent
    /// initial binary `COPY` snapshot at the slot creation LSN (`consistent_point_lsn`), then
    /// streams subsequent `pgoutput` WAL changes (`INSERT`, `UPDATE`, `DELETE`) up to
    /// `slot_info.current_wal_lsn`.
    ///
    /// Emitted Arrow [`RecordBatch`]es include `_version` (`Int64`, LSN-derived) and
    /// `_is_deleted` (`Boolean`) columns. When a [`CheckpointTracker`] is attached to `ctx`,
    /// records `CheckpointCursor::PgWalLsn` per emitted batch. Does NOT advance the PostgreSQL
    /// replication slot — callers must call [`Self::confirm_wal_lsn`] strictly after durable sink
    /// commit.
    ///
    /// # Errors
    /// Returns [`CoreError`] if preflight, slot creation, snapshot COPY, or WAL streaming fails.
    pub async fn read_wal_cdc(
        &self,
        ctx: &Ctx,
        table: &TableId,
        projection: &Projection,
        cdc: &WalCdcConfig,
        resume_lsn: Option<u64>,
    ) -> CoreResult<(SendableBatchStream, WalRunSummary)> {
        if ctx.is_cancelled() {
            return Err(CoreError::Cancelled);
        }
        let catalog = self.cached_catalog(ctx).await?;
        let table_meta = catalog.table(table).ok_or_else(|| {
            CoreError::from(PgSourceError::UnknownTable {
                table: table.to_string(),
            })
        })?;
        let resolved_projection = projection.clone().resolve(table_meta)?;
        let projected_schema = Arc::new(table_meta.projected_arrow_schema(&resolved_projection)?);
        let cdc_schema = build_wal_cdc_arrow_schema(&projected_schema, &table_meta.primary_key);

        let slot_info = self
            .backend
            .ensure_replication_slot(ctx, &cdc.replication_slot, &cdc.publication_name)
            .await
            .map_err(CoreError::from)?;

        let slot_lag_bytes = slot_info.slot_lag_bytes();
        let slot_lag_warning_emitted = slot_lag_bytes > cdc.slot_lag_warning_bytes;
        if slot_lag_warning_emitted {
            tracing::warn!(
                slot = %cdc.replication_slot,
                publication = %cdc.publication_name,
                slot_lag_bytes,
                threshold_bytes = cdc.slot_lag_warning_bytes,
                "PostgreSQL replication slot lag exceeds configured warning threshold"
            );
        }

        let perform_snapshot = match cdc.initial_snapshot_mode {
            InitialSnapshotMode::Initial => resume_lsn.is_none(),
            InitialSnapshotMode::Never => false,
            InitialSnapshotMode::Always => true,
        };

        let snapshot_lsn = slot_info.consistent_point_lsn.max(1);
        let wal_start_lsn = if perform_snapshot {
            snapshot_lsn
        } else {
            resume_lsn.unwrap_or(slot_info.confirmed_flush_lsn)
        };
        let target_lsn = slot_info.current_wal_lsn.max(wal_start_lsn);

        let snapshot_stream = if perform_snapshot {
            Some(
                self.open_wal_initial_snapshot(
                    ctx,
                    table,
                    &resolved_projection,
                    &cdc.replication_slot,
                    slot_info.snapshot_name.as_deref(),
                )
                .await?,
            )
        } else {
            None
        };

        let wal_stream = self
            .backend
            .stream_wal_changes(
                ctx,
                WalStreamRequest {
                    replication_slot: cdc.replication_slot.clone(),
                    publication_name: cdc.publication_name.clone(),
                    start_lsn: wal_start_lsn,
                    target_lsn,
                    table: table.clone(),
                },
            )
            .await
            .map_err(CoreError::from)?;

        let summary = WalRunSummary {
            replication_slot: cdc.replication_slot.clone(),
            publication_name: cdc.publication_name.clone(),
            performed_initial_snapshot: perform_snapshot,
            target_lsn,
            slot_lag_bytes,
            slot_lag_warning_emitted,
        };

        let stream_out = self.build_wal_cdc_stream(
            ctx,
            table,
            &projected_schema,
            &table_meta.primary_key,
            snapshot_stream,
            cdc_schema,
            snapshot_lsn,
            wal_stream,
            target_lsn,
        );
        Ok((stream_out, summary))
    }

    #[expect(clippy::too_many_arguments)]
    fn build_wal_cdc_stream(
        &self,
        ctx: &Ctx,
        table: &TableId,
        projected_schema: &arrow_schema::SchemaRef,
        primary_key: &[String],
        snapshot_stream: Option<SendableBatchStream>,
        cdc_schema: Arc<Schema>,
        snapshot_lsn: u64,
        wal_stream: PgWalByteStream,
        target_lsn: u64,
    ) -> SendableBatchStream {
        let channel_cap = self.config.channel_capacity.max(1);
        let msg_channel_cap = compute_chunk_channel_capacity(channel_cap);
        let effective_batch_bytes = compute_effective_batch_bytes(
            self.config.target_batch_bytes,
            ctx.budget(),
            channel_cap,
            msg_channel_cap,
        );
        let decoder = WalCdcBatchDecoder::new(
            table.clone(),
            projected_schema,
            primary_key,
            effective_batch_bytes,
            Arc::clone(ctx.budget()),
        );
        spawn_wal_cdc_stream(
            WalCdcStreamConfig {
                snapshot_stream,
                cdc_schema,
                snapshot_lsn,
                wal_stream,
                target_lsn,
                decoder,
                budget: Arc::clone(ctx.budget()),
                tracker: ctx.checkpoint_tracker().cloned(),
                raw_chunk_target_bytes: effective_batch_bytes.min(64 * 1024),
            },
            channel_cap,
            msg_channel_cap,
            ctx.cancel().clone(),
        )
    }

    async fn open_wal_initial_snapshot(
        &self,
        ctx: &Ctx,
        table: &TableId,
        resolved_projection: &Projection,
        replication_slot: &str,
        snapshot_name: Option<&str>,
    ) -> CoreResult<SendableBatchStream> {
        let snapshot_name = snapshot_name.ok_or_else(|| {
            CoreError::from(PgSourceError::WalPreflightFailed {
                reason: format!(
                    "initial WAL CDC snapshot for slot `{replication_slot}` requires an exported PostgreSQL transaction snapshot (`SET TRANSACTION SNAPSHOT`); recreate the slot or set `initial_snapshot_mode = never`"
                ),
            })
        })?;
        validate_pg_snapshot_name(snapshot_name).map_err(CoreError::from)?;
        let selection = Selection::new(table.clone(), resolved_projection.clone());
        self.stream_copy_with_checkpoint_and_snapshot(
            ctx,
            &selection,
            None,
            None,
            None,
            Some(snapshot_name),
        )
        .await
    }

    /// Advance the PostgreSQL replication slot's confirmed flush LSN.
    ///
    /// Must only be invoked AFTER the destination sink has durably committed all batches up to
    /// `confirmed_lsn`.
    ///
    /// # Errors
    /// Returns [`CoreError`] if slot advancement fails or the context is cancelled.
    pub async fn confirm_wal_lsn(
        &self,
        ctx: &Ctx,
        slot: &str,
        confirmed_lsn: u64,
    ) -> CoreResult<()> {
        if ctx.is_cancelled() {
            return Err(CoreError::Cancelled);
        }
        self.backend
            .advance_replication_slot(ctx, slot, confirmed_lsn)
            .await
            .map_err(CoreError::from)
    }
}

struct WalCdcStreamConfig {
    snapshot_stream: Option<SendableBatchStream>,
    cdc_schema: Arc<Schema>,
    snapshot_lsn: u64,
    wal_stream: PgWalByteStream,
    target_lsn: u64,
    decoder: WalCdcBatchDecoder,
    budget: Arc<ByteBudget>,
    tracker: Option<Arc<CheckpointTracker>>,
    raw_chunk_target_bytes: usize,
}

fn map_wal_blocking_join_error(err: &tokio::task::JoinError) -> CoreError {
    let detail = if err.is_panic() {
        "blocking WAL CDC decode task panicked".to_owned()
    } else {
        "blocking WAL CDC decode task aborted".to_owned()
    };
    CoreError::from(PgSourceError::BackendTransient {
        context: "wal_cdc_decode",
        detail,
    })
}

async fn send_wal_batch(
    batch: RecordBatch,
    lsn: u64,
    tracker: Option<&Arc<CheckpointTracker>>,
    budget: &ByteBudget,
    cancel: &CancellationToken,
    tx: &mpsc::Sender<CoreResult<(RecordBatch, BudgetPermit)>>,
) -> CoreResult<SendOutcome> {
    let slot = match reserve_cancellable(tx, cancel).await {
        ReserveOutcome::Permit(permit) => permit,
        ReserveOutcome::Closed => return Ok(SendOutcome::Closed),
        ReserveOutcome::Cancelled => return Ok(SendOutcome::Cancelled),
    };
    let batch_bytes = batch.get_array_memory_size().max(1);
    let batch_permit = budget.acquire_cancellable(batch_bytes, cancel).await?;
    if let Some(t) = tracker {
        t.record_source_batch_cursor(CheckpointCursor::PgWalLsn { lsn: lsn.max(1) });
    }
    slot.send(Ok((batch, batch_permit)));
    Ok(SendOutcome::Sent)
}

fn spawn_wal_cdc_stream(
    cfg: WalCdcStreamConfig,
    channel_capacity: usize,
    msg_channel_capacity: usize,
    cancel: CancellationToken,
) -> SendableBatchStream {
    let (tx, rx) = mpsc::channel::<CoreResult<(RecordBatch, BudgetPermit)>>(channel_capacity);
    let task_cancel = cancel.child_token();
    let cancel_for_task = task_cancel.clone();
    let task_guard = AbortOnDrop::with_cancel(
        tokio::spawn(
            WalCdcStreamTask {
                snapshot_stream: cfg.snapshot_stream,
                cdc_schema: cfg.cdc_schema,
                snapshot_lsn: cfg.snapshot_lsn,
                wal_stream: cfg.wal_stream,
                target_lsn: cfg.target_lsn,
                decoder: cfg.decoder,
                budget: cfg.budget,
                tracker: cfg.tracker,
                msg_channel_capacity,
                raw_chunk_target_bytes: cfg.raw_chunk_target_bytes,
                tx,
                cancel: cancel_for_task,
            }
            .run(),
        ),
        task_cancel,
    );

    let stream_out = stream::unfold(
        (rx, None::<BudgetPermit>, Some(task_guard), cancel, false),
        |(mut rx, prev_permit, mut guard, cancel, terminated)| async move {
            // Release the previous batch's ByteBudget permit before awaiting the next batch.
            drop(prev_permit);
            if terminated {
                return None;
            }
            match recv_cancellable(&mut rx, &cancel).await {
                RecvOutcome::Item(Ok((batch, permit))) => {
                    Some((Ok(batch), (rx, Some(permit), guard, cancel, false)))
                }
                RecvOutcome::Item(Err(err)) => {
                    drop(guard.take());
                    Some((Err(err), (rx, None, None, cancel, true)))
                }
                RecvOutcome::Closed => {
                    drop(guard.take());
                    None
                }
                RecvOutcome::Cancelled => {
                    drop(guard.take());
                    rx.close();
                    while rx.try_recv().is_ok() {}
                    Some((Err(CoreError::Cancelled), (rx, None, None, cancel, true)))
                }
            }
        },
    );
    Box::pin(stream_out)
}

struct WalCdcStreamTask {
    snapshot_stream: Option<SendableBatchStream>,
    cdc_schema: Arc<Schema>,
    snapshot_lsn: u64,
    wal_stream: PgWalByteStream,
    target_lsn: u64,
    decoder: WalCdcBatchDecoder,
    budget: Arc<ByteBudget>,
    tracker: Option<Arc<CheckpointTracker>>,
    msg_channel_capacity: usize,
    raw_chunk_target_bytes: usize,
    tx: mpsc::Sender<CoreResult<(RecordBatch, BudgetPermit)>>,
    cancel: CancellationToken,
}

impl WalCdcStreamTask {
    async fn run(mut self) {
        if !self.stream_snapshot().await {
            return;
        }
        self.stream_wal_changes().await;
    }

    async fn stream_snapshot(&mut self) -> bool {
        let Some(mut snap) = self.snapshot_stream.take() else {
            return true;
        };
        while let Some(item) = tokio::select! {
            biased;
            () = self.cancel.cancelled() => return false,
            item = snap.next() => item,
        } {
            if self.cancel.is_cancelled() {
                return false;
            }
            let batch = match item {
                Ok(batch) => batch,
                Err(err) => {
                    let _ = send_cancellable(&self.tx, &self.cancel, Err(err)).await;
                    return false;
                }
            };
            let cdc_schema = Arc::clone(&self.cdc_schema);
            let snapshot_lsn = self.snapshot_lsn;
            let attach_res = tokio::task::spawn_blocking(move || {
                attach_cdc_metadata_columns(&batch, &cdc_schema, snapshot_lsn, false)
            })
            .await;
            let cdc_batch = match attach_res {
                Ok(Ok(cdc_batch)) => cdc_batch,
                Ok(Err(err)) => {
                    let _ =
                        send_cancellable(&self.tx, &self.cancel, Err(CoreError::from(err))).await;
                    return false;
                }
                Err(join_err) => {
                    let _ = send_cancellable(
                        &self.tx,
                        &self.cancel,
                        Err(map_wal_blocking_join_error(&join_err)),
                    )
                    .await;
                    return false;
                }
            };
            match send_wal_batch(
                cdc_batch,
                self.snapshot_lsn,
                self.tracker.as_ref(),
                &self.budget,
                &self.cancel,
                &self.tx,
            )
            .await
            {
                Ok(SendOutcome::Sent) => {}
                Ok(SendOutcome::Closed | SendOutcome::Cancelled) => return false,
                Err(err) => {
                    let _ = send_cancellable(&self.tx, &self.cancel, Err(err)).await;
                    return false;
                }
            }
        }
        true
    }

    async fn stream_wal_changes(self) {
        let res = run_wal_stream_decoder(
            self.wal_stream,
            self.target_lsn,
            self.decoder,
            Arc::clone(&self.budget),
            self.tracker,
            &self.cancel,
            self.tx.clone(),
            self.msg_channel_capacity,
            self.raw_chunk_target_bytes,
        )
        .await;
        if let Err(err) = res {
            let _ = send_cancellable(&self.tx, &self.cancel, Err(err)).await;
        }
    }
}

enum WalFeederItem {
    Chunk {
        msgs: Vec<PgWalMessage>,
        permit: BudgetPermit,
        ack: Option<tokio::sync::oneshot::Sender<()>>,
    },
    Drain(tokio::sync::oneshot::Sender<()>),
}

fn flush_wal_decoder_blocking(
    handle: &tokio::runtime::Handle,
    decoder: &mut WalCdcBatchDecoder,
    budget: &ByteBudget,
    tracker: Option<&Arc<CheckpointTracker>>,
    cancel: &CancellationToken,
    tx: &mpsc::Sender<CoreResult<(RecordBatch, BudgetPermit)>>,
) -> CoreResult<bool> {
    if let Some((batch, max_lsn)) = decoder.finish().map_err(CoreError::from)? {
        match handle.block_on(send_wal_batch(batch, max_lsn, tracker, budget, cancel, tx))? {
            SendOutcome::Sent => Ok(true),
            SendOutcome::Closed => Ok(false),
            SendOutcome::Cancelled => Err(CoreError::Cancelled),
        }
    } else {
        Ok(true)
    }
}

fn run_blocking_wal_worker(
    handle: &tokio::runtime::Handle,
    mut decoder: WalCdcBatchDecoder,
    mut msg_rx: mpsc::Receiver<WalFeederItem>,
    budget: &ByteBudget,
    tracker: Option<&Arc<CheckpointTracker>>,
    cancel: &CancellationToken,
    tx: &mpsc::Sender<CoreResult<(RecordBatch, BudgetPermit)>>,
) -> CoreResult<()> {
    let mut closed = false;
    while !closed {
        if cancel.is_cancelled() {
            return Err(CoreError::Cancelled);
        }
        let item = match msg_rx.try_recv() {
            Ok(item) => item,
            Err(mpsc::error::TryRecvError::Empty) => {
                match handle.block_on(recv_cancellable(&mut msg_rx, cancel)) {
                    RecvOutcome::Item(item) => item,
                    RecvOutcome::Closed => break,
                    RecvOutcome::Cancelled => return Err(CoreError::Cancelled),
                }
            }
            Err(mpsc::error::TryRecvError::Disconnected) => break,
        };

        match item {
            WalFeederItem::Drain(ack) => {
                if !flush_wal_decoder_blocking(handle, &mut decoder, budget, tracker, cancel, tx)? {
                    closed = true;
                    break;
                }
                let _ = ack.send(());
            }
            WalFeederItem::Chunk { msgs, permit, ack } => {
                let mut remaining_bytes: usize = msgs
                    .iter()
                    .map(|m| m.payload.len().max(1))
                    .fold(0usize, usize::saturating_add);
                let mut chunk_permit = Some(permit);
                for msg in msgs {
                    let msg_bytes = msg.payload.len().max(1);
                    remaining_bytes = remaining_bytes.saturating_sub(msg_bytes);
                    let mut msg_permit = if let Some(ref mut cp) = chunk_permit {
                        if cp.bytes() > msg_bytes {
                            Some(cp.split(msg_bytes)?)
                        } else {
                            chunk_permit.take()
                        }
                    } else {
                        None
                    };

                    let keep_going = decoder.push_message_blocking(
                        handle,
                        &msg,
                        &mut msg_permit,
                        &mut chunk_permit,
                        remaining_bytes,
                        cancel,
                        |batch, lsn| match handle
                            .block_on(send_wal_batch(batch, lsn, tracker, budget, cancel, tx))?
                        {
                            SendOutcome::Sent => Ok(true),
                            SendOutcome::Closed => Ok(false),
                            SendOutcome::Cancelled => Err(CoreError::Cancelled),
                        },
                    )?;
                    drop(msg);
                    drop(msg_permit);
                    if !keep_going {
                        closed = true;
                        break;
                    }
                }
                drop(chunk_permit);
                if let Some(ack_tx) = ack {
                    if !closed
                        && !flush_wal_decoder_blocking(
                            handle,
                            &mut decoder,
                            budget,
                            tracker,
                            cancel,
                            tx,
                        )?
                    {
                        closed = true;
                        break;
                    }
                    let _ = ack_tx.send(());
                }
            }
        }
    }

    drop(msg_rx);
    if closed {
        return Ok(());
    }
    if cancel.is_cancelled() {
        return Err(CoreError::Cancelled);
    }

    let _ = flush_wal_decoder_blocking(handle, &mut decoder, budget, tracker, cancel, tx)?;
    Ok(())
}

struct WalChunkPoll {
    msgs: Vec<PgWalMessage>,
    chunk_bytes: usize,
    stream_eof: bool,
    deferred_err: Option<CoreError>,
    overflow_msg: Option<PgWalMessage>,
}

fn collect_ready_wal_messages(
    wal_stream: &mut PgWalByteStream,
    first_msg: PgWalMessage,
    target_lsn: u64,
    raw_chunk_target_bytes: usize,
    cancel: &CancellationToken,
) -> WalChunkPoll {
    let mut chunk_bytes = first_msg.payload.len().max(1);
    let mut msgs = vec![first_msg];
    let mut stream_eof = false;
    let mut deferred_err = None;
    let mut overflow_msg = None;

    while chunk_bytes < raw_chunk_target_bytes && !cancel.is_cancelled() {
        let Some(next_item) = wal_stream.next().now_or_never() else {
            break;
        };
        match next_item {
            None => {
                stream_eof = true;
                break;
            }
            Some(Err(err)) => {
                deferred_err = Some(CoreError::from(err));
                break;
            }
            Some(Ok(next_msg)) => {
                if next_msg.lsn > target_lsn {
                    stream_eof = true;
                    break;
                }
                let next_bytes = next_msg.payload.len().max(1);
                if chunk_bytes.saturating_add(next_bytes) > raw_chunk_target_bytes {
                    overflow_msg = Some(next_msg);
                    break;
                }
                chunk_bytes = chunk_bytes.saturating_add(next_bytes);
                msgs.push(next_msg);
            }
        }
    }

    WalChunkPoll {
        msgs,
        chunk_bytes,
        stream_eof,
        deferred_err,
        overflow_msg,
    }
}

enum FeederNext {
    Message(PgWalMessage),
    Stop,
    Error(CoreError),
}

async fn next_wal_feeder_message(
    wal_stream: &mut PgWalByteStream,
    pending_msg: &mut Option<PgWalMessage>,
    msg_tx: &mpsc::Sender<WalFeederItem>,
    cancel: &CancellationToken,
) -> FeederNext {
    if let Some(m) = pending_msg.take() {
        return FeederNext::Message(m);
    }
    let next_msg = tokio::select! {
        biased;
        () = cancel.cancelled() => return FeederNext::Error(CoreError::Cancelled),
        () = msg_tx.closed() => return FeederNext::Stop,
        item = wal_stream.next() => item,
    };
    match next_msg {
        None => FeederNext::Stop,
        Some(Ok(m)) => FeederNext::Message(m),
        Some(Err(err)) => FeederNext::Error(CoreError::from(err)),
    }
}

enum OversizedSendOutcome {
    Sent,
    Closed,
}

async fn await_worker_ack(
    ack_rx: tokio::sync::oneshot::Receiver<()>,
    cancel: &CancellationToken,
) -> CoreResult<OversizedSendOutcome> {
    tokio::select! {
        biased;
        () = cancel.cancelled() => Err(CoreError::Cancelled),
        res = ack_rx => match res {
            Ok(()) => Ok(OversizedSendOutcome::Sent),
            Err(_) => Ok(OversizedSendOutcome::Closed),
        },
    }
}

/// Send an oversized WAL message (`payload.len() > raw_chunk_target_bytes`) without trapping
/// `ByteBudget` permits in `msg_tx` alongside other chunks.
///
/// 1. Fails fast with `CoreError::BudgetExceeded` if the message alone exceeds `budget.capacity()`.
/// 2. Sends a `Drain` barrier and waits for the worker to drain `msg_tx` and flush buffered rows
///    so zero permits are trapped in flight before acquiring `first_bytes`.
/// 3. Sends the single oversized message with an `ack` and waits for the worker to finish it
///    before the feeder acquires permits for any subsequent chunk.
async fn send_oversized_wal_message(
    first_msg: PgWalMessage,
    first_bytes: usize,
    slot: mpsc::Permit<'_, WalFeederItem>,
    msg_tx: &mpsc::Sender<WalFeederItem>,
    budget: &ByteBudget,
    cancel: &CancellationToken,
) -> CoreResult<OversizedSendOutcome> {
    let cap = budget.capacity();
    if first_bytes > cap {
        drop(slot);
        return Err(CoreError::BudgetExceeded {
            requested: first_bytes,
            capacity: cap,
        });
    }

    let (drain_tx, drain_rx) = tokio::sync::oneshot::channel();
    slot.send(WalFeederItem::Drain(drain_tx));
    if matches!(
        await_worker_ack(drain_rx, cancel).await?,
        OversizedSendOutcome::Closed
    ) {
        return Ok(OversizedSendOutcome::Closed);
    }

    let next_slot = match reserve_cancellable(msg_tx, cancel).await {
        ReserveOutcome::Permit(permit) => permit,
        ReserveOutcome::Closed => return Ok(OversizedSendOutcome::Closed),
        ReserveOutcome::Cancelled => return Err(CoreError::Cancelled),
    };
    let chunk_permit = match budget.try_acquire(first_bytes)? {
        Some(permit) => permit,
        None => budget.acquire_cancellable(first_bytes, cancel).await?,
    };
    let (ack_tx, ack_rx) = tokio::sync::oneshot::channel();
    next_slot.send(WalFeederItem::Chunk {
        msgs: vec![first_msg],
        permit: chunk_permit,
        ack: Some(ack_tx),
    });
    await_worker_ack(ack_rx, cancel).await
}

async fn reserve_wal_feeder_slot<'a>(
    msg_tx: &'a mpsc::Sender<WalFeederItem>,
    cancel: &CancellationToken,
) -> ReserveOutcome<'a, WalFeederItem> {
    match msg_tx.try_reserve() {
        Ok(permit) => ReserveOutcome::Permit(permit),
        Err(mpsc::error::TrySendError::Closed(())) => ReserveOutcome::Closed,
        Err(mpsc::error::TrySendError::Full(())) => reserve_cancellable(msg_tx, cancel).await,
    }
}

async fn run_wal_feeder_loop(
    mut wal_stream: PgWalByteStream,
    target_lsn: u64,
    msg_tx: &mpsc::Sender<WalFeederItem>,
    budget: &ByteBudget,
    raw_chunk_target_bytes: usize,
    cancel: &CancellationToken,
) -> CoreResult<()> {
    let mut pending_msg: Option<PgWalMessage> = None;
    loop {
        if cancel.is_cancelled() {
            return Err(CoreError::Cancelled);
        }
        let slot = match reserve_wal_feeder_slot(msg_tx, cancel).await {
            ReserveOutcome::Permit(permit) => permit,
            ReserveOutcome::Closed => return Ok(()),
            ReserveOutcome::Cancelled => return Err(CoreError::Cancelled),
        };

        let first_msg = match next_wal_feeder_message(
            &mut wal_stream,
            &mut pending_msg,
            msg_tx,
            cancel,
        )
        .await
        {
            FeederNext::Message(m) => m,
            FeederNext::Stop => {
                drop(slot);
                return Ok(());
            }
            FeederNext::Error(err) => {
                drop(slot);
                return Err(err);
            }
        };
        if first_msg.lsn > target_lsn {
            drop(slot);
            return Ok(());
        }

        let first_bytes = first_msg.payload.len().max(1);
        if first_bytes > raw_chunk_target_bytes {
            match send_oversized_wal_message(first_msg, first_bytes, slot, msg_tx, budget, cancel)
                .await?
            {
                OversizedSendOutcome::Sent => continue,
                OversizedSendOutcome::Closed => return Ok(()),
            }
        }

        let polled = collect_ready_wal_messages(
            &mut wal_stream,
            first_msg,
            target_lsn,
            raw_chunk_target_bytes,
            cancel,
        );
        pending_msg = polled.overflow_msg;
        let chunk_permit = match budget.try_acquire(polled.chunk_bytes)? {
            Some(permit) => permit,
            None => {
                budget
                    .acquire_cancellable(polled.chunk_bytes, cancel)
                    .await?
            }
        };
        slot.send(WalFeederItem::Chunk {
            msgs: polled.msgs,
            permit: chunk_permit,
            ack: None,
        });
        if let Some(err) = polled.deferred_err {
            return Err(err);
        }
        if polled.stream_eof {
            return Ok(());
        }
    }
}

#[expect(clippy::too_many_arguments)]
async fn run_wal_stream_decoder(
    wal_stream: PgWalByteStream,
    target_lsn: u64,
    decoder: WalCdcBatchDecoder,
    budget: Arc<ByteBudget>,
    tracker: Option<Arc<CheckpointTracker>>,
    cancel: &CancellationToken,
    tx: mpsc::Sender<CoreResult<(RecordBatch, BudgetPermit)>>,
    msg_channel_cap: usize,
    raw_chunk_target_bytes: usize,
) -> CoreResult<()> {
    let (msg_tx, msg_rx) = mpsc::channel::<WalFeederItem>(msg_channel_cap);
    let worker_cancel = cancel.child_token();
    let handle = tokio::runtime::Handle::current();

    let worker_budget = Arc::clone(&budget);
    let worker_cancel_for_task = worker_cancel.clone();
    let worker_handle = tokio::task::spawn_blocking(move || {
        run_blocking_wal_worker(
            &handle,
            decoder,
            msg_rx,
            &worker_budget,
            tracker.as_ref(),
            &worker_cancel_for_task,
            &tx,
        )
    });

    let feeder_res = run_wal_feeder_loop(
        wal_stream,
        target_lsn,
        &msg_tx,
        &budget,
        raw_chunk_target_bytes,
        cancel,
    )
    .await;

    if let Err(err) = feeder_res {
        worker_cancel.cancel();
        drop(msg_tx);
        let _ = worker_handle.await;
        return Err(err);
    }

    drop(msg_tx);
    worker_handle
        .await
        .map_err(|err| map_wal_blocking_join_error(&err))?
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
        let (fetched, _newest) = self.fetch_catalog(ctx).await?;
        let catalog = fetched.catalog.clone();
        tracing::debug!(
            database = catalog.database_name.as_deref().unwrap_or("<unknown>"),
            tables = catalog.tables.len(),
            "discovered PostgreSQL catalog"
        );
        Ok(catalog)
    }

    async fn sample(&self, ctx: &Ctx, req: SampleRequest) -> CoreResult<SendableBatchStream> {
        let sel = Selection::new(req.table, req.projection);
        self.stream_copy(ctx, &sel, None, Some(req.max_rows)).await
    }

    async fn plan(&self, ctx: &Ctx, sel: &Selection) -> CoreResult<ReadPlan> {
        if ctx.is_cancelled() {
            return Err(CoreError::Cancelled);
        }

        let cached_catalog = self.cached_catalog(ctx).await?;
        let table_meta = cached_catalog.table(&sel.table).ok_or_else(|| {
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
        let checkpoint = ctx
            .checkpoint_tracker()
            .and_then(|tracker| tracker.initial_checkpoint());
        self.stream_copy_with_checkpoint(
            ctx,
            &part.selection,
            Some(&part.spec),
            None,
            checkpoint.as_ref(),
        )
        .await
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

struct ResumePlan {
    key_range: Option<KeyRangeFilter>,
    ctid_after: Option<CtidFilter>,
    exhausted: bool,
}

fn resolve_resume_plan(
    spec: Option<&PartitionSpec>,
    partition_key: Option<&str>,
    checkpoint: Option<&PartitionCheckpoint>,
) -> PgResult<ResumePlan> {
    let base_key_range = resolve_key_range(spec, partition_key)?;
    let Some(cp) = checkpoint else {
        return Ok(ResumePlan {
            key_range: base_key_range,
            ctid_after: None,
            exhausted: false,
        });
    };

    match (spec, cp.cursor) {
        (Some(PartitionSpec::Range { .. }), CheckpointCursor::KeyRangeOffset { offset }) => {
            let Some(mut kr) = base_key_range else {
                return Ok(ResumePlan {
                    key_range: None,
                    ctid_after: None,
                    exhausted: false,
                });
            };
            let Some(resume_start) = offset.checked_add(1) else {
                return Ok(ResumePlan {
                    key_range: None,
                    ctid_after: None,
                    exhausted: true,
                });
            };
            let effective_start = resume_start.max(kr.start_inclusive);
            if let Some(end) = kr.end_exclusive
                && effective_start >= end
            {
                return Ok(ResumePlan {
                    key_range: None,
                    ctid_after: None,
                    exhausted: true,
                });
            }
            kr.start_inclusive = effective_start;
            Ok(ResumePlan {
                key_range: Some(kr),
                ctid_after: None,
                exhausted: false,
            })
        }
        (
            Some(PartitionSpec::Streaming {
                stripe: 0,
                start_block: 0,
                end_block: 1,
            }),
            CheckpointCursor::PgCtid { block, offset },
        ) => Ok(ResumePlan {
            key_range: None,
            ctid_after: Some(CtidFilter::new(block, offset)?),
            exhausted: false,
        }),
        _ => Ok(ResumePlan {
            key_range: base_key_range,
            ctid_after: None,
            exhausted: false,
        }),
    }
}

const INTERNAL_CTID_COLUMN_NAME: &str = "__unbak_pg_ctid";

fn append_ctid_field(schema: &arrow_schema::SchemaRef) -> arrow_schema::SchemaRef {
    let mut fields: Vec<Arc<Field>> = Vec::with_capacity(schema.fields().len() + 1);
    fields.extend(schema.fields().iter().cloned());
    fields.push(Arc::new(Field::new(
        INTERNAL_CTID_COLUMN_NAME,
        DataType::FixedSizeBinary(6),
        false,
    )));
    Arc::new(Schema::new_with_metadata(fields, schema.metadata().clone()))
}

#[derive(Debug, Clone)]
enum CursorTrackingMode {
    KeyRange { key_column: String },
    PgCtid { ctid_col_idx: usize },
}

fn build_cursor_tracking_mode(
    spec: Option<&PartitionSpec>,
    partition_key: Option<&str>,
    projection: &Projection,
    track_ctid: bool,
    projected_col_count: usize,
) -> Option<CursorTrackingMode> {
    match spec {
        Some(PartitionSpec::Range { .. }) => {
            let key_col = partition_key?;
            if projection.contains(key_col) {
                Some(CursorTrackingMode::KeyRange {
                    key_column: key_col.to_owned(),
                })
            } else {
                None
            }
        }
        Some(PartitionSpec::Streaming { .. }) if track_ctid => Some(CursorTrackingMode::PgCtid {
            ctid_col_idx: projected_col_count,
        }),
        _ => None,
    }
}

fn extract_last_integer_key(batch: &RecordBatch, key_column: &str) -> Option<i64> {
    let col_idx = batch.schema().index_of(key_column).ok()?;
    let arr = batch.column(col_idx);
    match arr.data_type() {
        DataType::Int16 => {
            let typed = arr.as_any().downcast_ref::<Int16Array>()?;
            (0..typed.len())
                .rev()
                .find(|&i| !typed.is_null(i))
                .map(|i| i64::from(typed.value(i)))
        }
        DataType::Int32 => {
            let typed = arr.as_any().downcast_ref::<Int32Array>()?;
            (0..typed.len())
                .rev()
                .find(|&i| !typed.is_null(i))
                .map(|i| i64::from(typed.value(i)))
        }
        DataType::Int64 => {
            let typed = arr.as_any().downcast_ref::<Int64Array>()?;
            (0..typed.len())
                .rev()
                .find(|&i| !typed.is_null(i))
                .map(|i| typed.value(i))
        }
        _ => None,
    }
}

fn extract_last_pg_ctid(batch: &RecordBatch, ctid_col_idx: usize) -> Option<CheckpointCursor> {
    let col = batch.columns().get(ctid_col_idx)?;
    let arr = col.as_any().downcast_ref::<FixedSizeBinaryArray>()?;
    let idx = (0..arr.len()).rev().find(|&i| !arr.is_null(i))?;
    let bytes = arr.value(idx);
    if bytes.len() != 6 {
        return None;
    }
    let block = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
    let offset = u16::from_be_bytes([bytes[4], bytes[5]]);
    if offset == 0 {
        return None;
    }
    Some(CheckpointCursor::PgCtid { block, offset })
}

fn strip_trailing_ctid_column(
    batch: &RecordBatch,
    projected_schema: &arrow_schema::SchemaRef,
) -> CoreResult<RecordBatch> {
    let expected = projected_schema.fields().len();
    let cols: Vec<_> = batch.columns().iter().take(expected).cloned().collect();
    RecordBatch::try_new(Arc::clone(projected_schema), cols)
        .map_err(|e| CoreError::arrow("strip_pg_ctid_column", &e))
}

fn record_batch_cursor(
    tracker: Option<&Arc<CheckpointTracker>>,
    cursor_mode: Option<&CursorTrackingMode>,
    batch: &RecordBatch,
) {
    let Some(tracker) = tracker else {
        return;
    };
    if batch.num_rows() == 0 {
        return;
    }
    let Some(mode) = cursor_mode else {
        return;
    };
    let cursor = match mode {
        CursorTrackingMode::KeyRange { key_column } => extract_last_integer_key(batch, key_column)
            .map(|offset| CheckpointCursor::KeyRangeOffset { offset }),
        CursorTrackingMode::PgCtid { ctid_col_idx } => extract_last_pg_ctid(batch, *ctid_col_idx),
    };
    // Always record a FIFO slot (even `None` for all-null batches) so `commit_source_batch_to_sink`
    // stays aligned with subsequent batches.
    tracker.record_source_batch_cursor_opt(cursor);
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

struct AbortOnDrop {
    handle: tokio::task::JoinHandle<()>,
    cancel: Option<CancellationToken>,
}

impl AbortOnDrop {
    #[cfg(any(test, feature = "test-support"))]
    fn new(handle: tokio::task::JoinHandle<()>) -> Self {
        Self {
            handle,
            cancel: None,
        }
    }

    fn with_cancel(handle: tokio::task::JoinHandle<()>, cancel: CancellationToken) -> Self {
        Self {
            handle,
            cancel: Some(cancel),
        }
    }
}

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        if let Some(cancel) = &self.cancel {
            cancel.cancel();
        }
        self.handle.abort();
    }
}

fn compute_chunk_channel_capacity(channel_cap: usize) -> usize {
    channel_cap.clamp(1, 2)
}

fn compute_effective_batch_bytes(
    target_batch_bytes: usize,
    budget: &ByteBudget,
    channel_cap: usize,
    chunk_channel_cap: usize,
) -> usize {
    // Reserve headroom for `channel_cap` queued batches + `chunk_channel_cap` queued wire chunks +
    // 1 batch held by `channel_batch_stream` + 1 batch acquired by `WorkerRunner` +
    // 1 active decoder working set + 1 batch in handoff.
    let slots = channel_cap
        .saturating_add(chunk_channel_cap)
        .saturating_add(4)
        .max(1);
    let per_slot = (budget.capacity() / slots).max(1);
    target_batch_bytes.clamp(1, per_slot)
}

fn map_blocking_join_error(_err: tokio::task::JoinError) -> CoreError {
    CoreError::from(PgSourceError::BackendTransient {
        context: "copy_binary_decode",
        detail: "blocking PGCOPY decode task aborted".to_owned(),
    })
}

async fn send_decoded_batch(
    batch: RecordBatch,
    budget: &ByteBudget,
    cancel: &CancellationToken,
    tx: &mpsc::Sender<CoreResult<(RecordBatch, BudgetPermit)>>,
) -> CoreResult<SendOutcome> {
    let slot = match reserve_cancellable(tx, cancel).await {
        ReserveOutcome::Permit(permit) => permit,
        ReserveOutcome::Closed => return Ok(SendOutcome::Closed),
        ReserveOutcome::Cancelled => return Ok(SendOutcome::Cancelled),
    };
    let batch_bytes = batch.get_array_memory_size().max(1);
    let batch_permit = budget.acquire_cancellable(batch_bytes, cancel).await?;
    slot.send(Ok((batch, batch_permit)));
    Ok(SendOutcome::Sent)
}

struct WorkerSummary {
    total_rows: usize,
    batches_sent: usize,
}

fn adjust_working_permit(
    handle: &tokio::runtime::Handle,
    budget: &ByteBudget,
    cancel: &CancellationToken,
    working_permit: &mut Option<BudgetPermit>,
    chunk_permit: Option<BudgetPermit>,
    live_after: usize,
) -> CoreResult<()> {
    if live_after == 0 {
        *working_permit = None;
        drop(chunk_permit);
        return Ok(());
    }

    let combined = match (working_permit.take(), chunk_permit) {
        (Some(mut wp), Some(cp)) => {
            wp.merge(cp)?;
            Some(wp)
        }
        (Some(wp), None) => Some(wp),
        (None, Some(cp)) => Some(cp),
        (None, None) => None,
    };

    if let Some(mut permit) = combined {
        if permit.bytes() >= live_after {
            let excess = permit.bytes() - live_after;
            if excess > 0 {
                permit.release(excess)?;
            }
            *working_permit = Some(permit);
            return Ok(());
        }
        // Release before re-acquiring so we never hold-and-wait on the FIFO ByteBudget.
        drop(permit);
    }

    *working_permit = Some(handle.block_on(budget.acquire_cancellable(live_after, cancel))?);
    Ok(())
}

fn run_blocking_pgcopy_worker(
    handle: &tokio::runtime::Handle,
    mut decoder: PgCopyStreamDecoder,
    mut chunk_rx: mpsc::Receiver<(Vec<u8>, BudgetPermit)>,
    budget: &ByteBudget,
    cancel: &CancellationToken,
    tx: &mpsc::Sender<CoreResult<(RecordBatch, BudgetPermit)>>,
) -> CoreResult<WorkerSummary> {
    let mut working_permit: Option<BudgetPermit> = None;
    let mut batches_sent = 0usize;
    let mut ready_batches = Vec::new();

    while !decoder.is_stopped_at_max_rows() {
        let (chunk, chunk_permit) = match handle.block_on(recv_cancellable(&mut chunk_rx, cancel)) {
            RecvOutcome::Item(item) => item,
            RecvOutcome::Closed => break,
            RecvOutcome::Cancelled => return Err(CoreError::Cancelled),
        };

        let combined_bytes = decoder.live_working_bytes().saturating_add(chunk.len());
        let capacity = budget.capacity();
        if combined_bytes > capacity {
            return Err(CoreError::BudgetExceeded {
                requested: combined_bytes,
                capacity,
            });
        }

        ready_batches.clear();
        decoder
            .push_chunk_cancellable(&chunk, &mut ready_batches, cancel)
            .map_err(CoreError::from)?;
        drop(chunk);

        if ready_batches.is_empty() {
            if decoder.is_stopped_at_max_rows() {
                drop(chunk_permit);
                break;
            }
            adjust_working_permit(
                handle,
                budget,
                cancel,
                &mut working_permit,
                Some(chunk_permit),
                decoder.live_working_bytes(),
            )?;
        } else {
            // Drop both permits before awaiting `batch_permit` to prevent FIFO hold-and-wait
            // deadlocks across concurrent partitions sharing a tight `ByteBudget`.
            drop(chunk_permit);
            working_permit = None;

            for batch in ready_batches.drain(..) {
                match handle.block_on(send_decoded_batch(batch, budget, cancel, tx))? {
                    SendOutcome::Sent => batches_sent = batches_sent.saturating_add(1),
                    SendOutcome::Closed => {
                        return Ok(WorkerSummary {
                            total_rows: decoder.total_rows(),
                            batches_sent,
                        });
                    }
                    SendOutcome::Cancelled => return Err(CoreError::Cancelled),
                }
            }

            if !decoder.is_stopped_at_max_rows() {
                adjust_working_permit(
                    handle,
                    budget,
                    cancel,
                    &mut working_permit,
                    None,
                    decoder.live_working_bytes(),
                )?;
            }
        }
    }

    drop(chunk_rx);
    if cancel.is_cancelled() {
        return Err(CoreError::Cancelled);
    }

    let final_batch = decoder.finish().map_err(CoreError::from)?;
    drop(working_permit);

    if let Some(batch) = final_batch {
        match handle.block_on(send_decoded_batch(batch, budget, cancel, tx))? {
            SendOutcome::Sent => batches_sent = batches_sent.saturating_add(1),
            SendOutcome::Closed => {}
            SendOutcome::Cancelled => return Err(CoreError::Cancelled),
        }
    }

    Ok(WorkerSummary {
        total_rows: decoder.total_rows(),
        batches_sent,
    })
}

async fn run_pgcopy_stream_decoder(
    mut wire_stream: PgCopyByteStream,
    decoder: PgCopyStreamDecoder,
    budget: Arc<ByteBudget>,
    cancel: &CancellationToken,
    tx: mpsc::Sender<CoreResult<(RecordBatch, BudgetPermit)>>,
    chunk_channel_cap: usize,
    log_ctx: (&TableId, usize),
) -> CoreResult<()> {
    let (chunk_tx, chunk_rx) = mpsc::channel::<(Vec<u8>, BudgetPermit)>(chunk_channel_cap);
    let worker_cancel = cancel.child_token();
    let handle = tokio::runtime::Handle::current();

    let worker_budget = Arc::clone(&budget);
    let worker_cancel_for_task = worker_cancel.clone();
    let worker_handle = tokio::task::spawn_blocking(move || {
        run_blocking_pgcopy_worker(
            &handle,
            decoder,
            chunk_rx,
            &worker_budget,
            &worker_cancel_for_task,
            &tx,
        )
    });

    let mut feeder_err: Option<CoreError> = None;
    loop {
        let slot = match reserve_cancellable(&chunk_tx, cancel).await {
            ReserveOutcome::Permit(permit) => permit,
            ReserveOutcome::Closed => break,
            ReserveOutcome::Cancelled => {
                feeder_err = Some(CoreError::Cancelled);
                break;
            }
        };

        let next_chunk = tokio::select! {
            biased;
            () = cancel.cancelled() => {
                drop(slot);
                feeder_err = Some(CoreError::Cancelled);
                break;
            }
            () = chunk_tx.closed() => {
                drop(slot);
                break;
            }
            item = wire_stream.next() => item,
        };
        let Some(chunk_res) = next_chunk else {
            drop(slot);
            break;
        };
        let chunk = match chunk_res.map_err(CoreError::from) {
            Ok(c) => c,
            Err(err) => {
                drop(slot);
                feeder_err = Some(err);
                break;
            }
        };
        if chunk.is_empty() {
            drop(slot);
            continue;
        }

        match budget.acquire_cancellable(chunk.len(), cancel).await {
            Ok(chunk_permit) => slot.send((chunk, chunk_permit)),
            Err(err) => {
                drop(slot);
                feeder_err = Some(err);
                break;
            }
        }
    }

    if let Some(err) = feeder_err {
        worker_cancel.cancel();
        drop(chunk_tx);
        let _ = worker_handle.await;
        return Err(err);
    }

    drop(chunk_tx);
    let summary = worker_handle.await.map_err(map_blocking_join_error)??;

    let (table_id, projected_cols) = log_ctx;
    tracing::debug!(
        table = %table_id,
        projected_columns = projected_cols,
        rows = summary.total_rows,
        batches = summary.batches_sent,
        "streamed PostgreSQL COPY binary partition"
    );
    Ok(())
}

/// Stream decoded [`RecordBatch`] values from a bounded `tokio::sync::mpsc` channel while holding
/// each batch's [`BudgetPermit`] until the consumer advances to the next batch (or drops the
/// stream), providing end-to-end backpressure and flat worker memory.
fn channel_batch_stream(
    rx: mpsc::Receiver<CoreResult<(RecordBatch, BudgetPermit)>>,
    cancel: CancellationToken,
    task_guard: AbortOnDrop,
    tracker: Option<Arc<CheckpointTracker>>,
    cursor_mode: Option<CursorTrackingMode>,
    projected_schema: arrow_schema::SchemaRef,
) -> SendableBatchStream {
    let s = stream::unfold(
        (
            rx,
            None::<BudgetPermit>,
            cancel,
            Some(task_guard),
            tracker,
            cursor_mode,
            projected_schema,
            false,
        ),
        |(
            mut rx,
            prev_permit,
            cancel,
            mut task_guard,
            tracker,
            cursor_mode,
            projected_schema,
            terminated,
        )| async move {
            // Release the previous batch's ByteBudget permit before awaiting the next batch.
            drop(prev_permit);
            if terminated {
                return None;
            }
            tokio::select! {
                biased;
                () = cancel.cancelled() => {
                    drop(task_guard.take());
                    rx.close();
                    while rx.try_recv().is_ok() {}
                    Some((
                        Err(CoreError::Cancelled),
                        (rx, None, cancel, None, tracker, cursor_mode, projected_schema, true),
                    ))
                }
                item = rx.recv() => match item {
                    Some(Ok((batch, permit))) => {
                        record_batch_cursor(tracker.as_ref(), cursor_mode.as_ref(), &batch);
                        let out_batch = if matches!(cursor_mode, Some(CursorTrackingMode::PgCtid { .. })) {
                            match strip_trailing_ctid_column(&batch, &projected_schema) {
                                Ok(stripped) => stripped,
                                Err(err) => {
                                    drop(task_guard.take());
                                    return Some((
                                        Err(err),
                                        (rx, None, cancel, None, tracker, cursor_mode, projected_schema, true),
                                    ));
                                }
                            }
                        } else {
                            batch
                        };
                        Some((
                            Ok(out_batch),
                            (rx, Some(permit), cancel, task_guard, tracker, cursor_mode, projected_schema, false),
                        ))
                    }
                    Some(Err(err)) => {
                        drop(task_guard.take());
                        Some((
                            Err(err),
                            (rx, None, cancel, None, tracker, cursor_mode, projected_schema, true),
                        ))
                    }
                    None => {
                        drop(task_guard.take());
                        None
                    }
                }
            }
        },
    );
    Box::pin(s)
}

#[cfg(any(test, feature = "test-support"))]
fn chunk_arc_stream(
    bytes: Arc<[u8]>,
    chunk_bytes: usize,
    cancel: CancellationToken,
) -> PgCopyByteStream {
    let step = chunk_bytes.max(1);
    let s = stream::unfold(
        (bytes, 0usize, step, cancel, false),
        |(buf, pos, step, cancel, terminated)| async move {
            if terminated {
                return None;
            }
            if cancel.is_cancelled() {
                return Some((
                    Err(PgSourceError::Core(CoreError::Cancelled)),
                    (buf, pos, step, cancel, true),
                ));
            }
            if pos >= buf.len() {
                return None;
            }
            let end = pos.saturating_add(step).min(buf.len());
            let chunk = buf.get(pos..end).unwrap_or_default().to_vec();
            Some((Ok(chunk), (buf, end, step, cancel, false)))
        },
    );
    Box::pin(s)
}

#[cfg(any(test, feature = "test-support"))]
#[derive(Debug, Clone)]
struct InMemoryPgTable {
    meta: TableMeta,
    pgcopy_bytes: Arc<[u8]>,
    row_ctids: Option<Arc<[(u32, u16)]>>,
}

/// Deterministic offline [`PostgresBackend`] storing each table as genuine PostgreSQL `PGCOPY`
/// binary bytes.
///
/// Simulates a live PostgreSQL server's `COPY (SELECT <projected> FROM <table> WHERE <range> AND
/// <predicate>) TO STDOUT (FORMAT binary)` execution: on every
#[cfg(any(test, feature = "test-support"))]
#[derive(Debug, Clone)]
struct InMemoryWalState {
    wal_level: String,
    has_replication_privilege: bool,
    publications: BTreeSet<String>,
    slots: BTreeMap<String, WalSlotInfo>,
    wal_log: Vec<PgWalMessage>,
    current_wal_lsn: u64,
}

#[cfg(any(test, feature = "test-support"))]
impl Default for InMemoryWalState {
    fn default() -> Self {
        Self {
            wal_level: "logical".to_owned(),
            has_replication_privilege: true,
            publications: BTreeSet::new(),
            slots: BTreeMap::new(),
            wal_log: Vec::new(),
            current_wal_lsn: 0x1000,
        }
    }
}

/// Deterministic offline [`PostgresBackend`] for unit and integration tests.
#[cfg(any(test, feature = "test-support"))]
#[derive(Debug)]
pub struct InMemoryPostgresBackend {
    database_name: Option<String>,
    snapshot_id: Option<String>,
    chunk_bytes: usize,
    tables: BTreeMap<TableId, InMemoryPgTable>,
    executed_queries: Mutex<Vec<String>>,
    invalidated_ctid_tables: Mutex<BTreeSet<TableId>>,
    wal_state: Mutex<InMemoryWalState>,
}

#[cfg(any(test, feature = "test-support"))]
impl Default for InMemoryPostgresBackend {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(any(test, feature = "test-support"))]
impl InMemoryPostgresBackend {
    /// Construct an empty in-memory PostgreSQL backend with [`DEFAULT_COPY_CHUNK_BYTES`] chunks.
    #[must_use]
    pub fn new() -> Self {
        Self {
            database_name: None,
            snapshot_id: None,
            chunk_bytes: DEFAULT_COPY_CHUNK_BYTES,
            tables: BTreeMap::new(),
            executed_queries: Mutex::new(Vec::new()),
            invalidated_ctid_tables: Mutex::new(BTreeSet::new()),
            wal_state: Mutex::new(InMemoryWalState::default()),
        }
    }

    /// Configure the simulated PostgreSQL `wal_level` setting (default `"logical"`).
    #[must_use]
    pub fn with_wal_level(self, wal_level: impl Into<String>) -> Self {
        if let Ok(mut guard) = self.wal_state.lock() {
            guard.wal_level = wal_level.into();
        }
        self
    }

    /// Configure whether the simulated PostgreSQL role has `REPLICATION` privilege.
    #[must_use]
    pub fn with_replication_privilege(self, allowed: bool) -> Self {
        if let Ok(mut guard) = self.wal_state.lock() {
            guard.has_replication_privilege = allowed;
        }
        self
    }

    /// Register a logical replication publication on this in-memory backend.
    pub fn add_publication(&self, publication: impl Into<String>) {
        if let Ok(mut guard) = self.wal_state.lock() {
            guard.publications.insert(publication.into());
        }
    }

    /// Append a `pgoutput` WAL message to the in-memory WAL log and advance `current_wal_lsn`.
    pub fn append_wal_message(&self, lsn: u64, payload: Vec<u8>) {
        if let Ok(mut guard) = self.wal_state.lock() {
            guard.wal_log.push(PgWalMessage { lsn, payload });
            if lsn > guard.current_wal_lsn {
                guard.current_wal_lsn = lsn;
            }
        }
    }

    /// Return the current `confirmed_flush_lsn` recorded on `slot`, if it exists.
    #[must_use]
    pub fn slot_confirmed_flush_lsn(&self, slot: &str) -> Option<u64> {
        self.wal_state
            .lock()
            .ok()
            .and_then(|guard| guard.slots.get(slot).map(|s| s.confirmed_flush_lsn))
    }

    /// Simulate PostgreSQL `ctid` invalidation (for example after `VACUUM FULL` or table rewrite)
    /// for `table` so any subsequent `ctid`-resumed read returns
    /// [`PgSourceError::InvalidCtidCursor`].
    pub fn invalidate_ctid(&self, table: &TableId) {
        if let Ok(mut guard) = self.invalidated_ctid_tables.lock() {
            guard.insert(table.clone());
        }
    }

    /// Override the wire chunk size emitted by [`PostgresBackend::copy_to_stdout_stream`].
    #[must_use]
    pub fn with_chunk_bytes(mut self, chunk_bytes: usize) -> Self {
        self.chunk_bytes = chunk_bytes.max(1);
        self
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

    /// Assign explicit per-row PostgreSQL `(block, offset)` `ctid` coordinates for `table` to
    /// simulate non-uniform heap pages (variable tuple widths, dead tuples, deletions, HOT updates).
    ///
    /// # Errors
    /// Returns [`PgSourceError::UnknownTable`] if `table` has not been registered.
    pub fn set_row_ctids(&mut self, table: &TableId, ctids: Vec<(u32, u16)>) -> PgResult<()> {
        let entry = self
            .tables
            .get_mut(table)
            .ok_or_else(|| PgSourceError::UnknownTable {
                table: table.to_string(),
            })?;
        entry.row_ctids = Some(Arc::from(ctids));
        Ok(())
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
                row_ctids: None,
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

#[cfg(any(test, feature = "test-support"))]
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

    async fn copy_to_stdout_stream(
        &self,
        ctx: &Ctx,
        request: CopyRequest,
    ) -> PgResult<PgCopyByteStream> {
        if ctx.is_cancelled() {
            return Err(PgSourceError::Core(CoreError::Cancelled));
        }

        let snapshot_sql = request.set_transaction_snapshot_sql()?;

        // Record executed SQL without holding the lock across any `.await`.
        if let Ok(mut log) = self.executed_queries.lock() {
            if let Some(stmt) = snapshot_sql {
                log.push(stmt);
            }
            log.push(request.query.sql().to_owned());
        }

        if request.ctid_after.is_some()
            && self
                .invalidated_ctid_tables
                .lock()
                .is_ok_and(|guard| guard.contains(&request.table))
        {
            return Err(PgSourceError::InvalidCtidCursor {
                table: request.table.to_string(),
                detail: "ctid cursor invalidated by concurrent vacuum or table rewrite".to_owned(),
            });
        }

        let entry = self
            .tables
            .get(&request.table)
            .ok_or_else(|| PgSourceError::UnknownTable {
                table: request.table.to_string(),
            })?;

        let full_schema = entry.meta.to_arrow_schema()?;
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

        let is_identity_projection = proj_indices.len() == full_schema.fields().len()
            && proj_indices.iter().enumerate().all(|(i, &idx)| i == idx);

        if request.key_range.is_none()
            && request.ctid_after.is_none()
            && !request.include_ctid
            && request.parsed_predicate.is_none()
            && request.limit.is_none()
            && is_identity_projection
        {
            return Ok(chunk_arc_stream(
                Arc::clone(&entry.pgcopy_bytes),
                self.chunk_bytes,
                ctx.cancel().clone(),
            ));
        }

        let raw_bytes = Arc::clone(&entry.pgcopy_bytes);
        let row_ctids = entry.row_ctids.clone();
        let chunk_bytes = self.chunk_bytes.max(1);
        let cancel = ctx.cancel().clone();
        let (tx, rx) = mpsc::channel::<PgResult<Vec<u8>>>(DEFAULT_STREAM_CHANNEL_CAPACITY);

        let task_guard = AbortOnDrop::new(tokio::spawn(async move {
            let res = stream_filtered_in_memory_pgcopy(
                raw_bytes,
                row_ctids,
                full_schema,
                projected_schema,
                proj_indices,
                request,
                chunk_bytes,
                &cancel,
                &tx,
            )
            .await;
            if let Err(err) = res {
                let _ = send_cancellable(&tx, &cancel, Err(err)).await;
            }
        }));

        let s = stream::unfold((rx, Some(task_guard)), |(mut rx, mut guard)| async move {
            if let Some(item) = rx.recv().await {
                Some((item, (rx, guard)))
            } else {
                drop(guard.take());
                None
            }
        });
        Ok(Box::pin(s))
    }

    async fn wal_preflight(
        &self,
        ctx: &Ctx,
        slot: &str,
        publication: &str,
    ) -> PgResult<WalPreflightReport> {
        if ctx.is_cancelled() {
            return Err(PgSourceError::Core(CoreError::Cancelled));
        }
        let guard = self
            .wal_state
            .lock()
            .map_err(|_| PgSourceError::BackendTransient {
                context: "wal_preflight",
                detail: "in-memory WAL state lock poisoned".to_owned(),
            })?;
        Ok(WalPreflightReport {
            wal_level: guard.wal_level.clone(),
            has_replication_privilege: guard.has_replication_privilege,
            publication_exists: guard.publications.contains(publication),
            slot_exists: guard.slots.contains_key(slot),
        })
    }

    async fn ensure_replication_slot(
        &self,
        ctx: &Ctx,
        slot: &str,
        publication: &str,
    ) -> PgResult<WalSlotInfo> {
        if ctx.is_cancelled() {
            return Err(PgSourceError::Core(CoreError::Cancelled));
        }
        let mut guard = self
            .wal_state
            .lock()
            .map_err(|_| PgSourceError::BackendTransient {
                context: "ensure_replication_slot",
                detail: "in-memory WAL state lock poisoned".to_owned(),
            })?;
        let report = WalPreflightReport {
            wal_level: guard.wal_level.clone(),
            has_replication_privilege: guard.has_replication_privilege,
            publication_exists: guard.publications.contains(publication),
            slot_exists: guard.slots.contains_key(slot),
        };
        report.validate(publication)?;
        let current_wal_lsn = guard.current_wal_lsn;
        let entry = guard
            .slots
            .entry(slot.to_owned())
            .or_insert_with(|| WalSlotInfo {
                slot_name: slot.to_owned(),
                confirmed_flush_lsn: 0,
                current_wal_lsn,
                consistent_point_lsn: 0x1000,
                snapshot_name: Some("00000003-00000001-1".to_owned()),
            });
        entry.current_wal_lsn = current_wal_lsn;
        Ok(entry.clone())
    }

    async fn stream_wal_changes(
        &self,
        ctx: &Ctx,
        request: WalStreamRequest,
    ) -> PgResult<PgWalByteStream> {
        if ctx.is_cancelled() {
            return Err(PgSourceError::Core(CoreError::Cancelled));
        }
        let messages: Vec<PgWalMessage> = {
            let guard = self
                .wal_state
                .lock()
                .map_err(|_| PgSourceError::BackendTransient {
                    context: "stream_wal_changes",
                    detail: "in-memory WAL state lock poisoned".to_owned(),
                })?;
            // Include Relation ('R') descriptors regardless of start_lsn so resumed streams can
            // decode subsequent DML messages, plus DML messages in (start_lsn, target_lsn].
            guard
                .wal_log
                .iter()
                .filter(|msg| {
                    let is_relation = msg.payload.first().copied() == Some(b'R');
                    is_relation || (msg.lsn > request.start_lsn && msg.lsn <= request.target_lsn)
                })
                .cloned()
                .collect()
        };
        Ok(Box::pin(stream::iter(messages.into_iter().map(Ok))))
    }

    async fn advance_replication_slot(
        &self,
        ctx: &Ctx,
        slot: &str,
        confirmed_lsn: u64,
    ) -> PgResult<()> {
        if ctx.is_cancelled() {
            return Err(PgSourceError::Core(CoreError::Cancelled));
        }
        let mut guard = self
            .wal_state
            .lock()
            .map_err(|_| PgSourceError::BackendTransient {
                context: "advance_replication_slot",
                detail: "in-memory WAL state lock poisoned".to_owned(),
            })?;
        if let Some(info) = guard.slots.get_mut(slot)
            && confirmed_lsn > info.confirmed_flush_lsn
        {
            info.confirmed_flush_lsn = confirmed_lsn;
        }
        Ok(())
    }
}

#[cfg(any(test, feature = "test-support"))]
fn in_memory_row_ctid(row_ctids: Option<&[(u32, u16)]>, row_index: u64) -> (u32, u16) {
    if let Some(ctids) = row_ctids
        && let Ok(idx) = usize::try_from(row_index)
        && let Some(&ctid) = ctids.get(idx)
    {
        return ctid;
    }
    let block = u32::try_from(row_index / 100).unwrap_or(u32::MAX);
    let offset = u16::try_from((row_index % 100) + 1).unwrap_or(u16::MAX);
    (block, offset)
}

#[cfg(any(test, feature = "test-support"))]
#[expect(clippy::too_many_arguments)]
async fn stream_filtered_in_memory_pgcopy(
    raw_bytes: Arc<[u8]>,
    row_ctids: Option<Arc<[(u32, u16)]>>,
    full_schema: arrow_schema::SchemaRef,
    projected_schema: arrow_schema::SchemaRef,
    proj_indices: Vec<usize>,
    request: CopyRequest,
    chunk_bytes: usize,
    cancel: &CancellationToken,
    tx: &mpsc::Sender<PgResult<Vec<u8>>>,
) -> PgResult<()> {
    let mut decoder = PgCopyStreamDecoder::new(
        &full_schema,
        CopyBinaryConfig {
            target_batch_bytes: chunk_bytes.max(64 * 1024),
            ..CopyBinaryConfig::default()
        },
    )?;

    let bound_predicate = request
        .parsed_predicate
        .as_ref()
        .map(|pred| pred.bind(full_schema.as_ref(), &request.table))
        .transpose()?;

    let mut out_buf = Vec::with_capacity(chunk_bytes.min(256 * 1024));
    encode_copy_binary_header(&mut out_buf);

    let mut remaining = request.limit;
    let mut row_cursor: u64 = 0;
    let mut decoded_batches = Vec::new();
    let mut pos = 0usize;

    while pos < raw_bytes.len() && remaining != Some(0) {
        if cancel.is_cancelled() {
            return Err(PgSourceError::Core(CoreError::Cancelled));
        }
        let end = pos.saturating_add(chunk_bytes).min(raw_bytes.len());
        let slice = raw_bytes.get(pos..end).unwrap_or_default();
        pos = end;

        decoder.push_chunk_cancellable(slice, &mut decoded_batches, cancel)?;
        for batch in decoded_batches.drain(..) {
            if !emit_filtered_batch(
                &batch,
                row_ctids.as_deref(),
                &projected_schema,
                &proj_indices,
                &request,
                bound_predicate.as_ref(),
                &mut row_cursor,
                &mut remaining,
                &mut out_buf,
                chunk_bytes,
                cancel,
                tx,
            )
            .await?
            {
                return Ok(());
            }
            if remaining == Some(0) {
                break;
            }
        }
    }

    if remaining != Some(0)
        && let Some(batch) = decoder.finish()?
        && !emit_filtered_batch(
            &batch,
            row_ctids.as_deref(),
            &projected_schema,
            &proj_indices,
            &request,
            bound_predicate.as_ref(),
            &mut row_cursor,
            &mut remaining,
            &mut out_buf,
            chunk_bytes,
            cancel,
            tx,
        )
        .await?
    {
        return Ok(());
    }

    encode_copy_binary_trailer(&mut out_buf);
    let _ = flush_wire_chunks(&mut out_buf, chunk_bytes, true, cancel, tx).await?;
    Ok(())
}

#[cfg(any(test, feature = "test-support"))]
#[expect(clippy::too_many_arguments)]
async fn emit_filtered_batch(
    batch: &RecordBatch,
    row_ctids: Option<&[(u32, u16)]>,
    projected_schema: &arrow_schema::SchemaRef,
    proj_indices: &[usize],
    request: &CopyRequest,
    bound_predicate: Option<&BoundParsedPredicate>,
    row_cursor: &mut u64,
    remaining: &mut Option<usize>,
    out_buf: &mut Vec<u8>,
    chunk_bytes: usize,
    cancel: &CancellationToken,
    tx: &mpsc::Sender<PgResult<Vec<u8>>>,
) -> PgResult<bool> {
    if cancel.is_cancelled() {
        return Err(PgSourceError::Core(CoreError::Cancelled));
    }
    if *remaining == Some(0) {
        return Ok(true);
    }

    let n_rows = batch.num_rows();
    let batch_start_row = *row_cursor;
    *row_cursor = row_cursor.saturating_add(u64::try_from(n_rows).unwrap_or(0));

    let working_batch = if request.include_ctid {
        let mut ctid_builder = FixedSizeBinaryBuilder::with_capacity(n_rows, 6);
        for i in 0..n_rows {
            let (block, offset) =
                in_memory_row_ctid(row_ctids, batch_start_row.saturating_add(i as u64));
            let mut tid_bytes = [0u8; 6];
            tid_bytes[0..4].copy_from_slice(&block.to_be_bytes());
            tid_bytes[4..6].copy_from_slice(&offset.to_be_bytes());
            ctid_builder
                .append_value(tid_bytes)
                .map_err(|e| PgSourceError::Core(CoreError::arrow("build_pg_ctid", &e)))?;
        }
        let mut cols = batch.columns().to_vec();
        cols.push(Arc::new(ctid_builder.finish()));
        let schema_with_ctid = append_ctid_field(&batch.schema());
        RecordBatch::try_new(schema_with_ctid, cols)
            .map_err(|e| PgSourceError::Core(CoreError::arrow("attach_pg_ctid", &e)))?
    } else {
        batch.clone()
    };

    let ctid_filtered = if let Some(ctid_after) = request.ctid_after {
        let mut mask_builder = BooleanBuilder::with_capacity(n_rows);
        for i in 0..n_rows {
            let row_ctid = in_memory_row_ctid(row_ctids, batch_start_row.saturating_add(i as u64));
            mask_builder.append_value(row_ctid > (ctid_after.block, ctid_after.offset));
        }
        let mask = mask_builder.finish();
        filter_record_batch(&working_batch, &mask)
            .map_err(|e| PgSourceError::Core(CoreError::arrow("filter_pg_ctid", &e)))?
    } else {
        working_batch
    };
    if ctid_filtered.num_rows() == 0 {
        return Ok(true);
    }

    let filtered = apply_filters(
        &ctid_filtered,
        request.key_range.as_ref(),
        bound_predicate,
        &request.table,
    )?;
    if filtered.num_rows() == 0 {
        return Ok(true);
    }

    let limited = match *remaining {
        Some(rem) if filtered.num_rows() > rem => {
            *remaining = Some(0);
            filtered.slice(0, rem)
        }
        Some(rem) => {
            *remaining = Some(rem - filtered.num_rows());
            filtered
        }
        None => filtered,
    };

    let mut projected_cols = proj_indices
        .iter()
        .map(|&idx| Arc::clone(limited.column(idx)))
        .collect::<Vec<_>>();
    let out_schema = if request.include_ctid {
        if let Some(ctid_col) = limited.columns().last() {
            projected_cols.push(Arc::clone(ctid_col));
        }
        append_ctid_field(projected_schema)
    } else {
        Arc::clone(projected_schema)
    };
    let projected_batch = RecordBatch::try_new(out_schema, projected_cols)
        .map_err(|e| PgSourceError::Core(CoreError::arrow("project_batch", &e)))?;

    encode_copy_binary_tuples(&projected_batch, out_buf)?;
    flush_wire_chunks(out_buf, chunk_bytes, false, cancel, tx).await
}

#[cfg(any(test, feature = "test-support"))]
async fn flush_wire_chunks(
    out_buf: &mut Vec<u8>,
    chunk_bytes: usize,
    flush_all: bool,
    cancel: &CancellationToken,
    tx: &mpsc::Sender<PgResult<Vec<u8>>>,
) -> PgResult<bool> {
    let step = chunk_bytes.max(1);
    while out_buf.len() >= step || (flush_all && !out_buf.is_empty()) {
        let take = out_buf.len().min(step);
        let chunk: Vec<u8> = out_buf.drain(..take).collect();
        match send_cancellable(tx, cancel, Ok(chunk)).await {
            SendOutcome::Sent => {}
            SendOutcome::Closed => return Ok(false),
            SendOutcome::Cancelled => return Err(PgSourceError::Core(CoreError::Cancelled)),
        }
    }
    Ok(true)
}

#[cfg(any(test, feature = "test-support"))]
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

#[cfg(any(test, feature = "test-support"))]
fn apply_filters(
    batch: &RecordBatch,
    key_range: Option<&KeyRangeFilter>,
    predicate: Option<&BoundParsedPredicate>,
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

#[cfg(any(test, feature = "test-support"))]
fn and_masks(a: &BooleanArray, b: &BooleanArray) -> BooleanArray {
    if a.len() == b.len() && a.null_count() == 0 && b.null_count() == 0 {
        return BooleanArray::new(a.values() & b.values(), None);
    }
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
mod tests {
    use arrow_array::StringArray;
    use futures::TryStreamExt;
    use tokio_util::sync::CancellationToken;
    use unbak_core::{ByteBudget, ColumnMeta, RunId};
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
    async fn reports_capabilities_and_plans_deterministically() {
        let (meta, batch) = sample_table_and_batch();
        let mut backend = InMemoryPostgresBackend::new().with_database_name("clinical_test");
        backend
            .add_table_batches(meta.clone(), &[batch])
            .expect("add table");
        let source = PostgresSource::new(Arc::new(backend)).with_config(PostgresConfig {
            target_partitions: 3,
            ..PostgresConfig::default()
        });

        let caps = source.capabilities();
        assert!(caps.projection_pushdown);
        assert!(caps.predicate_pushdown);
        assert!(caps.partitionable);
        assert!(caps.selective_read);

        let ctx = test_ctx();
        let sel = Selection::new(
            meta.id.clone(),
            Projection::new(vec!["label".to_owned(), "id".to_owned()]).expect("proj"),
        );

        let plan1 = source.plan(&ctx, &sel).await.expect("plan1");
        let plan2 = source.plan(&ctx, &sel).await.expect("plan2");
        assert_eq!(plan1, plan2);
        assert_eq!(plan1.mode, ReadMode::Selective);
        assert_eq!(plan1.partitions.len(), 3);

        let mut total_rows = 0usize;
        for part in &plan1.partitions {
            let stream = source.read(&ctx, part).await.expect("read");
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

        // 2. Budget strictly smaller than a single Arrow batch (16 bytes): must fail fast with
        //    BudgetExceeded via the stream, never hang, and leave zero permits in use.
        let tiny_ctx = Ctx::new(
            RunId::new("too-small-single-batch"),
            Arc::new(ByteBudget::new(16).expect("tiny budget")),
            CancellationToken::new(),
        );
        let err = tokio::time::timeout(Duration::from_secs(5), async {
            let stream = source.read(&tiny_ctx, &plan.partitions[0]).await?;
            let _batches: Vec<RecordBatch> = stream.try_collect().await?;
            Ok::<(), CoreError>(())
        })
        .await
        .expect("oversized batch must not deadlock")
        .expect_err("oversized batch must fail");
        assert!(
            matches!(err, CoreError::BudgetExceeded { .. }),
            "expected BudgetExceeded for single batch > capacity, got {err:?}"
        );
        assert_eq!(tiny_ctx.budget().stats().in_use, 0);
    }

    #[tokio::test]
    async fn streaming_read_succeeds_when_partition_exceeds_byte_budget() {
        use std::time::Duration;

        let (meta, _) = sample_table_and_batch();
        let large_ids: Vec<i32> = (1..=200).collect();
        let large_labels: Vec<String> = large_ids
            .iter()
            .map(|i| format!("synthetic-payload-row-{i:04}-padding-0123456789abcdef"))
            .collect();
        let large_batch = RecordBatch::try_new(
            meta.to_arrow_schema().expect("schema"),
            vec![
                Arc::new(Int32Array::from(large_ids)),
                Arc::new(StringArray::from(large_labels)),
            ],
        )
        .expect("large batch");
        let large_wire = encode_copy_binary(std::slice::from_ref(&large_batch)).expect("encode");
        let large_wire_len = large_wire.len();
        let sub_wire_cap = large_wire_len / 2;
        assert!(sub_wire_cap < large_wire_len);

        let mut small_chunk_backend = InMemoryPostgresBackend::new().with_chunk_bytes(256);
        small_chunk_backend
            .add_table_pgcopy(meta.clone(), large_wire)
            .expect("add pgcopy");
        let stream_source =
            PostgresSource::new(Arc::new(small_chunk_backend)).with_config(PostgresConfig {
                target_partitions: 1,
                target_batch_bytes: 512,
                channel_capacity: 1,
                ..PostgresConfig::default()
            });
        let sub_wire_ctx = Ctx::new(
            RunId::new("stream-under-wire-len"),
            Arc::new(ByteBudget::new(sub_wire_cap).expect("sub-wire budget")),
            CancellationToken::new(),
        );
        let sel = Selection::new(
            meta.id.clone(),
            Projection::new(vec!["id".to_owned(), "label".to_owned()]).expect("proj"),
        );
        let large_plan = stream_source
            .plan(&sub_wire_ctx, &sel)
            .await
            .expect("large plan");
        let streamed_rows = tokio::time::timeout(Duration::from_secs(5), async {
            let stream = stream_source
                .read(&sub_wire_ctx, &large_plan.partitions[0])
                .await?;
            let batches: Vec<RecordBatch> = stream.try_collect().await?;
            Ok::<usize, CoreError>(batches.iter().map(RecordBatch::num_rows).sum())
        })
        .await
        .expect("streaming read must not deadlock")
        .expect("streaming read must succeed even when wire_len > budget");
        assert_eq!(streamed_rows, 200);
        assert_eq!(sub_wire_ctx.budget().stats().in_use, 0);
        assert!(sub_wire_ctx.budget().stats().peak_in_use <= sub_wire_cap);
    }

    struct GatedChunkBackend {
        meta: TableMeta,
        chunks: Vec<Vec<u8>>,
        gate: Arc<tokio::sync::Notify>,
    }

    #[async_trait]
    impl PostgresBackend for GatedChunkBackend {
        async fn discover(&self, _ctx: &Ctx) -> PgResult<Catalog> {
            Ok(Catalog {
                source_kind: "postgres".to_owned(),
                database_name: Some("gated".to_owned()),
                snapshot_id: None,
                tables: vec![self.meta.clone()],
            })
        }

        async fn key_bounds(
            &self,
            _ctx: &Ctx,
            _table: &TableId,
            _key_column: &str,
        ) -> PgResult<Option<KeyBounds>> {
            Ok(None)
        }

        async fn copy_to_stdout_stream(
            &self,
            _ctx: &Ctx,
            _request: CopyRequest,
        ) -> PgResult<PgCopyByteStream> {
            let chunks = self.chunks.clone();
            let gate = Arc::clone(&self.gate);
            let s = stream::unfold(
                (chunks.into_iter(), 0usize, gate),
                |(mut iter, idx, gate)| async move {
                    let chunk = iter.next()?;
                    if idx >= 1 {
                        gate.notified().await;
                    }
                    Some((Ok(chunk), (iter, idx + 1, gate)))
                },
            );
            Ok(Box::pin(s))
        }
    }

    #[tokio::test]
    async fn mid_stream_cancellation_returns_cancelled_and_releases_all_permits() {
        let (meta, batch) = sample_table_and_batch();
        let wire = encode_copy_binary(std::slice::from_ref(&batch)).expect("encode");
        let mid = wire.len() / 2;
        let gate = Arc::new(tokio::sync::Notify::new());
        let backend = Arc::new(GatedChunkBackend {
            meta: meta.clone(),
            chunks: vec![wire[..mid].to_vec(), wire[mid..].to_vec()],
            gate,
        });
        let source = PostgresSource::new(backend).with_config(PostgresConfig {
            target_batch_bytes: 16,
            channel_capacity: 1,
            ..PostgresConfig::default()
        });

        let cancel = CancellationToken::new();
        let ctx = Ctx::new(
            RunId::new("mid-stream-cancel"),
            Arc::new(ByteBudget::new(1024 * 1024).expect("budget")),
            cancel.clone(),
        );
        let sel = Selection::new(
            meta.id.clone(),
            Projection::new(vec!["id".to_owned(), "label".to_owned()]).expect("proj"),
        );
        let plan = source.plan(&ctx, &sel).await.expect("plan");

        let mut stream = source
            .read(&ctx, &plan.partitions[0])
            .await
            .expect("read stream");

        // Receive at least one decoded batch from the first chunk.
        let first = stream
            .next()
            .await
            .expect("first item")
            .expect("first batch ok");
        assert!(first.num_rows() > 0);

        // Trigger cancellation while the backend is blocked on the gate before the second chunk.
        cancel.cancel();

        let mut saw_cancelled = false;
        while let Some(item) = stream.next().await {
            if let Err(CoreError::Cancelled) = item {
                saw_cancelled = true;
                break;
            }
        }
        assert!(saw_cancelled, "expected CoreError::Cancelled mid-stream");
        drop(stream);

        // Yield once so aborted producer task finishes dropping any stack locals.
        tokio::task::yield_now().await;
        assert_eq!(ctx.budget().stats().in_use, 0);
    }

    #[tokio::test]
    async fn chunk_arc_stream_terminates_after_yielding_cancelled_once() {
        // Pre-cancelled stream: collecting yields exactly one Cancelled error and terminates.
        let pre_cancel = CancellationToken::new();
        pre_cancel.cancel();
        let pre_items: Vec<_> = chunk_arc_stream(Arc::from(&b"abcdef"[..]), 2, pre_cancel)
            .collect()
            .await;
        assert_eq!(pre_items.len(), 1);
        assert!(matches!(
            pre_items.first(),
            Some(Err(PgSourceError::Core(CoreError::Cancelled)))
        ));

        // Mid-stream cancellation: yields first chunk, then exactly one Cancelled error, then None.
        let mid_cancel = CancellationToken::new();
        let mut stream = chunk_arc_stream(Arc::from(&b"abcdef"[..]), 2, mid_cancel.clone());
        let first = stream
            .next()
            .await
            .expect("first chunk")
            .expect("first chunk ok");
        assert_eq!(first, b"ab");

        mid_cancel.cancel();
        let rest: Vec<_> = stream.collect().await;
        assert_eq!(rest.len(), 1);
        assert!(matches!(
            rest.first(),
            Some(Err(PgSourceError::Core(CoreError::Cancelled)))
        ));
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
    async fn backend_key_bounds_and_copy_to_stdout_stream_validate_tables_columns_and_cancel() {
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

        // Backend key_bounds & copy_to_stdout_stream error branches directly.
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
        let (dummy_query, _) = build_copy_query_with_ctid(
            &meta,
            &Selection::new(
                meta.id.clone(),
                Projection::new(vec!["id".to_owned()]).expect("proj"),
            ),
            None,
            None,
            false,
            None,
            None,
        )
        .expect("query");
        let mk_req = |table: TableId, col: &str| CopyRequest {
            query: dummy_query.clone(),
            table,
            projection: Projection::new(vec![col.to_owned()]).expect("p"),
            key_range: None,
            ctid_after: None,
            include_ctid: false,
            parsed_predicate: None,
            limit: None,
            snapshot_name: None,
        };
        assert!(matches!(
            backend
                .copy_to_stdout_stream(&cancel_ctx, mk_req(meta.id.clone(), "id"))
                .await,
            Err(PgSourceError::Core(CoreError::Cancelled))
        ));
        assert!(matches!(
            backend
                .copy_to_stdout_stream(&ctx, mk_req(TableId::new("public", "nope"), "id"))
                .await,
            Err(PgSourceError::UnknownTable { .. })
        ));
        assert!(matches!(
            backend
                .copy_to_stdout_stream(&ctx, mk_req(meta.id.clone(), "missing"))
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

    #[tokio::test]
    async fn key_range_checkpoint_resumes_strictly_above_committed_key_and_handles_exhausted_tail()
    {
        let col = |name: &str, ordinal, logical_type, native: &str, pk| unbak_core::ColumnMeta {
            name: name.to_owned(),
            ordinal,
            logical_type,
            nullable: false,
            native_type: unbak_types::NativeType::new(native),
            is_primary_key: pk,
        };
        let meta = TableMeta {
            id: TableId::new("public", "orders"),
            columns: vec![
                col("id", 0, LogicalType::Int64, "bigint", true),
                col("label", 1, LogicalType::Utf8, "text", false),
            ],
            primary_key: vec!["id".to_owned()],
            foreign_keys: Vec::new(),
            estimated_rows: Some(10),
            estimated_bytes: None,
        };
        let ids: Vec<i64> = (1..=10).collect();
        let labels: Vec<String> = ids.iter().map(|i| format!("row-{i}")).collect();
        let batch = RecordBatch::try_new(
            meta.to_arrow_schema().expect("schema"),
            vec![
                Arc::new(Int64Array::from(ids)),
                Arc::new(arrow_array::StringArray::from(labels)),
            ],
        )
        .expect("batch");
        let mut backend = InMemoryPostgresBackend::new();
        backend
            .add_table_pgcopy(meta.clone(), encode_copy_binary(&[batch]).expect("encode"))
            .expect("add table");
        let backend = Arc::new(backend);
        let source = PostgresSource::new(Arc::clone(&backend) as Arc<dyn PostgresBackend>)
            .with_config(PostgresConfig {
                target_partitions: 1,
                ..PostgresConfig::default()
            });

        let sel = Selection::new(
            meta.id.clone(),
            Projection::new(vec!["id".to_owned(), "label".to_owned()]).expect("proj"),
        );
        let ctx = Ctx::new(
            unbak_core::RunId::new("run-range-resume"),
            Arc::new(ByteBudget::new(4 * 1024 * 1024).expect("budget")),
            CancellationToken::new(),
        );
        let plan = source.plan(&ctx, &sel).await.expect("plan");
        assert_eq!(plan.partitions.len(), 1);
        let part = &plan.partitions[0];

        // Resume after key 6 -> should read only keys 7, 8, 9, 10.
        let cp = PartitionCheckpoint {
            cursor: CheckpointCursor::KeyRangeOffset { offset: 6 },
            rows_processed: 6,
            bytes_processed: 512,
            staged_artifacts: vec!["part-00000.parquet".to_owned()],
        };
        let resume_ctx = ctx
            .clone()
            .with_checkpoint_tracker(Arc::new(CheckpointTracker::new(Some(cp))));
        let mut stream = source.read(&resume_ctx, part).await.expect("resume stream");
        let mut resumed_ids = Vec::new();
        while let Some(batch) = stream.next().await {
            let batch = batch.expect("batch");
            let col = batch
                .column(0)
                .as_any()
                .downcast_ref::<Int64Array>()
                .expect("id col");
            resumed_ids.extend((0..col.len()).map(|i| col.value(i)));
        }
        assert_eq!(resumed_ids, vec![7, 8, 9, 10]);

        let sql = backend
            .executed_queries()
            .last()
            .cloned()
            .expect("executed sql");
        assert!(
            sql.contains(r#"("id" >= 7 AND "id" < 11)"#),
            "expected raised lower bound in SQL: {sql}"
        );

        // Resume at upper boundary key 10 -> exhausted empty stream.
        let exhausted_cp = PartitionCheckpoint {
            cursor: CheckpointCursor::KeyRangeOffset { offset: 10 },
            rows_processed: 10,
            bytes_processed: 1024,
            staged_artifacts: vec!["part-00000.parquet".to_owned()],
        };
        let exhausted_ctx =
            ctx.with_checkpoint_tracker(Arc::new(CheckpointTracker::new(Some(exhausted_cp))));
        let mut empty_stream = source
            .read(&exhausted_ctx, part)
            .await
            .expect("empty stream");
        assert!(empty_stream.next().await.is_none());
    }

    fn setup_streaming_ctid_fixture() -> (TableMeta, Arc<InMemoryPostgresBackend>, PostgresSource) {
        let meta = TableMeta {
            id: TableId::new("public", "events"),
            columns: vec![unbak_core::ColumnMeta {
                name: "tag".to_owned(),
                ordinal: 0,
                logical_type: LogicalType::Utf8,
                nullable: false,
                native_type: unbak_types::NativeType::new("text"),
                is_primary_key: false,
            }],
            primary_key: Vec::new(),
            foreign_keys: Vec::new(),
            estimated_rows: Some(10),
            estimated_bytes: None,
        };
        let schema = meta.to_arrow_schema().expect("schema");
        let tags: Vec<String> = (1..=10).map(|i| format!("ev-{i}")).collect();
        let batch =
            RecordBatch::try_new(schema, vec![Arc::new(arrow_array::StringArray::from(tags))])
                .expect("batch");
        let pgcopy_bytes = encode_copy_binary(&[batch]).expect("encode");

        // Non-uniform PostgreSQL heap ctids (gaps from dead tuples / variable rows per block)
        // verify real 6-byte tid decoding rather than synthetic fixed-block arithmetic.
        let non_uniform_ctids = vec![
            (0, 1),
            (0, 3),
            (0, 7),
            (1, 2),
            (2, 1),
            (2, 4),
            (2, 9),
            (5, 1),
            (5, 6),
            (8, 3),
        ];

        let mut backend = InMemoryPostgresBackend::new();
        backend
            .add_table_pgcopy(meta.clone(), pgcopy_bytes)
            .expect("add table");
        backend
            .set_row_ctids(&meta.id, non_uniform_ctids)
            .expect("set ctids");
        let backend = Arc::new(backend);
        let source = PostgresSource::new(Arc::clone(&backend) as Arc<dyn PostgresBackend>);
        (meta, backend, source)
    }

    #[tokio::test]
    async fn streaming_ctid_checkpoint_resumes_and_falls_back_cleanly_on_invalidation() {
        let (meta, backend, source) = setup_streaming_ctid_fixture();
        let sel = Selection::new(
            meta.id.clone(),
            Projection::new(vec!["tag".to_owned()]).expect("proj"),
        );
        let base_ctx = Ctx::new(
            unbak_core::RunId::new("run-ctid-resume"),
            Arc::new(ByteBudget::new(4 * 1024 * 1024).expect("budget")),
            CancellationToken::new(),
        );
        let plan = source.plan(&base_ctx, &sel).await.expect("plan");
        assert_eq!(plan.mode, ReadMode::Streaming);
        let part = &plan.partitions[0];

        let cp = PartitionCheckpoint {
            cursor: CheckpointCursor::PgCtid {
                block: 1,
                offset: 2,
            },
            rows_processed: 4,
            bytes_processed: 256,
            staged_artifacts: vec!["part-00000.parquet".to_owned()],
        };
        let tracker = Arc::new(CheckpointTracker::new(Some(cp.clone())));
        let ctx = base_ctx
            .clone()
            .with_checkpoint_tracker(Arc::clone(&tracker));
        let mut stream = source.read(&ctx, part).await.expect("ctid resume");
        let mut resumed_tags = Vec::new();
        while let Some(batch) = stream.next().await {
            let batch = batch.expect("batch");
            assert_eq!(
                batch.num_columns(),
                1,
                "internal ctid column must be stripped"
            );
            tracker.commit_source_batch_to_sink(u64::try_from(batch.num_rows()).unwrap_or(0));
            let col = batch
                .column(0)
                .as_any()
                .downcast_ref::<arrow_array::StringArray>()
                .expect("tag col");
            resumed_tags.extend((0..col.len()).map(|i| col.value(i).to_owned()));
        }
        assert_eq!(
            resumed_tags,
            vec!["ev-5", "ev-6", "ev-7", "ev-8", "ev-9", "ev-10"]
        );
        tracker.record_sink_flush(6, 300, "part-00001.parquet".to_owned());
        assert_eq!(
            tracker
                .latest_checkpoint()
                .expect("latest checkpoint")
                .cursor,
            CheckpointCursor::PgCtid {
                block: 8,
                offset: 3,
            }
        );
        assert!(!tracker.was_fallback_reset());
        let sql = backend
            .executed_queries()
            .last()
            .cloned()
            .expect("executed sql");
        assert!(
            sql.contains(r#"SELECT "tag", ctid FROM"#)
                && sql.contains("(ctid > '(1,2)'::tid)")
                && sql.contains("ORDER BY ctid ASC"),
            "expected ctid selection, predicate, and ordering in SQL: {sql}"
        );

        // Simulate concurrent VACUUM FULL invalidating ctid -> must fall back to row 0 and mark reset.
        backend.invalidate_ctid(&meta.id);
        let fallback_tracker = Arc::new(CheckpointTracker::new(Some(cp)));
        let fallback_ctx = base_ctx.with_checkpoint_tracker(Arc::clone(&fallback_tracker));
        let mut fb_stream = source
            .read(&fallback_ctx, part)
            .await
            .expect("ctid fallback");
        let mut fb_count = 0usize;
        while let Some(batch) = fb_stream.next().await {
            let batch = batch.expect("batch");
            assert_eq!(batch.num_columns(), 1);
            fb_count += batch.num_rows();
        }
        assert_eq!(fb_count, 10);
        assert!(fallback_tracker.was_fallback_reset());
    }
}
