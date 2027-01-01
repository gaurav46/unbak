//! ClickHouse [`Sink`] implementation with atomic stage-and-swap commits, least-privilege
//! insert/commit credentials, [`unbak_core::ByteBudget`]-bounded Native encoding, and
//! deterministic deduplication tokens.

use std::collections::{BTreeMap, HashMap};
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, RwLock};
use std::time::Duration;

use arrow_array::RecordBatch;
use async_trait::async_trait;
use futures::StreamExt;
use reqwest::header::{CONTENT_TYPE, HOST, HeaderMap, HeaderName, HeaderValue};
use reqwest::redirect::Policy;
use reqwest::{Client, StatusCode, Url};
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinSet;
use tokio_util::sync::CancellationToken;
use unbak_core::{
    BudgetPermit, CheckpointTracker, CommitInfo, Ctx, DestinationNamingConfig, DestinationSinkKind,
    Error, MAX_BUDGET_CAPACITY, Partition, PartitionCheckpoint, PartitionWrite,
    PostCommitSqlOutcome, PostCommitSqlRequest, ResolvedDestination, Result, RunId,
    SendableBatchStream, Sensitive, Sink, StageHandle, TableId, TargetSchema, TypeMapper,
    WriteMode, Zeroizing, resolve_destination_target, validate_clickhouse_post_commit_sql,
    validate_commit_writes,
};

use crate::native::{AppendBoundedOutcome, CachedNativeSchema, PreparedNativeBlock};
use crate::type_mapper::{
    ClickHouseTypeMapper, build_create_table_ddl, build_stage_table_ddl, quote_ident,
    sanitize_run_id_segment, validate_ident,
};

/// Default per-batch encoded payload budget cap (64 MiB).
pub const DEFAULT_BATCH_BUDGET_BYTES: usize = 64 * 1024 * 1024;

/// Default target coalesced HTTP insert payload size (16 MiB).
///
/// Sized so default [`ClickHouseConfig`] + default `WorkerRunner` (`64 MiB` `ByteBudget`,
/// `channel_capacity = 8`, `4 MiB` batches) satisfies
/// `target_insert_bytes + (channel_capacity + 1) * max_batch_bytes <= worker_byte_budget`
/// (`16 MiB + 9 * 4 MiB = 52 MiB <= 64 MiB`) without deadlocking.
pub const DEFAULT_TARGET_INSERT_BYTES: usize = 16 * 1024 * 1024;

/// Default HTTP request timeout for ClickHouse operations (60 seconds).
pub const DEFAULT_REQUEST_TIMEOUT: Duration = Duration::from_mins(1);

/// Default `non_replicated_deduplication_window` attached to standalone `MergeTree` stage tables
/// so retried batches with the same `insert_deduplication_token` are ignored idempotently.
pub const DEFAULT_DEDUP_WINDOW: u64 = 1000;

/// Default maximum number of concurrent in-flight HTTP `INSERT` flushes per partition write.
pub const DEFAULT_MAX_IN_FLIGHT_FLUSHES: usize = 2;

/// Maximum bytes drained from a 2xx response body to preserve HTTP/1.1 keep-alive reuse without
/// unbounded allocation.
const MAX_SUCCESS_DRAIN_BYTES: usize = 4096;

static HEADER_CH_USER: HeaderName = HeaderName::from_static("x-clickhouse-user");
static HEADER_CH_KEY: HeaderName = HeaderName::from_static("x-clickhouse-key");
static HEADER_CH_EXCEPTION_CODE: HeaderName =
    HeaderName::from_static("x-clickhouse-exception-code");

/// Username and redacted, zeroizing password pair for ClickHouse HTTP authentication.
///
/// Credentials are sent via `X-ClickHouse-User` and `X-ClickHouse-Key` request headers (never in
/// URL query parameters), and passwords are wrapped in [`Sensitive`]`<`[`Zeroizing`]`<String>>`
/// so they are redacted in logs/debug output and zeroized on drop.
#[derive(Debug)]
pub struct ClickHouseCredentials {
    /// ClickHouse account name.
    pub username: String,
    /// ClickHouse account password (redacted in `Debug` / `Display` and zeroized on drop).
    pub password: Sensitive<Zeroizing<String>>,
}

impl ClickHouseCredentials {
    /// Construct a new [`ClickHouseCredentials`] pair.
    pub fn new(username: impl Into<String>, password: impl Into<String>) -> Self {
        Self {
            username: username.into(),
            password: Sensitive::new(Zeroizing::new(password.into())),
        }
    }
}

/// Configuration for [`ClickHouseSink`].
///
/// Supports separate least-privilege credentials for data insertion (`insert_credentials`, used
/// by [`Sink::write`]) and DDL/swap operations (`commit_credentials`, used by [`Sink::prepare`],
/// [`Sink::commit`], and [`Sink::abort`]).
#[derive(Debug)]
pub struct ClickHouseConfig {
    /// ClickHouse HTTP(S) base URL (for example `"http://127.0.0.1:8123"`). Must not embed
    /// username or password userinfo.
    pub endpoint: String,
    /// Target ClickHouse database name.
    pub database: String,
    /// Optional least-privilege credentials used for `INSERT` calls during [`Sink::write`].
    pub insert_credentials: Option<ClickHouseCredentials>,
    /// Optional coordinator credentials used for `CREATE`/`EXCHANGE`/`DROP` DDL during
    /// [`Sink::prepare`], [`Sink::commit`], and [`Sink::abort`]. Falls back to
    /// `insert_credentials` when `None`.
    pub commit_credentials: Option<ClickHouseCredentials>,
    /// Optional least-privilege credentials used exclusively for [`Sink::execute_post_commit_sql`].
    ///
    /// When `None` and `insert_credentials` or `commit_credentials` is configured, post-commit SQL
    /// execution is rejected.
    pub post_commit_credentials: Option<ClickHouseCredentials>,
    /// Whether ClickHouse post-commit SQL execution is enabled for this sink (default `false`).
    pub post_commit_sql_enabled: bool,
    /// Maximum encoded Native block size in bytes (enforced alongside `ctx.budget()`).
    pub batch_budget_bytes: usize,
    /// Target byte size for coalescing multiple encoded Native blocks into a single HTTP `INSERT`
    /// payload (capped at `batch_budget_bytes`).
    ///
    /// Flush boundaries are a pure function of input blocks and this configured threshold so
    /// retried partitions emit identical `insert_deduplication_token`s across workers. Callers
    /// sharing a worker [`unbak_core::ByteBudget`] with an upstream bounded-channel producer
    /// (such as `WorkerRunner`) should ensure
    /// `target_insert_bytes + (channel_capacity + 1) * max_batch_bytes <= worker_byte_budget`
    /// (or set `target_insert_bytes = 1` for uncoalesced single-block inserts).
    ///
    /// [`ClickHouseSink`]'s `Sink::write` returns a non-retryable [`Error::InvalidInput`] when
    /// `min(target_insert_bytes, batch_budget_bytes)` equals the worker budget capacity, because
    /// reserving the whole budget up front waits forever on producers that hold permits.
    pub target_insert_bytes: usize,
    /// HTTP timeout applied to each ClickHouse request.
    pub request_timeout: Duration,
    /// MergeTree `non_replicated_deduplication_window` configured on staging tables (`0` disables
    /// the setting).
    pub non_replicated_deduplication_window: u64,
    /// Maximum number of concurrent HTTP `INSERT` flush requests kept in flight per partition
    /// write (minimum `1`, default [`DEFAULT_MAX_IN_FLIGHT_FLUSHES`]).
    pub max_in_flight_flushes: usize,
    /// Optional ephemeral loopback address (`127.0.0.1:<port>`) exposed by an active SSH tunnel
    /// forwarder. When set, [`ClickHouseSink`] routes all HTTP(S) traffic through this loopback
    /// listener while preserving the original `Host` header / TLS SNI hostname.
    pub tunnel_forward_addr: Option<SocketAddr>,
}

impl ClickHouseConfig {
    /// Construct a [`ClickHouseConfig`] with default batch budget, target insert size, timeout,
    /// dedup window, and in-flight flush concurrency.
    pub fn new(endpoint: impl Into<String>, database: impl Into<String>) -> Self {
        Self {
            endpoint: endpoint.into(),
            database: database.into(),
            insert_credentials: None,
            commit_credentials: None,
            post_commit_credentials: None,
            post_commit_sql_enabled: false,
            batch_budget_bytes: DEFAULT_BATCH_BUDGET_BYTES,
            target_insert_bytes: DEFAULT_TARGET_INSERT_BYTES,
            request_timeout: DEFAULT_REQUEST_TIMEOUT,
            non_replicated_deduplication_window: DEFAULT_DEDUP_WINDOW,
            max_in_flight_flushes: DEFAULT_MAX_IN_FLIGHT_FLUSHES,
            tunnel_forward_addr: None,
        }
    }

    /// Attach least-privilege credentials for [`Sink::write`] inserts.
    #[must_use]
    pub fn with_insert_credentials(mut self, credentials: ClickHouseCredentials) -> Self {
        self.insert_credentials = Some(credentials);
        self
    }

    /// Attach separate coordinator credentials for [`Sink::prepare`], [`Sink::commit`], and
    /// [`Sink::abort`].
    #[must_use]
    pub fn with_commit_credentials(mut self, credentials: ClickHouseCredentials) -> Self {
        self.commit_credentials = Some(credentials);
        self
    }

    /// Attach dedicated least-privilege credentials for [`Sink::execute_post_commit_sql`].
    #[must_use]
    pub fn with_post_commit_credentials(mut self, credentials: ClickHouseCredentials) -> Self {
        self.post_commit_credentials = Some(credentials);
        self
    }

    /// Enable or disable ClickHouse post-commit SQL execution (default `false`).
    #[must_use]
    pub const fn with_post_commit_sql_enabled(mut self, enabled: bool) -> Self {
        self.post_commit_sql_enabled = enabled;
        self
    }

    /// Override the maximum encoded Native block size cap in bytes.
    #[must_use]
    pub fn with_batch_budget_bytes(mut self, bytes: usize) -> Self {
        self.batch_budget_bytes = bytes;
        self
    }

    /// Override the target byte size for coalescing multiple encoded Native blocks per HTTP
    /// `INSERT` request.
    #[must_use]
    pub fn with_target_insert_bytes(mut self, bytes: usize) -> Self {
        self.target_insert_bytes = bytes;
        self
    }

    /// Override the per-request HTTP timeout.
    #[must_use]
    pub fn with_request_timeout(mut self, timeout: Duration) -> Self {
        self.request_timeout = timeout;
        self
    }

    /// Override the staging table `non_replicated_deduplication_window` setting.
    #[must_use]
    pub fn with_deduplication_window(mut self, window: u64) -> Self {
        self.non_replicated_deduplication_window = window;
        self
    }

    /// Override the maximum number of concurrent in-flight HTTP `INSERT` flushes per partition.
    #[must_use]
    pub fn with_max_in_flight_flushes(mut self, max_in_flight: usize) -> Self {
        self.max_in_flight_flushes = max_in_flight;
        self
    }

    /// Route all ClickHouse HTTP(S) traffic through an ephemeral loopback SSH tunnel forwarder.
    #[must_use]
    pub fn with_tunnel_forward_addr(mut self, forward_addr: SocketAddr) -> Self {
        self.tunnel_forward_addr = Some(forward_addr);
        self
    }
}

#[derive(Debug, Clone, Copy)]
enum CredentialRole {
    Insert,
    Commit,
    PostCommit,
}

fn current_commit_version_u64() -> u64 {
    let Ok(dur) = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH) else {
        return 1;
    };
    u64::try_from(dur.as_micros()).unwrap_or(u64::MAX).max(1)
}

fn validate_credentials_headers(creds: &ClickHouseCredentials) -> Result<()> {
    let _ = HeaderValue::from_str(&creds.username).map_err(|_| {
        Error::data(
            "ClickHouseSink::new",
            "ClickHouse username contains invalid header bytes",
        )
    })?;
    let _ = HeaderValue::from_str(creds.password.expose_secret().as_str()).map_err(|_| {
        Error::data(
            "ClickHouseSink::new",
            "ClickHouse password contains invalid header bytes",
        )
    })?;
    Ok(())
}

#[derive(Default)]
struct PendingPayload {
    payload: Vec<u8>,
    permit: Option<BudgetPermit>,
    rows: u64,
    bytes: u64,
}

impl PendingPayload {
    fn is_empty(&self) -> bool {
        self.payload.is_empty()
    }

    fn permit_bytes(&self) -> usize {
        self.permit.as_ref().map_or(0, BudgetPermit::bytes)
    }

    fn push_permit(&mut self, permit: BudgetPermit) -> Result<()> {
        match &mut self.permit {
            Some(existing) => existing.merge(permit),
            None => {
                self.permit = Some(permit);
                Ok(())
            }
        }
    }

    #[cfg(test)]
    async fn reserve_for_block(
        &mut self,
        ctx: &Ctx,
        block_bytes: usize,
        flush_threshold: usize,
    ) -> Result<()> {
        let mut in_flight = JoinSet::new();
        let mut totals = WriteTotals::default();
        self.reserve_for_block_with_in_flight(
            ctx,
            block_bytes,
            flush_threshold,
            &mut in_flight,
            &mut totals,
        )
        .await
    }

    async fn reserve_for_block_with_in_flight(
        &mut self,
        ctx: &Ctx,
        block_bytes: usize,
        flush_threshold: usize,
        in_flight: &mut JoinSet<Result<CompletedFlush>>,
        totals: &mut WriteTotals,
    ) -> Result<()> {
        let budget_capacity = ctx.budget().capacity();
        let required_len = self.payload.len().checked_add(block_bytes).ok_or_else(|| {
            Error::data(
                "sink-clickhouse::write",
                "coalesced payload length overflow",
            )
        })?;
        let single_block_flush = self.is_empty() && block_bytes >= flush_threshold;
        let max_budgeted_cap = if single_block_flush {
            block_bytes
        } else {
            flush_threshold.min(budget_capacity).max(required_len)
        };

        if self.is_empty() && flush_threshold < budget_capacity {
            // Acquire the full flush reservation atomically while holding 0 permits. Subsequent
            // blocks in this flush never block on `ctx.budget()`, eliminating hold-and-wait
            // deadlocks across concurrent partitions and bounded worker channels.
            let upfront = if single_block_flush {
                block_bytes
            } else {
                flush_threshold
            };
            let permit =
                acquire_cancellable_with_in_flight(ctx, upfront, in_flight, totals).await?;
            self.push_permit(permit)?;
        } else {
            // When `flush_threshold > budget_capacity` (tight worker budget; `write` rejects
            // `flush_threshold == budget_capacity` up front), acquire only the
            // mandatory bytes needed for `required_len`, plus any speculative doubling headroom
            // available without blocking (clamped to `budget_capacity`).
            let desired_cap = if self.payload.capacity() < required_len {
                if single_block_flush {
                    block_bytes
                } else {
                    self.payload
                        .capacity()
                        .saturating_mul(2)
                        .max(required_len)
                        .min(max_budgeted_cap)
                }
            } else {
                self.payload.capacity()
            };

            let required_extra = required_len.saturating_sub(self.permit_bytes());
            if required_extra > 0 {
                let permit =
                    acquire_cancellable_with_in_flight(ctx, required_extra, in_flight, totals)
                        .await?;
                self.push_permit(permit)?;
            }

            let speculative_extra = desired_cap.saturating_sub(self.permit_bytes());
            if speculative_extra > 0
                && let Some(extra_permit) = ctx.budget().try_acquire(speculative_extra)?
            {
                self.push_permit(extra_permit)?;
            }
        }

        if self.payload.capacity() < required_len {
            // Bounded geometric growth capped at both `max_budgeted_cap` and `self.permit_bytes()`
            // guarantees `payload.capacity() <= permit.bytes() <= budget_capacity` with O(N)
            // amortized copies and zero unbudgeted capacity overshoot.
            let target_cap = if single_block_flush {
                block_bytes
            } else {
                self.payload
                    .capacity()
                    .saturating_mul(2)
                    .max(required_len)
                    .min(max_budgeted_cap)
                    .min(self.permit_bytes())
            };
            self.payload
                .reserve_exact(target_cap.saturating_sub(self.payload.len()));
        }

        Ok(())
    }
}

impl Drop for PendingPayload {
    fn drop(&mut self) {
        // Free the heap buffer before releasing the ByteBudget permit so buffered memory is never
        // left unaccounted for during error, cancellation, or unwind cleanup.
        self.payload = Vec::new();
        self.permit = None;
    }
}

/// Reject a flush threshold equal to the worker [`ByteBudget`](unbak_core::ByteBudget) capacity.
///
/// With `flush_threshold == budget_capacity` the up-front flush reservation would claim the whole
/// budget. Any upstream producer that holds permits for queued batches (such as `WorkerRunner`'s
/// bounded channel) can only release them once this sink reads more input, so the reservation
/// would wait forever (hold-and-wait). Fail fast with a non-retryable error instead.
/// `flush_threshold < budget_capacity` keeps the up-front path and `flush_threshold >
/// budget_capacity` uses incremental reservation, so both stay allowed.
fn check_flush_threshold_fits_budget(flush_threshold: usize, budget_capacity: usize) -> Result<()> {
    if flush_threshold == budget_capacity {
        return Err(Error::data(
            "sink-clickhouse::write",
            format!(
                "flush threshold min(target_insert_bytes, batch_budget_bytes) ({flush_threshold}) \
                 must not equal the worker ByteBudget capacity ({budget_capacity}): reserving the \
                 whole budget up front deadlocks against upstream producers holding permits; size \
                 target_insert_bytes + (channel_capacity + 1) * max_batch_bytes <= budget capacity"
            ),
        ));
    }
    Ok(())
}

struct CompletedFlush {
    flush_idx: u64,
    rows: u64,
    bytes: u64,
    dedup_token: String,
}

#[derive(Default)]
struct WriteTotals {
    next_flush_idx: u64,
    rows_written: u64,
    bytes_written: u64,
    completed_artifacts: BTreeMap<u64, String>,
    checkpoint_tracker: Option<Arc<CheckpointTracker>>,
}

impl WriteTotals {
    fn from_checkpoint(
        checkpoint: Option<&PartitionCheckpoint>,
        tracker: Option<Arc<CheckpointTracker>>,
    ) -> Result<Self> {
        let fallback_reset = tracker.as_ref().is_some_and(|t| t.was_fallback_reset());
        if let Some(cp) = checkpoint
            && !fallback_reset
        {
            cp.validate()?;
            let mut completed_artifacts = BTreeMap::new();
            for (idx, artifact) in cp.staged_artifacts.iter().enumerate() {
                let seq = u64::try_from(idx).unwrap_or(u64::MAX);
                completed_artifacts.insert(seq, artifact.clone());
            }
            return Ok(Self {
                next_flush_idx: u64::try_from(cp.staged_artifacts.len()).unwrap_or(0),
                rows_written: cp.rows_processed,
                bytes_written: cp.bytes_processed,
                completed_artifacts,
                checkpoint_tracker: tracker,
            });
        }
        Ok(Self {
            checkpoint_tracker: tracker,
            ..Self::default()
        })
    }

    fn record_flush(
        &mut self,
        joined: std::result::Result<Result<CompletedFlush>, tokio::task::JoinError>,
    ) -> Result<()> {
        let completed = joined.map_err(|_| {
            Error::transient("sink-clickhouse::write", "in-flight insert task aborted")
        })??;
        self.rows_written = self
            .rows_written
            .checked_add(completed.rows)
            .ok_or_else(|| {
                Error::data("sink-clickhouse::write", "partition rows_written overflow")
            })?;
        self.bytes_written = self
            .bytes_written
            .checked_add(completed.bytes)
            .ok_or_else(|| {
                Error::data("sink-clickhouse::write", "partition bytes_written overflow")
            })?;
        if let Some(tracker) = &self.checkpoint_tracker {
            tracker.record_sequenced_sink_flush(
                completed.flush_idx,
                completed.rows,
                completed.bytes,
                completed.dedup_token.clone(),
            );
        }
        self.completed_artifacts
            .insert(completed.flush_idx, completed.dedup_token);
        Ok(())
    }

    fn into_artifact_ids(self) -> Vec<String> {
        self.completed_artifacts.into_values().collect()
    }
}

async fn acquire_cancellable_with_in_flight(
    ctx: &Ctx,
    bytes: usize,
    in_flight: &mut JoinSet<Result<CompletedFlush>>,
    totals: &mut WriteTotals,
) -> Result<BudgetPermit> {
    let acquire_fut = ctx.budget().acquire_cancellable(bytes, ctx.cancel());
    tokio::pin!(acquire_fut);

    loop {
        tokio::select! {
            biased;
            () = ctx.cancel().cancelled() => return Err(Error::Cancelled),
            Some(joined) = in_flight.join_next(), if !in_flight.is_empty() => {
                totals.record_flush(joined)?;
            }
            res = &mut acquire_fut => return res,
        }
    }
}

async fn drain_in_flight(
    ctx: &Ctx,
    in_flight: &mut JoinSet<Result<CompletedFlush>>,
    totals: &mut WriteTotals,
) -> Result<()> {
    while !in_flight.is_empty() {
        let joined = tokio::select! {
            biased;
            () = ctx.cancel().cancelled() => return Err(Error::Cancelled),
            Some(res) = in_flight.join_next() => res,
        };
        totals.record_flush(joined)?;
    }
    Ok(())
}

#[cfg(test)]
struct EncodingHook(Arc<dyn Fn() + Send + Sync>);

#[cfg(test)]
impl std::fmt::Debug for EncodingHook {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("EncodingHook(..)")
    }
}

enum BlockingEncodeOutcome {
    Appended {
        pending: PendingPayload,
    },
    FlushAndRetry {
        batch: RecordBatch,
        pending: PendingPayload,
    },
    NeedsReservation {
        batch: RecordBatch,
        pending: PendingPayload,
        block_bytes: usize,
        rows: u64,
    },
}

const ENCODER_WORKER_CHANNEL_CAPACITY: usize = 1;

struct EncoderWorkerState {
    mode: WriteMode,
    primary_key: Vec<String>,
    #[cfg(test)]
    encoding_hook: Option<Arc<dyn Fn() + Send + Sync>>,
}

enum EncoderCommand {
    AppendBounded {
        batch: RecordBatch,
        pending: PendingPayload,
        limit: usize,
        flush_threshold: usize,
        reply_tx: oneshot::Sender<Result<BlockingEncodeOutcome>>,
    },
    AppendPrepared {
        batch: RecordBatch,
        pending: PendingPayload,
        block_bytes: usize,
        rows: u64,
        reply_tx: oneshot::Sender<Result<PendingPayload>>,
    },
}

struct PersistentEncoderWorker {
    cmd_tx: Option<mpsc::Sender<EncoderCommand>>,
    join_handle: Option<tokio::task::JoinHandle<()>>,
}

impl PersistentEncoderWorker {
    fn spawn(
        state: EncoderWorkerState,
        #[cfg(test)] spawn_hook: Option<Arc<dyn Fn() + Send + Sync>>,
    ) -> Self {
        #[cfg(test)]
        if let Some(hook) = spawn_hook {
            hook();
        }
        let (cmd_tx, cmd_rx) = mpsc::channel(ENCODER_WORKER_CHANNEL_CAPACITY);
        let join_handle = tokio::task::spawn_blocking(move || {
            run_native_encoder_worker(&state, cmd_rx);
        });
        Self {
            cmd_tx: Some(cmd_tx),
            join_handle: Some(join_handle),
        }
    }

    async fn append_bounded(
        &self,
        batch: RecordBatch,
        pending: PendingPayload,
        limit: usize,
        flush_threshold: usize,
    ) -> Result<BlockingEncodeOutcome> {
        let cmd_tx = self.cmd_tx.as_ref().ok_or_else(|| {
            Error::transient(
                "sink-clickhouse::write",
                "native encoder worker channel closed",
            )
        })?;
        let (reply_tx, reply_rx) = oneshot::channel();
        let cmd = EncoderCommand::AppendBounded {
            batch,
            pending,
            limit,
            flush_threshold,
            reply_tx,
        };
        if cmd_tx.send(cmd).await.is_err() {
            return Err(Error::transient(
                "sink-clickhouse::write",
                "native encoder worker channel closed",
            ));
        }
        reply_rx.await.map_err(|_| {
            Error::transient("sink-clickhouse::write", "native encoder task aborted")
        })?
    }

    async fn append_prepared(
        &self,
        batch: RecordBatch,
        pending: PendingPayload,
        block_bytes: usize,
        rows: u64,
    ) -> Result<PendingPayload> {
        let cmd_tx = self.cmd_tx.as_ref().ok_or_else(|| {
            Error::transient(
                "sink-clickhouse::write",
                "native encoder worker channel closed",
            )
        })?;
        let (reply_tx, reply_rx) = oneshot::channel();
        let cmd = EncoderCommand::AppendPrepared {
            batch,
            pending,
            block_bytes,
            rows,
            reply_tx,
        };
        if cmd_tx.send(cmd).await.is_err() {
            return Err(Error::transient(
                "sink-clickhouse::write",
                "native encoder worker channel closed",
            ));
        }
        reply_rx.await.map_err(|_| {
            Error::transient("sink-clickhouse::write", "native encoder task aborted")
        })?
    }

    async fn shutdown_async(mut self) {
        drop(self.cmd_tx.take());
        if let Some(handle) = self.join_handle.take() {
            let _ = handle.await;
        }
    }
}

fn run_native_encoder_worker(
    state: &EncoderWorkerState,
    mut cmd_rx: mpsc::Receiver<EncoderCommand>,
) {
    let mut schema_cache: Option<CachedNativeSchema> = None;

    while let Some(cmd) = cmd_rx.blocking_recv() {
        match cmd {
            EncoderCommand::AppendBounded {
                batch,
                pending,
                limit,
                flush_threshold,
                reply_tx,
            } => {
                let res = handle_append_bounded(
                    state,
                    &mut schema_cache,
                    batch,
                    pending,
                    limit,
                    flush_threshold,
                );
                if reply_tx.send(res).is_err() {
                    break;
                }
            }
            EncoderCommand::AppendPrepared {
                batch,
                pending,
                block_bytes,
                rows,
                reply_tx,
            } => {
                let res = handle_append_prepared(
                    state,
                    &mut schema_cache,
                    batch,
                    pending,
                    block_bytes,
                    rows,
                );
                if reply_tx.send(res).is_err() {
                    break;
                }
            }
        }
    }
}

fn ensure_cached_schema<'a>(
    schema_cache: &'a mut Option<CachedNativeSchema>,
    batch: &RecordBatch,
    state: &EncoderWorkerState,
) -> Result<&'a CachedNativeSchema> {
    let needs_prepare = schema_cache
        .as_ref()
        .is_none_or(|cached| !cached.matches(batch.schema_ref()));
    if needs_prepare {
        *schema_cache = Some(CachedNativeSchema::prepare(
            batch.schema_ref(),
            state.mode,
            &state.primary_key,
        )?);
    }
    schema_cache.as_ref().ok_or_else(|| {
        Error::bug("ClickHouse native encoder worker missing cached schema after prepare")
    })
}

fn handle_append_bounded(
    state: &EncoderWorkerState,
    schema_cache: &mut Option<CachedNativeSchema>,
    batch: RecordBatch,
    mut pending: PendingPayload,
    limit: usize,
    flush_threshold: usize,
) -> Result<BlockingEncodeOutcome> {
    let cached_schema = ensure_cached_schema(schema_cache, &batch, state)?;
    #[cfg(test)]
    if let Some(hook) = &state.encoding_hook {
        hook();
    }

    let bounded = if limit > pending.payload.len() {
        cached_schema.append_batch_bounded(&batch, &mut pending.payload, limit)?
    } else {
        AppendBoundedOutcome::LimitExceeded
    };

    match bounded {
        AppendBoundedOutcome::Appended {
            bytes_written,
            rows,
        } => {
            let block_bytes_u64 = u64::try_from(bytes_written).map_err(|_| {
                Error::data("sink-clickhouse::write", "encoded block length exceeds u64")
            })?;
            pending.rows = pending.rows.checked_add(rows).ok_or_else(|| {
                Error::data("sink-clickhouse::write", "partition rows_written overflow")
            })?;
            pending.bytes = pending.bytes.checked_add(block_bytes_u64).ok_or_else(|| {
                Error::data("sink-clickhouse::write", "partition bytes_written overflow")
            })?;
            Ok(BlockingEncodeOutcome::Appended { pending })
        }
        AppendBoundedOutcome::LimitExceeded => {
            if !pending.is_empty() && limit == flush_threshold {
                Ok(BlockingEncodeOutcome::FlushAndRetry { batch, pending })
            } else {
                let prepared = PreparedNativeBlock::prepare_with_schema(&batch, cached_schema)?;
                let block_bytes = prepared.encoded_bytes();
                let rows = prepared.rows();
                Ok(BlockingEncodeOutcome::NeedsReservation {
                    batch,
                    pending,
                    block_bytes,
                    rows,
                })
            }
        }
    }
}

fn handle_append_prepared(
    state: &EncoderWorkerState,
    schema_cache: &mut Option<CachedNativeSchema>,
    batch: RecordBatch,
    mut pending: PendingPayload,
    block_bytes: usize,
    rows: u64,
) -> Result<PendingPayload> {
    let cached_schema = ensure_cached_schema(schema_cache, &batch, state)?;
    let block_bytes_u64 = u64::try_from(block_bytes)
        .map_err(|_| Error::data("sink-clickhouse::write", "encoded block length exceeds u64"))?;
    let prepared =
        PreparedNativeBlock::from_prepared_parts(&batch, cached_schema, block_bytes, rows)?;
    prepared.append_to(&mut pending.payload)?;
    pending.rows = pending
        .rows
        .checked_add(rows)
        .ok_or_else(|| Error::data("sink-clickhouse::write", "partition rows_written overflow"))?;
    pending.bytes = pending
        .bytes
        .checked_add(block_bytes_u64)
        .ok_or_else(|| Error::data("sink-clickhouse::write", "partition bytes_written overflow"))?;
    Ok(pending)
}

#[derive(Debug, Clone)]
struct StageMeta {
    primary_key: Vec<String>,
    database: String,
    target_table: String,
    columns: Vec<String>,
    has_explicit_version: bool,
}

/// Partition-aware ClickHouse [`Sink`] writing `FORMAT Native` blocks into a per-run staging
/// table and publishing atomically via `EXCHANGE TABLES`.
#[derive(Debug)]
pub struct ClickHouseSink {
    config: ClickHouseConfig,
    base_url: Url,
    client: Client,
    type_mapper: ClickHouseTypeMapper,
    stages: RwLock<HashMap<String, StageMeta>>,
    #[cfg(test)]
    encoding_hook: Option<EncodingHook>,
    #[cfg(test)]
    worker_spawn_hook: Option<EncodingHook>,
}

impl ClickHouseSink {
    /// Construct and validate a new [`ClickHouseSink`].
    ///
    /// # Errors
    /// Returns [`Error::InvalidInput`] if `endpoint` is not a valid `http://` or `https://` URL
    /// without embedded userinfo, `database` fails identifier validation, `batch_budget_bytes` or
    /// `target_insert_bytes` is zero or exceeds [`MAX_BUDGET_CAPACITY`], `max_in_flight_flushes`
    /// is zero, or any configured credential contains invalid HTTP header bytes.
    pub fn new(mut config: ClickHouseConfig) -> Result<Self> {
        let mut base_url = Url::parse(&config.endpoint).map_err(|_| {
            Error::data(
                "ClickHouseSink::new",
                "endpoint must be a valid http or https URL",
            )
        })?;
        match base_url.scheme() {
            "http" | "https" => {}
            _ => {
                return Err(Error::data(
                    "ClickHouseSink::new",
                    "endpoint URL scheme must be http or https",
                ));
            }
        }
        if base_url.host_str().is_none() {
            return Err(Error::data(
                "ClickHouseSink::new",
                "endpoint URL must include a host",
            ));
        }
        if !base_url.username().is_empty() || base_url.password().is_some() {
            return Err(Error::data(
                "ClickHouseSink::new",
                "endpoint URL must not embed credentials; use ClickHouseCredentials instead",
            ));
        }
        if base_url.query().is_some() || base_url.fragment().is_some() {
            return Err(Error::data(
                "ClickHouseSink::new",
                "endpoint URL must not contain query parameters or fragments",
            ));
        }

        validate_ident(&config.database, "database")?;
        let _ = quote_ident(&config.database)?;

        if config.batch_budget_bytes == 0 || config.batch_budget_bytes > MAX_BUDGET_CAPACITY {
            return Err(Error::data(
                "ClickHouseSink::new",
                format!(
                    "batch_budget_bytes ({}) must be in 1..={MAX_BUDGET_CAPACITY}",
                    config.batch_budget_bytes
                ),
            ));
        }

        if config.target_insert_bytes == 0 || config.target_insert_bytes > MAX_BUDGET_CAPACITY {
            return Err(Error::data(
                "ClickHouseSink::new",
                format!(
                    "target_insert_bytes ({}) must be in 1..={MAX_BUDGET_CAPACITY}",
                    config.target_insert_bytes
                ),
            ));
        }
        config.target_insert_bytes = config.target_insert_bytes.min(config.batch_budget_bytes);

        if config.max_in_flight_flushes == 0 {
            return Err(Error::data(
                "ClickHouseSink::new",
                "max_in_flight_flushes must be at least 1",
            ));
        }

        if let Some(creds) = &config.insert_credentials {
            validate_credentials_headers(creds)?;
        }
        if let Some(creds) = &config.commit_credentials {
            validate_credentials_headers(creds)?;
        }
        if let Some(creds) = &config.post_commit_credentials {
            validate_credentials_headers(creds)?;
        }

        let mut client_builder = Client::builder()
            .timeout(config.request_timeout)
            .redirect(Policy::none());

        if let Some(forward_addr) = config.tunnel_forward_addr {
            client_builder = client_builder.no_proxy();
            let orig_host = base_url
                .host_str()
                .ok_or_else(|| {
                    Error::data("ClickHouseSink::new", "endpoint URL must include a host")
                })?
                .to_owned();
            let orig_port = base_url.port_or_known_default().unwrap_or(8123);
            let unbracketed = orig_host
                .strip_prefix('[')
                .and_then(|s| s.strip_suffix(']'))
                .unwrap_or(&orig_host);
            if base_url.scheme() == "https" && unbracketed.parse::<IpAddr>().is_err() {
                client_builder = client_builder.resolve(unbracketed, forward_addr);
                base_url.set_port(Some(forward_addr.port())).map_err(|()| {
                    Error::data(
                        "ClickHouseSink::new",
                        "failed to configure SSH tunnel forwarder port on endpoint URL",
                    )
                })?;
            } else {
                let host_header = format!("{orig_host}:{orig_port}");
                let mut headers = HeaderMap::new();
                if let Ok(val) = HeaderValue::from_str(&host_header) {
                    headers.insert(HOST, val);
                }
                client_builder = client_builder.default_headers(headers);
                let forward_host = match forward_addr.ip() {
                    IpAddr::V4(v4) => v4.to_string(),
                    IpAddr::V6(v6) => format!("[{v6}]"),
                };
                base_url.set_host(Some(&forward_host)).map_err(|_| {
                    Error::data(
                        "ClickHouseSink::new",
                        "failed to configure SSH tunnel forwarder host on endpoint URL",
                    )
                })?;
                base_url.set_port(Some(forward_addr.port())).map_err(|()| {
                    Error::data(
                        "ClickHouseSink::new",
                        "failed to configure SSH tunnel forwarder port on endpoint URL",
                    )
                })?;
            }
        }

        let client = client_builder
            .build()
            .map_err(|_| Error::transient("ClickHouseSink::new", "failed to build HTTP client"))?;

        Ok(Self {
            config,
            base_url,
            client,
            type_mapper: ClickHouseTypeMapper,
            stages: RwLock::new(HashMap::new()),
            #[cfg(test)]
            encoding_hook: None,
            #[cfg(test)]
            worker_spawn_hook: None,
        })
    }

    #[cfg(test)]
    fn with_encoding_hook(mut self, hook: Arc<dyn Fn() + Send + Sync>) -> Self {
        self.encoding_hook = Some(EncodingHook(hook));
        self
    }

    #[cfg(test)]
    fn with_worker_spawn_hook(mut self, hook: Arc<dyn Fn() + Send + Sync>) -> Self {
        self.worker_spawn_hook = Some(EncodingHook(hook));
        self
    }

    fn ensure_encoder_worker<'a>(
        &self,
        worker: &'a mut Option<PersistentEncoderWorker>,
        handle: &StageHandle,
    ) -> &'a PersistentEncoderWorker {
        worker.get_or_insert_with(|| {
            PersistentEncoderWorker::spawn(
                EncoderWorkerState {
                    mode: handle.mode,
                    primary_key: self.lookup_stage_pk(&handle.stage_id),
                    #[cfg(test)]
                    encoding_hook: self.encoding_hook.as_ref().map(|h| Arc::clone(&h.0)),
                },
                #[cfg(test)]
                self.worker_spawn_hook.as_ref().map(|h| Arc::clone(&h.0)),
            )
        })
    }

    /// Borrow the sink's configuration.
    pub fn config(&self) -> &ClickHouseConfig {
        &self.config
    }

    /// Resolve a [`TableId`] and optional [`DestinationNamingConfig`] into validated ClickHouse
    /// `(database, table)` identifiers using the shared `unbak-core` naming resolver.
    ///
    /// # Errors
    /// Returns [`Error::InvalidInput`] if the naming config or resolved identifiers fail strict
    /// SQL identifier validation or exceed `MAX_IDENT_LEN`.
    pub fn resolve_database_and_table(
        &self,
        table: &TableId,
        naming: Option<&DestinationNamingConfig>,
    ) -> Result<ResolvedDestination> {
        let resolved = resolve_destination_target(
            table,
            naming,
            &self.config.database,
            DestinationSinkKind::ClickHouse,
        )?;
        validate_ident(&resolved.namespace, "database")?;
        validate_ident(&resolved.table, "table")?;
        Ok(resolved)
    }

    /// Derive the deterministic staging table name `<__unbak_stage_<run_id>_<table>>` for a run.
    ///
    /// # Errors
    /// Returns [`Error::InvalidInput`] if `run_id` or `target_table` produces an invalid
    /// ClickHouse identifier.
    pub fn stage_table_name(&self, run_id: &RunId, target_table: &str) -> Result<String> {
        validate_ident(target_table, "table")?;
        let sanitized_run = sanitize_run_id_segment(run_id.as_str())?;
        let stage = format!("__unbak_stage_{sanitized_run}_{target_table}");
        validate_ident(&stage, "stage_table")?;
        Ok(stage)
    }

    fn credentials_for(
        &self,
        role: CredentialRole,
        context: &'static str,
    ) -> Result<Option<&ClickHouseCredentials>> {
        match role {
            CredentialRole::Insert => Ok(self.config.insert_credentials.as_ref()),
            CredentialRole::Commit => Ok(self
                .config
                .commit_credentials
                .as_ref()
                .or(self.config.insert_credentials.as_ref())),
            CredentialRole::PostCommit => {
                if let Some(creds) = self.config.post_commit_credentials.as_ref() {
                    Ok(Some(creds))
                } else if self.config.commit_credentials.is_some()
                    || self.config.insert_credentials.is_some()
                {
                    Err(Error::data(
                        context,
                        "ClickHouse post-commit SQL requires dedicated least-privilege post_commit_credentials",
                    ))
                } else {
                    Ok(None)
                }
            }
        }
    }

    fn apply_auth_headers(
        &self,
        mut req: reqwest::RequestBuilder,
        role: CredentialRole,
        context: &'static str,
    ) -> Result<reqwest::RequestBuilder> {
        if let Some(creds) = self.credentials_for(role, context)? {
            let user_val = HeaderValue::from_str(&creds.username).map_err(|_| {
                Error::data(context, "ClickHouse username contains invalid header bytes")
            })?;
            let mut key_val = HeaderValue::from_str(creds.password.expose_secret().as_str())
                .map_err(|_| {
                    Error::data(context, "ClickHouse password contains invalid header bytes")
                })?;
            key_val.set_sensitive(true);
            req = req
                .header(HEADER_CH_USER.clone(), user_val)
                .header(HEADER_CH_KEY.clone(), key_val);
        }
        Ok(req)
    }

    fn build_insert_base_url(&self, database: &str, stage_table: &str) -> Result<Url> {
        let quoted_db = quote_ident(database)?;
        let quoted_stage = quote_ident(stage_table)?;
        let insert_query = format!("INSERT INTO {quoted_db}.{quoted_stage} FORMAT Native");
        let mut url = self.base_url.clone();
        url.query_pairs_mut()
            .append_pair("database", database)
            .append_pair("query", &insert_query);
        Ok(url)
    }

    async fn execute_ddl(
        &self,
        ctx: &Ctx,
        database: &str,
        sql: String,
        role: CredentialRole,
        context: &'static str,
        observe_cancel: bool,
    ) -> Result<()> {
        if observe_cancel && ctx.is_cancelled() {
            return Err(Error::Cancelled);
        }

        let mut url = self.base_url.clone();
        url.query_pairs_mut().append_pair("database", database);

        let req = self.apply_auth_headers(self.client.post(url).body(sql), role, context)?;

        let response = if observe_cancel {
            tokio::select! {
                biased;
                () = ctx.cancel().cancelled() => return Err(Error::Cancelled),
                res = req.send() => res,
            }
        } else {
            req.send().await
        }
        .map_err(|err| classify_transport_error(context, &err))?;

        check_http_response_for_role(context, response, database, role).await
    }

    fn build_insert_request(
        &self,
        insert_base_url: &Url,
        dedup_token: &str,
        payload: Vec<u8>,
    ) -> Result<reqwest::Request> {
        let context = "sink-clickhouse::write";
        let mut url = insert_base_url.clone();
        url.query_pairs_mut()
            .append_pair("insert_deduplication_token", dedup_token);

        let req = self.apply_auth_headers(
            self.client
                .post(url)
                .header(
                    CONTENT_TYPE,
                    HeaderValue::from_static("application/octet-stream"),
                )
                .body(payload),
            CredentialRole::Insert,
            context,
        )?;

        req.build()
            .map_err(|err| classify_transport_error(context, &err))
    }

    #[cfg(test)]
    async fn post_native_block(
        &self,
        ctx: &Ctx,
        insert_base_url: &Url,
        dedup_token: &str,
        payload: Vec<u8>,
    ) -> Result<()> {
        if ctx.is_cancelled() {
            return Err(Error::Cancelled);
        }
        let request = self.build_insert_request(insert_base_url, dedup_token, payload)?;
        execute_insert_request(&self.client, ctx.cancel(), request, &self.config.database).await
    }

    #[expect(clippy::too_many_arguments)]
    async fn dispatch_pending_payload(
        &self,
        ctx: &Ctx,
        database: &str,
        insert_base_url: &Url,
        part_hex: &str,
        pending: &mut PendingPayload,
        in_flight: &mut JoinSet<Result<CompletedFlush>>,
        totals: &mut WriteTotals,
    ) -> Result<()> {
        while in_flight.len() >= self.config.max_in_flight_flushes {
            let joined = tokio::select! {
                biased;
                () = ctx.cancel().cancelled() => return Err(Error::Cancelled),
                Some(res) = in_flight.join_next() => res,
            };
            totals.record_flush(joined)?;
        }

        if ctx.is_cancelled() {
            return Err(Error::Cancelled);
        }

        let body = std::mem::take(&mut pending.payload);
        let mut permit = pending.permit.take();
        if let Some(p) = permit.as_mut() {
            let excess = p.bytes().saturating_sub(body.capacity());
            if excess > 0 {
                let _ = p.release(excess);
            }
        }
        let flushed_rows = std::mem::take(&mut pending.rows);
        let flushed_bytes = std::mem::take(&mut pending.bytes);
        let flush_idx = totals.next_flush_idx;
        totals.next_flush_idx = totals.next_flush_idx.checked_add(1).ok_or_else(|| {
            Error::data("sink-clickhouse::write", "partition flush index overflow")
        })?;
        let dedup_token = format!("{part_hex}-{flush_idx}");

        // Build the authenticated `reqwest::Request` per flush before spawning so plaintext
        // credentials are never cached in unzeroized `HeaderValue` fields.
        let request = self.build_insert_request(insert_base_url, &dedup_token, body)?;
        let client = self.client.clone();
        let cancel = ctx.cancel().clone();
        let target_db = database.to_owned();

        in_flight.spawn(async move {
            let post_res = execute_insert_request(&client, &cancel, request, &target_db).await;
            drop(permit);
            post_res?;
            Ok(CompletedFlush {
                flush_idx,
                rows: flushed_rows,
                bytes: flushed_bytes,
                dedup_token,
            })
        });

        Ok(())
    }

    #[expect(clippy::too_many_arguments)]
    async fn write_inner(
        &self,
        ctx: &Ctx,
        handle: &StageHandle,
        part: &Partition,
        mut batches: SendableBatchStream,
        checkpoint: Option<&PartitionCheckpoint>,
        in_flight: &mut JoinSet<Result<CompletedFlush>>,
        worker: &mut Option<PersistentEncoderWorker>,
    ) -> Result<PartitionWrite> {
        if ctx.is_cancelled() {
            return Err(Error::Cancelled);
        }
        validate_ident(&handle.stage_id, "stage_table")?;

        let target_db = self.resolve_handle_database(handle)?;
        let insert_base_url = self.build_insert_base_url(&target_db, &handle.stage_id)?;
        let part_hex = part.id.to_hex();
        let budget_capacity = ctx.budget().capacity();
        // Flush boundaries depend solely on fixed sink configuration and input blocks (never on
        // worker budget capacity or runtime contention) so retries emit identical payloads and
        // `insert_deduplication_token`s (ADR 0010).
        let flush_threshold = self
            .config
            .target_insert_bytes
            .min(self.config.batch_budget_bytes);
        check_flush_threshold_fits_budget(flush_threshold, budget_capacity)?;

        let mut totals =
            WriteTotals::from_checkpoint(checkpoint, ctx.checkpoint_tracker().cloned())?;
        let mut pending = PendingPayload::default();

        loop {
            let next_item = loop {
                tokio::select! {
                    biased;
                    () = ctx.cancel().cancelled() => return Err(Error::Cancelled),
                    Some(joined) = in_flight.join_next(), if !in_flight.is_empty() => {
                        totals.record_flush(joined)?;
                    }
                    item = batches.next() => break item,
                }
            };

            let Some(batch_result) = next_item else {
                break;
            };
            let batch = batch_result?;
            if batch.num_rows() == 0 {
                continue;
            }

            let mut batch_opt = Some(batch);
            while let Some(batch) = batch_opt.take() {
                if ctx.is_cancelled() {
                    return Err(Error::Cancelled);
                }

                if pending.is_empty() && flush_threshold < budget_capacity {
                    // Acquire the full flush reservation atomically while holding 0 permits before
                    // sending to the blocking worker, so coalesced batches encode in a single
                    // round trip without hold-and-wait across concurrent partitions.
                    let permit = acquire_cancellable_with_in_flight(
                        ctx,
                        flush_threshold,
                        in_flight,
                        &mut totals,
                    )
                    .await?;
                    pending.push_permit(permit)?;
                }

                let limit = flush_threshold.min(pending.permit_bytes());
                // Move `batch`, `pending.payload`, and `pending.permit` into the persistent
                // blocking worker so cancelling or dropping this future never releases permits
                // while the blocking thread holds memory.
                let outcome = self
                    .ensure_encoder_worker(worker, handle)
                    .append_bounded(batch, pending, limit, flush_threshold)
                    .await?;

                match outcome {
                    BlockingEncodeOutcome::Appended { pending: updated } => {
                        pending = updated;
                    }
                    BlockingEncodeOutcome::FlushAndRetry {
                        batch,
                        pending: updated,
                    } => {
                        pending = updated;
                        if ctx.is_cancelled() {
                            return Err(Error::Cancelled);
                        }
                        self.dispatch_pending_payload(
                            ctx,
                            &target_db,
                            &insert_base_url,
                            &part_hex,
                            &mut pending,
                            in_flight,
                            &mut totals,
                        )
                        .await?;
                        batch_opt = Some(batch);
                        continue;
                    }
                    BlockingEncodeOutcome::NeedsReservation {
                        batch,
                        pending: updated,
                        block_bytes,
                        rows,
                    } => {
                        pending = updated;

                        if ctx.is_cancelled() {
                            return Err(Error::Cancelled);
                        }

                        if block_bytes > self.config.batch_budget_bytes {
                            return Err(Error::BudgetExceeded {
                                requested: block_bytes,
                                capacity: self.config.batch_budget_bytes,
                            });
                        }
                        if block_bytes > budget_capacity {
                            return Err(Error::BudgetExceeded {
                                requested: block_bytes,
                                capacity: budget_capacity,
                            });
                        }

                        let combined = pending.payload.len().checked_add(block_bytes);
                        let would_exceed = combined.is_none_or(|total| total > flush_threshold);
                        if !pending.is_empty() && would_exceed {
                            self.dispatch_pending_payload(
                                ctx,
                                &target_db,
                                &insert_base_url,
                                &part_hex,
                                &mut pending,
                                in_flight,
                                &mut totals,
                            )
                            .await?;
                        } else if let Some(total) = combined
                            && total > budget_capacity
                        {
                            // Fail fast rather than self-deadlocking when a deterministic
                            // coalesced flush exceeds the worker's ByteBudget capacity.
                            return Err(Error::BudgetExceeded {
                                requested: total,
                                capacity: budget_capacity,
                            });
                        }

                        if pending.is_empty() && pending.permit.is_some() {
                            // Release any partial upfront `flush_threshold` permit before
                            // acquiring `block_bytes` atomically so concurrent partitions cannot
                            // enter hold-and-wait deadlock. Free `payload` before dropping the
                            // permit so capacity stays accounted for.
                            pending.payload = Vec::new();
                            pending.permit = None;
                        }

                        if flush_threshold > budget_capacity {
                            // Drain in-flight flushes before entering the tight-budget incremental
                            // reservation path so held in-flight permits cannot contend with
                            // incremental growth.
                            drain_in_flight(ctx, in_flight, &mut totals).await?;
                        }

                        pending
                            .reserve_for_block_with_in_flight(
                                ctx,
                                block_bytes,
                                flush_threshold,
                                in_flight,
                                &mut totals,
                            )
                            .await?;

                        pending = self
                            .ensure_encoder_worker(worker, handle)
                            .append_prepared(batch, pending, block_bytes, rows)
                            .await?;
                    }
                }

                if ctx.is_cancelled() {
                    return Err(Error::Cancelled);
                }

                if pending.payload.len() >= flush_threshold {
                    self.dispatch_pending_payload(
                        ctx,
                        &target_db,
                        &insert_base_url,
                        &part_hex,
                        &mut pending,
                        in_flight,
                        &mut totals,
                    )
                    .await?;
                }
            }
        }

        if !pending.is_empty() {
            self.dispatch_pending_payload(
                ctx,
                &target_db,
                &insert_base_url,
                &part_hex,
                &mut pending,
                in_flight,
                &mut totals,
            )
            .await?;
        }

        drain_in_flight(ctx, in_flight, &mut totals).await?;

        let rows_written = totals.rows_written;
        let bytes_written = totals.bytes_written;
        let artifact_ids = totals.into_artifact_ids();

        tracing::debug!(
            run_id = %ctx.run_id(),
            stage_table = %handle.stage_id,
            partition_id = %part_hex,
            rows_written,
            bytes_written,
            flushes = artifact_ids.len(),
            "completed ClickHouse partition write"
        );

        Ok(PartitionWrite {
            partition_id: part.id,
            rows_written,
            bytes_written,
            artifact_ids,
        })
    }

    fn record_stage_meta(&self, stage_id: String, meta: StageMeta) {
        if let Ok(mut guard) = self.stages.write() {
            guard.insert(stage_id, meta);
        }
    }

    fn lookup_stage_pk(&self, stage_id: &str) -> Vec<String> {
        self.stages
            .read()
            .ok()
            .and_then(|guard| guard.get(stage_id).map(|m| m.primary_key.clone()))
            .unwrap_or_default()
    }

    fn resolve_handle_database(&self, handle: &StageHandle) -> Result<String> {
        if let Some(db) = self
            .stages
            .read()
            .ok()
            .and_then(|guard| guard.get(&handle.stage_id).map(|m| m.database.clone()))
        {
            validate_ident(&db, "database")?;
            return Ok(db);
        }
        let db = if handle.target_table.schema.is_empty() {
            self.config.database.clone()
        } else {
            handle.target_table.schema.clone()
        };
        validate_ident(&db, "database")?;
        Ok(db)
    }

    fn resolve_handle_target(&self, handle: &StageHandle) -> Result<(String, String)> {
        if let Some((db, table)) = self.stages.read().ok().and_then(|guard| {
            guard
                .get(&handle.stage_id)
                .map(|m| (m.database.clone(), m.target_table.clone()))
        }) {
            validate_ident(&db, "database")?;
            validate_ident(&table, "table")?;
            return Ok((db, table));
        }
        let db = if handle.target_table.schema.is_empty() {
            self.config.database.clone()
        } else {
            handle.target_table.schema.clone()
        };
        validate_ident(&db, "database")?;
        validate_ident(&handle.target_table.name, "table")?;
        Ok((db, handle.target_table.name.clone()))
    }

    fn remove_stage_meta(&self, stage_id: &str) {
        if let Ok(mut guard) = self.stages.write() {
            guard.remove(stage_id);
        }
    }
}

#[async_trait]
impl Sink for ClickHouseSink {
    fn kind(&self) -> &'static str {
        "clickhouse"
    }

    async fn prepare(
        &self,
        ctx: &Ctx,
        schema: &TargetSchema,
        mode: WriteMode,
    ) -> Result<StageHandle> {
        if ctx.is_cancelled() {
            return Err(Error::Cancelled);
        }

        let resolved =
            self.resolve_database_and_table(&schema.table, schema.destination_naming.as_ref())?;
        let target_db = resolved.namespace;
        let target_table = resolved.table;
        let stage_table = self.stage_table_name(ctx.run_id(), &target_table)?;

        let target_ddl = build_create_table_ddl(&target_db, &target_table, schema, mode)?;
        let dedup_window = (self.config.non_replicated_deduplication_window > 0)
            .then_some(self.config.non_replicated_deduplication_window);
        let stage_ddl =
            build_stage_table_ddl(&target_db, &stage_table, schema, mode, dedup_window)?;

        let quoted_db = quote_ident(&target_db)?;
        let quoted_stage = quote_ident(&stage_table)?;
        let drop_stage_sql = format!("DROP TABLE IF EXISTS {quoted_db}.{quoted_stage}");

        tracing::info!(
            run_id = %ctx.run_id(),
            database = %target_db,
            target_table = %target_table,
            stage_table = %stage_table,
            mode = ?mode,
            "preparing ClickHouse target and staging tables"
        );

        self.execute_ddl(
            ctx,
            &target_db,
            target_ddl,
            CredentialRole::Commit,
            "sink-clickhouse::prepare",
            true,
        )
        .await?;
        self.execute_ddl(
            ctx,
            &target_db,
            drop_stage_sql,
            CredentialRole::Commit,
            "sink-clickhouse::prepare",
            true,
        )
        .await?;
        self.execute_ddl(
            ctx,
            &target_db,
            stage_ddl,
            CredentialRole::Commit,
            "sink-clickhouse::prepare",
            true,
        )
        .await?;

        let columns: Vec<String> = schema
            .arrow_schema
            .fields()
            .iter()
            .map(|f| f.name().clone())
            .collect();
        let has_explicit_version = columns.iter().any(|c| c == "_version");

        self.record_stage_meta(
            stage_table.clone(),
            StageMeta {
                primary_key: schema.primary_key.clone(),
                database: target_db.clone(),
                target_table: target_table.clone(),
                columns,
                has_explicit_version,
            },
        );

        Ok(StageHandle {
            stage_id: stage_table,
            target_table: TableId::new(target_db, target_table),
            mode,
        })
    }

    async fn write(
        &self,
        ctx: &Ctx,
        handle: &StageHandle,
        part: &Partition,
        batches: SendableBatchStream,
    ) -> Result<PartitionWrite> {
        let checkpoint = ctx
            .checkpoint_tracker()
            .and_then(|tracker| tracker.initial_checkpoint());
        let mut in_flight = JoinSet::new();
        let mut worker: Option<PersistentEncoderWorker> = None;
        let result = self
            .write_inner(
                ctx,
                handle,
                part,
                batches,
                checkpoint.as_ref(),
                &mut in_flight,
                &mut worker,
            )
            .await;
        if let Some(worker) = worker.take() {
            worker.shutdown_async().await;
        }
        if result.is_err() {
            in_flight.shutdown().await;
        }
        result
    }

    async fn commit(
        &self,
        ctx: &Ctx,
        handle: StageHandle,
        writes: Vec<PartitionWrite>,
    ) -> Result<CommitInfo> {
        let tally = validate_commit_writes(ctx, &writes, "sink-clickhouse::commit")?;

        let (target_db, target_table) = self.resolve_handle_target(&handle)?;
        validate_ident(&handle.stage_id, "stage_table")?;

        let quoted_db = quote_ident(&target_db)?;
        let quoted_target = quote_ident(&target_table)?;
        let quoted_stage = quote_ident(&handle.stage_id)?;
        let drop_old_sql = format!("DROP TABLE IF EXISTS {quoted_db}.{quoted_stage}");

        let (commit_sql, commit_prefix, log_msg) = match handle.mode {
            WriteMode::Incremental => {
                let stage_meta = self
                    .stages
                    .read()
                    .ok()
                    .and_then(|guard| guard.get(&handle.stage_id).cloned());
                let commit_version = current_commit_version_u64();
                let sql = match stage_meta {
                    Some(meta) if !meta.columns.is_empty() && !meta.has_explicit_version => {
                        let quoted_cols: Vec<String> = meta
                            .columns
                            .iter()
                            .map(|c| quote_ident(c))
                            .collect::<Result<Vec<_>>>()?;
                        let cols_csv = quoted_cols.join(", ");
                        format!(
                            "INSERT INTO {quoted_db}.{quoted_target} ({cols_csv}, `_version`) SELECT {cols_csv}, {commit_version} FROM {quoted_db}.{quoted_stage}"
                        )
                    }
                    _ => format!(
                        "INSERT INTO {quoted_db}.{quoted_target} SELECT * FROM {quoted_db}.{quoted_stage}"
                    ),
                };
                (
                    sql,
                    "ch-incremental",
                    "appending ClickHouse incremental delta batch into ReplacingMergeTree target",
                )
            }
            WriteMode::FullRefreshAppend => {
                let stage_meta = self
                    .stages
                    .read()
                    .ok()
                    .and_then(|guard| guard.get(&handle.stage_id).cloned());
                let sql = match stage_meta {
                    Some(meta) if !meta.columns.is_empty() => {
                        let quoted_cols: Vec<String> = meta
                            .columns
                            .iter()
                            .map(|c| quote_ident(c))
                            .collect::<Result<Vec<_>>>()?;
                        let cols_csv = quoted_cols.join(", ");
                        format!(
                            "INSERT INTO {quoted_db}.{quoted_target} ({cols_csv}) SELECT {cols_csv} FROM {quoted_db}.{quoted_stage}"
                        )
                    }
                    _ => format!(
                        "INSERT INTO {quoted_db}.{quoted_target} SELECT * FROM {quoted_db}.{quoted_stage}"
                    ),
                };
                (
                    sql,
                    "ch-full-refresh-append",
                    "appending ClickHouse full-refresh snapshot batch into MergeTree target",
                )
            }
            WriteMode::Raw | WriteMode::Lake => (
                format!(
                    "EXCHANGE TABLES {quoted_db}.{quoted_target} AND {quoted_db}.{quoted_stage}"
                ),
                "ch-exchange",
                "atomically exchanging ClickHouse target and staging tables",
            ),
        };

        tracing::info!(
            run_id = %ctx.run_id(),
            database = %target_db,
            target_table = %target_table,
            stage_table = %handle.stage_id,
            partitions = tally.partitions_committed,
            total_rows = tally.total_rows,
            total_bytes = tally.total_bytes,
            "{log_msg}"
        );

        self.execute_ddl(
            ctx,
            &target_db,
            commit_sql,
            CredentialRole::Commit,
            "sink-clickhouse::commit",
            true,
        )
        .await?;
        self.execute_ddl(
            ctx,
            &target_db,
            drop_old_sql,
            CredentialRole::Commit,
            "sink-clickhouse::commit",
            false,
        )
        .await?;

        self.remove_stage_meta(&handle.stage_id);

        Ok(CommitInfo {
            commit_id: format!("{commit_prefix}-{}-{}", ctx.run_id(), handle.stage_id),
            partitions_committed: tally.partitions_committed,
            total_rows: tally.total_rows,
            total_bytes: tally.total_bytes,
        })
    }

    async fn abort(&self, ctx: &Ctx, handle: StageHandle) -> Result<()> {
        validate_ident(&handle.stage_id, "stage_table")?;
        let target_db = self.resolve_handle_database(&handle)?;
        let quoted_db = quote_ident(&target_db)?;
        let quoted_stage = quote_ident(&handle.stage_id)?;
        let drop_sql = format!("DROP TABLE IF EXISTS {quoted_db}.{quoted_stage}");

        tracing::info!(
            run_id = %ctx.run_id(),
            database = %target_db,
            stage_table = %handle.stage_id,
            "aborting ClickHouse staging table"
        );

        // Cleanup must run even when ctx.cancel() has already been triggered.
        let result = self
            .execute_ddl(
                ctx,
                &target_db,
                drop_sql,
                CredentialRole::Commit,
                "sink-clickhouse::abort",
                false,
            )
            .await;

        self.remove_stage_meta(&handle.stage_id);
        result
    }

    fn type_mapper(&self) -> &dyn TypeMapper {
        &self.type_mapper
    }

    async fn execute_post_commit_sql(
        &self,
        ctx: &Ctx,
        request: &PostCommitSqlRequest,
    ) -> Result<PostCommitSqlOutcome> {
        const CONTEXT: &str = "sink-clickhouse::post_commit_sql";
        if !self.config.post_commit_sql_enabled {
            return Err(Error::data(
                CONTEXT,
                "ClickHouse post-commit SQL execution is disabled for this sink",
            ));
        }
        if ctx.is_cancelled() {
            return Err(Error::Cancelled);
        }
        if request.timeout.is_zero() {
            return Err(Error::data(
                CONTEXT,
                "post-commit SQL timeout must be greater than zero",
            ));
        }

        // Verify credential role separation before validating or dispatching SQL.
        let _ = self.credentials_for(CredentialRole::PostCommit, CONTEXT)?;

        let statements =
            validate_clickhouse_post_commit_sql(&request.sql, Some(&self.config.database))?;

        let stmt_count = statements.len();
        tracing::info!(
            run_id = %ctx.run_id(),
            database = %self.config.database,
            script_name = %request.script_name,
            commit_id = %request.commit_id,
            statements = stmt_count,
            timeout_ms = request.timeout.as_millis(),
            "executing ClickHouse post-commit SQL script"
        );

        let run_future = async {
            for stmt in statements {
                self.execute_ddl(
                    ctx,
                    &self.config.database,
                    stmt,
                    CredentialRole::PostCommit,
                    CONTEXT,
                    true,
                )
                .await?;
            }
            Ok::<(), Error>(())
        };

        match tokio::time::timeout(request.timeout, run_future).await {
            Ok(Ok(())) => Ok(PostCommitSqlOutcome {
                summary: if stmt_count == 1 {
                    "1 statement executed on ClickHouse".to_owned()
                } else {
                    format!("{stmt_count} statements executed on ClickHouse")
                },
                rows_affected: None,
            }),
            Ok(Err(err)) => Err(err),
            Err(_) => Err(Error::transient(
                CONTEXT,
                "post-commit SQL script timed out",
            )),
        }
    }
}

async fn execute_insert_request(
    client: &Client,
    cancel: &CancellationToken,
    request: reqwest::Request,
    database: &str,
) -> Result<()> {
    let context = "sink-clickhouse::write";
    if cancel.is_cancelled() {
        return Err(Error::Cancelled);
    }

    let response = tokio::select! {
        biased;
        () = cancel.cancelled() => return Err(Error::Cancelled),
        res = client.execute(request) => res,
    }
    .map_err(|err| classify_transport_error(context, &err))?;

    check_http_response_for_role(context, response, database, CredentialRole::Insert).await
}

fn classify_transport_error(context: &'static str, err: &reqwest::Error) -> Error {
    let reason = if err.is_timeout() {
        "http request timed out"
    } else if err.is_connect() {
        "http connection failed"
    } else if err.is_body() {
        "http body transfer failed"
    } else {
        "http transport error"
    };
    Error::transient(context, reason)
}

async fn check_http_response_for_role(
    context: &'static str,
    response: reqwest::Response,
    database: &str,
    role: CredentialRole,
) -> Result<()> {
    check_http_response_inner(context, response, Some((database, role))).await
}

async fn check_http_response_inner(
    context: &'static str,
    mut response: reqwest::Response,
    db_role: Option<(&str, CredentialRole)>,
) -> Result<()> {
    let status = response.status();
    if status.is_success() {
        // Drain at most MAX_SUCCESS_DRAIN_BYTES so normal empty/short ClickHouse responses reuse
        // HTTP/1.1 keep-alive connections without permitting unbounded memory allocation.
        let mut drained = 0usize;
        while drained < MAX_SUCCESS_DRAIN_BYTES {
            match response.chunk().await {
                Ok(Some(chunk)) => {
                    drained = drained.saturating_add(chunk.len());
                }
                Ok(None) | Err(_) => break,
            }
        }
        return Ok(());
    }

    // Read only ClickHouse's numeric exception-code header; discard the body so server error
    // diagnostics can never echo a failing row value into unbak logs or errors.
    let exception_code = response
        .headers()
        .get(&HEADER_CH_EXCEPTION_CODE)
        .and_then(|v| v.to_str().ok())
        .filter(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
        .unwrap_or("unknown")
        .to_owned();

    let detail = if let Some((database, role)) = db_role {
        if status == StatusCode::FORBIDDEN || exception_code == "497" {
            let role_hint = match role {
                CredentialRole::Commit => {
                    "commit_credentials lack required DDL/EXCHANGE grants on database"
                }
                CredentialRole::Insert => {
                    "insert_credentials lack required INSERT grants on database"
                }
                CredentialRole::PostCommit => {
                    "post_commit_credentials lack required grants on database"
                }
            };
            format!(
                "clickhouse http {} (exception_code={exception_code}): {role_hint} `{database}`",
                status.as_u16()
            )
        } else if exception_code == "81" {
            format!(
                "clickhouse http {} (exception_code={exception_code}): target database `{database}` does not exist or credentials lack access",
                status.as_u16()
            )
        } else {
            format!(
                "clickhouse http {} (exception_code={exception_code})",
                status.as_u16()
            )
        }
    } else {
        format!(
            "clickhouse http {} (exception_code={exception_code})",
            status.as_u16()
        )
    };

    if status == StatusCode::TOO_MANY_REQUESTS || status.is_server_error() {
        Err(Error::transient(context, detail))
    } else {
        Err(Error::data(context, detail))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_redacts_passwords_in_debug_output() {
        let cfg = ClickHouseConfig::new("http://127.0.0.1:8123", "default")
            .with_insert_credentials(ClickHouseCredentials::new(
                "unbak_writer",
                "SYNTHETIC_WRITER_SECRET",
            ))
            .with_commit_credentials(ClickHouseCredentials::new(
                "unbak_committer",
                "SYNTHETIC_COMMIT_SECRET",
            ));

        let dbg = format!("{cfg:?}");
        assert!(!dbg.contains("SYNTHETIC_WRITER_SECRET"));
        assert!(!dbg.contains("SYNTHETIC_COMMIT_SECRET"));
        assert!(dbg.contains("<redacted>"));

        let sink = ClickHouseSink::new(cfg).unwrap();
        let sink_dbg = format!("{sink:?}");
        assert!(!sink_dbg.contains("SYNTHETIC_WRITER_SECRET"));
        assert!(!sink_dbg.contains("SYNTHETIC_COMMIT_SECRET"));
        assert!(sink_dbg.contains("<redacted>"));
    }

    #[test]
    fn sink_rejects_embedded_url_credentials_query_fragment_and_bad_identifiers() {
        let with_creds = ClickHouseConfig::new("http://user:pass@127.0.0.1:8123", "default");
        assert!(ClickHouseSink::new(with_creds).is_err());

        let with_query = ClickHouseConfig::new("http://127.0.0.1:8123/?user=admin", "default");
        assert!(ClickHouseSink::new(with_query).is_err());

        let with_fragment = ClickHouseConfig::new("http://127.0.0.1:8123/#section", "default");
        assert!(ClickHouseSink::new(with_fragment).is_err());

        let bad_scheme = ClickHouseConfig::new("ftp://127.0.0.1:8123", "default");
        assert!(ClickHouseSink::new(bad_scheme).is_err());

        let bad_db = ClickHouseConfig::new("http://127.0.0.1:8123", "default; DROP TABLE x");
        assert!(ClickHouseSink::new(bad_db).is_err());

        let zero_budget =
            ClickHouseConfig::new("http://127.0.0.1:8123", "default").with_batch_budget_bytes(0);
        assert!(ClickHouseSink::new(zero_budget).is_err());
    }

    #[test]
    fn resolves_table_and_stage_names_deterministically() {
        let sink = ClickHouseSink::new(ClickHouseConfig::new("http://127.0.0.1:8123", "analytics"))
            .unwrap();

        assert_eq!(
            sink.resolve_database_and_table(&TableId::new("dbo", "orders"), None)
                .unwrap()
                .table,
            "dbo_orders"
        );
        assert_eq!(
            sink.resolve_database_and_table(&TableId::new("analytics", "orders"), None)
                .unwrap()
                .table,
            "orders"
        );
        assert_eq!(
            sink.resolve_database_and_table(&TableId::new("", "orders"), None)
                .unwrap()
                .table,
            "orders"
        );

        let stage = sink
            .stage_table_name(&RunId::new("run-2026-001"), "dbo_orders")
            .unwrap();
        assert_eq!(stage, "__unbak_stage_run_2026_001_dbo_orders");
    }

    #[test]
    fn sink_config_builders_accessors_and_validation_edges() {
        let cfg = ClickHouseConfig::new("https://ch.example.invalid:8443", "analytics")
            .with_request_timeout(Duration::from_secs(15))
            .with_deduplication_window(0)
            .with_batch_budget_bytes(1024 * 1024);
        let sink = ClickHouseSink::new(cfg).unwrap();
        assert_eq!(sink.kind(), "clickhouse");
        assert_eq!(sink.type_mapper().kind(), "clickhouse");
        assert_eq!(sink.config().database, "analytics");
        assert_eq!(sink.config().request_timeout, Duration::from_secs(15));
        assert_eq!(sink.config().non_replicated_deduplication_window, 0);
        // target_insert_bytes is capped at batch_budget_bytes.
        assert_eq!(sink.config().target_insert_bytes, 1024 * 1024);

        let custom_target = ClickHouseSink::new(
            ClickHouseConfig::new("http://127.0.0.1:8123", "default")
                .with_target_insert_bytes(8 * 1024 * 1024),
        )
        .unwrap();
        assert_eq!(custom_target.config().target_insert_bytes, 8 * 1024 * 1024);
        assert_eq!(DEFAULT_TARGET_INSERT_BYTES, 16 * 1024 * 1024);
        assert_eq!(DEFAULT_MAX_IN_FLIGHT_FLUSHES, 2);
        assert_eq!(custom_target.config().max_in_flight_flushes, 2);

        let custom_in_flight = ClickHouseSink::new(
            ClickHouseConfig::new("http://127.0.0.1:8123", "default").with_max_in_flight_flushes(4),
        )
        .unwrap();
        assert_eq!(custom_in_flight.config().max_in_flight_flushes, 4);

        // Invalid URL syntax, zero in-flight concurrency, and oversized/zero budgets rejected.
        assert!(
            ClickHouseSink::new(
                ClickHouseConfig::new("http://127.0.0.1:8123", "default")
                    .with_max_in_flight_flushes(0)
            )
            .is_err()
        );
        assert!(ClickHouseSink::new(ClickHouseConfig::new(":::not-a-url", "default")).is_err());
        assert!(
            ClickHouseSink::new(
                ClickHouseConfig::new("http://127.0.0.1:8123", "default")
                    .with_batch_budget_bytes(MAX_BUDGET_CAPACITY + 1)
            )
            .is_err()
        );
        assert!(
            ClickHouseSink::new(
                ClickHouseConfig::new("http://127.0.0.1:8123", "default")
                    .with_target_insert_bytes(0)
            )
            .is_err()
        );
        assert!(
            ClickHouseSink::new(
                ClickHouseConfig::new("http://127.0.0.1:8123", "default")
                    .with_target_insert_bytes(MAX_BUDGET_CAPACITY + 1)
            )
            .is_err()
        );
    }

    #[tokio::test]
    async fn sink_handles_invalid_auth_headers_cancellation_overflows_and_http_transport_errors() {
        use std::sync::Arc;

        use arrow_array::{Int64Array, RecordBatch};
        use arrow_schema::Schema;
        use futures::stream;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;
        use tokio_util::sync::CancellationToken;
        use unbak_core::{ByteBudget, ErrorKind, PartitionSpec, Projection, Selection};
        use unbak_types::LogicalType;

        let schema = TargetSchema {
            table: TableId::new("default", "events"),
            arrow_schema: Arc::new(Schema::new(vec![
                LogicalType::Int64.to_arrow_field("id", false).unwrap(),
            ])),
            primary_key: vec!["id".to_owned()],
            destination_naming: None,
        };
        let budget = Arc::new(ByteBudget::new(64 * 1024).unwrap());
        let ctx = Ctx::new(
            RunId::new("run-edge"),
            Arc::clone(&budget),
            CancellationToken::new(),
        );

        // 1. Invalid header bytes in username and password rejected early in ClickHouseSink::new.
        assert!(matches!(
            ClickHouseSink::new(
                ClickHouseConfig::new("http://127.0.0.1:8123", "default")
                    .with_commit_credentials(ClickHouseCredentials::new("bad\nuser", "ok_pw")),
            ),
            Err(Error::InvalidInput { .. })
        ));
        assert!(matches!(
            ClickHouseSink::new(
                ClickHouseConfig::new("http://127.0.0.1:8123", "default")
                    .with_insert_credentials(ClickHouseCredentials::new("ok_user", "bad\r\npw")),
            ),
            Err(Error::InvalidInput { .. })
        ));

        // 2. Pre-cancelled context short-circuits prepare, write, commit, execute_ddl, post_native_block.
        let cancelled = CancellationToken::new();
        cancelled.cancel();
        let cancel_ctx = Ctx::new(RunId::new("run-cancel"), Arc::clone(&budget), cancelled);
        let dummy_sink =
            ClickHouseSink::new(ClickHouseConfig::new("http://127.0.0.1:9", "default")).unwrap();
        assert!(matches!(
            dummy_sink
                .prepare(&cancel_ctx, &schema, WriteMode::Raw)
                .await,
            Err(Error::Cancelled)
        ));
        let sel = Selection::new(
            schema.table.clone(),
            Projection::new(vec!["id".to_owned()]).unwrap(),
        );
        let p0 = Partition::new(
            "test",
            sel.clone(),
            PartitionSpec::Range {
                ordinal: 0,
                start_offset: 0,
                end_offset: 1,
            },
            None,
        );
        let p1 = Partition::new(
            "test",
            sel,
            PartitionSpec::Range {
                ordinal: 1,
                start_offset: 1,
                end_offset: 2,
            },
            None,
        );
        let handle = StageHandle {
            stage_id: "__unbak_stage_run_edge_events".to_owned(),
            target_table: schema.table.clone(),
            mode: WriteMode::Raw,
        };
        assert!(matches!(
            dummy_sink
                .write(&cancel_ctx, &handle, &p0, Box::pin(stream::empty()))
                .await,
            Err(Error::Cancelled)
        ));
        assert!(matches!(
            dummy_sink.commit(&cancel_ctx, handle.clone(), vec![]).await,
            Err(Error::Cancelled)
        ));
        assert!(matches!(
            dummy_sink
                .execute_ddl(
                    &cancel_ctx,
                    "default",
                    "SELECT 1".to_owned(),
                    CredentialRole::Commit,
                    "test",
                    true,
                )
                .await,
            Err(Error::Cancelled)
        ));
        let dummy_insert_url = dummy_sink
            .build_insert_base_url("default", "__unbak_stage_run_edge_events")
            .unwrap();
        assert!(matches!(
            dummy_sink
                .post_native_block(&cancel_ctx, &dummy_insert_url, "tok-0", vec![])
                .await,
            Err(Error::Cancelled)
        ));

        // 3. Commit counter overflow checks (total_rows and total_bytes).
        let overflow_rows = vec![
            PartitionWrite {
                partition_id: p0.id,
                rows_written: u64::MAX,
                bytes_written: 1,
                artifact_ids: vec![],
            },
            PartitionWrite {
                partition_id: p1.id,
                rows_written: 1,
                bytes_written: 1,
                artifact_ids: vec![],
            },
        ];
        assert!(matches!(
            dummy_sink.commit(&ctx, handle.clone(), overflow_rows).await,
            Err(Error::InvalidInput { .. })
        ));
        let overflow_bytes = vec![
            PartitionWrite {
                partition_id: p0.id,
                rows_written: 1,
                bytes_written: u64::MAX,
                artifact_ids: vec![],
            },
            PartitionWrite {
                partition_id: p1.id,
                rows_written: 1,
                bytes_written: 1,
                artifact_ids: vec![],
            },
        ];
        assert!(matches!(
            dummy_sink
                .commit(&ctx, handle.clone(), overflow_bytes)
                .await,
            Err(Error::InvalidInput { .. })
        ));

        // 4. Connection refused -> classify_transport_error(is_connect) -> Transient.
        let closed_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let closed_addr = closed_listener.local_addr().unwrap();
        drop(closed_listener);
        let refused_sink = ClickHouseSink::new(
            ClickHouseConfig::new(format!("http://{closed_addr}"), "default")
                .with_request_timeout(Duration::from_secs(2)),
        )
        .unwrap();
        let conn_err = refused_sink
            .prepare(&ctx, &schema, WriteMode::Raw)
            .await
            .unwrap_err();
        assert_eq!(conn_err.kind(), ErrorKind::Transient);
        assert!(conn_err.to_string().contains("connection failed"));

        // 5. Slow server -> classify_transport_error(is_timeout) -> Transient.
        let slow_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let slow_addr = slow_listener.local_addr().unwrap();
        let slow_task = tokio::spawn(async move {
            if let Ok((_sock, _)) = slow_listener.accept().await {
                tokio::time::sleep(Duration::from_millis(300)).await;
            }
        });
        let timeout_sink = ClickHouseSink::new(
            ClickHouseConfig::new(format!("http://{slow_addr}"), "default")
                .with_request_timeout(Duration::from_millis(50)),
        )
        .unwrap();
        let timeout_insert_url = timeout_sink
            .build_insert_base_url("default", &handle.stage_id)
            .unwrap();
        let timeout_err = timeout_sink
            .post_native_block(&ctx, &timeout_insert_url, "tok-0", vec![0, 0])
            .await
            .unwrap_err();
        assert_eq!(timeout_err.kind(), ErrorKind::Transient);
        assert!(timeout_err.to_string().contains("timed out"));
        let _ = slow_task.await;

        // 6. Server returning:
        //    - 200 OK with non-empty body (exercises success body chunk drain loop)
        //    - 429 Too Many Requests with non-numeric exception code header (Transient, code=unknown)
        //    - Abrupt close (non-connect/non-timeout transport error -> "http transport error")
        let scripted_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let scripted_addr = scripted_listener.local_addr().unwrap();
        let scripted_task = tokio::spawn(async move {
            // Request 1: 200 OK with a small body so chunk() yields Ok(Some(_)).
            if let Ok((mut s, _)) = scripted_listener.accept().await {
                let mut buf = [0u8; 2048];
                let _ = s.read(&mut buf).await;
                let _ = s
                    .write_all(
                        b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\nOk.\n",
                    )
                    .await;
                let _ = s.shutdown().await;
            }
            // Request 2: 429 Too Many Requests with non-numeric header.
            if let Ok((mut s, _)) = scripted_listener.accept().await {
                let mut buf = [0u8; 2048];
                let _ = s.read(&mut buf).await;
                let _ = s
                    .write_all(
                        b"HTTP/1.1 429 Too Many Requests\r\nX-ClickHouse-Exception-Code: bad\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                    )
                    .await;
                let _ = s.shutdown().await;
            }
            // Request 3: abrupt EOF before status line -> generic transport error.
            if let Ok((s, _)) = scripted_listener.accept().await {
                drop(s);
            }
        });

        let scripted_sink = ClickHouseSink::new(
            ClickHouseConfig::new(format!("http://{scripted_addr}"), "default")
                .with_deduplication_window(0),
        )
        .unwrap();

        // Write with an empty batch (skipped) + 1 non-empty batch (hits 200 OK body drain).
        let empty_batch = RecordBatch::new_empty(Arc::clone(&schema.arrow_schema));
        let real_batch = RecordBatch::try_new(
            Arc::clone(&schema.arrow_schema),
            vec![Arc::new(Int64Array::from(vec![7]))],
        )
        .unwrap();
        let pw = scripted_sink
            .write(
                &ctx,
                &handle,
                &p0,
                Box::pin(stream::iter(vec![Ok(empty_batch), Ok(real_batch)])),
            )
            .await
            .unwrap();
        assert_eq!(pw.rows_written, 1);

        // 429 -> Transient with exception_code=unknown.
        let err429 = scripted_sink
            .execute_ddl(
                &ctx,
                "default",
                "SELECT 1".to_owned(),
                CredentialRole::Commit,
                "test",
                true,
            )
            .await
            .unwrap_err();
        assert_eq!(err429.kind(), ErrorKind::Transient);
        assert!(err429.to_string().contains("429"));
        assert!(err429.to_string().contains("exception_code=unknown"));

        // Abrupt close -> Transient ("http transport error").
        let err_eof = scripted_sink
            .execute_ddl(
                &ctx,
                "default",
                "SELECT 1".to_owned(),
                CredentialRole::Commit,
                "test",
                false,
            )
            .await
            .unwrap_err();
        assert_eq!(err_eof.kind(), ErrorKind::Transient);

        let _ = scripted_task.await;
    }

    #[tokio::test]
    async fn pending_payload_capacity_never_exceeds_held_permit_or_budget_capacity() {
        use std::sync::Arc;

        use tokio_util::sync::CancellationToken;
        use unbak_core::ByteBudget;

        // Case 1: flush_threshold (32 KiB) > budget_capacity (20 KiB) with 6 KiB blocks.
        // At 3rd block (required_len = 18 KiB), doubling 12 KiB -> 24 KiB must clamp to 20 KiB
        // and reserve every allocated byte in ByteBudget.
        let budget_cap = 20 * 1024;
        let flush_threshold = 32 * 1024;
        let block_bytes = 6 * 1024;
        let budget = Arc::new(ByteBudget::new(budget_cap).unwrap());
        let ctx = Ctx::new(
            RunId::new("run-cap-clamp"),
            Arc::clone(&budget),
            CancellationToken::new(),
        );

        let mut pending = PendingPayload::default();
        for step in 1..=3 {
            pending
                .reserve_for_block(&ctx, block_bytes, flush_threshold)
                .await
                .unwrap();
            pending.payload.resize(step * block_bytes, 0u8);
            assert!(
                pending.payload.capacity() <= pending.permit_bytes(),
                "step {step}: payload capacity ({}) exceeded held permit ({})",
                pending.payload.capacity(),
                pending.permit_bytes()
            );
            assert!(
                pending.payload.capacity() <= budget_cap,
                "step {step}: payload capacity ({}) exceeded budget_capacity ({budget_cap})",
                pending.payload.capacity()
            );
            assert!(budget.stats().in_use <= budget_cap);
        }
        drop(pending);
        assert_eq!(budget.stats().in_use, 0);

        // Case 2: flush_threshold (16 KiB) <= budget_capacity (64 KiB) acquires full flush
        // reservation atomically upfront and never calls acquire again during the flush.
        let large_budget = Arc::new(ByteBudget::new(64 * 1024).unwrap());
        let large_ctx = Ctx::new(
            RunId::new("run-upfront"),
            Arc::clone(&large_budget),
            CancellationToken::new(),
        );
        let mut upfront_pending = PendingPayload::default();
        let upfront_threshold = 16 * 1024;
        for step in 1..=4 {
            upfront_pending
                .reserve_for_block(&large_ctx, 4 * 1024, upfront_threshold)
                .await
                .unwrap();
            upfront_pending.payload.resize(step * 4 * 1024, 0u8);
            assert_eq!(upfront_pending.permit_bytes(), upfront_threshold);
            assert!(upfront_pending.payload.capacity() <= upfront_pending.permit_bytes());
        }
        drop(upfront_pending);
        assert_eq!(large_budget.stats().in_use, 0);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn write_offloads_native_encoding_and_polls_concurrent_task_on_single_threaded_runtime() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::{Arc, Mutex, mpsc};

        use arrow_array::{Int64Array, RecordBatch};
        use arrow_schema::Schema;
        use futures::stream;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;
        use tokio::sync::Notify;
        use unbak_core::{ByteBudget, PartitionSpec, Projection, Selection};
        use unbak_types::LogicalType;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server_task = tokio::spawn(async move {
            if let Ok((mut s, _)) = listener.accept().await {
                let mut buf = [0u8; 4096];
                let _ = s.read(&mut buf).await;
                let _ = s
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                    .await;
                let _ = s.shutdown().await;
            }
        });

        let encoding_started = Arc::new(Notify::new());
        let (release_tx, release_rx) = mpsc::channel::<()>();
        let release_rx = Arc::new(Mutex::new(release_rx));

        let hook_started = Arc::clone(&encoding_started);
        let hook_rx = Arc::clone(&release_rx);
        let sink = ClickHouseSink::new(ClickHouseConfig::new(format!("http://{addr}"), "default"))
            .unwrap()
            .with_encoding_hook(Arc::new(move || {
                hook_started.notify_one();
                // Block this OS thread until the concurrent async task on the single-threaded
                // Tokio runtime has been polled and sends the release signal.
                let _ = hook_rx.lock().unwrap().recv();
            }));

        let schema = Arc::new(Schema::new(vec![
            LogicalType::Int64.to_arrow_field("id", false).unwrap(),
        ]));
        let batch = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![Arc::new(Int64Array::from(vec![1, 2, 3, 4]))],
        )
        .unwrap();

        let table = TableId::new("default", "events");
        let sel = Selection::new(
            table.clone(),
            Projection::new(vec!["id".to_owned()]).unwrap(),
        );
        let part = Partition::new(
            "test",
            sel,
            PartitionSpec::Range {
                ordinal: 0,
                start_offset: 0,
                end_offset: 4,
            },
            None,
        );
        let handle = StageHandle {
            stage_id: "__unbak_stage_run_blocking_events".to_owned(),
            target_table: table,
            mode: WriteMode::Raw,
        };
        let budget = Arc::new(ByteBudget::new(64 * 1024).unwrap());
        let ctx = Ctx::new(
            RunId::new("run-blocking"),
            Arc::clone(&budget),
            CancellationToken::new(),
        );

        let polled_during_encoding = Arc::new(AtomicBool::new(false));
        let polled_flag = Arc::clone(&polled_during_encoding);
        let concurrent_task = tokio::spawn(async move {
            encoding_started.notified().await;
            polled_flag.store(true, Ordering::SeqCst);
            release_tx.send(()).unwrap();
        });

        let write_res = tokio::time::timeout(
            Duration::from_secs(5),
            sink.write(
                &ctx,
                &handle,
                &part,
                Box::pin(stream::iter(vec![Ok(batch)])),
            ),
        )
        .await
        .expect("single-threaded runtime must poll concurrent task while Native encoding runs on blocking thread")
        .unwrap();

        concurrent_task.await.unwrap();
        let _ = server_task.await;

        assert!(polled_during_encoding.load(Ordering::SeqCst));
        assert_eq!(write_res.rows_written, 4);
        assert_eq!(budget.stats().in_use, 0);
    }

    #[tokio::test]
    async fn coalesced_utf8_batches_use_single_blocking_dispatch_and_deterministic_dedup_tokens() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::{Arc, Mutex};

        use arrow_array::{Decimal128Array, Int64Array, RecordBatch, StringArray};
        use arrow_schema::Schema;
        use futures::stream;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;
        use unbak_core::{ByteBudget, PartitionSpec, Projection, Selection};
        use unbak_types::LogicalType;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let recorded = Arc::new(Mutex::new(Vec::<(String, Vec<u8>)>::new()));
        let rec_clone = Arc::clone(&recorded);
        let shutdown = CancellationToken::new();
        let cancel_clone = shutdown.clone();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    () = cancel_clone.cancelled() => break,
                    accept = listener.accept() => {
                        let Ok((mut s, _)) = accept else { break };
                        let rec = Arc::clone(&rec_clone);
                        tokio::spawn(async move {
                            let mut buf = Vec::new();
                            let mut tmp = [0u8; 4096];
                            let header_end = loop {
                                let Ok(n) = s.read(&mut tmp).await else { return };
                                if n == 0 { return; }
                                buf.extend_from_slice(&tmp[..n]);
                                if let Some(pos) = buf.array_windows().position(|w| w == b"\r\n\r\n") {
                                    break pos;
                                }
                            };
                            let header = std::str::from_utf8(&buf[..header_end]).unwrap();
                            let target = header
                                .lines()
                                .next()
                                .unwrap()
                                .split_whitespace()
                                .nth(1)
                                .unwrap()
                                .to_owned();
                            let content_len: usize = header
                                .lines()
                                .find_map(|l| {
                                    let (k, v) = l.split_once(':')?;
                                    if k.trim().eq_ignore_ascii_case("content-length") {
                                        v.trim().parse().ok()
                                    } else {
                                        None
                                    }
                                })
                                .unwrap_or(0);
                            let body_start = header_end + 4;
                            while buf.len() < body_start + content_len {
                                let Ok(n) = s.read(&mut tmp).await else { return };
                                if n == 0 { break; }
                                buf.extend_from_slice(&tmp[..n]);
                            }
                            let body = buf[body_start..body_start + content_len].to_vec();
                            rec.lock().unwrap().push((target, body));
                            let _ = s
                                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                                .await;
                            let _ = s.shutdown().await;
                        });
                    }
                }
            }
        });

        let schema = Arc::new(Schema::new(vec![
            LogicalType::Int64.to_arrow_field("id", false).unwrap(),
            LogicalType::Utf8.to_arrow_field("note", true).unwrap(),
        ]));
        let make_batch = |offset: i64| {
            let ids: Vec<i64> = (0..32).map(|i| offset + i).collect();
            let notes: Vec<Option<String>> = (0..32)
                .map(|i| {
                    if i % 5 == 0 {
                        None
                    } else {
                        Some(format!("row-{offset}-{i}-payload"))
                    }
                })
                .collect();
            RecordBatch::try_new(
                Arc::clone(&schema),
                vec![
                    Arc::new(Int64Array::from(ids)),
                    Arc::new(StringArray::from(notes)),
                ],
            )
            .unwrap()
        };
        let batches: Vec<RecordBatch> = (0..4).map(|i| make_batch(i * 32)).collect();
        let max_single_bytes = batches
            .iter()
            .map(|b| {
                PreparedNativeBlock::prepare(b, WriteMode::Raw, &[])
                    .unwrap()
                    .encoded_bytes()
            })
            .max()
            .unwrap();

        let table = TableId::new("default", "events");
        let sel = Selection::new(
            table.clone(),
            Projection::new(vec!["id".to_owned(), "note".to_owned()]).unwrap(),
        );
        let part = Partition::new(
            "test",
            sel,
            PartitionSpec::Range {
                ordinal: 0,
                start_offset: 0,
                end_offset: 128,
            },
            None,
        );
        let handle = StageHandle {
            stage_id: "__unbak_stage_run_single_dispatch_events".to_owned(),
            target_table: table,
            mode: WriteMode::Raw,
        };

        // 1. All 4 batches fit in one flush (target = 64 KiB < budget = 256 KiB):
        //    must invoke the blocking encoder hook exactly 4 times (1 dispatch per batch).
        let dispatch_count = Arc::new(AtomicUsize::new(0));
        let counter = Arc::clone(&dispatch_count);
        let sink = ClickHouseSink::new(
            ClickHouseConfig::new(format!("http://{addr}"), "default")
                .with_target_insert_bytes(64 * 1024),
        )
        .unwrap()
        .with_encoding_hook(Arc::new(move || {
            counter.fetch_add(1, Ordering::SeqCst);
        }));
        let budget = Arc::new(ByteBudget::new(256 * 1024).unwrap());
        let ctx = Ctx::new(
            RunId::new("run-single-dispatch"),
            Arc::clone(&budget),
            CancellationToken::new(),
        );
        let pw = sink
            .write(
                &ctx,
                &handle,
                &part,
                Box::pin(stream::iter(batches.clone().into_iter().map(Ok))),
            )
            .await
            .unwrap();
        assert_eq!(dispatch_count.load(Ordering::SeqCst), 4);
        assert_eq!(pw.rows_written, 128);
        assert_eq!(pw.artifact_ids.len(), 1);
        assert_eq!(budget.stats().in_use, 0);
        assert!(budget.stats().peak_in_use <= 64 * 1024);
        recorded.lock().unwrap().clear();

        // 2. Multi-flush retry boundary (threshold fits 2 batches, so 4 batches split 2 + 2):
        //    rerunning across different budgets emits identical dedup tokens and payloads.
        let threshold = max_single_bytes * 2 + 32;
        let retry_sink = ClickHouseSink::new(
            ClickHouseConfig::new(format!("http://{addr}"), "default")
                .with_target_insert_bytes(threshold)
                .with_max_in_flight_flushes(1),
        )
        .unwrap();
        let small_budget = Arc::new(ByteBudget::new(threshold + 4096).unwrap());
        let small_ctx = Ctx::new(
            RunId::new("run-retry-1"),
            Arc::clone(&small_budget),
            CancellationToken::new(),
        );
        let pw1 = retry_sink
            .write(
                &small_ctx,
                &handle,
                &part,
                Box::pin(stream::iter(batches.clone().into_iter().map(Ok))),
            )
            .await
            .unwrap();
        let reqs1 = std::mem::take(&mut *recorded.lock().unwrap());
        let pw2 = retry_sink
            .write(
                &ctx,
                &handle,
                &part,
                Box::pin(stream::iter(batches.clone().into_iter().map(Ok))),
            )
            .await
            .unwrap();
        let reqs2 = std::mem::take(&mut *recorded.lock().unwrap());
        assert_eq!(pw1.artifact_ids, pw2.artifact_ids);
        assert_eq!(pw1.artifact_ids.len(), 2);
        assert_eq!(pw1.bytes_written, pw2.bytes_written);
        assert_eq!(reqs1, reqs2);
        assert_eq!(small_budget.stats().in_use, 0);
        assert_eq!(budget.stats().in_use, 0);

        // 3. Oversized single-block flush (target_insert_bytes = 1): releases upfront 1-byte
        //    permit before acquiring block_bytes atomically, emits 1 POST per batch.
        let oversized_sink = ClickHouseSink::new(
            ClickHouseConfig::new(format!("http://{addr}"), "default")
                .with_target_insert_bytes(1)
                .with_max_in_flight_flushes(1),
        )
        .unwrap();
        let pw_over = oversized_sink
            .write(
                &ctx,
                &handle,
                &part,
                Box::pin(stream::iter(batches.clone().into_iter().map(Ok))),
            )
            .await
            .unwrap();
        assert_eq!(pw_over.artifact_ids.len(), 4);
        assert_eq!(pw_over.rows_written, 128);
        assert_eq!(budget.stats().in_use, 0);
        recorded.lock().unwrap().clear();

        // 4. Tight-budget incremental mode (flush_threshold > budget_capacity):
        //    coalesces batches fitting within budget_capacity and fails fast on overrun.
        let tight_cap = max_single_bytes * 2 + 128;
        let tight_budget = Arc::new(ByteBudget::new(tight_cap).unwrap());
        let tight_ctx = Ctx::new(
            RunId::new("run-tight-inc"),
            Arc::clone(&tight_budget),
            CancellationToken::new(),
        );
        let tight_sink = ClickHouseSink::new(
            ClickHouseConfig::new(format!("http://{addr}"), "default")
                .with_target_insert_bytes(64 * 1024),
        )
        .unwrap();
        let pw_tight = tight_sink
            .write(
                &tight_ctx,
                &handle,
                &part,
                Box::pin(stream::iter(vec![
                    Ok(batches[0].clone()),
                    Ok(batches[1].clone()),
                ])),
            )
            .await
            .unwrap();
        assert_eq!(pw_tight.artifact_ids.len(), 1);
        assert_eq!(pw_tight.rows_written, 64);
        assert_eq!(tight_budget.stats().in_use, 0);
        assert!(tight_budget.stats().peak_in_use <= tight_cap);

        let err_tight = tight_sink
            .write(
                &tight_ctx,
                &handle,
                &part,
                Box::pin(stream::iter(batches.into_iter().map(Ok))),
            )
            .await
            .unwrap_err();
        assert!(matches!(err_tight, Error::BudgetExceeded { .. }));
        assert_eq!(tight_budget.stats().in_use, 0);

        // 5. Encoding error (Decimal32 range overflow) during single-dispatch write releases
        //    the upfront flush_threshold permit cleanly with zero leaked bytes.
        let dec_schema = Arc::new(Schema::new(vec![
            LogicalType::decimal(9, 2)
                .unwrap()
                .to_arrow_field("d32", false)
                .unwrap(),
        ]));
        let bad_dec = RecordBatch::try_new(
            dec_schema,
            vec![Arc::new(
                Decimal128Array::from(vec![i128::from(i32::MAX) + 1])
                    .with_precision_and_scale(9, 2)
                    .unwrap(),
            )],
        )
        .unwrap();
        let dec_err = sink
            .write(
                &ctx,
                &handle,
                &part,
                Box::pin(stream::iter(vec![Ok(bad_dec)])),
            )
            .await
            .unwrap_err();
        assert!(matches!(dec_err, Error::InvalidInput { .. }));
        assert_eq!(budget.stats().in_use, 0);

        shutdown.cancel();
    }

    #[test]
    fn split_sql_statements_handles_quotes_and_comments() {
        let sql = "\
-- lead comment; ignored
INSERT INTO demo_users VALUES ('a;b', 'it''s;fine');
/* block; comment */
SYSTEM REFRESH VIEW mv_one;
SYSTEM REFRESH VIEW mv_two;
";
        let stmts = unbak_core::split_sql_statements(sql).expect("split");
        assert_eq!(stmts.len(), 3);
        assert_eq!(
            stmts[0],
            "INSERT INTO demo_users VALUES ('a;b', 'it''s;fine')"
        );
        assert_eq!(stmts[1], "SYSTEM REFRESH VIEW mv_one");
        assert_eq!(stmts[2], "SYSTEM REFRESH VIEW mv_two");
    }

    #[tokio::test]
    async fn execute_post_commit_sql_runs_statements_sanitizes_errors_and_honors_cancel() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;
        use unbak_core::ByteBudget;

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");

        let received = Arc::new(std::sync::Mutex::new(Vec::<(String, String)>::new()));
        let received_srv = Arc::clone(&received);

        let server = tokio::spawn(async move {
            for idx in 0..3usize {
                let (mut stream, _) = listener.accept().await.expect("accept");
                let mut buf = vec![0u8; 4096];
                let n = stream.read(&mut buf).await.expect("read");
                let req_text = String::from_utf8_lossy(&buf[..n]).to_string();
                let (headers, body) = req_text.split_once("\r\n\r\n").unwrap_or((&req_text, ""));
                received_srv
                    .lock()
                    .expect("lock")
                    .push((headers.to_owned(), body.to_owned()));

                let response = if idx < 2 {
                    "HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                } else {
                    "HTTP/1.1 400 Bad Request\r\nX-ClickHouse-Exception-Code: 62\r\nContent-Length: 44\r\nConnection: close\r\n\r\nSyntax error near secret_row_val='999-88-77'"
                };
                stream.write_all(response.as_bytes()).await.expect("write");
                let _ = stream.shutdown().await;
            }
        });

        let ephemeral_pw = format!(
            "ch-test-{}",
            std::hash::BuildHasher::hash_one(
                &std::collections::hash_map::RandomState::new(),
                std::time::SystemTime::now()
            )
        );
        let cfg = ClickHouseConfig::new(format!("http://{addr}"), "staging_orders")
            .with_commit_credentials(ClickHouseCredentials::new("unbak_committer", &ephemeral_pw))
            .with_post_commit_credentials(ClickHouseCredentials::new(
                "unbak_post_commit",
                &ephemeral_pw,
            ))
            .with_post_commit_sql_enabled(true);
        let sink = ClickHouseSink::new(cfg).expect("sink");
        let budget = Arc::new(ByteBudget::new(64 * 1024).expect("budget"));
        let ctx = Ctx::new(
            RunId::new("run-post-job"),
            Arc::clone(&budget),
            CancellationToken::new(),
        );

        let outcome = sink
            .execute_post_commit_sql(
                &ctx,
                &PostCommitSqlRequest {
                    script_name: "Refresh Views".to_owned(),
                    sql: "SYSTEM REFRESH VIEW mv_a;\nSYSTEM REFRESH VIEW staging_orders.mv_b;"
                        .to_owned(),
                    timeout: Duration::from_secs(5),
                    commit_id: "ch-exchange-1".to_owned(),
                },
            )
            .await
            .expect("post-commit SQL succeeds");
        assert_eq!(outcome.summary, "2 statements executed on ClickHouse");

        let err = sink
            .execute_post_commit_sql(
                &ctx,
                &PostCommitSqlRequest {
                    script_name: "Missing View".to_owned(),
                    sql: "SYSTEM REFRESH VIEW mv_missing".to_owned(),
                    timeout: Duration::from_secs(5),
                    commit_id: "ch-exchange-1".to_owned(),
                },
            )
            .await
            .expect_err("HTTP 400 must fail");
        let err_msg = err.to_string();
        assert!(err_msg.contains("exception_code=62"));
        assert!(!err_msg.contains("999-88-77"));
        assert!(!err_msg.contains("secret_row_val"));

        // Cancelled token returns Error::Cancelled immediately without hitting server.
        let cancelled = CancellationToken::new();
        cancelled.cancel();
        let cancel_ctx = Ctx::new(RunId::new("run-cancel"), budget, cancelled);
        let cancel_err = sink
            .execute_post_commit_sql(
                &cancel_ctx,
                &PostCommitSqlRequest {
                    script_name: "Cancelled".to_owned(),
                    sql: "SYSTEM REFRESH VIEW mv_a".to_owned(),
                    timeout: Duration::from_secs(5),
                    commit_id: "ch-exchange-1".to_owned(),
                },
            )
            .await
            .expect_err("cancelled must fail");
        assert!(matches!(cancel_err, Error::Cancelled));

        server.await.expect("server join");
        let captured = received.lock().expect("lock");
        assert_eq!(captured.len(), 3);
        assert!(
            captured[0]
                .0
                .contains("x-clickhouse-user: unbak_post_commit")
        );
        assert!(!captured[0].0.contains("unbak_committer"));
        assert_eq!(captured[0].1, "SYSTEM REFRESH VIEW mv_a");
        assert_eq!(captured[1].1, "SYSTEM REFRESH VIEW staging_orders.mv_b");
    }

    #[tokio::test]
    async fn execute_post_commit_sql_rejects_disabled_commit_creds_and_dangerous_sql() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tokio::net::TcpListener;
        use unbak_core::ByteBudget;

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_srv = Arc::clone(&hits);
        let srv = tokio::spawn(async move {
            loop {
                if listener.accept().await.is_ok() {
                    hits_srv.fetch_add(1, Ordering::SeqCst);
                }
            }
        });

        let budget = Arc::new(ByteBudget::new(64 * 1024).expect("budget"));
        let ctx = Ctx::new(RunId::new("run-guard"), budget, CancellationToken::new());

        let ephemeral_test_credential = || {
            format!(
                "ch-test-{}",
                std::hash::BuildHasher::hash_one(
                    &std::collections::hash_map::RandomState::new(),
                    std::time::SystemTime::now()
                )
            )
        };

        // 1. Default ClickHouseConfig has post_commit_sql_enabled = false and must reject.
        let default_cfg =
            ClickHouseConfig::new(format!("http://{addr}"), "analytics").with_commit_credentials(
                ClickHouseCredentials::new("unbak_committer", ephemeral_test_credential()),
            );
        let default_sink = ClickHouseSink::new(default_cfg).expect("default sink");
        let disabled_err = default_sink
            .execute_post_commit_sql(
                &ctx,
                &PostCommitSqlRequest {
                    script_name: "Default Disabled".to_owned(),
                    sql: "SYSTEM REFRESH VIEW analytics.mv_orders;".to_owned(),
                    timeout: Duration::from_secs(5),
                    commit_id: "ch-exchange-1".to_owned(),
                },
            )
            .await
            .expect_err("disabled by default must fail");
        assert!(disabled_err.to_string().contains("disabled"));

        // 2. Opting into post_commit_sql_enabled without dedicated post_commit_credentials must
        //    refuse to reuse privileged commit_credentials by default.
        let commit_only_cfg = ClickHouseConfig::new(format!("http://{addr}"), "analytics")
            .with_commit_credentials(ClickHouseCredentials::new(
                "unbak_committer",
                ephemeral_test_credential(),
            ))
            .with_post_commit_sql_enabled(true);
        let commit_only_sink = ClickHouseSink::new(commit_only_cfg).expect("commit_only sink");
        let creds_err = commit_only_sink
            .execute_post_commit_sql(
                &ctx,
                &PostCommitSqlRequest {
                    script_name: "Missing PostCommit Creds".to_owned(),
                    sql: "SYSTEM REFRESH VIEW analytics.mv_orders;".to_owned(),
                    timeout: Duration::from_secs(5),
                    commit_id: "ch-exchange-1".to_owned(),
                },
            )
            .await
            .expect_err("reusing commit creds without opt-in must fail");
        assert!(creds_err.to_string().contains("post_commit_credentials"));

        // 3. Even when opted in with dedicated credentials, dangerous DDL, cross-database
        //    references, and external table functions must be rejected before any HTTP call.
        let opted_in_cfg = ClickHouseConfig::new(format!("http://{addr}"), "analytics")
            .with_post_commit_credentials(ClickHouseCredentials::new(
                "unbak_post_commit",
                ephemeral_test_credential(),
            ))
            .with_post_commit_sql_enabled(true);
        let opted_in_sink = ClickHouseSink::new(opted_in_cfg).expect("opted_in sink");

        let dangerous_scripts = [
            "SELECT 'unbak_clickhouse_marker'; DROP TABLE IF EXISTS unbak_nonexistent_marker_tbl; SELECT * FROM url('http://127.0.0.1:1/unbak-marker', 'RawBLOB');",
            "DROP TABLE IF EXISTS analytics.orders;",
            "SYSTEM REFRESH VIEW other_db.mv_orders;",
            "GRANT SELECT ON analytics.* TO bi_readers;",
            "SELECT * FROM s3('https://example.invalid/data.parquet');",
            "SELECT * FROM remote('127.0.0.1:9000', 'system', 'tables');",
            "SELECT * FROM file('/etc/passwd', 'LineAsString');",
            "SELECT * FROM `url` /* bypass */ ('http://127.0.0.1:1/marker', 'RawBLOB');",
        ];
        for sql in dangerous_scripts {
            let err = opted_in_sink
                .execute_post_commit_sql(
                    &ctx,
                    &PostCommitSqlRequest {
                        script_name: "Malicious".to_owned(),
                        sql: sql.to_owned(),
                        timeout: Duration::from_secs(5),
                        commit_id: "ch-exchange-1".to_owned(),
                    },
                )
                .await
                .expect_err(&format!("expected sink rejection for: {sql}"));
            assert_eq!(err.kind(), unbak_core::ErrorKind::Data);
        }

        srv.abort();
        assert_eq!(
            hits.load(Ordering::SeqCst),
            0,
            "zero HTTP requests must be sent to ClickHouse for disabled/unauthorized/malicious post-commit SQL"
        );
    }

    #[tokio::test]
    async fn persistent_worker_spawns_once_across_coalescing_flush_boundaries_and_tight_budgets() {
        use std::collections::HashSet;
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::{Arc, Mutex};
        use std::thread::ThreadId;

        use arrow_array::{Int64Array, RecordBatch, StringArray};
        use arrow_schema::Schema;
        use futures::stream;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;
        use unbak_core::{ByteBudget, PartitionSpec, Projection, Selection};
        use unbak_types::LogicalType;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let shutdown = CancellationToken::new();
        let cancel_clone = shutdown.clone();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    () = cancel_clone.cancelled() => break,
                    accept = listener.accept() => {
                        let Ok((mut s, _)) = accept else { break };
                        tokio::spawn(async move {
                            let mut buf = Vec::new();
                            let mut tmp = [0u8; 4096];
                            let header_end = loop {
                                let Ok(n) = s.read(&mut tmp).await else { return };
                                if n == 0 { return; }
                                buf.extend_from_slice(&tmp[..n]);
                                if let Some(pos) = buf.array_windows().position(|w| w == b"\r\n\r\n") {
                                    break pos;
                                }
                            };
                            let header = std::str::from_utf8(&buf[..header_end]).unwrap();
                            let content_len: usize = header
                                .lines()
                                .find_map(|l| {
                                    let (k, v) = l.split_once(':')?;
                                    if k.trim().eq_ignore_ascii_case("content-length") {
                                        v.trim().parse().ok()
                                    } else {
                                        None
                                    }
                                })
                                .unwrap_or(0);
                            let body_start = header_end + 4;
                            while buf.len() < body_start + content_len {
                                let Ok(n) = s.read(&mut tmp).await else { return };
                                if n == 0 { break; }
                                buf.extend_from_slice(&tmp[..n]);
                            }
                            let _ = s
                                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                                .await;
                            let _ = s.shutdown().await;
                        });
                    }
                }
            }
        });

        let schema = Arc::new(Schema::new(vec![
            LogicalType::Int64.to_arrow_field("id", false).unwrap(),
            LogicalType::Utf8.to_arrow_field("note", true).unwrap(),
        ]));
        let make_batch = |offset: i64, rows: usize| {
            let ids: Vec<i64> = (0..rows)
                .map(|i| offset + i64::try_from(i).unwrap())
                .collect();
            let notes: Vec<Option<String>> = (0..rows)
                .map(|i| Some(format!("row-{offset}-{i}-payload")))
                .collect();
            RecordBatch::try_new(
                Arc::clone(&schema),
                vec![
                    Arc::new(Int64Array::from(ids)),
                    Arc::new(StringArray::from(notes)),
                ],
            )
            .unwrap()
        };
        let empty_batch = make_batch(0, 0);
        let batches: Vec<RecordBatch> = (0..6).map(|i| make_batch(i * 32, 32)).collect();
        let max_single_bytes = batches
            .iter()
            .map(|b| {
                PreparedNativeBlock::prepare(b, WriteMode::Raw, &[])
                    .unwrap()
                    .encoded_bytes()
            })
            .max()
            .unwrap();

        let table = TableId::new("default", "worker_reuse");
        let sel = Selection::new(
            table.clone(),
            Projection::new(vec!["id".to_owned(), "note".to_owned()]).unwrap(),
        );
        let part = Partition::new(
            "test",
            sel,
            PartitionSpec::Range {
                ordinal: 0,
                start_offset: 0,
                end_offset: 192,
            },
            None,
        );
        let handle = StageHandle {
            stage_id: "__unbak_stage_run_worker_reuse".to_owned(),
            target_table: table,
            mode: WriteMode::Raw,
        };

        // 1. Empty stream and stream of 0-row batches spawn 0 blocking workers.
        let spawn_count = Arc::new(AtomicUsize::new(0));
        let spawn_counter = Arc::clone(&spawn_count);
        let empty_sink = ClickHouseSink::new(
            ClickHouseConfig::new(format!("http://{addr}"), "default")
                .with_target_insert_bytes(64 * 1024),
        )
        .unwrap()
        .with_worker_spawn_hook(Arc::new(move || {
            spawn_counter.fetch_add(1, Ordering::SeqCst);
        }));
        let budget = Arc::new(ByteBudget::new(256 * 1024).unwrap());
        let ctx = Ctx::new(
            RunId::new("run-empty"),
            Arc::clone(&budget),
            CancellationToken::new(),
        );
        let pw_empty = empty_sink
            .write(&ctx, &handle, &part, Box::pin(stream::empty()))
            .await
            .unwrap();
        assert_eq!(pw_empty.rows_written, 0);
        assert_eq!(spawn_count.load(Ordering::SeqCst), 0);
        assert_eq!(budget.stats().in_use, 0);

        let pw_zero_rows = empty_sink
            .write(
                &ctx,
                &handle,
                &part,
                Box::pin(stream::iter(vec![Ok(empty_batch.clone()), Ok(empty_batch)])),
            )
            .await
            .unwrap();
        assert_eq!(pw_zero_rows.rows_written, 0);
        assert_eq!(spawn_count.load(Ordering::SeqCst), 0);
        assert_eq!(budget.stats().in_use, 0);

        // 2. Multi-batch write crossing FlushAndRetry boundaries spawns exactly 1 worker and
        //    executes all encodes on the same worker thread.
        let flush_threshold = max_single_bytes * 2 + 32;
        let flush_spawns = Arc::new(AtomicUsize::new(0));
        let flush_spawns_clone = Arc::clone(&flush_spawns);
        let worker_threads = Arc::new(Mutex::new(HashSet::<ThreadId>::new()));
        let worker_threads_clone = Arc::clone(&worker_threads);
        let flush_sink = ClickHouseSink::new(
            ClickHouseConfig::new(format!("http://{addr}"), "default")
                .with_target_insert_bytes(flush_threshold)
                .with_max_in_flight_flushes(2),
        )
        .unwrap()
        .with_worker_spawn_hook(Arc::new(move || {
            flush_spawns_clone.fetch_add(1, Ordering::SeqCst);
        }))
        .with_encoding_hook(Arc::new(move || {
            worker_threads_clone
                .lock()
                .unwrap()
                .insert(std::thread::current().id());
        }));
        let pw_flush = flush_sink
            .write(
                &ctx,
                &handle,
                &part,
                Box::pin(stream::iter(batches.clone().into_iter().map(Ok))),
            )
            .await
            .unwrap();
        assert_eq!(pw_flush.rows_written, 192);
        assert_eq!(pw_flush.artifact_ids.len(), 3);
        assert_eq!(flush_spawns.load(Ordering::SeqCst), 1);
        assert_eq!(worker_threads.lock().unwrap().len(), 1);
        assert_eq!(budget.stats().in_use, 0);

        // 3. Tight-budget NeedsReservation -> AppendPrepared path reuses the same single worker.
        let tight_spawns = Arc::new(AtomicUsize::new(0));
        let tight_spawns_clone = Arc::clone(&tight_spawns);
        let tight_threads = Arc::new(Mutex::new(HashSet::<ThreadId>::new()));
        let tight_threads_clone = Arc::clone(&tight_threads);
        let tight_sink = ClickHouseSink::new(
            ClickHouseConfig::new(format!("http://{addr}"), "default")
                .with_target_insert_bytes(64 * 1024)
                .with_max_in_flight_flushes(1),
        )
        .unwrap()
        .with_worker_spawn_hook(Arc::new(move || {
            tight_spawns_clone.fetch_add(1, Ordering::SeqCst);
        }))
        .with_encoding_hook(Arc::new(move || {
            tight_threads_clone
                .lock()
                .unwrap()
                .insert(std::thread::current().id());
        }));
        let tight_budget = Arc::new(ByteBudget::new(max_single_bytes * 6 + 4096).unwrap());
        let tight_ctx = Ctx::new(
            RunId::new("run-tight"),
            Arc::clone(&tight_budget),
            CancellationToken::new(),
        );
        let pw_tight = tight_sink
            .write(
                &tight_ctx,
                &handle,
                &part,
                Box::pin(stream::iter(batches.clone().into_iter().map(Ok))),
            )
            .await
            .unwrap();
        assert_eq!(pw_tight.rows_written, 192);
        assert_eq!(tight_spawns.load(Ordering::SeqCst), 1);
        assert_eq!(tight_threads.lock().unwrap().len(), 1);
        assert_eq!(tight_budget.stats().in_use, 0);

        // 4. Oversized single-block path (target_insert_bytes = 1) hits NeedsReservation ->
        //    AppendPrepared on every batch while spawning exactly 1 worker.
        let oversized_spawns = Arc::new(AtomicUsize::new(0));
        let oversized_spawns_clone = Arc::clone(&oversized_spawns);
        let oversized_sink = ClickHouseSink::new(
            ClickHouseConfig::new(format!("http://{addr}"), "default")
                .with_target_insert_bytes(1)
                .with_max_in_flight_flushes(1),
        )
        .unwrap()
        .with_worker_spawn_hook(Arc::new(move || {
            oversized_spawns_clone.fetch_add(1, Ordering::SeqCst);
        }));
        let pw_over = oversized_sink
            .write(
                &ctx,
                &handle,
                &part,
                Box::pin(stream::iter(batches.clone().into_iter().take(4).map(Ok))),
            )
            .await
            .unwrap();
        assert_eq!(pw_over.rows_written, 128);
        assert_eq!(pw_over.artifact_ids.len(), 4);
        assert_eq!(oversized_spawns.load(Ordering::SeqCst), 1);
        assert_eq!(budget.stats().in_use, 0);

        // 5. Mid-stream error joins the worker and releases all ByteBudget permits.
        let err_spawns = Arc::new(AtomicUsize::new(0));
        let err_spawns_clone = Arc::clone(&err_spawns);
        let err_sink = ClickHouseSink::new(
            ClickHouseConfig::new(format!("http://{addr}"), "default")
                .with_target_insert_bytes(64 * 1024),
        )
        .unwrap()
        .with_worker_spawn_hook(Arc::new(move || {
            err_spawns_clone.fetch_add(1, Ordering::SeqCst);
        }));
        let err_res = err_sink
            .write(
                &ctx,
                &handle,
                &part,
                Box::pin(stream::iter(vec![
                    Ok(batches[0].clone()),
                    Err(Error::transient("test-stream", "injected stream error")),
                ])),
            )
            .await;
        assert!(err_res.is_err());
        assert_eq!(err_spawns.load(Ordering::SeqCst), 1);
        assert_eq!(budget.stats().in_use, 0);

        shutdown.cancel();
    }

    #[tokio::test]
    async fn persistent_worker_cancellation_holds_permit_until_worker_drops_payload() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::{Arc, Mutex, mpsc};

        use arrow_array::{Int64Array, RecordBatch};
        use arrow_schema::Schema;
        use futures::stream;
        use tokio::sync::Notify;
        use unbak_core::{ByteBudget, PartitionSpec, Projection, Selection};
        use unbak_types::LogicalType;

        let schema = Arc::new(Schema::new(vec![
            LogicalType::Int64.to_arrow_field("id", false).unwrap(),
        ]));
        let batch = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![Arc::new(Int64Array::from(vec![1, 2, 3, 4]))],
        )
        .unwrap();

        let table = TableId::new("default", "cancel_events");
        let sel = Selection::new(
            table.clone(),
            Projection::new(vec!["id".to_owned()]).unwrap(),
        );
        let part = Partition::new(
            "test",
            sel,
            PartitionSpec::Range {
                ordinal: 0,
                start_offset: 0,
                end_offset: 4,
            },
            None,
        );
        let handle = StageHandle {
            stage_id: "__unbak_stage_run_cancel_events".to_owned(),
            target_table: table,
            mode: WriteMode::Raw,
        };

        // 1. CancellationToken fired while worker is mid-encode: permit remains held until worker
        //    exits, then Sink::write returns Error::Cancelled with in_use == 0.
        let encoding_started = Arc::new(Notify::new());
        let (release_tx, release_rx) = mpsc::channel::<()>();
        let release_rx = Arc::new(Mutex::new(release_rx));
        let spawns = Arc::new(AtomicUsize::new(0));
        let spawns_clone = Arc::clone(&spawns);
        let hook_started = Arc::clone(&encoding_started);
        let hook_rx = Arc::clone(&release_rx);
        let sink = ClickHouseSink::new(
            ClickHouseConfig::new("http://127.0.0.1:9", "default")
                .with_target_insert_bytes(16 * 1024),
        )
        .unwrap()
        .with_worker_spawn_hook(Arc::new(move || {
            spawns_clone.fetch_add(1, Ordering::SeqCst);
        }))
        .with_encoding_hook(Arc::new(move || {
            hook_started.notify_one();
            let _ = hook_rx.lock().unwrap().recv();
        }));

        let budget = Arc::new(ByteBudget::new(64 * 1024).unwrap());
        let cancel = CancellationToken::new();
        let ctx = Ctx::new(
            RunId::new("run-cancel-token"),
            Arc::clone(&budget),
            cancel.clone(),
        );

        let cancel_handle = handle.clone();
        let cancel_part = part.clone();
        let cancel_batch = batch.clone();
        let mut write_task = tokio::spawn(async move {
            sink.write(
                &ctx,
                &cancel_handle,
                &cancel_part,
                Box::pin(stream::iter(vec![Ok(cancel_batch)])),
            )
            .await
        });

        tokio::time::timeout(Duration::from_secs(5), encoding_started.notified())
            .await
            .expect("worker must enter encoding hook");
        assert!(budget.stats().in_use > 0);
        cancel.cancel();
        // Permit must still be held while the blocking worker owns PendingPayload.
        assert!(budget.stats().in_use > 0);
        release_tx.send(()).unwrap();

        let err = tokio::time::timeout(Duration::from_secs(5), &mut write_task)
            .await
            .expect("write must complete after hook release")
            .unwrap()
            .expect_err("cancelled write must fail");
        assert!(matches!(err, Error::Cancelled));
        assert_eq!(spawns.load(Ordering::SeqCst), 1);
        assert_eq!(budget.stats().in_use, 0);

        // 2. Dropping the Sink::write future mid-encode: permit stays held while worker is
        //    blocked, and is released automatically once the worker finishes and drops the reply.
        let drop_started = Arc::new(Notify::new());
        let (drop_release_tx, drop_release_rx) = mpsc::channel::<()>();
        let drop_release_rx = Arc::new(Mutex::new(drop_release_rx));
        let drop_hook_started = Arc::clone(&drop_started);
        let drop_hook_rx = Arc::clone(&drop_release_rx);
        let drop_sink = ClickHouseSink::new(
            ClickHouseConfig::new("http://127.0.0.1:9", "default")
                .with_target_insert_bytes(16 * 1024),
        )
        .unwrap()
        .with_encoding_hook(Arc::new(move || {
            drop_hook_started.notify_one();
            let _ = drop_hook_rx.lock().unwrap().recv();
        }));
        let drop_budget = Arc::new(ByteBudget::new(64 * 1024).unwrap());
        let drop_ctx = Ctx::new(
            RunId::new("run-drop-future"),
            Arc::clone(&drop_budget),
            CancellationToken::new(),
        );

        let drop_handle = tokio::spawn(async move {
            let _ = drop_sink
                .write(
                    &drop_ctx,
                    &handle,
                    &part,
                    Box::pin(stream::iter(vec![Ok(batch)])),
                )
                .await;
        });
        tokio::time::timeout(Duration::from_secs(5), drop_started.notified())
            .await
            .expect("worker must enter encoding hook");
        drop_handle.abort();
        let _ = drop_handle.await;

        // Even after the async task is aborted and dropped, the blocking worker still owns
        // PendingPayload so ByteBudget still accounts for its memory.
        assert!(drop_budget.stats().in_use > 0);
        drop_release_tx.send(()).unwrap();

        // Acquiring the full budget capacity waits until the worker drops PendingPayload.
        let full_permit = tokio::time::timeout(
            Duration::from_secs(5),
            drop_budget.acquire_cancellable(drop_budget.capacity(), &CancellationToken::new()),
        )
        .await
        .expect("worker must release permit after exiting")
        .unwrap();
        drop(full_permit);
        assert_eq!(drop_budget.stats().in_use, 0);
    }

    #[tokio::test]
    async fn custom_namespace_and_prefix_executes_ddl_insert_exchange_and_abort_in_overridden_db() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");

        let captured: Arc<std::sync::Mutex<Vec<(String, String)>>> =
            Arc::new(std::sync::Mutex::new(Vec::new()));
        let captured_srv = Arc::clone(&captured);

        let server = tokio::spawn(async move {
            // Expect: prepare (3 DDLs) + commit (EXCHANGE + DROP) + prepare2 (3 DDLs) + abort (1 DROP) = 9 requests
            for _ in 0..9 {
                let (mut stream, _) = listener.accept().await.expect("accept");
                let mut buf = vec![0u8; 16 * 1024];
                let n = stream.read(&mut buf).await.expect("read");
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                let mut parts = req.splitn(2, "\r\n\r\n");
                let head = parts.next().unwrap_or_default().to_owned();
                let body = parts.next().unwrap_or_default().to_owned();
                captured_srv.lock().expect("lock").push((head, body));
                let _ = stream
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                    .await;
            }
        });

        let sink = ClickHouseSink::new(ClickHouseConfig::new(format!("http://{addr}"), "default"))
            .expect("sink");

        let arrow_schema = Arc::new(arrow_schema::Schema::new(vec![arrow_schema::Field::new(
            "id",
            arrow_schema::DataType::Int64,
            false,
        )]));
        let schema = TargetSchema {
            table: TableId::new("public", "orders"),
            arrow_schema,
            primary_key: vec!["id".to_owned()],
            destination_naming: Some(DestinationNamingConfig {
                namespace_mode: unbak_core::DestinationNamespaceMode::Custom,
                namespace_format: Some("staging_${SOURCE_NAMESPACE}".to_owned()),
                table_prefix: Some("stg_".to_owned()),
            }),
        };

        let budget = Arc::new(unbak_core::ByteBudget::new(8 * 1024 * 1024).unwrap());
        let ctx = Ctx::new(
            RunId::new("run-ch-1"),
            Arc::clone(&budget),
            CancellationToken::new(),
        );
        let handle = sink
            .prepare(&ctx, &schema, WriteMode::Raw)
            .await
            .expect("prepare");
        assert_eq!(
            handle.target_table,
            TableId::new("staging_public", "stg_orders")
        );

        let _ = sink.commit(&ctx, handle, Vec::new()).await.expect("commit");

        let ctx2 = Ctx::new(RunId::new("run-ch-2"), budget, CancellationToken::new());
        let handle2 = sink
            .prepare(&ctx2, &schema, WriteMode::Raw)
            .await
            .expect("prepare 2");
        sink.abort(&ctx2, handle2).await.expect("abort");

        server.await.expect("server join");

        let requests = captured.lock().expect("lock");
        assert_eq!(requests.len(), 9);
        for (head, _) in requests.iter() {
            assert!(
                head.contains("database=staging_public"),
                "expected overridden database query param, got: {head}"
            );
        }
        assert!(requests[0].1.contains("`staging_public`.`stg_orders`"));
        assert!(
            requests[3]
                .1
                .contains("EXCHANGE TABLES `staging_public`.`stg_orders` AND `staging_public`.")
        );
        assert!(
            requests[8]
                .1
                .contains("DROP TABLE IF EXISTS `staging_public`.")
        );
    }

    #[tokio::test]
    async fn overridden_database_grant_error_reports_actionable_credential_message() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");

        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.expect("accept");
            let mut buf = vec![0u8; 8 * 1024];
            let _ = stream.read(&mut buf).await;
            let _ = stream
                .write_all(
                    b"HTTP/1.1 403 Forbidden\r\nX-ClickHouse-Exception-Code: 497\r\nContent-Length: 20\r\nConnection: close\r\n\r\nsensitive_row_secret",
                )
                .await;
        });

        let sink = ClickHouseSink::new(
            ClickHouseConfig::new(format!("http://{addr}"), "default").with_commit_credentials(
                ClickHouseCredentials::new("unbak_committer", {
                    format!(
                        "ch-test-{}",
                        std::hash::BuildHasher::hash_one(
                            &std::collections::hash_map::RandomState::new(),
                            std::time::SystemTime::now()
                        )
                    )
                }),
            ),
        )
        .expect("sink");

        let arrow_schema = Arc::new(arrow_schema::Schema::new(vec![arrow_schema::Field::new(
            "id",
            arrow_schema::DataType::Int64,
            false,
        )]));
        let schema = TargetSchema {
            table: TableId::new("public", "orders"),
            arrow_schema,
            primary_key: vec!["id".to_owned()],
            destination_naming: Some(DestinationNamingConfig {
                namespace_mode: unbak_core::DestinationNamespaceMode::Custom,
                namespace_format: Some("staging_${SOURCE_NAMESPACE}".to_owned()),
                table_prefix: Some("stg_".to_owned()),
            }),
        };

        let budget = Arc::new(unbak_core::ByteBudget::new(8 * 1024 * 1024).unwrap());
        let ctx = Ctx::new(RunId::new("run-ch-403"), budget, CancellationToken::new());
        let err = sink
            .prepare(&ctx, &schema, WriteMode::Raw)
            .await
            .expect_err("403 must fail");
        let msg = err.to_string();
        assert!(msg.contains("commit_credentials"));
        assert!(msg.contains("staging_public"));
        assert!(!msg.contains("sensitive_row_secret"));

        server.await.expect("server join");
    }

    #[tokio::test]
    async fn incremental_mode_appends_into_replacing_merge_tree_without_exchange_tables() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let captured = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let captured_srv = Arc::clone(&captured);

        let server = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = vec![0u8; 32 * 1024];
                let n = stream.read(&mut buf).await.unwrap_or(0);
                if n == 0 {
                    continue;
                }
                let req = String::from_utf8_lossy(&buf[..n]).into_owned();
                captured_srv.lock().expect("lock").push(req);
                let _ = stream
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                    .await;
            }
        });

        let sink =
            ClickHouseSink::new(ClickHouseConfig::new(format!("http://{addr}"), "analytics"))
                .expect("sink");
        let arrow_schema = Arc::new(arrow_schema::Schema::new(vec![
            arrow_schema::Field::new("claim_id", arrow_schema::DataType::Int64, false),
            arrow_schema::Field::new("updated_at", arrow_schema::DataType::Int64, false),
        ]));
        let schema = TargetSchema::new(
            TableId::new("dbo", "Claims"),
            Arc::clone(&arrow_schema),
            vec!["claim_id".to_owned()],
        );
        let budget = Arc::new(unbak_core::ByteBudget::new(8 * 1024 * 1024).unwrap());
        let ctx = Ctx::new(RunId::new("run-ch-inc"), budget, CancellationToken::new());

        let handle = sink
            .prepare(&ctx, &schema, WriteMode::Incremental)
            .await
            .expect("prepare incremental");
        let report = sink
            .commit(&ctx, handle, vec![])
            .await
            .expect("commit incremental");
        assert!(report.commit_id.starts_with("ch-incremental-"));

        server.abort();
        let reqs = captured.lock().expect("lock").clone();
        let joined = reqs.join("\n---\n");
        assert!(
            joined.contains("ReplacingMergeTree(`_version`)"),
            "incremental prepare must create ReplacingMergeTree(`_version`) tables: {joined}"
        );
        assert!(
            joined.contains("INSERT INTO `analytics`.`dbo_Claims` (`claim_id`, `updated_at`, `_version`) SELECT `claim_id`, `updated_at`,"),
            "incremental commit must append delta rows with monotonic _version: {joined}"
        );
        assert!(
            !joined.contains("EXCHANGE TABLES"),
            "incremental commit must not run EXCHANGE TABLES: {joined}"
        );
        assert!(
            joined.contains("DROP TABLE IF EXISTS `analytics`."),
            "incremental commit must clean up stage table: {joined}"
        );
    }

    #[tokio::test]
    async fn full_refresh_append_mode_appends_into_merge_tree_without_exchange_tables() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let captured = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let captured_srv = Arc::clone(&captured);

        let server = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = vec![0u8; 32 * 1024];
                let n = stream.read(&mut buf).await.unwrap_or(0);
                if n == 0 {
                    continue;
                }
                let req = String::from_utf8_lossy(&buf[..n]).into_owned();
                captured_srv.lock().expect("lock").push(req);
                let _ = stream
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                    .await;
            }
        });

        let sink =
            ClickHouseSink::new(ClickHouseConfig::new(format!("http://{addr}"), "analytics"))
                .expect("sink");
        let arrow_schema = Arc::new(arrow_schema::Schema::new(vec![
            arrow_schema::Field::new("snapshot_id", arrow_schema::DataType::Int64, false),
            arrow_schema::Field::new("region", arrow_schema::DataType::Utf8, false),
        ]));
        let schema = TargetSchema::new(
            TableId::new("public", "audit_snapshots"),
            Arc::clone(&arrow_schema),
            vec!["snapshot_id".to_owned()],
        );
        let budget = Arc::new(unbak_core::ByteBudget::new(8 * 1024 * 1024).unwrap());
        let ctx = Ctx::new(RunId::new("run-ch-fra"), budget, CancellationToken::new());

        let handle = sink
            .prepare(&ctx, &schema, WriteMode::FullRefreshAppend)
            .await
            .expect("prepare full_refresh_append");
        let report = sink
            .commit(&ctx, handle, vec![])
            .await
            .expect("commit full_refresh_append");
        assert!(report.commit_id.starts_with("ch-full-refresh-append-"));

        server.abort();
        let reqs = captured.lock().expect("lock").clone();
        let joined = reqs.join("\n---\n");
        assert!(
            joined.contains("ENGINE = MergeTree()"),
            "full_refresh_append prepare must create MergeTree() tables: {joined}"
        );
        assert!(
            !joined.contains("ReplacingMergeTree"),
            "full_refresh_append prepare must not use ReplacingMergeTree: {joined}"
        );
        assert!(
            joined.contains(
                "INSERT INTO `analytics`.`public_audit_snapshots` (`snapshot_id`, `region`) SELECT `snapshot_id`, `region` FROM `analytics`."
            ),
            "full_refresh_append commit must append rows via explicit column list INSERT INTO ... SELECT: {joined}"
        );
        assert!(
            !joined.contains("EXCHANGE TABLES"),
            "full_refresh_append commit must not run EXCHANGE TABLES: {joined}"
        );
        assert!(
            joined.contains("DROP TABLE IF EXISTS `analytics`."),
            "full_refresh_append commit must clean up stage table: {joined}"
        );
    }
}
