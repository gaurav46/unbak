//! Partition-aware worker execution engine (`WorkerRunner`) and multi-worker pool coordinator.

use std::collections::{HashSet, VecDeque};
use std::fmt;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::Duration;

use arrow_array::{Array, RecordBatch};
use arrow_select::concat::concat_batches;
use futures::{Stream, StreamExt};
use jiff::Timestamp;
use tokio::sync::mpsc;
use tokio::task::JoinSet;
use tokio_util::sync::CancellationToken;
use unbak_core::channel::{
    RecvOutcome, ReserveOutcome, SendOutcome, recv_cancellable, reserve_cancellable,
    send_cancellable_blocking,
};
use unbak_core::{
    BudgetPermit, ByteBudget, CheckpointTracker, CommitInfo, Ctx, Error, MAX_BUDGET_CAPACITY,
    Partition, PartitionCheckpoint, ProgressSnapshot, SendableBatchStream, Sink, Source,
    StageHandle, Transform,
};
use unbak_keys::{ExternalSecretStoreRegistry, KekProvider};
use unbak_server::models::{
    LeasedWork, PartitionWriteManifest, PushPartitionLogItem, ReportedLineageEdge, RunLogLevel,
};
use unbak_server::probes::ProbePolicy;
use unbak_server::store::{
    MAX_RUN_LOG_BATCH_BYTES, MAX_RUN_LOG_BATCH_ENTRIES, sanitize_run_log_message,
    sanitize_run_log_stage,
};

use crate::client::{DiscoveryLeaseClient, PartitionLeaseClient, ProbeLeaseClient};
use crate::dead_letter::{DeadLetterAccumulator, DeadLetterContext};
use crate::discovery::{
    DiscoveryOptions, execute_leased_discovery, poll_discovery_once_with_options,
};
use crate::error::{DeadLetterThresholdExceeded, FailureOrigin, Result, WorkerError};
use crate::lineage::{PartitionExecutionReport, PartitionStats};
use crate::metrics::WorkerMetrics;
use crate::probes::{
    DEFAULT_MAX_CONCURRENT_PROBES, WorkerProbeRuntime, execute_leased_probe, poll_probe_once,
};

/// Default bounded channel capacity between `Source -> Transform` and `Sink::write`.
pub const DEFAULT_CHANNEL_CAPACITY: usize = 8;

/// Default worker memory budget (64 MiB).
pub const DEFAULT_BYTE_BUDGET: usize = 64 * 1024 * 1024;

/// Default grace period to wait for a cancelled partition executor to unwind before dropping its
/// execution future.
pub const DEFAULT_CANCEL_GRACE_PERIOD: Duration = Duration::from_secs(5);

/// Configuration for a [`WorkerRunner`].
#[derive(Clone)]
pub struct WorkerConfig {
    /// Unique worker identifier reported on control-plane leases.
    pub worker_id: String,
    /// Optional normalized worker zone tag (e.g. `us-east-vpc`) restricting this worker to jobs
    /// targeting the same zone. `None` indicates an unzoned default worker.
    pub zone: Option<String>,
    /// Per-worker [`ByteBudget`] limit in bytes. Also acts as the default hard ceiling for
    /// per-pipeline `memory_limit_bytes` overrides unless [`Self::max_byte_budget_bytes`] is set.
    pub byte_budget_bytes: usize,
    /// Optional opt-in worker-side ceiling in bytes for per-pipeline `memory_limit_bytes`
    /// overrides.
    ///
    /// When `None`, per-pipeline overrides are clamped to [`Self::byte_budget_bytes`] so
    /// control-plane users cannot exceed the worker's configured `--memory-limit-bytes` ceiling
    /// (Goal G3). When `Some(cap)`, must satisfy `byte_budget_bytes <= cap <= MAX_BUDGET_CAPACITY`.
    pub max_byte_budget_bytes: Option<usize>,
    /// Bounded in-flight Arrow batch queue depth between transform and sink stages.
    pub channel_capacity: usize,
    /// Partition lease TTL in seconds when polling `unbak-server`.
    pub lease_ttl_secs: i64,
    /// Optional override for the partition lease heartbeat interval.
    ///
    /// When `None`, defaults to `max(lease_ttl_secs / 2, 1)` seconds. When `Some(interval)`,
    /// must be non-zero and no greater than `max(lease_ttl_secs / 2, 1)` seconds so operators
    /// can tighten abort latency without risking premature lease expiry.
    pub heartbeat_interval: Option<Duration>,
    /// Optional default data-plane progress stall timeout applied when a leased partition does not
    /// specify its own `stall_timeout_secs`. When `None`, stall detection is disabled unless
    /// configured on the pipeline.
    pub stall_timeout: Option<Duration>,
    /// Maximum duration to wait for an active partition executor to unwind after cancellation
    /// (lease loss, shutdown, or fatal auth error) before dropping the execution future.
    pub cancel_grace_period: Duration,
    /// Delay between polls when no leaseable partition is available.
    pub poll_interval: Duration,
    /// Optional local backup root directory confining local `mssql-bak` discovery and probes.
    /// When `None`, local `mssql-bak` discovery and local file probes fail closed.
    pub allowed_backup_dir: Option<PathBuf>,
    /// Optional local dead-letter root directory confining local `file://` dead-letter writes.
    /// When `None`, local `file://` dead-letter destinations fail closed.
    pub allowed_dead_letter_dir: Option<PathBuf>,
    /// Optional KEK provider used by worker-side authenticated probes to unwrap KEK-protected
    /// credential envelopes (ADR 0008).
    pub kek_provider: Option<Arc<dyn KekProvider>>,
    /// Registry of configured external secret store backends (AWS Secrets Manager, GCP Secret
    /// Manager, Azure Key Vault, `HashiCorp` Vault) used to resolve external secret references.
    pub external_secret_stores: Arc<ExternalSecretStoreRegistry>,
    /// Network SSRF policy enforced by worker-side authenticated probes.
    pub probe_policy: ProbePolicy,
    /// Per-worker concurrency cap for active probe executions.
    pub max_concurrent_probes: usize,
    /// Optional concurrency limit for table sampling and classification during snapshot
    /// discovery. When `None`, defaults to
    /// [`crate::discovery::DEFAULT_DISCOVERY_TABLE_CONCURRENCY`] capped by available host
    /// parallelism.
    pub discovery_table_concurrency: Option<usize>,
}

impl fmt::Debug for WorkerConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WorkerConfig")
            .field("worker_id", &self.worker_id)
            .field("zone", &self.zone)
            .field("byte_budget_bytes", &self.byte_budget_bytes)
            .field("max_byte_budget_bytes", &self.max_byte_budget_bytes)
            .field("channel_capacity", &self.channel_capacity)
            .field("lease_ttl_secs", &self.lease_ttl_secs)
            .field("heartbeat_interval", &self.heartbeat_interval)
            .field("stall_timeout", &self.stall_timeout)
            .field("cancel_grace_period", &self.cancel_grace_period)
            .field("poll_interval", &self.poll_interval)
            .field("allowed_backup_dir", &self.allowed_backup_dir)
            .field("allowed_dead_letter_dir", &self.allowed_dead_letter_dir)
            .field("has_kek_provider", &self.kek_provider.is_some())
            .field(
                "has_external_secret_stores",
                &!self.external_secret_stores.is_empty(),
            )
            .field("probe_policy", &self.probe_policy)
            .field("max_concurrent_probes", &self.max_concurrent_probes)
            .field(
                "discovery_table_concurrency",
                &self.discovery_table_concurrency,
            )
            .finish()
    }
}

impl WorkerConfig {
    /// Construct a [`WorkerConfig`] with sensible defaults for `worker_id`.
    pub fn new(worker_id: impl Into<String>) -> Self {
        Self {
            worker_id: worker_id.into(),
            zone: None,
            byte_budget_bytes: DEFAULT_BYTE_BUDGET,
            max_byte_budget_bytes: None,
            channel_capacity: DEFAULT_CHANNEL_CAPACITY,
            lease_ttl_secs: 60,
            heartbeat_interval: None,
            stall_timeout: None,
            cancel_grace_period: DEFAULT_CANCEL_GRACE_PERIOD,
            poll_interval: Duration::from_millis(250),
            allowed_backup_dir: None,
            allowed_dead_letter_dir: None,
            kek_provider: None,
            external_secret_stores: Arc::new(ExternalSecretStoreRegistry::new()),
            probe_policy: ProbePolicy::strict(),
            max_concurrent_probes: DEFAULT_MAX_CONCURRENT_PROBES,
            discovery_table_concurrency: None,
        }
    }

    /// Attach an optional worker zone tag to this configuration.
    #[must_use]
    pub fn with_zone(mut self, zone: Option<String>) -> Self {
        self.zone = zone;
        self
    }
}

struct AbortOnDrop<T>(tokio::task::JoinHandle<T>);

impl<T> Drop for AbortOnDrop<T> {
    fn drop(&mut self) {
        self.0.abort();
    }
}

impl<T> std::future::Future for AbortOnDrop<T> {
    type Output = std::result::Result<T, tokio::task::JoinError>;

    fn poll(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
        Pin::new(&mut self.0).poll(cx)
    }
}

struct CancelAndAbortOnDrop<T> {
    handle: tokio::task::JoinHandle<T>,
    cancel: CancellationToken,
}

impl<T> Drop for CancelAndAbortOnDrop<T> {
    fn drop(&mut self) {
        self.cancel.cancel();
        self.handle.abort();
    }
}

impl<T> std::future::Future for CancelAndAbortOnDrop<T> {
    type Output = std::result::Result<T, tokio::task::JoinError>;

    fn poll(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
        Pin::new(&mut self.handle).poll(cx)
    }
}

async fn send_error_cancellable(
    tx: &mpsc::Sender<unbak_core::Result<BudgetedBatch>>,
    err: Error,
    cancel: &CancellationToken,
) {
    match reserve_cancellable(tx, cancel).await {
        ReserveOutcome::Permit(slot) => slot.send(Err(err)),
        ReserveOutcome::Cancelled => {
            let _ = tx.try_send(Err(err));
        }
        ReserveOutcome::Closed => {}
    }
}

fn collect_batch_new_buffer_bytes(batch: &RecordBatch, seen: &mut HashSet<usize>) -> usize {
    let mut total = 0usize;
    let mut stack: Vec<_> = batch.columns().iter().map(|col| col.to_data()).collect();
    while let Some(data) = stack.pop() {
        if let Some(nulls) = data.nulls() {
            let buf = nulls.buffer();
            if buf.capacity() > 0 && seen.insert(buf.data_ptr().as_ptr() as usize) {
                total = total.saturating_add(buf.capacity());
            }
        }
        for buf in data.buffers() {
            if buf.capacity() > 0 && seen.insert(buf.data_ptr().as_ptr() as usize) {
                total = total.saturating_add(buf.capacity());
            }
        }
        stack.extend(data.child_data().iter().cloned());
    }
    total
}

#[expect(clippy::too_many_arguments)]
fn run_blocking_transform_worker(
    handle: &tokio::runtime::Handle,
    mut raw_rx: mpsc::Receiver<BudgetedBatch>,
    transforms: &Arc<[Arc<dyn Transform>]>,
    budget: &ByteBudget,
    worker_cancel: &CancellationToken,
    parent_cancel: &CancellationToken,
    tx: &mpsc::Sender<unbak_core::Result<BudgetedBatch>>,
    tracker: &CheckpointTracker,
    dead_letter: Option<DeadLetterContext>,
) -> Result<(PartitionStats, Option<arrow_schema::SchemaRef>)> {
    let mut stats = PartitionStats::default();
    let mut observed_output_schema: Option<arrow_schema::SchemaRef> = None;
    let mut dlq = match dead_letter.filter(DeadLetterContext::is_quarantine_continue) {
        Some(ctx) => Some(DeadLetterAccumulator::new(
            ctx,
            budget.clone(),
            worker_cancel.clone(),
        )?),
        None => None,
    };

    loop {
        let item = match handle.block_on(recv_cancellable(&mut raw_rx, worker_cancel)) {
            RecvOutcome::Item(item) => item,
            RecvOutcome::Closed => break,
            RecvOutcome::Cancelled => {
                let _ = tx.try_send(Err(Error::Cancelled));
                return Err(WorkerError::Core(Error::Cancelled));
            }
        };

        let BudgetedBatch {
            batch: raw_batch,
            _permit: raw_permit,
        } = item;

        stats.batches_processed = stats.batches_processed.saturating_add(1);
        stats.rows_in = stats
            .rows_in
            .saturating_add(u64::try_from(raw_batch.num_rows()).unwrap_or(0));

        let raw_for_quarantine = if dlq.is_some() {
            Some(raw_batch.clone())
        } else {
            None
        };
        let mut current = Some(raw_batch);
        let mut batch_data_err: Option<(&'static str, Error)> = None;
        for transform in transforms.iter() {
            if worker_cancel.is_cancelled() {
                drop(raw_for_quarantine);
                drop(raw_permit);
                let _ = tx.try_send(Err(Error::Cancelled));
                return Err(WorkerError::Core(Error::Cancelled));
            }
            let Some(batch_in) = current.take() else {
                break;
            };
            match transform.apply(batch_in) {
                Ok(transformed) => current = Some(transformed),
                Err(err) if err.kind() == unbak_core::ErrorKind::Data && dlq.is_some() => {
                    batch_data_err = Some((transform.name(), err));
                    break;
                }
                Err(err) => {
                    drop(raw_for_quarantine);
                    drop(raw_permit);
                    handle.block_on(send_error_cancellable(
                        tx,
                        Error::data("worker_transform", err.to_string()),
                        parent_cancel,
                    ));
                    return Err(WorkerError::stage(FailureOrigin::Policy, err));
                }
            }
        }

        let current = if let Some((initial_stage, initial_err)) = batch_data_err {
            let Some(raw_batch) = raw_for_quarantine else {
                drop(raw_permit);
                return Err(WorkerError::stage(
                    FailureOrigin::Worker,
                    Error::bug("missing raw batch during dead-letter quarantine"),
                ));
            };
            let total_rows = raw_batch.num_rows();
            if total_rows == 0 {
                drop(raw_batch);
                drop(raw_permit);
                continue;
            }
            if total_rows == 1 {
                if let Some(acc) = dlq.as_mut()
                    && let Err(dlq_err) =
                        acc.record_rejected_batch(handle, &raw_batch, initial_stage, &initial_err)
                {
                    drop(raw_batch);
                    drop(raw_permit);
                    handle.block_on(send_error_cancellable(
                        tx,
                        Error::data("dead_letter_threshold", dlq_err.to_string()),
                        parent_cancel,
                    ));
                    return Err(dlq_err);
                }
                drop(raw_batch);
                drop(raw_permit);
                continue;
            }

            // Seed with all buffers owned by raw_batch, already covered by raw_permit until
            // drop(raw_permit), so zero-copy pass-through slices are not double-charged.
            let mut seen_buffers = HashSet::new();
            let _ = collect_batch_new_buffer_bytes(&raw_batch, &mut seen_buffers);

            let mut valid_slices: Vec<RecordBatch> = Vec::new();
            let mut valid_slice_permits: Vec<BudgetPermit> = Vec::new();
            let mid = total_rows / 2;
            let mut pending: Vec<(usize, usize)> = vec![(mid, total_rows - mid), (0, mid)];

            while let Some((offset, len)) = pending.pop() {
                if worker_cancel.is_cancelled() {
                    drop(valid_slices);
                    drop(valid_slice_permits);
                    drop(raw_batch);
                    drop(raw_permit);
                    let _ = tx.try_send(Err(Error::Cancelled));
                    return Err(WorkerError::Core(Error::Cancelled));
                }
                let raw_slice = raw_batch.slice(offset, len);
                let mut slice_current = Some(raw_slice.clone());
                let mut slice_failed = false;
                for transform in transforms.iter() {
                    let Some(slice_in) = slice_current.take() else {
                        break;
                    };
                    match transform.apply(slice_in) {
                        Ok(transformed) => slice_current = Some(transformed),
                        Err(slice_err) if slice_err.kind() == unbak_core::ErrorKind::Data => {
                            if len == 1 {
                                if let Some(acc) = dlq.as_mut()
                                    && let Err(dlq_err) = acc.record_rejected_batch(
                                        handle,
                                        &raw_slice,
                                        transform.name(),
                                        &slice_err,
                                    )
                                {
                                    drop(valid_slices);
                                    drop(valid_slice_permits);
                                    drop(raw_batch);
                                    drop(raw_permit);
                                    handle.block_on(send_error_cancellable(
                                        tx,
                                        Error::data("dead_letter_threshold", dlq_err.to_string()),
                                        parent_cancel,
                                    ));
                                    return Err(dlq_err);
                                }
                            } else {
                                let half = len / 2;
                                // Push right half before left half so valid slices and rejected
                                // rows preserve exact ascending row order.
                                pending.push((offset + half, len - half));
                                pending.push((offset, half));
                            }
                            slice_failed = true;
                            break;
                        }
                        Err(slice_err) => {
                            drop(valid_slices);
                            drop(valid_slice_permits);
                            drop(raw_batch);
                            drop(raw_permit);
                            handle.block_on(send_error_cancellable(
                                tx,
                                Error::data("worker_transform", slice_err.to_string()),
                                parent_cancel,
                            ));
                            return Err(WorkerError::stage(FailureOrigin::Policy, slice_err));
                        }
                    }
                }
                if !slice_failed
                    && let Some(valid_slice) = slice_current
                    && valid_slice.num_rows() > 0
                {
                    let new_bytes = collect_batch_new_buffer_bytes(&valid_slice, &mut seen_buffers);
                    if new_bytes > 0 {
                        let slice_permit = match budget.try_acquire(new_bytes) {
                            Ok(Some(p)) => p,
                            Ok(None) => {
                                drop(valid_slices);
                                drop(valid_slice_permits);
                                drop(raw_batch);
                                drop(raw_permit);
                                let err = Error::BudgetExceeded {
                                    requested: new_bytes,
                                    capacity: budget.capacity(),
                                };
                                handle.block_on(send_error_cancellable(
                                    tx,
                                    Error::data("worker_transform", err.to_string()),
                                    parent_cancel,
                                ));
                                return Err(WorkerError::Core(err));
                            }
                            Err(err) => {
                                drop(valid_slices);
                                drop(valid_slice_permits);
                                drop(raw_batch);
                                drop(raw_permit);
                                let _ = tx.try_send(Err(Error::Cancelled));
                                return Err(WorkerError::Core(err));
                            }
                        };
                        valid_slice_permits.push(slice_permit);
                    }
                    valid_slices.push(valid_slice);
                }
            }
            drop(raw_batch);

            if valid_slices.is_empty() {
                drop(valid_slice_permits);
                drop(raw_permit);
                continue;
            }
            let valid_schema = valid_slices[0].schema();
            // Compact via concat_batches even when a single slice survives so output batches
            // release unreferenced parent buffers before downstream ByteBudget accounting.
            let combined_valid = match concat_batches(&valid_schema, &valid_slices) {
                Ok(batch) => batch,
                Err(err) => {
                    drop(valid_slices);
                    drop(valid_slice_permits);
                    drop(raw_permit);
                    let core_err = Error::data("worker_transform", err.to_string());
                    handle.block_on(send_error_cancellable(
                        tx,
                        Error::data("worker_transform", core_err.to_string()),
                        parent_cancel,
                    ));
                    return Err(WorkerError::stage(FailureOrigin::Policy, core_err));
                }
            };
            drop(valid_slices);
            drop(valid_slice_permits);
            combined_valid
        } else {
            drop(raw_for_quarantine);
            match current {
                Some(batch) => batch,
                None => {
                    drop(raw_permit);
                    continue;
                }
            }
        };

        // Release the input raw-batch permit before acquiring the output permit to prevent
        // FIFO hold-and-wait deadlocks on a shared ByteBudget.
        drop(raw_permit);

        if observed_output_schema.is_none() {
            observed_output_schema = Some(current.schema());
        }

        let batch_bytes = current.get_array_memory_size().max(1);
        stats.peak_batch_bytes = stats.peak_batch_bytes.max(batch_bytes);
        let permit = match handle.block_on(budget.acquire_cancellable(batch_bytes, worker_cancel)) {
            Ok(p) => p,
            Err(err) => {
                let _ = tx.try_send(Err(Error::Cancelled));
                return Err(WorkerError::Core(err));
            }
        };

        let batch_rows_out = u64::try_from(current.num_rows()).unwrap_or(0);
        stats.rows_out = stats.rows_out.saturating_add(batch_rows_out);
        tracker.commit_source_batch_to_sink(batch_rows_out);

        match send_cancellable_blocking(
            handle,
            tx,
            worker_cancel,
            Ok(BudgetedBatch {
                batch: current,
                _permit: permit,
            }),
        ) {
            SendOutcome::Sent => {}
            SendOutcome::Closed => {
                return Err(WorkerError::Core(Error::transient(
                    "worker_pipeline",
                    "sink channel closed early",
                )));
            }
            SendOutcome::Cancelled => {
                let _ = tx.try_send(Err(Error::Cancelled));
                return Err(WorkerError::Core(Error::Cancelled));
            }
        }
    }

    if let Some(acc) = dlq {
        let summary = match acc.finish(handle) {
            Ok(summary) => summary,
            Err(err) => {
                handle.block_on(send_error_cancellable(
                    tx,
                    Error::transient("dead_letter_flush", err.to_string()),
                    parent_cancel,
                ));
                return Err(err);
            }
        };
        stats.rows_rejected = summary.rows_rejected;
        stats.rejection_reasons = summary.rejection_reasons;
        stats.dead_letter_artifacts = summary.artifacts;
    }

    Ok((stats, observed_output_schema))
}

async fn pump_budgeted_source_to_worker(
    mut source_stream: SendableBatchStream,
    raw_tx: mpsc::Sender<BudgetedBatch>,
    budget: &ByteBudget,
    worker_cancel: &CancellationToken,
    tracker: Option<&CheckpointTracker>,
) -> Option<WorkerError> {
    let mut reader_err: Option<WorkerError> = None;
    loop {
        let slot = match reserve_cancellable(&raw_tx, worker_cancel).await {
            ReserveOutcome::Permit(permit) => permit,
            ReserveOutcome::Closed => break,
            ReserveOutcome::Cancelled => {
                reader_err = Some(WorkerError::Core(Error::Cancelled));
                break;
            }
        };

        let next_item = tokio::select! {
            biased;
            () = worker_cancel.cancelled() => {
                drop(slot);
                reader_err = Some(WorkerError::Core(Error::Cancelled));
                break;
            }
            () = raw_tx.closed() => {
                drop(slot);
                break;
            }
            next = source_stream.next() => next,
        };

        let Some(item) = next_item else {
            drop(slot);
            break;
        };

        if worker_cancel.is_cancelled() {
            drop(slot);
            reader_err = Some(WorkerError::Core(Error::Cancelled));
            break;
        }

        let batch = match item {
            Ok(b) => b,
            Err(err) => {
                drop(slot);
                reader_err = Some(WorkerError::stage(FailureOrigin::Source, err));
                break;
            }
        };

        let raw_bytes = batch.get_array_memory_size().max(1);
        if let Some(tracker) = tracker {
            let batch_rows = u64::try_from(batch.num_rows()).unwrap_or(0);
            tracker
                .record_source_batch_read(batch_rows, u64::try_from(raw_bytes).unwrap_or(u64::MAX));
        }
        tokio::select! {
            biased;
            () = worker_cancel.cancelled() => {
                drop(slot);
                reader_err = Some(WorkerError::Core(Error::Cancelled));
                break;
            }
            () = raw_tx.closed() => {
                drop(slot);
                break;
            }
            permit_res = budget.acquire_cancellable(raw_bytes, worker_cancel) => {
                match permit_res {
                    Ok(raw_permit) => slot.send(BudgetedBatch {
                        batch,
                        _permit: raw_permit,
                    }),
                    Err(err) => {
                        drop(slot);
                        reader_err = Some(WorkerError::Core(err));
                        break;
                    }
                }
            }
        }
    }

    if let Some(err) = reader_err {
        worker_cancel.cancel();
        drop(raw_tx);
        return Some(err);
    }

    drop(raw_tx);
    None
}

#[expect(clippy::too_many_arguments)]
fn spawn_transformed_producer(
    source_stream: SendableBatchStream,
    shared_transforms: Arc<[Arc<dyn Transform>]>,
    budget: Arc<ByteBudget>,
    cancel: CancellationToken,
    tx: mpsc::Sender<unbak_core::Result<BudgetedBatch>>,
    channel_capacity: usize,
    tracker: Arc<CheckpointTracker>,
    dead_letter: Option<DeadLetterContext>,
) -> CancelAndAbortOnDrop<Result<(PartitionStats, Option<arrow_schema::SchemaRef>)>> {
    let worker_cancel = cancel.child_token();
    let worker_cancel_for_guard = worker_cancel.clone();

    let handle = tokio::spawn(async move {
        let (raw_tx, raw_rx) = mpsc::channel::<BudgetedBatch>(channel_capacity);
        let rt_handle = tokio::runtime::Handle::current();

        let worker_budget = Arc::clone(&budget);
        let worker_cancel_for_task = worker_cancel.clone();
        let parent_cancel_for_task = cancel.clone();
        let tx_for_worker = tx.clone();
        let tracker_for_worker = Arc::clone(&tracker);

        let worker_handle = tokio::task::spawn_blocking(move || {
            run_blocking_transform_worker(
                &rt_handle,
                raw_rx,
                &shared_transforms,
                &worker_budget,
                &worker_cancel_for_task,
                &parent_cancel_for_task,
                &tx_for_worker,
                &tracker_for_worker,
                dead_letter,
            )
        });

        if let Some(err) = pump_budgeted_source_to_worker(
            source_stream,
            raw_tx,
            &budget,
            &worker_cancel,
            Some(&tracker),
        )
        .await
        {
            let _ = worker_handle.await;
            match &err {
                WorkerError::Core(Error::Cancelled) => {
                    let _ = tx.try_send(Err(Error::Cancelled));
                }
                WorkerError::Core(core_err)
                | WorkerError::Stage {
                    source: core_err, ..
                } => {
                    send_error_cancellable(
                        &tx,
                        Error::transient("worker_read", core_err.to_string()),
                        &cancel,
                    )
                    .await;
                }
                _ => {
                    let _ = tx.try_send(Err(Error::Cancelled));
                }
            }
            drop(tx);
            return Err(err);
        }

        match worker_handle.await {
            Ok(res) => {
                drop(tx);
                res
            }
            Err(join_err) => {
                send_error_cancellable(
                    &tx,
                    Error::bug("worker transform blocking task failed"),
                    &cancel,
                )
                .await;
                drop(tx);
                Err(WorkerError::TaskJoin(join_err.to_string()))
            }
        }
    });

    CancelAndAbortOnDrop {
        handle,
        cancel: worker_cancel_for_guard,
    }
}

fn run_blocking_scan_only_worker(
    handle: &tokio::runtime::Handle,
    mut raw_rx: mpsc::Receiver<BudgetedBatch>,
    transforms: &Arc<[Arc<dyn Transform>]>,
    worker_cancel: &CancellationToken,
) -> Result<()> {
    loop {
        let item = match handle.block_on(recv_cancellable(&mut raw_rx, worker_cancel)) {
            RecvOutcome::Item(item) => item,
            RecvOutcome::Closed => break,
            RecvOutcome::Cancelled => return Err(WorkerError::Core(Error::Cancelled)),
        };

        let BudgetedBatch {
            batch: raw_batch,
            _permit: raw_permit,
        } = item;

        let mut current = raw_batch;
        for transform in transforms.iter() {
            if worker_cancel.is_cancelled() {
                drop(current);
                drop(raw_permit);
                return Err(WorkerError::Core(Error::Cancelled));
            }
            current = match transform.apply(current) {
                Ok(transformed) => transformed,
                Err(err) => {
                    drop(raw_permit);
                    return Err(WorkerError::stage(FailureOrigin::Policy, err));
                }
            };
        }

        // Drop the transformed batch and release the input permit immediately so large batches do
        // not stall `per_worker_budget_bytes`.
        drop(current);
        drop(raw_permit);
    }

    Ok(())
}

fn spawn_scan_only_producer(
    source_stream: SendableBatchStream,
    shared_transforms: Arc<[Arc<dyn Transform>]>,
    budget: Arc<ByteBudget>,
    cancel: CancellationToken,
    channel_capacity: usize,
) -> CancelAndAbortOnDrop<Result<()>> {
    let worker_cancel = cancel.child_token();
    let worker_cancel_for_guard = worker_cancel.clone();

    let handle = tokio::spawn(async move {
        let (raw_tx, raw_rx) = mpsc::channel::<BudgetedBatch>(channel_capacity);
        let rt_handle = tokio::runtime::Handle::current();
        let worker_cancel_for_task = worker_cancel.clone();

        let worker_handle = tokio::task::spawn_blocking(move || {
            run_blocking_scan_only_worker(
                &rt_handle,
                raw_rx,
                &shared_transforms,
                &worker_cancel_for_task,
            )
        });

        if let Some(err) =
            pump_budgeted_source_to_worker(source_stream, raw_tx, &budget, &worker_cancel, None)
                .await
        {
            let _ = worker_handle.await;
            return Err(err);
        }

        match worker_handle.await {
            Ok(res) => res,
            Err(join_err) => Err(WorkerError::TaskJoin(join_err.to_string())),
        }
    });

    CancelAndAbortOnDrop {
        handle,
        cancel: worker_cancel_for_guard,
    }
}

struct BudgetedBatch {
    batch: RecordBatch,
    _permit: BudgetPermit,
}

struct BudgetedBatchStream {
    rx: mpsc::Receiver<unbak_core::Result<BudgetedBatch>>,
}

impl Stream for BudgetedBatchStream {
    type Item = unbak_core::Result<RecordBatch>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        match self.rx.poll_recv(cx) {
            Poll::Ready(Some(Ok(item))) => {
                // Permit drops immediately as the batch is handed to Sink::write, freeing
                // queue-reservation capacity as backpressure drains.
                let BudgetedBatch { batch, _permit } = item;
                Poll::Ready(Some(Ok(batch)))
            }
            Poll::Ready(Some(Err(err))) => Poll::Ready(Some(Err(err))),
            Poll::Ready(None) => Poll::Ready(None),
            Poll::Pending => Poll::Pending,
        }
    }
}

/// Partition execution engine implementing `Source -> Transform* -> Sink` with bounded
/// [`ByteBudget`] accounting, bounded backpressure channels, and [`tokio_util::sync::CancellationToken`]
/// observation.
#[derive(Debug, Clone)]
pub struct WorkerRunner {
    config: WorkerConfig,
    metrics: WorkerMetrics,
}

impl WorkerRunner {
    /// Create a new [`WorkerRunner`] from `config`.
    ///
    /// # Errors
    /// Returns [`WorkerError::InvalidConfig`] if `worker_id` is empty, `byte_budget_bytes == 0`,
    /// `channel_capacity == 0`, or `heartbeat_interval` is zero or exceeds half the lease TTL.
    pub fn new(config: WorkerConfig) -> Result<Self> {
        if config.worker_id.trim().is_empty() {
            return Err(WorkerError::InvalidConfig(
                "worker_id must be non-empty".to_owned(),
            ));
        }
        if config.byte_budget_bytes == 0 {
            return Err(WorkerError::InvalidConfig(
                "byte_budget_bytes must be positive".to_owned(),
            ));
        }
        if config.byte_budget_bytes > MAX_BUDGET_CAPACITY {
            return Err(WorkerError::InvalidConfig(format!(
                "byte_budget_bytes ({}) must not exceed MAX_BUDGET_CAPACITY ({MAX_BUDGET_CAPACITY})",
                config.byte_budget_bytes
            )));
        }
        if let Some(max_cap) = config.max_byte_budget_bytes {
            if max_cap < config.byte_budget_bytes {
                return Err(WorkerError::InvalidConfig(format!(
                    "max_byte_budget_bytes ({max_cap}) must be at least byte_budget_bytes ({})",
                    config.byte_budget_bytes
                )));
            }
            if max_cap > MAX_BUDGET_CAPACITY {
                return Err(WorkerError::InvalidConfig(format!(
                    "max_byte_budget_bytes ({max_cap}) must not exceed MAX_BUDGET_CAPACITY ({MAX_BUDGET_CAPACITY})"
                )));
            }
        }
        if config.channel_capacity == 0 {
            return Err(WorkerError::InvalidConfig(
                "channel_capacity must be positive".to_owned(),
            ));
        }
        if config.discovery_table_concurrency == Some(0) {
            return Err(WorkerError::InvalidConfig(
                "discovery_table_concurrency must be positive".to_owned(),
            ));
        }
        if let Some(stall_timeout) = config.stall_timeout
            && stall_timeout.is_zero()
        {
            return Err(WorkerError::InvalidConfig(
                "stall_timeout must be positive".to_owned(),
            ));
        }
        if let Some(interval) = config.heartbeat_interval {
            if interval.is_zero() {
                return Err(WorkerError::InvalidConfig(
                    "heartbeat_interval must be positive".to_owned(),
                ));
            }
            let max_heartbeat = default_heartbeat_interval(config.lease_ttl_secs);
            if interval > max_heartbeat {
                return Err(WorkerError::InvalidConfig(format!(
                    "heartbeat_interval ({}ms) must not exceed half the lease TTL ({}s)",
                    interval.as_millis(),
                    max_heartbeat.as_secs()
                )));
            }
        }
        Ok(Self {
            config,
            metrics: WorkerMetrics::new(),
        })
    }

    /// Attach a shared [`WorkerMetrics`] registry to this runner so the lease loop and a
    /// dedicated `/metrics` listener report the same counters and `ByteBudget` gauges.
    #[must_use]
    pub fn with_metrics(mut self, metrics: WorkerMetrics) -> Self {
        self.metrics = metrics;
        self
    }

    /// Borrow the [`WorkerMetrics`] registry associated with this runner.
    #[must_use]
    pub fn metrics(&self) -> &WorkerMetrics {
        &self.metrics
    }

    /// Borrow the active [`WorkerConfig`].
    pub fn config(&self) -> &WorkerConfig {
        &self.config
    }

    /// Return the effective partition lease heartbeat interval.
    pub fn effective_heartbeat_interval(&self) -> Duration {
        self.config
            .heartbeat_interval
            .unwrap_or_else(|| default_heartbeat_interval(self.config.lease_ttl_secs))
    }

    /// Execute a single leased [`Partition`] from `source` through `transforms` into `sink`.
    ///
    /// Honors `ctx.cancel()`, reserves batch memory from `ctx.budget()`, and returns the sink's
    /// [`unbak_core::PartitionWrite`] along with value-free [`PartitionStats`] and column lineage.
    pub async fn execute_partition(
        &self,
        ctx: &Ctx,
        source: &dyn Source,
        transforms: &[Arc<dyn Transform>],
        sink: &dyn Sink,
        stage: &StageHandle,
        partition: &Partition,
    ) -> Result<PartitionExecutionReport> {
        self.execute_partition_from_checkpoint(
            ctx, source, transforms, sink, stage, partition, None, None,
        )
        .await
    }

    /// Execute a single [`Partition`] from `source` through `transforms` without writing to a sink.
    ///
    /// Used by key-scan-only subsetting waves that populate [`crate::subset::KeptKeyStore`] without
    /// staging or committing sink output. When `transforms` is non-empty, `source.read` batches are
    /// budgeted via `ctx.budget()` and pipelined over a bounded channel to a
    /// `tokio::task::spawn_blocking` worker so synchronous transform work cannot starve Tokio async
    /// worker threads.
    pub async fn execute_partition_scan_only(
        &self,
        ctx: &Ctx,
        source: &dyn Source,
        transforms: &[Arc<dyn Transform>],
        partition: &Partition,
    ) -> Result<()> {
        if ctx.is_cancelled() {
            return Err(WorkerError::Core(Error::Cancelled));
        }

        let mut source_stream = source
            .read(ctx, partition)
            .await
            .map_err(|err| WorkerError::stage(FailureOrigin::Source, err))?;

        let cancel = ctx.cancel().clone();
        if transforms.is_empty() {
            loop {
                let item = tokio::select! {
                    biased;
                    () = cancel.cancelled() => return Err(WorkerError::Core(Error::Cancelled)),
                    next = source_stream.next() => match next {
                        Some(item) => item,
                        None => return Ok(()),
                    },
                };
                if cancel.is_cancelled() {
                    return Err(WorkerError::Core(Error::Cancelled));
                }
                item.map_err(|err| WorkerError::stage(FailureOrigin::Source, err))?;
            }
        }

        let shared_transforms: Arc<[Arc<dyn Transform>]> = Arc::from(transforms);
        let producer_handle = spawn_scan_only_producer(
            source_stream,
            shared_transforms,
            Arc::clone(ctx.budget()),
            cancel,
            self.config.channel_capacity,
        );
        producer_handle
            .await
            .map_err(|join_err| WorkerError::TaskJoin(join_err.to_string()))?
    }

    /// Execute a single leased [`Partition`] optionally resuming from a previously persisted
    /// [`PartitionCheckpoint`] and coordinating sink flush checkpoints through `tracker`.
    ///
    /// Honors `ctx.cancel()`, reserves batch memory from `ctx.budget()`, and returns the sink's
    /// [`unbak_core::PartitionWrite`] along with value-free [`PartitionStats`] and column lineage.
    #[expect(clippy::too_many_arguments)]
    pub async fn execute_partition_from_checkpoint(
        &self,
        ctx: &Ctx,
        source: &dyn Source,
        transforms: &[Arc<dyn Transform>],
        sink: &dyn Sink,
        stage: &StageHandle,
        partition: &Partition,
        checkpoint: Option<&PartitionCheckpoint>,
        tracker: Option<Arc<CheckpointTracker>>,
    ) -> Result<PartitionExecutionReport> {
        self.execute_partition_with_dead_letter(
            ctx, source, transforms, sink, stage, partition, checkpoint, tracker, None,
        )
        .await
    }

    /// Execute a single leased [`Partition`] with an optional [`DeadLetterContext`] controlling
    /// row-level quarantine and governed object-store dead-letter capture.
    ///
    /// When `dead_letter` is `None` or configured with `fail_partition`, any non-retryable data
    /// error aborts the partition immediately. When configured with `quarantine_continue`, valid
    /// rows continue streaming to `sink` while rejected rows are written as Parquet (and
    /// envelope-encrypted when a KEK provider is supplied) up to
    /// `max_rejected_rows_per_partition`.
    #[expect(clippy::too_many_arguments)]
    pub async fn execute_partition_with_dead_letter(
        &self,
        ctx: &Ctx,
        source: &dyn Source,
        transforms: &[Arc<dyn Transform>],
        sink: &dyn Sink,
        stage: &StageHandle,
        partition: &Partition,
        checkpoint: Option<&PartitionCheckpoint>,
        tracker: Option<Arc<CheckpointTracker>>,
        dead_letter: Option<DeadLetterContext>,
    ) -> Result<PartitionExecutionReport> {
        if ctx.is_cancelled() {
            return Err(WorkerError::Core(Error::Cancelled));
        }

        let dlq_limit_check = dead_letter
            .as_ref()
            .filter(|dlq| dlq.is_quarantine_continue())
            .map(|dlq| (dlq.partition_id.clone(), dlq.max_rejected_rows()));

        let active_tracker = tracker
            .or_else(|| ctx.checkpoint_tracker().map(Arc::clone))
            .unwrap_or_else(|| Arc::new(CheckpointTracker::new(checkpoint.cloned())));
        let exec_ctx = ctx
            .clone()
            .with_checkpoint_tracker(Arc::clone(&active_tracker));

        let mut source_stream = source
            .read(&exec_ctx, partition)
            .await
            .map_err(|err| WorkerError::stage(FailureOrigin::Source, err))?;
        let (tx, rx) =
            mpsc::channel::<unbak_core::Result<BudgetedBatch>>(self.config.channel_capacity);

        let sink_stream: SendableBatchStream = Box::pin(BudgetedBatchStream { rx });
        let sink_fut = sink.write(&exec_ctx, stage, partition, sink_stream);

        let budget = Arc::clone(exec_ctx.budget());
        let cancel = exec_ctx.cancel().clone();

        let (producer_join_res, sink_res) = if transforms.is_empty() {
            let producer_tracker = Arc::clone(&active_tracker);
            let producer_handle = AbortOnDrop(tokio::spawn(async move {
                let mut stats = PartitionStats::default();
                loop {
                    let item = tokio::select! {
                        biased;
                        () = cancel.cancelled() => {
                            let _ = tx.try_send(Err(Error::Cancelled));
                            return Err(WorkerError::Core(Error::Cancelled));
                        }
                        next = source_stream.next() => match next {
                            Some(item) => item,
                            None => break,
                        },
                    };
                    if cancel.is_cancelled() {
                        let _ = tx.try_send(Err(Error::Cancelled));
                        return Err(WorkerError::Core(Error::Cancelled));
                    }

                    let batch = match item {
                        Ok(b) => b,
                        Err(err) => {
                            let _ = tx
                                .send(Err(Error::transient("worker_read", err.to_string())))
                                .await;
                            return Err(WorkerError::stage(FailureOrigin::Source, err));
                        }
                    };

                    stats.batches_processed = stats.batches_processed.saturating_add(1);
                    stats.rows_in = stats
                        .rows_in
                        .saturating_add(u64::try_from(batch.num_rows()).unwrap_or(0));

                    let batch_bytes = batch.get_array_memory_size().max(1);
                    producer_tracker.record_source_batch_read(
                        u64::try_from(batch.num_rows()).unwrap_or(0),
                        u64::try_from(batch_bytes).unwrap_or(u64::MAX),
                    );
                    stats.peak_batch_bytes = stats.peak_batch_bytes.max(batch_bytes);
                    let permit = match budget.acquire_cancellable(batch_bytes, &cancel).await {
                        Ok(p) => p,
                        Err(err) => {
                            let _ = tx.try_send(Err(Error::Cancelled));
                            return Err(WorkerError::Core(err));
                        }
                    };

                    let batch_rows_out = u64::try_from(batch.num_rows()).unwrap_or(0);
                    stats.rows_out = stats.rows_out.saturating_add(batch_rows_out);
                    producer_tracker.commit_source_batch_to_sink(batch_rows_out);

                    tokio::select! {
                        biased;
                        () = cancel.cancelled() => {
                            return Err(WorkerError::Core(Error::Cancelled));
                        }
                        send_res = tx.send(Ok(BudgetedBatch {
                            batch,
                            _permit: permit,
                        })) => {
                            if send_res.is_err() {
                                return Err(WorkerError::Core(Error::transient(
                                    "worker_pipeline",
                                    "sink channel closed early",
                                )));
                            }
                        }
                    }
                }
                drop(tx);
                Ok((stats, None))
            }));
            tokio::join!(producer_handle, sink_fut)
        } else {
            let shared_transforms: Arc<[Arc<dyn Transform>]> = Arc::from(transforms);
            let producer_handle = spawn_transformed_producer(
                source_stream,
                shared_transforms,
                budget,
                cancel,
                tx,
                self.config.channel_capacity,
                Arc::clone(&active_tracker),
                dead_letter,
            );
            tokio::join!(producer_handle, sink_fut)
        };
        let producer_res =
            producer_join_res.map_err(|join_err| WorkerError::TaskJoin(join_err.to_string()))?;
        let ((mut stats, observed_output_schema), write) = match (producer_res, sink_res) {
            (Ok(res), Ok(write)) => (res, write),
            (
                Err(WorkerError::Core(Error::Transient {
                    context: "worker_pipeline",
                    ..
                })),
                Err(sink_err),
            ) => return Err(WorkerError::stage(FailureOrigin::Sink, sink_err)),
            (Err(producer_err), _) => return Err(producer_err),
            (Ok(_), Err(sink_err)) => {
                return Err(WorkerError::stage(FailureOrigin::Sink, sink_err));
            }
        };
        stats.bytes_written = write.bytes_written;

        if let Some((partition_id_label, max_rejected)) = dlq_limit_check
            && stats.rows_rejected > max_rejected
        {
            return Err(WorkerError::DeadLetterThresholdExceeded(Box::new(
                DeadLetterThresholdExceeded {
                    partition_id: partition_id_label,
                    rows_rejected: stats.rows_rejected,
                    max_rejected_rows: max_rejected,
                    rejection_reasons: stats.rejection_reasons,
                    dead_letter_artifacts: stats.dead_letter_artifacts,
                },
            )));
        }

        let rule_chain = if transforms.is_empty() {
            "keep".to_owned()
        } else {
            transforms
                .iter()
                .map(|t| t.name())
                .collect::<Vec<_>>()
                .join(" -> ")
        };

        let src_table = partition.selection.table.to_string();
        let dst_table = stage.target_table.to_string();
        let column_edges: Vec<(String, String)> = if let Some(schema) = observed_output_schema {
            schema
                .fields()
                .iter()
                .filter(|field| {
                    !unbak_core::DESTINATION_METADATA_COLUMNS.contains(&field.name().as_str())
                })
                .map(|field| {
                    let dest_col = field.name().clone();
                    let source_col = field
                        .metadata()
                        .get(unbak_types::SOURCE_COLUMN_METADATA_KEY)
                        .cloned()
                        .unwrap_or_else(|| dest_col.clone());
                    (source_col, dest_col)
                })
                .collect()
        } else {
            partition
                .selection
                .projection
                .columns()
                .iter()
                .map(|col| (col.clone(), col.clone()))
                .collect()
        };
        let lineage = column_edges
            .into_iter()
            .map(|(source_column, dest_column)| ReportedLineageEdge {
                source_table: src_table.clone(),
                source_column,
                rule: rule_chain.clone(),
                dest_table: dst_table.clone(),
                dest_column,
            })
            .collect();

        Ok(PartitionExecutionReport {
            write,
            stats,
            lineage,
        })
    }

    /// Execute a full list of planned [`Partition`]s across `worker_count` concurrent worker tasks,
    /// then commit once on `sink` with writes deterministically ordered by [`unbak_core::PartitionId`].
    ///
    /// Guarantees that 1 worker and N concurrent workers pass the exact same ordered
    /// `Vec<PartitionWrite>` to `sink.commit` (ADR 0010).
    #[expect(clippy::too_many_arguments)]
    pub async fn run_coordinated_pool(
        ctx: &Ctx,
        worker_count: usize,
        per_worker_budget_bytes: usize,
        source: Arc<dyn Source>,
        transforms: Arc<Vec<Arc<dyn Transform>>>,
        sink: Arc<dyn Sink>,
        stage: StageHandle,
        partitions: Vec<Partition>,
    ) -> Result<(CommitInfo, Vec<PartitionExecutionReport>)> {
        if worker_count == 0 {
            return Err(WorkerError::InvalidConfig(
                "worker_count must be >= 1".to_owned(),
            ));
        }

        let queue = Arc::new(Mutex::new(VecDeque::from(partitions)));
        let mut join_set: JoinSet<Result<Vec<PartitionExecutionReport>>> = JoinSet::new();

        for idx in 0..worker_count {
            let queue = Arc::clone(&queue);
            let source = Arc::clone(&source);
            let transforms = Arc::clone(&transforms);
            let sink = Arc::clone(&sink);
            let stage_clone = stage.clone();
            let worker_budget =
                Arc::new(ByteBudget::new(per_worker_budget_bytes).map_err(WorkerError::Core)?);
            let worker_ctx = Ctx::new(
                ctx.run_id().clone(),
                worker_budget,
                ctx.cancel().child_token(),
            );
            let mut cfg = WorkerConfig::new(format!("worker-{idx}"));
            cfg.byte_budget_bytes = per_worker_budget_bytes;
            let runner = WorkerRunner::new(cfg)?;

            join_set.spawn(async move {
                let mut reports = Vec::new();
                loop {
                    if worker_ctx.is_cancelled() {
                        return Err(WorkerError::Core(Error::Cancelled));
                    }
                    let next_part = {
                        let mut guard = queue.lock().map_err(|_| {
                            WorkerError::TaskJoin("partition queue lock poisoned".to_owned())
                        })?;
                        guard.pop_front()
                    };
                    let Some(partition) = next_part else {
                        break;
                    };
                    let report = runner
                        .execute_partition(
                            &worker_ctx,
                            source.as_ref(),
                            transforms.as_slice(),
                            sink.as_ref(),
                            &stage_clone,
                            &partition,
                        )
                        .await?;
                    reports.push(report);
                }
                Ok(reports)
            });
        }

        let mut all_reports = Vec::new();
        while let Some(joined) = join_set.join_next().await {
            match joined {
                Ok(Ok(mut worker_reports)) => all_reports.append(&mut worker_reports),
                Ok(Err(err)) => {
                    ctx.cancel().cancel();
                    let _ = sink.abort(ctx, stage).await;
                    return Err(err);
                }
                Err(join_err) => {
                    ctx.cancel().cancel();
                    let _ = sink.abort(ctx, stage).await;
                    return Err(WorkerError::TaskJoin(join_err.to_string()));
                }
            }
        }

        // Canonical deterministic order by PartitionId so commit is independent of worker scheduling.
        all_reports.sort_by_key(|r| r.write.partition_id);
        let writes = all_reports.iter().map(|r| r.write.clone()).collect();
        let commit_info = sink.commit(ctx, stage, writes).await?;
        Ok((commit_info, all_reports))
    }
}

const MAX_BACKOFF: Duration = Duration::from_secs(5);

fn default_heartbeat_interval(lease_ttl_secs: i64) -> Duration {
    let heartbeat_secs = u64::try_from((lease_ttl_secs / 2).max(1)).unwrap_or(1);
    Duration::from_secs(heartbeat_secs)
}

async fn await_partition_unwind<Fut, T>(exec_fut: Pin<&mut Fut>, grace_period: Duration) -> bool
where
    Fut: std::future::Future<Output = T>,
{
    if grace_period.is_zero() {
        return false;
    }
    tokio::time::timeout(grace_period, exec_fut).await.is_ok()
}

enum PartitionStopReason {
    Completed(Result<(PartitionWriteManifest, Vec<ReportedLineageEdge>)>),
    LeaseLost(WorkerError),
    FatalAuth(WorkerError),
    Shutdown,
    Stalled {
        origin: FailureOrigin,
        idle: Duration,
        limit: Duration,
        snapshot: ProgressSnapshot,
    },
}

fn build_stall_timeout_error(
    partition_id: &str,
    origin: FailureOrigin,
    idle: Duration,
    limit: Duration,
    snapshot: ProgressSnapshot,
) -> WorkerError {
    let stage_label = match origin {
        FailureOrigin::Sink => "sink write",
        _ => "source read",
    };
    let detail = format!(
        "partition {partition_id} stalled during {stage_label}: no data-plane progress for {}s (stall timeout {}s; rows_read={}, rows_flushed={}, pending_sink_batches={})",
        idle.as_secs(),
        limit.as_secs(),
        snapshot.rows_read,
        snapshot.rows_flushed,
        snapshot.pending_sink_batches,
    );
    WorkerError::stage(origin, Error::transient("progress_stall_timeout", detail))
}

fn next_backoff(current: Duration) -> Duration {
    current.saturating_mul(2).min(MAX_BACKOFF)
}

struct PollLoopState<'a> {
    worker_id: &'a str,
    poll_interval: Duration,
    idle_polls: usize,
    max_idle_polls: Option<usize>,
    backoff: Duration,
    cancel: &'a tokio_util::sync::CancellationToken,
}

impl<'a> PollLoopState<'a> {
    fn new(
        worker_id: &'a str,
        poll_interval: Duration,
        max_idle_polls: Option<usize>,
        cancel: &'a tokio_util::sync::CancellationToken,
    ) -> Self {
        Self {
            worker_id,
            poll_interval,
            idle_polls: 0,
            max_idle_polls,
            backoff: poll_interval,
            cancel,
        }
    }

    fn reset_idle(&mut self) {
        self.idle_polls = 0;
        self.backoff = self.poll_interval;
    }

    async fn wait(&mut self, delay: Duration) -> bool {
        self.idle_polls = self.idle_polls.saturating_add(1);
        if let Some(limit) = self.max_idle_polls
            && self.idle_polls >= limit
        {
            return false;
        }
        tokio::select! {
            () = self.cancel.cancelled() => false,
            () = tokio::time::sleep(delay) => true,
        }
    }

    async fn wait_idle(&mut self) -> bool {
        self.wait(self.poll_interval).await
    }

    async fn wait_backoff(&mut self) -> bool {
        let delay = self.backoff;
        let should_continue = self.wait(delay).await;
        if should_continue {
            self.backoff = next_backoff(delay);
        }
        should_continue
    }

    async fn handle_error(
        &mut self,
        fallback_operation: &'static str,
        phase_label: &str,
        err: WorkerError,
    ) -> Result<bool> {
        if err.is_fatal_auth() {
            tracing::error!(
                worker_id = %self.worker_id,
                operation = err.operation_context().unwrap_or(fallback_operation),
                status = err.http_status(),
                error_kind = err.kind_label(),
                error = %err,
                "fatal control-plane auth error during {phase_label}; exiting"
            );
            return Err(err);
        }
        tracing::warn!(
            worker_id = %self.worker_id,
            operation = err.operation_context().unwrap_or(fallback_operation),
            status = err.http_status(),
            detail = err.detail_label(),
            error_kind = err.kind_label(),
            error = %err,
            "transient {phase_label} error; backing off"
        );
        Ok(self.wait_backoff().await)
    }
}

enum PollStepOutcome {
    Worked(bool),
    Idle,
    Error {
        fallback_operation: &'static str,
        phase_label: &'static str,
        err: WorkerError,
    },
}

/// Bounded, value-free, fail-open structured log shipper for a single leased partition execution.
///
/// Every recorded log message is scrubbed through `sanitize_run_log_message` before buffering,
/// batches are capped at [`MAX_RUN_LOG_BATCH_ENTRIES`] and [`MAX_RUN_LOG_BATCH_BYTES`], and upload
/// failures never abort partition execution or delay heartbeats.
pub(crate) struct PartitionLogShipper<'a> {
    partition_row_id: uuid::Uuid,
    worker_id: &'a str,
    pending: Vec<PushPartitionLogItem>,
    pending_bytes: usize,
    dropped_batches: u64,
}

impl<'a> PartitionLogShipper<'a> {
    pub(crate) fn new(partition_row_id: uuid::Uuid, worker_id: &'a str) -> Self {
        Self {
            partition_row_id,
            worker_id,
            pending: Vec::new(),
            pending_bytes: 0,
            dropped_batches: 0,
        }
    }

    pub(crate) fn record(&mut self, level: RunLogLevel, stage: &str, message: &str) {
        let stage = sanitize_run_log_stage(stage);
        let message = sanitize_run_log_message(message);
        let item_bytes = stage.len().saturating_add(message.len());

        if self.pending.len() >= MAX_RUN_LOG_BATCH_ENTRIES
            || self.pending_bytes.saturating_add(item_bytes) > MAX_RUN_LOG_BATCH_BYTES
        {
            // Keep memory strictly bounded if caller records faster than flushes.
            self.pending.clear();
            self.pending_bytes = 0;
            self.dropped_batches = self.dropped_batches.saturating_add(1);
        }

        self.pending_bytes = self.pending_bytes.saturating_add(item_bytes);
        self.pending.push(PushPartitionLogItem {
            timestamp: Some(Timestamp::now()),
            level,
            stage,
            message,
        });
    }

    pub(crate) fn is_at_capacity(&self) -> bool {
        self.pending.len() >= MAX_RUN_LOG_BATCH_ENTRIES
            || self.pending_bytes >= MAX_RUN_LOG_BATCH_BYTES
    }

    fn build_batch(&mut self) -> Vec<PushPartitionLogItem> {
        let mut batch = std::mem::take(&mut self.pending);
        self.pending_bytes = 0;

        if self.dropped_batches > 0 {
            let marker = PushPartitionLogItem {
                timestamp: Some(Timestamp::now()),
                level: RunLogLevel::Warn,
                stage: "log_shipper".to_owned(),
                message: format!(
                    "Worker dropped {} log batch(es) due to bounded buffer overflow or transient shipping failure",
                    self.dropped_batches
                ),
            };
            let marker_bytes = marker.stage.len().saturating_add(marker.message.len());
            let mut batch_bytes: usize = batch.iter().fold(0usize, |acc, item| {
                acc.saturating_add(item.stage.len())
                    .saturating_add(item.message.len())
            });
            while batch.len() >= MAX_RUN_LOG_BATCH_ENTRIES
                || batch_bytes.saturating_add(marker_bytes) > MAX_RUN_LOG_BATCH_BYTES
            {
                let Some(removed) = batch.pop() else {
                    break;
                };
                batch_bytes = batch_bytes
                    .saturating_sub(removed.stage.len().saturating_add(removed.message.len()));
            }
            batch.insert(0, marker);
        }

        batch
    }

    pub(crate) fn take_batch(&mut self) -> Vec<PushPartitionLogItem> {
        if self.pending.is_empty() && self.dropped_batches == 0 {
            return Vec::new();
        }
        let batch = self.build_batch();
        self.dropped_batches = 0;
        batch
    }

    pub(crate) async fn flush<C: PartitionLeaseClient>(&mut self, client: &C) {
        if self.pending.is_empty() && self.dropped_batches == 0 {
            return;
        }

        let batch = self.build_batch();

        // Bounded retry (at most 2 attempts); fail-open so log shipping never aborts execution.
        let mut last_err = None;
        for attempt in 0..2 {
            match client
                .push_partition_logs(self.partition_row_id, self.worker_id, batch.clone())
                .await
            {
                Ok(_) => {
                    self.dropped_batches = 0;
                    return;
                }
                Err(err) => {
                    let retryable = err.is_retryable();
                    last_err = Some(err);
                    if !retryable || attempt == 1 {
                        break;
                    }
                }
            }
        }

        if let Some(err) = last_err {
            self.dropped_batches = self.dropped_batches.saturating_add(1);
            tracing::warn!(
                worker_id = %self.worker_id,
                partition_row_id = %self.partition_row_id,
                error_kind = err.kind_label(),
                dropped_batches = self.dropped_batches,
                "dropping partition log batch after bounded retry failure; continuing execution"
            );
        }
    }
}

/// Parse and validate a [`PartitionCheckpoint`] from a control-plane JSON payload.
///
/// Logs a value-free warning and returns `None` if the JSON payload is missing, malformed, or
/// fails structural validation so a corrupt checkpoint never blocks partition execution.
#[must_use]
pub fn parse_partition_checkpoint(
    raw: Option<&serde_json::Value>,
    partition_id: &str,
) -> Option<PartitionCheckpoint> {
    let raw = raw?;
    match serde_json::from_value::<PartitionCheckpoint>(raw.clone()) {
        Ok(cp) => match cp.validate() {
            Ok(()) => Some(cp),
            Err(err) => {
                tracing::warn!(
                    partition_id = %partition_id,
                    error = %err,
                    "ignoring invalid partition checkpoint; starting from row 0"
                );
                None
            }
        },
        Err(err) => {
            tracing::warn!(
                partition_id = %partition_id,
                error = %err,
                "ignoring unrecognized partition checkpoint payload; starting from row 0"
            );
            None
        }
    }
}

impl WorkerRunner {
    /// Return the effective worker-side ceiling in bytes for per-pipeline `memory_limit_bytes`
    /// overrides.
    pub fn effective_memory_ceiling(&self) -> usize {
        self.config
            .max_byte_budget_bytes
            .unwrap_or(self.config.byte_budget_bytes)
            .min(MAX_BUDGET_CAPACITY)
    }

    fn resolve_partition_budget(
        &self,
        partition_id: &str,
        override_bytes: Option<u64>,
        worker_budget: &Arc<ByteBudget>,
    ) -> Result<(Arc<ByteBudget>, usize, &'static str)> {
        let ceiling = self.effective_memory_ceiling();
        let (effective_bytes, budget_source) = match override_bytes {
            Some(0) => {
                tracing::warn!(
                    worker_id = %self.config.worker_id,
                    partition_id = %partition_id,
                    fallback_bytes = self.config.byte_budget_bytes,
                    "ignoring zero partition memory_limit_bytes override; falling back to worker default"
                );
                (self.config.byte_budget_bytes, "worker default")
            }
            Some(raw) => {
                let ceiling_u64 = ceiling as u64;
                if raw > ceiling_u64 {
                    tracing::warn!(
                        worker_id = %self.config.worker_id,
                        partition_id = %partition_id,
                        requested_bytes = raw,
                        ceiling_bytes = ceiling,
                        worker_default_bytes = self.config.byte_budget_bytes,
                        "clamping partition memory_limit_bytes override to worker memory ceiling"
                    );
                    (ceiling, "pipeline override (clamped to worker ceiling)")
                } else {
                    (usize::try_from(raw).unwrap_or(ceiling), "pipeline override")
                }
            }
            None => (self.config.byte_budget_bytes, "worker default"),
        };

        let budget = if effective_bytes == self.config.byte_budget_bytes {
            Arc::clone(worker_budget)
        } else {
            Arc::new(ByteBudget::new(effective_bytes).map_err(WorkerError::Core)?)
        };
        Ok((budget, effective_bytes, budget_source))
    }

    fn resolve_partition_stall_timeout(
        &self,
        partition_id: &str,
        override_secs: Option<u32>,
    ) -> Option<Duration> {
        match override_secs {
            Some(0) => {
                tracing::warn!(
                    worker_id = %self.config.worker_id,
                    partition_id = %partition_id,
                    "ignoring zero partition stall_timeout_secs override; falling back to worker default"
                );
                self.config.stall_timeout
            }
            Some(secs) => Some(Duration::from_secs(u64::from(secs))),
            None => self.config.stall_timeout,
        }
    }

    #[cfg(test)]
    async fn execute_leased_partition<C, F, Fut>(
        &self,
        client: &C,
        part: unbak_server::models::RunPartition,
        cancel: &tokio_util::sync::CancellationToken,
        executor: &mut F,
    ) -> Result<bool>
    where
        C: PartitionLeaseClient,
        F: FnMut(unbak_server::models::RunPartition, tokio_util::sync::CancellationToken) -> Fut,
        Fut: std::future::Future<Output = Result<(PartitionWriteManifest, Vec<ReportedLineageEdge>)>>,
    {
        let worker_budget =
            Arc::new(ByteBudget::new(self.config.byte_budget_bytes).map_err(WorkerError::Core)?);
        self.execute_leased_partition_with_checkpoints(
            client,
            part,
            &worker_budget,
            cancel,
            &mut |p, token, _tracker, _budget| executor(p, token),
        )
        .await
    }

    async fn execute_leased_partition_with_checkpoints<C, F, Fut>(
        &self,
        client: &C,
        part: unbak_server::models::RunPartition,
        worker_budget: &Arc<ByteBudget>,
        cancel: &tokio_util::sync::CancellationToken,
        executor: &mut F,
    ) -> Result<bool>
    where
        C: PartitionLeaseClient,
        F: FnMut(
            unbak_server::models::RunPartition,
            tokio_util::sync::CancellationToken,
            Arc<CheckpointTracker>,
            Arc<ByteBudget>,
        ) -> Fut,
        Fut: std::future::Future<Output = Result<(PartitionWriteManifest, Vec<ReportedLineageEdge>)>>,
    {
        let row_id = part.id;
        let partition_id = part.partition_id.clone();
        let table_ref = format!("{}.{}", part.table_schema, part.table_name);
        let attempt = part.attempts.max(1);
        let max_attempts = part.max_attempts.max(1);
        let initial_checkpoint =
            parse_partition_checkpoint(part.checkpoint.as_ref(), &partition_id);
        let checkpoint_tracker = Arc::new(CheckpointTracker::new(initial_checkpoint));
        let (partition_budget, effective_budget_bytes, budget_source) =
            self.resolve_partition_budget(&partition_id, part.memory_limit_bytes, worker_budget)?;

        let mut log_shipper = PartitionLogShipper::new(row_id, &self.config.worker_id);
        log_shipper.record(
            RunLogLevel::Info,
            "lease",
            &format!(
                "{} leased partition {} ({}, attempt {}/{})",
                self.config.worker_id, partition_id, table_ref, attempt, max_attempts
            ),
        );
        log_shipper.record(
            RunLogLevel::Info,
            "execute",
            &format!(
                "Starting partition execution for {partition_id} ({table_ref}; memory budget {effective_budget_bytes} bytes, {budget_source})"
            ),
        );
        if log_shipper.is_at_capacity() {
            log_shipper.flush(client).await;
        }

        self.metrics.inc_partitions_leased();
        self.metrics.update_byte_budget(partition_budget.stats());

        let partition_cancel = cancel.child_token();
        let heartbeat_interval = self.effective_heartbeat_interval();
        let grace_period = self.config.cancel_grace_period;
        let stall_timeout =
            self.resolve_partition_stall_timeout(&partition_id, part.stall_timeout_secs);

        // Scope `exec_fut` so that if the executor does not exit within `grace_period`, its
        // future (and any child tasks/permits it owns) is dropped immediately upon timeout.
        let (stop_reason, unwound_cleanly) = {
            let exec_fut = executor(
                part,
                partition_cancel.clone(),
                Arc::clone(&checkpoint_tracker),
                Arc::clone(&partition_budget),
            );
            tokio::pin!(exec_fut);

            let mut ticker = tokio::time::interval(heartbeat_interval);
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            // Consume the immediate first tick so the first renewal fires after `heartbeat_interval`.
            ticker.tick().await;

            let mut last_progress_at = tokio::time::Instant::now();
            let mut last_progress_snapshot = checkpoint_tracker.progress_snapshot();
            let mut last_checkpoint_snapshot = checkpoint_tracker.latest_checkpoint();

            let mut pending_hb: Option<
                Pin<
                    Box<
                        dyn std::future::Future<Output = Result<unbak_server::models::RunPartition>>
                            + '_,
                    >,
                >,
            > = None;

            let reason = loop {
                tokio::select! {
                    biased;
                    res = &mut exec_fut => break PartitionStopReason::Completed(res),
                    () = cancel.cancelled() => {
                        // Child `partition_cancel` is automatically cancelled when `cancel` fires.
                        break PartitionStopReason::Shutdown;
                    }
                    hb_res = async {
                        match pending_hb.as_mut() {
                            Some(fut) => fut.await,
                            None => std::future::pending().await,
                        }
                    }, if pending_hb.is_some() => {
                        pending_hb = None;
                        if let Err(hb_err) = hb_res {
                            if hb_err.is_fatal_auth() {
                                tracing::error!(
                                    worker_id = %self.config.worker_id,
                                    partition_row_id = %row_id,
                                    operation = hb_err.operation_context().unwrap_or("heartbeat"),
                                    status = hb_err.http_status(),
                                    error_kind = hb_err.kind_label(),
                                    error = %hb_err,
                                    "fatal control-plane auth error during partition lease heartbeat; cancelling active partition and exiting"
                                );
                                partition_cancel.cancel();
                                break PartitionStopReason::FatalAuth(hb_err);
                            }
                            if hb_err.is_lease_lost() {
                                tracing::warn!(
                                    worker_id = %self.config.worker_id,
                                    partition_row_id = %row_id,
                                    operation = hb_err.operation_context().unwrap_or("heartbeat"),
                                    status = hb_err.http_status(),
                                    detail = hb_err.detail_label(),
                                    error_kind = hb_err.kind_label(),
                                    error = %hb_err,
                                    "partition lease lost on heartbeat; cancelling active partition"
                                );
                                partition_cancel.cancel();
                                break PartitionStopReason::LeaseLost(hb_err);
                            }
                            tracing::warn!(
                                worker_id = %self.config.worker_id,
                                partition_row_id = %row_id,
                                operation = hb_err.operation_context().unwrap_or("heartbeat"),
                                status = hb_err.http_status(),
                                detail = hb_err.detail_label(),
                                error_kind = hb_err.kind_label(),
                                error = %hb_err,
                                "partition lease heartbeat failed"
                            );
                        }
                    }
                    _ = ticker.tick(), if pending_hb.is_none() => {
                        self.metrics.update_byte_budget(partition_budget.stats());
                        let current_progress = checkpoint_tracker.progress_snapshot();
                        let current_checkpoint = checkpoint_tracker.latest_checkpoint();
                        if current_progress.has_advanced_since(last_progress_snapshot)
                            || current_checkpoint != last_checkpoint_snapshot
                        {
                            last_progress_at = tokio::time::Instant::now();
                            last_progress_snapshot = current_progress;
                            last_checkpoint_snapshot.clone_from(&current_checkpoint);
                        } else if let Some(limit) = stall_timeout {
                            let idle = last_progress_at.elapsed();
                            if idle >= limit {
                                let origin = if current_progress.pending_sink_batches > 0 {
                                    FailureOrigin::Sink
                                } else {
                                    FailureOrigin::Source
                                };
                                tracing::warn!(
                                    worker_id = %self.config.worker_id,
                                    partition_row_id = %row_id,
                                    partition_id = %partition_id,
                                    stall_origin = origin.as_str(),
                                    idle_secs = idle.as_secs(),
                                    stall_timeout_secs = limit.as_secs(),
                                    rows_read = current_progress.rows_read,
                                    rows_flushed = current_progress.rows_flushed,
                                    pending_sink_batches = current_progress.pending_sink_batches,
                                    "partition data-plane progress stalled; cancelling active partition"
                                );
                                partition_cancel.cancel();
                                break PartitionStopReason::Stalled {
                                    origin,
                                    idle,
                                    limit,
                                    snapshot: current_progress,
                                };
                            }
                        }
                        let checkpoint_json = current_checkpoint
                            .and_then(|cp| serde_json::to_value(cp).ok());
                        pending_hb = Some(Box::pin(client.heartbeat(
                            row_id,
                            &self.config.worker_id,
                            self.config.lease_ttl_secs,
                            checkpoint_json,
                        )));
                    }
                }
            };
            drop(pending_hb);

            let unwound = match &reason {
                PartitionStopReason::Completed(_) => true,
                PartitionStopReason::LeaseLost(_)
                | PartitionStopReason::Shutdown
                | PartitionStopReason::FatalAuth(_)
                | PartitionStopReason::Stalled { .. } => {
                    await_partition_unwind(exec_fut.as_mut(), grace_period).await
                }
            };
            (reason, unwound)
        };

        self.metrics.update_byte_budget(worker_budget.stats());

        let outcome = match stop_reason {
            PartitionStopReason::Completed(outcome) => outcome,
            PartitionStopReason::FatalAuth(hb_err) => {
                if !unwound_cleanly {
                    tracing::warn!(
                        worker_id = %self.config.worker_id,
                        partition_row_id = %row_id,
                        grace_period_ms = grace_period.as_millis(),
                        "partition executor did not unwind within grace period after heartbeat auth failure; dropped future"
                    );
                }
                return Err(hb_err);
            }
            PartitionStopReason::LeaseLost(hb_err) => {
                let status = hb_err.http_status().unwrap_or(409);
                let msg = if unwound_cleanly {
                    format!(
                        "Partition {partition_id} cancelled after lease loss (HTTP {status}); skipping completion"
                    )
                } else {
                    format!(
                        "Partition {partition_id} cancelled after lease loss (HTTP {status}) and dropped after {}ms grace period; skipping completion",
                        grace_period.as_millis()
                    )
                };
                log_shipper.record(RunLogLevel::Warn, "cancelled", &msg);
                log_shipper.flush(client).await;
                if unwound_cleanly {
                    tracing::info!(
                        worker_id = %self.config.worker_id,
                        partition_row_id = %row_id,
                        status,
                        "partition execution cancelled after lease loss; skipping completion and failure reporting"
                    );
                } else {
                    tracing::warn!(
                        worker_id = %self.config.worker_id,
                        partition_row_id = %row_id,
                        status,
                        grace_period_ms = grace_period.as_millis(),
                        "partition executor did not unwind within grace period after lease loss; dropped future"
                    );
                }
                return Ok(false);
            }
            PartitionStopReason::Shutdown => {
                let msg = if unwound_cleanly {
                    format!(
                        "Partition {partition_id} execution cancelled due to worker shutdown; leaving lease to expire"
                    )
                } else {
                    format!(
                        "Partition {partition_id} execution cancelled due to worker shutdown and dropped after {}ms grace period; leaving lease to expire",
                        grace_period.as_millis()
                    )
                };
                log_shipper.record(RunLogLevel::Warn, "cancelled", &msg);
                log_shipper.flush(client).await;
                if unwound_cleanly {
                    tracing::info!(
                        worker_id = %self.config.worker_id,
                        partition_row_id = %row_id,
                        "partition execution cancelled due to worker shutdown; leaving lease to expire"
                    );
                } else {
                    tracing::warn!(
                        worker_id = %self.config.worker_id,
                        partition_row_id = %row_id,
                        grace_period_ms = grace_period.as_millis(),
                        "partition executor did not unwind within grace period during worker shutdown; dropped future"
                    );
                }
                return Ok(false);
            }
            PartitionStopReason::Stalled {
                origin,
                idle,
                limit,
                snapshot,
            } => {
                if !unwound_cleanly {
                    tracing::warn!(
                        worker_id = %self.config.worker_id,
                        partition_row_id = %row_id,
                        grace_period_ms = grace_period.as_millis(),
                        "partition executor did not unwind within grace period after progress stall; dropped future"
                    );
                }
                Err(build_stall_timeout_error(
                    &partition_id,
                    origin,
                    idle,
                    limit,
                    snapshot,
                ))
            }
        };

        match outcome {
            Ok((manifest, lineage)) => {
                let rejected_note = if manifest.rows_rejected > 0 {
                    format!(", {} rows rejected", manifest.rows_rejected)
                } else {
                    String::new()
                };
                log_shipper.record(
                    RunLogLevel::Info,
                    "complete",
                    &format!(
                        "Completed partition {} ({} rows in, {} rows out{}, {} bytes written, {} artifact(s))",
                        partition_id,
                        manifest.rows_in,
                        manifest.rows_out,
                        rejected_note,
                        manifest.bytes_written,
                        manifest.artifact_ids.len()
                    ),
                );
                let log_entries = log_shipper.take_batch();

                match client
                    .complete_with_logs(
                        row_id,
                        &self.config.worker_id,
                        manifest,
                        lineage,
                        log_entries,
                    )
                    .await
                {
                    Ok(_) => {
                        self.metrics.inc_partitions_completed();
                        Ok(true)
                    }
                    Err(err) if err.is_fatal_auth() => {
                        tracing::error!(
                            worker_id = %self.config.worker_id,
                            partition_row_id = %row_id,
                            operation = err.operation_context().unwrap_or("complete"),
                            status = err.http_status(),
                            error_kind = err.kind_label(),
                            error = %err,
                            "fatal control-plane auth error reporting partition completion; exiting"
                        );
                        Err(err)
                    }
                    Err(err) => {
                        tracing::warn!(
                            worker_id = %self.config.worker_id,
                            partition_row_id = %row_id,
                            operation = err.operation_context().unwrap_or("complete"),
                            status = err.http_status(),
                            detail = err.detail_label(),
                            error_kind = err.kind_label(),
                            error = %err,
                            "failed to report partition completion; continuing loop"
                        );
                        Ok(false)
                    }
                }
            }
            Err(WorkerError::Core(Error::Cancelled)) => {
                log_shipper.record(
                    RunLogLevel::Warn,
                    "cancelled",
                    &format!(
                        "Partition {partition_id} execution cancelled; leaving lease to expire"
                    ),
                );
                log_shipper.flush(client).await;
                tracing::info!(
                    worker_id = %self.config.worker_id,
                    partition_row_id = %row_id,
                    "partition execution cancelled; leaving lease to expire"
                );
                Ok(false)
            }
            Err(err) => {
                self.metrics.inc_partitions_failed();
                let sanitized_err = sanitize_run_log_message(&err.to_string());
                let retry_note = if err.is_retryable() && attempt < max_attempts {
                    format!(
                        "retryable error; will retry attempt {}/{}",
                        attempt.saturating_add(1),
                        max_attempts
                    )
                } else {
                    format!("terminal error on attempt {attempt}/{max_attempts}")
                };
                log_shipper.record(
                    RunLogLevel::Error,
                    "fail",
                    &format!(
                        "Partition {} failed ({}, {}): {}",
                        partition_id,
                        err.kind_label(),
                        retry_note,
                        sanitized_err
                    ),
                );
                let log_entries = log_shipper.take_batch();

                let fail_res = if let WorkerError::DeadLetterThresholdExceeded(ref info) = err {
                    client
                        .fail_with_classification_and_dead_letter(
                            row_id,
                            &self.config.worker_id,
                            err.kind_label(),
                            &err.to_string(),
                            err.is_retryable(),
                            Some(err.failure_origin().as_str()),
                            Some(err.error_category()),
                            log_entries,
                            info.rows_rejected,
                            info.rejection_reasons.clone(),
                            info.dead_letter_artifacts.clone(),
                        )
                        .await
                } else {
                    client
                        .fail_with_classification(
                            row_id,
                            &self.config.worker_id,
                            err.kind_label(),
                            &err.to_string(),
                            err.is_retryable(),
                            Some(err.failure_origin().as_str()),
                            Some(err.error_category()),
                            log_entries,
                        )
                        .await
                };

                if let Err(fail_err) = fail_res
                    && fail_err.is_fatal_auth()
                {
                    tracing::error!(
                        worker_id = %self.config.worker_id,
                        partition_row_id = %row_id,
                        operation = fail_err.operation_context().unwrap_or("fail"),
                        status = fail_err.http_status(),
                        error_kind = fail_err.kind_label(),
                        error = %fail_err,
                        "fatal control-plane auth error reporting partition failure; exiting"
                    );
                    return Err(fail_err);
                }
                Ok(false)
            }
        }
    }

    /// Poll a control-plane client for both asynchronous snapshot discovery jobs and run
    /// partitions in a single resilient loop until `cancel` is triggered (or `max_idle_polls` is
    /// reached when set).
    ///
    /// Each leased partition receives a child [`tokio_util::sync::CancellationToken`] derived from
    /// `cancel` that is triggered automatically on worker shutdown or terminal heartbeat lease
    /// loss (HTTP 409/404).
    ///
    /// Transient control-plane HTTP and transport errors are logged with status/transport details
    /// and retried with bounded backoff instead of terminating the worker process, while
    /// non-retryable fatal authentication/authorization errors (HTTP 401/403) log at `error` level
    /// and return `Err` immediately. Partition execution failures are still reported via
    /// [`PartitionLeaseClient::fail_with_logs`] (except graceful cancellation and lease loss, which skip
    /// completion and failure reporting).
    pub async fn run_lease_loop_with_discovery<C, F, Fut>(
        &self,
        client: &C,
        run_id: Option<uuid::Uuid>,
        cancel: &tokio_util::sync::CancellationToken,
        max_idle_polls: Option<usize>,
        mut executor: F,
    ) -> Result<usize>
    where
        C: PartitionLeaseClient + DiscoveryLeaseClient + ProbeLeaseClient,
        F: FnMut(unbak_server::models::RunPartition, tokio_util::sync::CancellationToken) -> Fut,
        Fut: std::future::Future<Output = Result<(PartitionWriteManifest, Vec<ReportedLineageEdge>)>>,
    {
        self.run_lease_loop_with_checkpoints(
            client,
            run_id,
            cancel,
            max_idle_polls,
            move |part, part_cancel, _tracker, _budget| executor(part, part_cancel),
        )
        .await
    }

    fn discovery_options(&self) -> DiscoveryOptions<'_> {
        DiscoveryOptions {
            allowed_backup_dir: self.config.allowed_backup_dir.as_deref(),
            table_concurrency: self.config.discovery_table_concurrency,
        }
    }

    async fn poll_once<C, F, Fut>(
        &self,
        client: &C,
        run_id: Option<uuid::Uuid>,
        budget: &Arc<ByteBudget>,
        probe_runtime: &WorkerProbeRuntime,
        state: &mut PollLoopState<'_>,
        executor: &mut F,
    ) -> Result<PollStepOutcome>
    where
        C: PartitionLeaseClient + DiscoveryLeaseClient + ProbeLeaseClient,
        F: FnMut(
            unbak_server::models::RunPartition,
            tokio_util::sync::CancellationToken,
            Arc<CheckpointTracker>,
            Arc<ByteBudget>,
        ) -> Fut,
        Fut: std::future::Future<Output = Result<(PartitionWriteManifest, Vec<ReportedLineageEdge>)>>,
    {
        let default_memory_limit_bytes = u64::try_from(self.config.byte_budget_bytes).ok();
        let effective_memory_ceiling_bytes = u64::try_from(self.effective_memory_ceiling()).ok();
        match client
            .lease_work_with_telemetry(
                &self.config.worker_id,
                run_id,
                self.config.lease_ttl_secs,
                default_memory_limit_bytes,
                effective_memory_ceiling_bytes,
            )
            .await
        {
            Ok(Some(LeasedWork::Probe { lease })) => {
                state.reset_idle();
                return Ok(
                    match execute_leased_probe(
                        client,
                        &self.config.worker_id,
                        *lease,
                        probe_runtime,
                        state.cancel,
                    )
                    .await
                    {
                        Ok(()) => PollStepOutcome::Worked(true),
                        Err(err) => PollStepOutcome::Error {
                            fallback_operation: "lease_work",
                            phase_label: "probe execution",
                            err,
                        },
                    },
                );
            }
            Ok(Some(LeasedWork::Discovery { lease })) => {
                state.reset_idle();
                return Ok(
                    match execute_leased_discovery(
                        client,
                        &self.config.worker_id,
                        self.config.lease_ttl_secs,
                        *lease,
                        Arc::clone(budget),
                        state.cancel.child_token(),
                        self.discovery_options(),
                    )
                    .await
                    {
                        Ok(()) => PollStepOutcome::Worked(true),
                        Err(err) => PollStepOutcome::Error {
                            fallback_operation: "lease_work",
                            phase_label: "discovery execution",
                            err,
                        },
                    },
                );
            }
            Ok(Some(LeasedWork::Partition { partition })) => {
                state.reset_idle();
                let worked = self
                    .execute_leased_partition_with_checkpoints(
                        client,
                        *partition,
                        budget,
                        state.cancel,
                        executor,
                    )
                    .await?;
                return Ok(PollStepOutcome::Worked(worked));
            }
            Ok(Some(LeasedWork::None)) => return Ok(PollStepOutcome::Idle),
            Ok(None) => {
                // Unified endpoint unsupported (HTTP 404/405 during rolling upgrade or legacy
                // mock client); fall through to the legacy three-endpoint polling path.
            }
            Err(err) => {
                return Ok(PollStepOutcome::Error {
                    fallback_operation: "lease_work",
                    phase_label: "unified work lease",
                    err,
                });
            }
        }

        match poll_probe_once(
            client,
            &self.config.worker_id,
            self.config.lease_ttl_secs,
            probe_runtime,
            state.cancel,
        )
        .await
        {
            Ok(true) => {
                state.reset_idle();
                return Ok(PollStepOutcome::Worked(true));
            }
            Ok(false) => {}
            Err(err) => {
                return Ok(PollStepOutcome::Error {
                    fallback_operation: "lease_next_probe",
                    phase_label: "probe poll",
                    err,
                });
            }
        }

        match poll_discovery_once_with_options(
            client,
            &self.config.worker_id,
            self.config.lease_ttl_secs,
            Arc::clone(budget),
            state.cancel.child_token(),
            self.discovery_options(),
        )
        .await
        {
            Ok(true) => {
                state.reset_idle();
                return Ok(PollStepOutcome::Worked(true));
            }
            Ok(false) => {}
            Err(err) => {
                return Ok(PollStepOutcome::Error {
                    fallback_operation: "lease_next_discovery",
                    phase_label: "discovery poll",
                    err,
                });
            }
        }

        let part = match client
            .lease_next_with_telemetry(
                &self.config.worker_id,
                run_id,
                self.config.lease_ttl_secs,
                default_memory_limit_bytes,
                effective_memory_ceiling_bytes,
            )
            .await
        {
            Ok(Some(part)) => {
                state.reset_idle();
                part
            }
            Ok(None) => return Ok(PollStepOutcome::Idle),
            Err(err) => {
                return Ok(PollStepOutcome::Error {
                    fallback_operation: "lease_next",
                    phase_label: "partition lease",
                    err,
                });
            }
        };

        let worked = self
            .execute_leased_partition_with_checkpoints(client, part, budget, state.cancel, executor)
            .await?;
        Ok(PollStepOutcome::Worked(worked))
    }

    /// Checkpoint- and budget-aware variant of [`Self::run_lease_loop_with_discovery`] that supplies
    /// each leased partition's [`CheckpointTracker`] and partition-scoped [`ByteBudget`] to
    /// `executor` so sink flush boundaries are automatically published on every lease heartbeat and
    /// per-pipeline memory overrides are enforced per partition.
    pub async fn run_lease_loop_with_checkpoints<C, F, Fut>(
        &self,
        client: &C,
        run_id: Option<uuid::Uuid>,
        cancel: &tokio_util::sync::CancellationToken,
        max_idle_polls: Option<usize>,
        mut executor: F,
    ) -> Result<usize>
    where
        C: PartitionLeaseClient + DiscoveryLeaseClient + ProbeLeaseClient,
        F: FnMut(
            unbak_server::models::RunPartition,
            tokio_util::sync::CancellationToken,
            Arc<CheckpointTracker>,
            Arc<ByteBudget>,
        ) -> Fut,
        Fut: std::future::Future<Output = Result<(PartitionWriteManifest, Vec<ReportedLineageEdge>)>>,
    {
        let budget =
            Arc::new(ByteBudget::new(self.config.byte_budget_bytes).map_err(WorkerError::Core)?);
        self.metrics.update_byte_budget(budget.stats());
        let probe_runtime = WorkerProbeRuntime::new(
            self.config.kek_provider.clone(),
            self.config.probe_policy,
            self.config.allowed_backup_dir.clone(),
            self.config.max_concurrent_probes,
        )
        .with_external_secret_stores(Arc::clone(&self.config.external_secret_stores));
        let mut completed = 0usize;
        let mut state = PollLoopState::new(
            &self.config.worker_id,
            self.config.poll_interval,
            max_idle_polls,
            cancel,
        );

        while !cancel.is_cancelled() {
            self.metrics.inc_poll_iterations();
            self.metrics.update_byte_budget(budget.stats());
            let poll_outcome = self
                .poll_once(
                    client,
                    run_id,
                    &budget,
                    &probe_runtime,
                    &mut state,
                    &mut executor,
                )
                .await?;
            self.metrics.update_byte_budget(budget.stats());
            match poll_outcome {
                PollStepOutcome::Worked(true) => {
                    completed = completed.saturating_add(1);
                }
                PollStepOutcome::Worked(false) => {}
                PollStepOutcome::Idle => {
                    if !state.wait_idle().await {
                        break;
                    }
                }
                PollStepOutcome::Error {
                    fallback_operation,
                    phase_label,
                    err,
                } => {
                    if !state
                        .handle_error(fallback_operation, phase_label, err)
                        .await?
                    {
                        break;
                    }
                }
            }
        }

        Ok(completed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn next_backoff_doubles_and_caps_at_max_backoff() {
        assert_eq!(
            next_backoff(Duration::from_millis(250)),
            Duration::from_millis(500)
        );
        assert_eq!(next_backoff(Duration::from_secs(2)), Duration::from_secs(4));
        assert_eq!(next_backoff(Duration::from_secs(4)), MAX_BACKOFF);
        assert_eq!(next_backoff(Duration::MAX), MAX_BACKOFF);
    }

    #[tokio::test]
    async fn wait_for_backoff_poll_advances_backoff_and_stops_at_limit() {
        let cancel = tokio_util::sync::CancellationToken::new();
        let mut state = PollLoopState::new("w-test", Duration::from_millis(1), Some(2), &cancel);

        assert!(state.wait_backoff().await);
        assert_eq!(state.idle_polls, 1);
        assert_eq!(state.backoff, Duration::from_millis(2));

        assert!(!state.wait_backoff().await);
        assert_eq!(state.idle_polls, 2);
        assert_eq!(state.backoff, Duration::from_millis(2));
    }

    #[derive(Clone, Default)]
    struct SharedLogBuf(Arc<Mutex<Vec<u8>>>);

    impl SharedLogBuf {
        fn contents(&self) -> String {
            let guard = self.0.lock().expect("log lock");
            String::from_utf8_lossy(&guard).into_owned()
        }
    }

    struct SharedLogWriter(Arc<Mutex<Vec<u8>>>);

    impl std::io::Write for SharedLogWriter {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.0.lock().expect("log lock").extend_from_slice(buf);
            Ok(buf.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for SharedLogBuf {
        type Writer = SharedLogWriter;

        fn make_writer(&'a self) -> Self::Writer {
            SharedLogWriter(Arc::clone(&self.0))
        }
    }

    fn http_json(status: &str, body: &str) -> String {
        format!(
            "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
    }

    async fn spawn_mock_control_plane(
        responses: Vec<String>,
    ) -> (String, Arc<Mutex<Vec<String>>>, tokio::task::JoinHandle<()>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let queue = Arc::new(Mutex::new(VecDeque::from(responses)));
        let recorded = Arc::new(Mutex::new(Vec::new()));
        let recorded_clone = Arc::clone(&recorded);

        let handle = tokio::spawn(async move {
            loop {
                let next_resp = queue.lock().expect("lock").pop_front();
                let Some(resp_bytes) = next_resp else {
                    break;
                };
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = vec![0u8; 8192];
                let n = socket.read(&mut buf).await.unwrap_or(0);
                recorded_clone
                    .lock()
                    .expect("lock")
                    .push(String::from_utf8_lossy(&buf[..n]).into_owned());
                let _ = socket.write_all(resp_bytes.as_bytes()).await;
                let _ = socket.shutdown().await;
            }
        });

        (format!("http://{addr}"), recorded, handle)
    }

    fn fast_login_policy() -> crate::client::LoginRetryPolicy {
        crate::client::LoginRetryPolicy {
            max_attempts: 3,
            base_backoff: Duration::from_millis(1),
            min_retry_delay: Duration::from_millis(1),
            max_retry_delay: Duration::from_millis(5),
            max_jitter: Duration::ZERO,
            default_retry_delay: Duration::from_millis(1),
        }
    }

    fn fast_runner(worker_id: &str) -> WorkerRunner {
        let mut cfg = WorkerConfig::new(worker_id);
        cfg.poll_interval = Duration::from_millis(1);
        WorkerRunner::new(cfg).expect("runner")
    }

    #[tokio::test]
    async fn run_lease_loop_with_discovery_fails_fast_on_401_and_403_across_all_poll_endpoints() {
        use tokio_util::sync::CancellationToken;
        use unbak_core::{Sensitive, Zeroizing};

        use crate::client::HttpLeaseClient;

        let secret_token = "synthetic_static_token_never_log_401_403";
        let not_found = http_json("404 Not Found", r#"{"error":{"code":"not_found"}}"#);
        let empty_lease = http_json("200 OK", r#"{"lease":null}"#);

        // (expected_context, expected_status, mock responses)
        let cases = [
            (
                "lease_work",
                401u16,
                vec![http_json(
                    "401 Unauthorized",
                    r#"{"error":{"code":"unauthorized"}}"#,
                )],
            ),
            (
                "lease_work",
                403u16,
                vec![http_json(
                    "403 Forbidden",
                    r#"{"error":{"code":"forbidden"}}"#,
                )],
            ),
            (
                "lease_next_probe",
                401u16,
                vec![
                    not_found.clone(),
                    http_json("401 Unauthorized", r#"{"error":{"code":"unauthorized"}}"#),
                ],
            ),
            (
                "lease_next_probe",
                403u16,
                vec![
                    not_found.clone(),
                    http_json("403 Forbidden", r#"{"error":{"code":"forbidden"}}"#),
                ],
            ),
            (
                "lease_next_discovery",
                401u16,
                vec![
                    not_found.clone(),
                    empty_lease.clone(),
                    http_json("401 Unauthorized", r#"{"error":{"code":"unauthorized"}}"#),
                ],
            ),
            (
                "lease_next_discovery",
                403u16,
                vec![
                    not_found.clone(),
                    empty_lease.clone(),
                    http_json("403 Forbidden", r#"{"error":{"code":"forbidden"}}"#),
                ],
            ),
            (
                "lease_next",
                401u16,
                vec![
                    not_found.clone(),
                    empty_lease.clone(),
                    empty_lease.clone(),
                    http_json("401 Unauthorized", r#"{"error":{"code":"unauthorized"}}"#),
                ],
            ),
            (
                "lease_next",
                403u16,
                vec![
                    not_found,
                    empty_lease.clone(),
                    empty_lease,
                    http_json("403 Forbidden", r#"{"error":{"code":"forbidden"}}"#),
                ],
            ),
        ];

        for (expected_ctx, expected_status, responses) in cases {
            let expected_reqs = responses.len();
            let (base_url, recorded, handle) = spawn_mock_control_plane(responses).await;
            let client = HttpLeaseClient::new(
                &base_url,
                Sensitive::new(Zeroizing::new(secret_token.to_owned())),
            )
            .expect("client");
            let runner = fast_runner("w-fail-fast");
            let cancel = CancellationToken::new();

            let log_buf = SharedLogBuf::default();
            let subscriber = tracing_subscriber::fmt()
                .with_ansi(false)
                .with_max_level(tracing::Level::WARN)
                .with_writer(log_buf.clone())
                .finish();
            let _guard = tracing::subscriber::set_default(subscriber);

            let err = runner
                .run_lease_loop_with_discovery(
                    &client,
                    None,
                    &cancel,
                    Some(10),
                    |_part, _cancel| async { unreachable!("no partitions leased") },
                )
                .await
                .expect_err("fatal auth must terminate loop immediately");

            assert!(matches!(
                err,
                WorkerError::ControlPlaneAuth {
                    context,
                    status,
                    ..
                } if context == expected_ctx && status == expected_status
            ));
            handle.await.expect("server join");
            assert_eq!(recorded.lock().expect("lock").len(), expected_reqs);

            let logs = log_buf.contents();
            assert!(
                logs.contains("ERROR"),
                "expected ERROR log for {expected_ctx} {expected_status}, got: {logs}"
            );
            assert!(
                logs.contains(&format!("status={expected_status}")),
                "expected status={expected_status} in logs, got: {logs}"
            );
            assert!(
                logs.contains(expected_ctx),
                "expected operation {expected_ctx} in logs, got: {logs}"
            );
            assert!(
                !logs.contains(secret_token),
                "bearer token must never appear in logs"
            );
        }
    }

    #[tokio::test]
    async fn run_lease_loop_with_discovery_credentials_refresh_and_exit_on_failed_relogin() {
        use tokio_util::sync::CancellationToken;
        use unbak_core::{Sensitive, Zeroizing};

        use crate::client::HttpLeaseClient;

        let secret_pass = "synthetic-cred-pass-never-leak";
        let empty_work = http_json("200 OK", r#"{"kind":"none"}"#);

        // 1. Credential mode refreshes once on 401 and continues polling cleanly via unified claim.
        let (ok_url, ok_recorded, ok_handle) = spawn_mock_control_plane(vec![
            http_json("200 OK", r#"{"access_token":"unbak_pqt_initial"}"#),
            http_json("401 Unauthorized", r#"{"error":{"code":"unauthorized"}}"#),
            http_json("200 OK", r#"{"access_token":"unbak_pqt_refreshed"}"#),
            empty_work,
        ])
        .await;

        let ok_client = HttpLeaseClient::with_credentials_and_policy(
            &ok_url,
            "worker-svc",
            Sensitive::new(Zeroizing::new(secret_pass.to_owned())),
            fast_login_policy(),
            CancellationToken::new(),
        )
        .await
        .expect("startup login");
        let runner = fast_runner("w-cred-refresh");
        let completed = runner
            .run_lease_loop_with_discovery(
                &ok_client,
                None,
                &CancellationToken::new(),
                Some(1),
                |_part, _cancel| async { unreachable!("no partitions") },
            )
            .await
            .expect("credential refresh should allow loop to continue");
        assert_eq!(completed, 0);
        ok_handle.await.expect("server join");
        assert_eq!(ok_recorded.lock().expect("lock").len(), 4);

        // 2. Credential mode exits immediately when re-login returns 401 or 403.
        for (relogin_status_line, relogin_status) in
            [("401 Unauthorized", 401u16), ("403 Forbidden", 403u16)]
        {
            let (fail_url, fail_recorded, fail_handle) = spawn_mock_control_plane(vec![
                http_json("200 OK", r#"{"access_token":"unbak_pqt_initial"}"#),
                http_json("401 Unauthorized", r#"{"error":{"code":"unauthorized"}}"#),
                http_json(relogin_status_line, r#"{"error":{"code":"denied"}}"#),
            ])
            .await;

            let fail_client = HttpLeaseClient::with_credentials_and_policy(
                &fail_url,
                "worker-svc",
                Sensitive::new(Zeroizing::new(secret_pass.to_owned())),
                fast_login_policy(),
                CancellationToken::new(),
            )
            .await
            .expect("startup login");

            let log_buf = SharedLogBuf::default();
            let subscriber = tracing_subscriber::fmt()
                .with_ansi(false)
                .with_max_level(tracing::Level::WARN)
                .with_writer(log_buf.clone())
                .finish();
            let _guard = tracing::subscriber::set_default(subscriber);

            let err = runner
                .run_lease_loop_with_discovery(
                    &fail_client,
                    None,
                    &CancellationToken::new(),
                    Some(5),
                    |_part, _cancel| async { unreachable!("no partitions") },
                )
                .await
                .expect_err("failed re-login must exit immediately");

            assert!(matches!(
                err,
                WorkerError::ControlPlaneAuth {
                    context: "login",
                    status,
                    ..
                } if status == relogin_status
            ));
            fail_handle.await.expect("server join");
            assert_eq!(fail_recorded.lock().expect("lock").len(), 3);

            let logs = log_buf.contents();
            assert!(logs.contains(&format!("status={relogin_status}")));
            assert!(!logs.contains(secret_pass));
        }
    }

    #[tokio::test]
    async fn run_lease_loop_with_discovery_logs_status_and_transport_category_on_transient_errors()
    {
        use tokio::net::TcpListener;
        use tokio_util::sync::CancellationToken;
        use unbak_core::{Sensitive, Zeroizing};

        use crate::client::HttpLeaseClient;

        let secret_token = "synthetic_transient_token_never_log";
        let (base_url, _recorded, handle) = spawn_mock_control_plane(vec![http_json(
            "503 Service Unavailable",
            r#"{"error":{"code":"unavailable"}}"#,
        )])
        .await;
        let client_503 = HttpLeaseClient::new(
            &base_url,
            Sensitive::new(Zeroizing::new(secret_token.to_owned())),
        )
        .expect("client");
        let runner = fast_runner("w-transient-logs");

        let log_buf = SharedLogBuf::default();
        let subscriber = tracing_subscriber::fmt()
            .with_ansi(false)
            .with_max_level(tracing::Level::WARN)
            .with_writer(log_buf.clone())
            .finish();
        let _guard = tracing::subscriber::set_default(subscriber);

        let completed = runner
            .run_lease_loop_with_discovery(
                &client_503,
                None,
                &CancellationToken::new(),
                Some(1),
                |_part, _cancel| async { unreachable!("no partitions") },
            )
            .await
            .expect("503 should remain retryable and stop at max_idle_polls");
        assert_eq!(completed, 0);
        handle.await.expect("server join");

        // Closed port -> transport error ("connection failed") remains retryable and logs category.
        let closed_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let closed_addr = closed_listener.local_addr().expect("addr");
        drop(closed_listener);
        let dead_client = HttpLeaseClient::new(
            format!("http://{closed_addr}"),
            Sensitive::new(Zeroizing::new(secret_token.to_owned())),
        )
        .expect("client");

        let completed_dead = runner
            .run_lease_loop_with_discovery(
                &dead_client,
                None,
                &CancellationToken::new(),
                Some(1),
                |_part, _cancel| async { unreachable!("no partitions") },
            )
            .await
            .expect("transport error should remain retryable");
        assert_eq!(completed_dead, 0);

        let logs = log_buf.contents();
        assert!(
            logs.contains("status=503"),
            "expected status=503 in warn logs, got: {logs}"
        );
        assert!(
            logs.contains("connection failed"),
            "expected transport category in warn logs, got: {logs}"
        );
        assert!(
            !logs.contains(secret_token),
            "bearer token must never appear in warn logs"
        );
    }

    #[tokio::test]
    async fn partition_log_shipper_flush_caps_bytes_with_dropped_marker() {
        struct CaptureLogClient {
            batches: Mutex<Vec<Vec<PushPartitionLogItem>>>,
        }

        impl PartitionLeaseClient for CaptureLogClient {
            async fn lease_next(
                &self,
                _worker_id: &str,
                _run_id: Option<uuid::Uuid>,
                _lease_ttl_secs: i64,
            ) -> Result<Option<unbak_server::models::RunPartition>> {
                unreachable!("unused")
            }

            async fn heartbeat(
                &self,
                _partition_row_id: uuid::Uuid,
                _worker_id: &str,
                _lease_ttl_secs: i64,
                _checkpoint: Option<serde_json::Value>,
            ) -> Result<unbak_server::models::RunPartition> {
                unreachable!("unused")
            }

            async fn complete_with_logs(
                &self,
                _partition_row_id: uuid::Uuid,
                _worker_id: &str,
                _write_manifest: unbak_server::models::PartitionWriteManifest,
                _lineage_edges: Vec<unbak_server::models::ReportedLineageEdge>,
                _log_entries: Vec<PushPartitionLogItem>,
            ) -> Result<unbak_server::models::RunPartition> {
                unreachable!("unused")
            }

            async fn fail_with_logs(
                &self,
                _partition_row_id: uuid::Uuid,
                _worker_id: &str,
                _error_kind: &str,
                _error_detail: &str,
                _retryable: bool,
                _log_entries: Vec<PushPartitionLogItem>,
            ) -> Result<unbak_server::models::RunPartition> {
                unreachable!("unused")
            }

            async fn push_partition_logs(
                &self,
                _partition_row_id: uuid::Uuid,
                _worker_id: &str,
                entries: Vec<PushPartitionLogItem>,
            ) -> Result<unbak_server::models::PushPartitionLogsResponse> {
                let count = u32::try_from(entries.len()).unwrap_or(u32::MAX);
                self.batches.lock().expect("batches lock").push(entries);
                Ok(unbak_server::models::PushPartitionLogsResponse {
                    accepted: count,
                    truncated: false,
                    total_retained: count,
                })
            }
        }

        let client = CaptureLogClient {
            batches: Mutex::new(Vec::new()),
        };
        let mut shipper = PartitionLogShipper::new(uuid::Uuid::new_v4(), "w-byte-cap");
        shipper.dropped_batches = 2;

        // Fill right up to MAX_RUN_LOG_BATCH_BYTES (64 KiB) within the per-message truncation
        // cap so prepending the dropped-batch marker would exceed the cap unless trailing entries
        // are trimmed first.
        let stage = "s";
        let payload = "a".repeat(1023);
        for _ in 0..64 {
            shipper.record(RunLogLevel::Info, stage, &payload);
        }
        assert_eq!(shipper.pending_bytes, MAX_RUN_LOG_BATCH_BYTES);
        assert_eq!(shipper.pending.len(), 64);

        shipper.flush(&client).await;

        let batches = client.batches.lock().expect("batches lock");
        assert_eq!(batches.len(), 1);
        let batch = &batches[0];
        assert!(batch.len() <= MAX_RUN_LOG_BATCH_ENTRIES);
        assert!(batch.len() < 65, "trailing entry should have been trimmed");
        assert_eq!(batch[0].stage, "log_shipper");
        assert_eq!(batch[0].level, RunLogLevel::Warn);
        assert!(batch[0].message.contains("dropped 2"));

        let total_bytes: usize = batch.iter().fold(0usize, |acc, item| {
            acc + item.stage.len() + item.message.len()
        });
        assert!(total_bytes <= MAX_RUN_LOG_BATCH_BYTES);
    }

    fn sample_run_partition(partition_id: &str) -> unbak_server::models::RunPartition {
        unbak_server::models::RunPartition {
            id: uuid::Uuid::new_v4(),
            run_id: uuid::Uuid::new_v4(),
            partition_id: partition_id.to_owned(),
            table_schema: "dbo".to_owned(),
            table_name: "patients".to_owned(),
            spec: serde_json::json!({"kind": "range", "ordinal": 0}),
            status: unbak_server::models::PartitionStatus::Leased,
            lease_owner: Some("w-unified".to_owned()),
            lease_expires_at: None,
            next_attempt_at: None,
            attempts: 1,
            max_attempts: 3,
            checkpoint: None,
            write_manifest: None,
            error_kind: None,
            error_detail: None,
            failure_origin: None,
            error_category: None,
            started_at: None,
            finished_at: None,
            wave_index: None,
            attempt_history: Vec::new(),
            memory_limit_bytes: None,
            stall_timeout_secs: None,
            rows_rejected: 0,
            rejection_reasons: std::collections::BTreeMap::new(),
            dead_letter_artifacts: Vec::new(),
            dead_letter_policy: None,
        }
    }

    #[tokio::test]
    async fn run_lease_loop_with_discovery_sends_two_posts_per_partition_plus_final_idle_claim() {
        use tokio_util::sync::CancellationToken;
        use unbak_core::{Sensitive, Zeroizing};

        use crate::client::HttpLeaseClient;

        let p = 4usize;
        let mut responses = Vec::with_capacity(2 * p + 1);
        let mut part_ids = Vec::with_capacity(p);
        for idx in 0..p {
            let part = sample_run_partition(&format!("part-{idx:02}"));
            part_ids.push(part.id);
            let mut completed_part = part.clone();
            completed_part.status = unbak_server::models::PartitionStatus::Completed;
            responses.push(http_json(
                "200 OK",
                &serde_json::to_string(&LeasedWork::Partition {
                    partition: Box::new(part),
                })
                .expect("serialize work"),
            ));
            responses.push(http_json(
                "200 OK",
                &serde_json::to_string(&completed_part).expect("serialize completed"),
            ));
        }
        responses.push(http_json(
            "200 OK",
            &serde_json::to_string(&LeasedWork::None).expect("serialize none"),
        ));

        let (base_url, recorded, handle) = spawn_mock_control_plane(responses).await;
        let client = HttpLeaseClient::new(
            &base_url,
            Sensitive::new(Zeroizing::new("synthetic_unified_token".to_owned())),
        )
        .expect("client");
        let runner = fast_runner("w-unified");
        let completed = runner
            .run_lease_loop_with_discovery(
                &client,
                None,
                &CancellationToken::new(),
                Some(1),
                |part, _cancel| async move {
                    Ok((
                        PartitionWriteManifest {
                            partition_id: part.partition_id,
                            rows_in: 10,
                            rows_out: 10,
                            bytes_written: 128,
                            artifact_ids: vec!["art-1".to_owned()],
                            rows_rejected: 0,
                            rejection_reasons: Default::default(),
                            dead_letter_artifacts: Vec::new(),
                        },
                        Vec::new(),
                    ))
                },
            )
            .await
            .expect("unified loop should drain all queued partitions");

        assert_eq!(completed, p);
        handle.await.expect("server join");

        let reqs = recorded.lock().expect("recorded lock");
        assert_eq!(
            reqs.len(),
            2 * p + 1,
            "expected exactly 2*P POSTs plus 1 final idle claim"
        );
        for (idx, row_id) in part_ids.iter().enumerate() {
            let claim_req = &reqs[idx * 2];
            assert!(
                claim_req.starts_with("POST /api/worker/work/lease HTTP/"),
                "expected unified claim POST at index {}, got: {claim_req}",
                idx * 2
            );
            let complete_req = &reqs[idx * 2 + 1];
            let expected_prefix = format!("POST /api/worker/partitions/{row_id}/complete HTTP/");
            assert!(
                complete_req.starts_with(&expected_prefix),
                "expected complete POST at index {}, got: {complete_req}",
                idx * 2 + 1
            );
            let body = complete_req
                .split("\r\n\r\n")
                .nth(1)
                .expect("HTTP request body");
            let payload: unbak_server::models::CompletePartitionRequest =
                serde_json::from_str(body).expect("parse CompletePartitionRequest");
            assert_eq!(payload.log_entries.len(), 3);
            assert_eq!(payload.log_entries[0].stage, "lease");
            assert_eq!(payload.log_entries[1].stage, "execute");
            assert_eq!(payload.log_entries[2].stage, "complete");
        }
        assert!(
            reqs[2 * p].starts_with("POST /api/worker/work/lease HTTP/"),
            "expected final idle claim POST, got: {}",
            reqs[2 * p]
        );
    }

    #[tokio::test]
    async fn run_lease_loop_with_discovery_idle_poll_sends_one_post_and_falls_back_on_404() {
        use tokio_util::sync::CancellationToken;
        use unbak_core::{Sensitive, Zeroizing};

        use crate::client::HttpLeaseClient;

        // 1. Idle worker sends exactly 1 POST per poll_interval when unified endpoint is available.
        let idle_none = http_json("200 OK", r#"{"kind":"none"}"#);
        let (idle_url, idle_recorded, idle_handle) =
            spawn_mock_control_plane(vec![idle_none.clone(), idle_none.clone(), idle_none]).await;
        let idle_client = HttpLeaseClient::new(
            &idle_url,
            Sensitive::new(Zeroizing::new("synthetic_idle_token".to_owned())),
        )
        .expect("client");
        let runner = fast_runner("w-idle");
        let completed = runner
            .run_lease_loop_with_discovery(
                &idle_client,
                None,
                &CancellationToken::new(),
                Some(3),
                |_part, _cancel| async { unreachable!("no partitions") },
            )
            .await
            .expect("idle loop");
        assert_eq!(completed, 0);
        idle_handle.await.expect("server join");
        {
            let idle_reqs = idle_recorded.lock().expect("lock");
            assert_eq!(idle_reqs.len(), 3);
            assert!(
                idle_reqs
                    .iter()
                    .all(|req| req.starts_with("POST /api/worker/work/lease HTTP/"))
            );
        }

        // 2. HTTP 404 on /api/worker/work/lease falls back to legacy 3-endpoint polling and
        //    caches the fallback so subsequent polls skip /api/worker/work/lease.
        let not_found = http_json("404 Not Found", r#"{"error":{"code":"not_found"}}"#);
        let empty_lease = http_json("200 OK", r#"{"lease":null}"#);
        let empty_part = http_json("200 OK", r#"{"partition":null}"#);
        let (fb_url, fb_recorded, fb_handle) = spawn_mock_control_plane(vec![
            // Poll 1: unified returns 404 -> falls back to probe, discovery, partition
            not_found,
            empty_lease.clone(),
            empty_lease.clone(),
            empty_part.clone(),
            // Poll 2: unified skipped -> directly polls probe, discovery, partition
            empty_lease.clone(),
            empty_lease,
            empty_part,
        ])
        .await;
        let fb_client = HttpLeaseClient::new(
            &fb_url,
            Sensitive::new(Zeroizing::new("synthetic_fallback_token".to_owned())),
        )
        .expect("client");
        let fb_completed = runner
            .run_lease_loop_with_discovery(
                &fb_client,
                None,
                &CancellationToken::new(),
                Some(2),
                |_part, _cancel| async { unreachable!("no partitions") },
            )
            .await
            .expect("fallback loop");
        assert_eq!(fb_completed, 0);
        fb_handle.await.expect("server join");
        let fb_reqs = fb_recorded.lock().expect("lock");
        assert_eq!(fb_reqs.len(), 7);
        assert!(fb_reqs[0].starts_with("POST /api/worker/work/lease HTTP/"));
        assert!(fb_reqs[1].starts_with("POST /api/worker/probes/lease HTTP/"));
        assert!(fb_reqs[2].starts_with("POST /api/worker/discovery/lease HTTP/"));
        assert!(fb_reqs[3].starts_with("POST /api/worker/lease HTTP/"));
        assert!(fb_reqs[4].starts_with("POST /api/worker/probes/lease HTTP/"));
        assert!(fb_reqs[5].starts_with("POST /api/worker/discovery/lease HTTP/"));
        assert!(fb_reqs[6].starts_with("POST /api/worker/lease HTTP/"));
    }

    #[tokio::test]
    async fn execute_leased_partition_heartbeats_only_after_half_ttl_and_not_for_fast_partitions() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tokio::sync::Notify;

        struct HeartbeatCountingClient {
            heartbeats: AtomicUsize,
            on_heartbeat: Arc<Notify>,
        }

        impl PartitionLeaseClient for HeartbeatCountingClient {
            async fn lease_next(
                &self,
                _worker_id: &str,
                _run_id: Option<uuid::Uuid>,
                _lease_ttl_secs: i64,
            ) -> Result<Option<unbak_server::models::RunPartition>> {
                Ok(None)
            }

            async fn heartbeat(
                &self,
                partition_row_id: uuid::Uuid,
                _worker_id: &str,
                _lease_ttl_secs: i64,
                _checkpoint: Option<serde_json::Value>,
            ) -> Result<unbak_server::models::RunPartition> {
                self.heartbeats.fetch_add(1, Ordering::SeqCst);
                self.on_heartbeat.notify_one();
                let mut part = sample_run_partition("hb");
                part.id = partition_row_id;
                Ok(part)
            }

            async fn complete_with_logs(
                &self,
                partition_row_id: uuid::Uuid,
                _worker_id: &str,
                _write_manifest: PartitionWriteManifest,
                _lineage_edges: Vec<ReportedLineageEdge>,
                _log_entries: Vec<PushPartitionLogItem>,
            ) -> Result<unbak_server::models::RunPartition> {
                let mut part = sample_run_partition("done");
                part.id = partition_row_id;
                part.status = unbak_server::models::PartitionStatus::Completed;
                Ok(part)
            }

            async fn fail_with_logs(
                &self,
                _partition_row_id: uuid::Uuid,
                _worker_id: &str,
                _error_kind: &str,
                _error_detail: &str,
                _retryable: bool,
                _log_entries: Vec<PushPartitionLogItem>,
            ) -> Result<unbak_server::models::RunPartition> {
                unreachable!("unused")
            }

            async fn push_partition_logs(
                &self,
                _partition_row_id: uuid::Uuid,
                _worker_id: &str,
                entries: Vec<PushPartitionLogItem>,
            ) -> Result<unbak_server::models::PushPartitionLogsResponse> {
                let count = u32::try_from(entries.len()).unwrap_or(u32::MAX);
                Ok(unbak_server::models::PushPartitionLogsResponse {
                    accepted: count,
                    truncated: false,
                    total_retained: count,
                })
            }
        }

        let mut cfg = WorkerConfig::new("w-hb-timing");
        cfg.lease_ttl_secs = 2; // half TTL = 1s
        let runner = WorkerRunner::new(cfg).expect("runner");

        // 1. Fast partition finishing within half TTL never sends a heartbeat.
        let fast_client = HeartbeatCountingClient {
            heartbeats: AtomicUsize::new(0),
            on_heartbeat: Arc::new(Notify::new()),
        };
        let cancel = tokio_util::sync::CancellationToken::new();
        let ok = runner
            .execute_leased_partition(
                &fast_client,
                sample_run_partition("fast-part"),
                &cancel,
                &mut |part, _part_cancel| async move {
                    Ok((
                        PartitionWriteManifest {
                            partition_id: part.partition_id,
                            rows_in: 1,
                            rows_out: 1,
                            bytes_written: 16,
                            artifact_ids: vec![],
                            rows_rejected: 0,
                            rejection_reasons: Default::default(),
                            dead_letter_artifacts: Vec::new(),
                        },
                        vec![],
                    ))
                },
            )
            .await
            .expect("fast partition");
        assert!(ok);
        assert_eq!(fast_client.heartbeats.load(Ordering::SeqCst), 0);

        // 2. Long-running partition waiting until after half TTL receives a periodic heartbeat.
        let hb_notify = Arc::new(Notify::new());
        let slow_client = HeartbeatCountingClient {
            heartbeats: AtomicUsize::new(0),
            on_heartbeat: Arc::clone(&hb_notify),
        };
        let ok = runner
            .execute_leased_partition(
                &slow_client,
                sample_run_partition("slow-part"),
                &cancel,
                &mut |part, _part_cancel| {
                    let wait_hb = Arc::clone(&hb_notify);
                    async move {
                        tokio::time::timeout(Duration::from_secs(5), wait_hb.notified())
                            .await
                            .expect("expected periodic heartbeat after lease_ttl_secs / 2");
                        Ok((
                            PartitionWriteManifest {
                                partition_id: part.partition_id,
                                rows_in: 1,
                                rows_out: 1,
                                bytes_written: 16,
                                artifact_ids: vec![],
                                rows_rejected: 0,
                                rejection_reasons: Default::default(),
                                dead_letter_artifacts: Vec::new(),
                            },
                            vec![],
                        ))
                    }
                },
            )
            .await
            .expect("slow partition");
        assert!(ok);
        assert_eq!(slow_client.heartbeats.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn execute_leased_partition_with_checkpoints_emits_value_free_checkpoint_on_heartbeat() {
        use tokio::sync::Notify;
        use unbak_core::CheckpointCursor;

        struct RecordingHeartbeatClient {
            checkpoints: Mutex<Vec<Option<serde_json::Value>>>,
            on_heartbeat: Arc<Notify>,
        }

        impl PartitionLeaseClient for RecordingHeartbeatClient {
            async fn lease_next(
                &self,
                _worker_id: &str,
                _run_id: Option<uuid::Uuid>,
                _lease_ttl_secs: i64,
            ) -> Result<Option<unbak_server::models::RunPartition>> {
                Ok(None)
            }

            async fn heartbeat(
                &self,
                partition_row_id: uuid::Uuid,
                _worker_id: &str,
                _lease_ttl_secs: i64,
                checkpoint: Option<serde_json::Value>,
            ) -> Result<unbak_server::models::RunPartition> {
                self.checkpoints
                    .lock()
                    .expect("lock")
                    .push(checkpoint.clone());
                self.on_heartbeat.notify_one();
                let mut part = sample_run_partition("hb-ckpt");
                part.id = partition_row_id;
                part.checkpoint = checkpoint;
                Ok(part)
            }

            async fn complete_with_logs(
                &self,
                partition_row_id: uuid::Uuid,
                _worker_id: &str,
                _write_manifest: PartitionWriteManifest,
                _lineage_edges: Vec<ReportedLineageEdge>,
                _log_entries: Vec<PushPartitionLogItem>,
            ) -> Result<unbak_server::models::RunPartition> {
                let mut part = sample_run_partition("hb-ckpt");
                part.id = partition_row_id;
                part.status = unbak_server::models::PartitionStatus::Completed;
                Ok(part)
            }

            async fn fail_with_logs(
                &self,
                _partition_row_id: uuid::Uuid,
                _worker_id: &str,
                _error_kind: &str,
                _error_detail: &str,
                _retryable: bool,
                _log_entries: Vec<PushPartitionLogItem>,
            ) -> Result<unbak_server::models::RunPartition> {
                unreachable!("unused")
            }

            async fn push_partition_logs(
                &self,
                _partition_row_id: uuid::Uuid,
                _worker_id: &str,
                entries: Vec<PushPartitionLogItem>,
            ) -> Result<unbak_server::models::PushPartitionLogsResponse> {
                let count = u32::try_from(entries.len()).unwrap_or(u32::MAX);
                Ok(unbak_server::models::PushPartitionLogsResponse {
                    accepted: count,
                    truncated: false,
                    total_retained: count,
                })
            }
        }

        let mut cfg = WorkerConfig::new("w-ckpt-hb");
        cfg.lease_ttl_secs = 10;
        cfg.heartbeat_interval = Some(Duration::from_millis(50));
        let runner = WorkerRunner::new(cfg).expect("runner");

        let hb_notify = Arc::new(Notify::new());
        let client = RecordingHeartbeatClient {
            checkpoints: Mutex::new(Vec::new()),
            on_heartbeat: Arc::clone(&hb_notify),
        };
        let worker_budget =
            Arc::new(ByteBudget::new(runner.config().byte_budget_bytes).expect("worker budget"));
        let cancel = CancellationToken::new();
        let ok = runner
            .execute_leased_partition_with_checkpoints(
                &client,
                sample_run_partition("ckpt-part"),
                &worker_budget,
                &cancel,
                &mut |part, _part_cancel, tracker, _budget| {
                    let wait_hb = Arc::clone(&hb_notify);
                    async move {
                        tracker.record_source_batch_cursor(CheckpointCursor::KeyRangeOffset {
                            offset: 4200,
                        });
                        tracker.commit_source_batch_to_sink(100);
                        tracker.record_sink_flush(100, 8192, "part-ckpt-00000.parquet".to_owned());
                        tokio::time::timeout(Duration::from_secs(2), wait_hb.notified())
                            .await
                            .expect("expected heartbeat with checkpoint");
                        Ok((
                            PartitionWriteManifest {
                                partition_id: part.partition_id,
                                rows_in: 100,
                                rows_out: 100,
                                bytes_written: 8192,
                                artifact_ids: vec!["part-ckpt-00000.parquet".to_owned()],
                                rows_rejected: 0,
                                rejection_reasons: Default::default(),
                                dead_letter_artifacts: Vec::new(),
                            },
                            vec![],
                        ))
                    }
                },
            )
            .await
            .expect("partition completed");
        assert!(ok);

        let recorded = client.checkpoints.lock().expect("lock");
        assert!(!recorded.is_empty());
        let first = recorded[0].as_ref().expect("non-null checkpoint JSON");
        let parsed: PartitionCheckpoint =
            serde_json::from_value(first.clone()).expect("valid PartitionCheckpoint JSON");
        assert_eq!(
            parsed.cursor,
            CheckpointCursor::KeyRangeOffset { offset: 4200 }
        );
        assert_eq!(parsed.rows_processed, 100);
        assert_eq!(parsed.bytes_processed, 8192);
        assert_eq!(parsed.staged_artifacts, vec!["part-ckpt-00000.parquet"]);
    }

    #[tokio::test]
    async fn execute_partition_from_checkpoint_resumes_key_range_and_ctid_without_duplicates() {
        use arrow_array::Int64Array;
        use arrow_schema::{DataType, Field, Schema};
        use source_postgres::{InMemoryPostgresBackend, PostgresConfig, PostgresSource};
        use unbak_core::{
            CheckpointCursor, ColumnMeta, PartitionSpec, PartitionWrite, Projection, RunId,
            Selection, TableId, TableMeta, TargetSchema, TypeMapper, WriteMode,
        };
        use unbak_types::{LogicalType, NativeType};

        struct DummyTypeMapper;
        impl TypeMapper for DummyTypeMapper {
            fn kind(&self) -> &'static str {
                "dummy"
            }
        }

        struct CheckpointingMemorySink {
            committed_ids: Arc<Mutex<Vec<i64>>>,
            fail_after_batches: Arc<std::sync::atomic::AtomicUsize>,
            mapper: DummyTypeMapper,
        }

        #[async_trait::async_trait]
        impl Sink for CheckpointingMemorySink {
            fn kind(&self) -> &'static str {
                "checkpointing-memory-sink"
            }

            fn type_mapper(&self) -> &dyn TypeMapper {
                &self.mapper
            }

            async fn prepare(
                &self,
                _ctx: &Ctx,
                target: &TargetSchema,
                mode: WriteMode,
            ) -> unbak_core::Result<StageHandle> {
                Ok(StageHandle {
                    stage_id: "stage-1".to_owned(),
                    target_table: target.table.clone(),
                    mode,
                })
            }

            async fn write(
                &self,
                ctx: &Ctx,
                _stage: &StageHandle,
                part: &Partition,
                mut stream: SendableBatchStream,
            ) -> unbak_core::Result<PartitionWrite> {
                let fallback_reset = ctx
                    .checkpoint_tracker()
                    .is_some_and(|t| t.was_fallback_reset());
                let checkpoint = ctx
                    .checkpoint_tracker()
                    .and_then(|t| t.initial_checkpoint());
                if fallback_reset {
                    self.committed_ids.lock().expect("lock").clear();
                }
                let mut rows_written = if fallback_reset {
                    0
                } else {
                    checkpoint.as_ref().map_or(0, |cp| cp.rows_processed)
                };
                let mut bytes_written = if fallback_reset {
                    0
                } else {
                    checkpoint.as_ref().map_or(0, |cp| cp.bytes_processed)
                };
                let mut artifact_ids = if fallback_reset {
                    Vec::new()
                } else {
                    checkpoint
                        .as_ref()
                        .map_or_else(Vec::new, |cp| cp.staged_artifacts.clone())
                };
                let mut batch_idx = 0usize;
                let fail_after = self
                    .fail_after_batches
                    .load(std::sync::atomic::Ordering::SeqCst);
                while let Some(item) = stream.next().await {
                    let batch = item?;
                    if batch_idx >= fail_after {
                        return Err(Error::transient("sink", "simulated crash mid-partition"));
                    }
                    let ids = batch
                        .column(0)
                        .as_any()
                        .downcast_ref::<Int64Array>()
                        .expect("id col");
                    self.committed_ids
                        .lock()
                        .expect("lock")
                        .extend((0..ids.len()).map(|i| ids.value(i)));
                    let r = u64::try_from(batch.num_rows()).unwrap_or(0);
                    let b = u64::try_from(batch.get_array_memory_size()).unwrap_or(0);
                    rows_written += r;
                    bytes_written += b;
                    let art = format!("art-{}", artifact_ids.len());
                    artifact_ids.push(art.clone());
                    if let Some(tracker) = ctx.checkpoint_tracker() {
                        tracker.record_sink_flush(r, b, art);
                    }
                    batch_idx += 1;
                }
                Ok(PartitionWrite {
                    partition_id: part.id,
                    rows_written,
                    bytes_written,
                    artifact_ids,
                })
            }

            async fn commit(
                &self,
                _ctx: &Ctx,
                _stage: StageHandle,
                writes: Vec<PartitionWrite>,
            ) -> unbak_core::Result<CommitInfo> {
                Ok(CommitInfo {
                    commit_id: "c1".to_owned(),
                    partitions_committed: writes.len(),
                    total_rows: writes.iter().map(|w| w.rows_written).sum(),
                    total_bytes: writes.iter().map(|w| w.bytes_written).sum(),
                })
            }

            async fn abort(&self, _ctx: &Ctx, _stage: StageHandle) -> unbak_core::Result<()> {
                Ok(())
            }
        }

        let table = TableId::new("public", "orders");
        let meta = TableMeta {
            id: table.clone(),
            columns: vec![ColumnMeta {
                name: "id".to_owned(),
                logical_type: LogicalType::Int64,
                native_type: NativeType::new("bigint"),
                nullable: false,
                ordinal: 0,
                is_primary_key: true,
            }],
            primary_key: vec!["id".to_owned()],
            foreign_keys: vec![],
            estimated_rows: Some(6),
            estimated_bytes: Some(48),
        };
        let arrow_schema = Arc::new(Schema::new(vec![Field::new("id", DataType::Int64, false)]));
        let full_batch = RecordBatch::try_new(
            arrow_schema,
            vec![Arc::new(Int64Array::from(vec![1, 2, 3, 4, 5, 6]))],
        )
        .expect("batch");
        let mut backend_inner = InMemoryPostgresBackend::new();
        backend_inner
            .add_table_batches(meta, &[full_batch])
            .expect("add table");
        let backend = Arc::new(backend_inner);
        let pg_cfg = PostgresConfig {
            target_batch_bytes: 16,
            ..Default::default()
        };
        let source = PostgresSource::new(Arc::clone(&backend) as _).with_config(pg_cfg);

        let runner = WorkerRunner::new(WorkerConfig::new("w-resume")).expect("runner");
        let budget = Arc::new(ByteBudget::new(8 * 1024 * 1024).expect("budget"));
        let ctx = Ctx::new(RunId::new("run-resume"), budget, CancellationToken::new());
        let stage = StageHandle {
            stage_id: "stage-1".to_owned(),
            target_table: table.clone(),
            mode: WriteMode::Raw,
        };
        let selection = Selection::new(
            table.clone(),
            Projection::new(vec!["id".to_owned()]).expect("proj"),
        );

        // 1. Key-range crash after 1 batch (ids 1, 2), then resume strictly above id=2.
        let range_part = Partition::new(
            "run-resume",
            selection.clone(),
            PartitionSpec::Range {
                ordinal: 0,
                start_offset: 1,
                end_offset: 7,
            },
            Some(6),
        );
        let sink = CheckpointingMemorySink {
            committed_ids: Arc::new(Mutex::new(Vec::new())),
            fail_after_batches: Arc::new(std::sync::atomic::AtomicUsize::new(1)),
            mapper: DummyTypeMapper,
        };
        let tracker1 = Arc::new(CheckpointTracker::new(None));
        let err = runner
            .execute_partition_from_checkpoint(
                &ctx,
                &source,
                &[],
                &sink,
                &stage,
                &range_part,
                None,
                Some(Arc::clone(&tracker1)),
            )
            .await
            .expect_err("attempt 1 crashes after 1 batch");
        assert!(err.is_retryable());
        let cp1 = tracker1
            .latest_checkpoint()
            .expect("flushed checkpoint after batch 1");
        assert_eq!(cp1.cursor, CheckpointCursor::KeyRangeOffset { offset: 2 });
        assert_eq!(cp1.rows_processed, 2);

        sink.fail_after_batches
            .store(100, std::sync::atomic::Ordering::SeqCst);
        let tracker2 = Arc::new(CheckpointTracker::new(Some(cp1.clone())));
        let report = runner
            .execute_partition_from_checkpoint(
                &ctx,
                &source,
                &[],
                &sink,
                &stage,
                &range_part,
                Some(&cp1),
                Some(Arc::clone(&tracker2)),
            )
            .await
            .expect("resumed attempt succeeds");
        assert_eq!(report.write.rows_written, 6);
        assert_eq!(
            *sink.committed_ids.lock().expect("lock"),
            vec![1, 2, 3, 4, 5, 6]
        );

        // 2. Streaming CTID crash after 1 batch, then CTID invalidation falls back cleanly to row 0.
        let stream_part = Partition::new(
            "run-resume",
            selection,
            PartitionSpec::Streaming {
                stripe: 0,
                start_block: 0,
                end_block: 1,
            },
            Some(6),
        );
        sink.committed_ids.lock().expect("lock").clear();
        sink.fail_after_batches
            .store(1, std::sync::atomic::Ordering::SeqCst);
        let ctid_tracker1 = Arc::new(CheckpointTracker::new(None));
        let _ = runner
            .execute_partition_from_checkpoint(
                &ctx,
                &source,
                &[],
                &sink,
                &stage,
                &stream_part,
                None,
                Some(Arc::clone(&ctid_tracker1)),
            )
            .await
            .expect_err("streaming attempt 1 crashes");
        let ctid_cp = ctid_tracker1
            .latest_checkpoint()
            .expect("flushed ctid checkpoint");
        assert!(matches!(ctid_cp.cursor, CheckpointCursor::PgCtid { .. }));

        backend.invalidate_ctid(&table);
        sink.fail_after_batches
            .store(100, std::sync::atomic::Ordering::SeqCst);
        let ctid_tracker2 = Arc::new(CheckpointTracker::new(Some(ctid_cp.clone())));
        let fb_report = runner
            .execute_partition_from_checkpoint(
                &ctx,
                &source,
                &[],
                &sink,
                &stage,
                &stream_part,
                Some(&ctid_cp),
                Some(Arc::clone(&ctid_tracker2)),
            )
            .await
            .expect("fallback attempt succeeds");
        assert!(ctid_tracker2.was_fallback_reset());
        assert_eq!(fb_report.write.rows_written, 6);
        assert_eq!(
            *sink.committed_ids.lock().expect("lock"),
            vec![1, 2, 3, 4, 5, 6]
        );
    }

    struct RecordingLogClient {
        logs: Mutex<Vec<String>>,
    }

    impl PartitionLeaseClient for RecordingLogClient {
        async fn lease_next(
            &self,
            _worker_id: &str,
            _run_id: Option<uuid::Uuid>,
            _lease_ttl_secs: i64,
        ) -> Result<Option<unbak_server::models::RunPartition>> {
            Ok(None)
        }

        async fn heartbeat(
            &self,
            _partition_row_id: uuid::Uuid,
            _worker_id: &str,
            _lease_ttl_secs: i64,
            _checkpoint: Option<serde_json::Value>,
        ) -> Result<unbak_server::models::RunPartition> {
            Ok(sample_run_partition("hb"))
        }

        async fn complete_with_logs(
            &self,
            _partition_row_id: uuid::Uuid,
            _worker_id: &str,
            _manifest: PartitionWriteManifest,
            _lineage: Vec<ReportedLineageEdge>,
            logs: Vec<PushPartitionLogItem>,
        ) -> Result<unbak_server::models::RunPartition> {
            let mut guard = self.logs.lock().expect("logs lock");
            guard.extend(logs.into_iter().map(|item| item.message));
            Ok(sample_run_partition("done"))
        }

        async fn fail_with_logs(
            &self,
            _partition_row_id: uuid::Uuid,
            _worker_id: &str,
            _error_kind: &str,
            _error_detail: &str,
            _retryable: bool,
            _logs: Vec<PushPartitionLogItem>,
        ) -> Result<unbak_server::models::RunPartition> {
            Ok(sample_run_partition("fail"))
        }

        async fn push_partition_logs(
            &self,
            _partition_row_id: uuid::Uuid,
            _worker_id: &str,
            entries: Vec<PushPartitionLogItem>,
        ) -> Result<unbak_server::models::PushPartitionLogsResponse> {
            let count = u32::try_from(entries.len()).unwrap_or(u32::MAX);
            let mut guard = self.logs.lock().expect("logs lock");
            guard.extend(entries.into_iter().map(|item| item.message));
            Ok(unbak_server::models::PushPartitionLogsResponse {
                accepted: count,
                truncated: false,
                total_retained: count,
            })
        }
    }

    async fn run_partition_capturing_budget(
        runner: &WorkerRunner,
        worker_budget: &Arc<ByteBudget>,
        part: unbak_server::models::RunPartition,
    ) -> (Arc<ByteBudget>, Vec<String>) {
        let cancel = CancellationToken::new();
        let client = RecordingLogClient {
            logs: Mutex::new(Vec::new()),
        };
        let mut observed = None;
        let ok = runner
            .execute_leased_partition_with_checkpoints(
                &client,
                part,
                worker_budget,
                &cancel,
                &mut |part, _cancel, _tracker, budget| {
                    observed = Some(budget);
                    async move {
                        Ok((
                            PartitionWriteManifest {
                                partition_id: part.partition_id,
                                rows_in: 1,
                                rows_out: 1,
                                bytes_written: 64,
                                artifact_ids: vec!["a".to_owned()],
                                rows_rejected: 0,
                                rejection_reasons: Default::default(),
                                dead_letter_artifacts: Vec::new(),
                            },
                            vec![],
                        ))
                    }
                },
            )
            .await
            .expect("partition completed");
        assert!(ok);
        let logs = client.logs.lock().expect("logs lock").clone();
        (observed.expect("budget observed"), logs)
    }

    #[tokio::test]
    async fn execute_leased_partition_enforces_worker_ceiling_and_reuses_worker_budget() {
        let default_budget = 32 * 1024 * 1024;
        let mut cfg = WorkerConfig::new("w-mem-scope");
        cfg.byte_budget_bytes = default_budget;
        let runner = WorkerRunner::new(cfg).expect("runner");
        let worker_budget = Arc::new(ByteBudget::new(default_budget).expect("worker budget"));

        // 1. Absent override reuses the shared worker ByteBudget (32 MiB).
        let part_default = sample_run_partition("part-default");
        let (budget_default, logs_default) =
            run_partition_capturing_budget(&runner, &worker_budget, part_default).await;
        assert_eq!(budget_default.stats().capacity, default_budget);
        assert!(
            Arc::ptr_eq(&budget_default, &worker_budget),
            "default partition should reuse shared worker ByteBudget"
        );
        assert!(
            logs_default
                .iter()
                .any(|m| m.contains("33554432 bytes, worker default")),
            "expected default budget log, got: {logs_default:?}"
        );

        // 2. Lower pipeline override (16 MiB) tightens the partition budget.
        let mut part_tightened = sample_run_partition("part-tightened");
        part_tightened.memory_limit_bytes = Some(16 * 1024 * 1024);
        let (budget_tightened, logs_tightened) =
            run_partition_capturing_budget(&runner, &worker_budget, part_tightened).await;
        assert_eq!(budget_tightened.stats().capacity, 16 * 1024 * 1024);
        assert!(!Arc::ptr_eq(&budget_tightened, &worker_budget));
        assert!(
            logs_tightened
                .iter()
                .any(|m| m.contains("16777216 bytes, pipeline override")),
            "expected tightened override log, got: {logs_tightened:?}"
        );

        // 3. Higher pipeline override (128 MiB) without opt-in max_byte_budget_bytes clamps to
        // worker default ceiling (32 MiB) and reuses the shared worker ByteBudget.
        let mut part_above_default = sample_run_partition("part-above-default");
        part_above_default.memory_limit_bytes = Some(128 * 1024 * 1024);
        let (budget_clamped, logs_clamped) =
            run_partition_capturing_budget(&runner, &worker_budget, part_above_default).await;
        assert_eq!(budget_clamped.stats().capacity, default_budget);
        assert!(
            Arc::ptr_eq(&budget_clamped, &worker_budget),
            "override clamped to worker default should reuse shared worker ByteBudget"
        );
        assert!(
            logs_clamped.iter().any(
                |m| m.contains("33554432 bytes, pipeline override (clamped to worker ceiling)")
            ),
            "expected clamped ceiling log, got: {logs_clamped:?}"
        );

        // 4. Opt-in max_byte_budget_bytes allows raising up to that cap and clamps oversized wire values.
        let mut opt_in_cfg = WorkerConfig::new("w-mem-opt-in");
        opt_in_cfg.byte_budget_bytes = default_budget;
        opt_in_cfg.max_byte_budget_bytes = Some(256 * 1024 * 1024);
        let opt_in_runner = WorkerRunner::new(opt_in_cfg).expect("opt-in runner");

        let mut part_raised = sample_run_partition("part-raised");
        part_raised.memory_limit_bytes = Some(128 * 1024 * 1024);
        let (budget_raised, logs_raised) =
            run_partition_capturing_budget(&opt_in_runner, &worker_budget, part_raised).await;
        assert_eq!(budget_raised.stats().capacity, 128 * 1024 * 1024);
        assert!(
            logs_raised
                .iter()
                .any(|m| m.contains("134217728 bytes, pipeline override")),
            "expected raised override log, got: {logs_raised:?}"
        );

        let mut part_oversized = sample_run_partition("part-oversized");
        part_oversized.memory_limit_bytes = Some((MAX_BUDGET_CAPACITY as u64) + 4096);
        let (budget_oversized, logs_oversized) =
            run_partition_capturing_budget(&opt_in_runner, &worker_budget, part_oversized).await;
        assert_eq!(budget_oversized.stats().capacity, 256 * 1024 * 1024);
        assert!(
            logs_oversized.iter().any(|m| {
                m.contains("268435456 bytes, pipeline override (clamped to worker ceiling)")
            }),
            "expected opt-in ceiling clamp log, got: {logs_oversized:?}"
        );
    }

    #[test]
    fn worker_runner_rejects_invalid_max_byte_budget_bytes() {
        let mut too_small = WorkerConfig::new("w-bad-cap-small");
        too_small.byte_budget_bytes = 64 * 1024 * 1024;
        too_small.max_byte_budget_bytes = Some(32 * 1024 * 1024);
        assert!(matches!(
            WorkerRunner::new(too_small),
            Err(WorkerError::InvalidConfig(_))
        ));

        let mut too_large = WorkerConfig::new("w-bad-cap-large");
        too_large.byte_budget_bytes = 64 * 1024 * 1024;
        too_large.max_byte_budget_bytes = Some(MAX_BUDGET_CAPACITY.saturating_add(1));
        assert!(matches!(
            WorkerRunner::new(too_large),
            Err(WorkerError::InvalidConfig(_))
        ));
    }

    #[tokio::test]
    async fn execute_partition_reports_renamed_dest_column_lineage_edges() {
        use arrow_array::{Int64Array, RecordBatch, StringArray};
        use arrow_schema::{DataType, Field, Schema};
        use futures::StreamExt as _;
        use source_postgres::{InMemoryPostgresBackend, PostgresConfig, PostgresSource};
        use tokio_util::sync::CancellationToken;
        use unbak_core::{
            ColumnMeta, CommitInfo, Partition, PartitionSpec, PartitionWrite, Projection, RunId,
            Selection, SendableBatchStream, Sink, StageHandle, TableId, TableMeta, TargetSchema,
            Transform, WriteMode,
        };
        use unbak_types::{LogicalType, NativeType, TypeMapper};

        struct DummyTypeMapper;
        impl TypeMapper for DummyTypeMapper {
            fn kind(&self) -> &'static str {
                "dummy"
            }
        }

        struct RenamingTransform;

        impl Transform for RenamingTransform {
            fn name(&self) -> &'static str {
                "deid"
            }

            fn output_schema(
                &self,
                _input: &arrow_schema::SchemaRef,
            ) -> unbak_core::Result<arrow_schema::SchemaRef> {
                use std::collections::HashMap;
                Ok(Arc::new(Schema::new(vec![
                    Field::new("patient_id", DataType::Int64, false).with_metadata(HashMap::from(
                        [(
                            unbak_types::SOURCE_COLUMN_METADATA_KEY.to_owned(),
                            "PatID".to_owned(),
                        )],
                    )),
                    Field::new("patient_mrn", DataType::Utf8, false).with_metadata(HashMap::from(
                        [(
                            unbak_types::SOURCE_COLUMN_METADATA_KEY.to_owned(),
                            "PatMRN".to_owned(),
                        )],
                    )),
                ])))
            }

            fn apply(&self, batch: RecordBatch) -> unbak_core::Result<RecordBatch> {
                let out_schema = self.output_schema(&batch.schema())?;
                RecordBatch::try_new(
                    out_schema,
                    vec![batch.column(0).clone(), batch.column(1).clone()],
                )
                .map_err(|e| unbak_core::Error::data("rename_apply", e.to_string()))
            }
        }

        struct CountingSink {
            mapper: DummyTypeMapper,
        }

        #[async_trait::async_trait]
        impl Sink for CountingSink {
            fn kind(&self) -> &'static str {
                "mem-lineage-sink"
            }

            fn type_mapper(&self) -> &dyn TypeMapper {
                &self.mapper
            }

            async fn prepare(
                &self,
                _ctx: &Ctx,
                target: &TargetSchema,
                mode: WriteMode,
            ) -> unbak_core::Result<StageHandle> {
                Ok(StageHandle {
                    stage_id: "stage-lineage".to_owned(),
                    target_table: target.table.clone(),
                    mode,
                })
            }

            async fn write(
                &self,
                _ctx: &Ctx,
                _stage: &StageHandle,
                part: &Partition,
                mut batches: SendableBatchStream,
            ) -> unbak_core::Result<PartitionWrite> {
                let mut rows = 0_u64;
                while let Some(batch) = batches.next().await {
                    let b = batch?;
                    rows = rows.saturating_add(b.num_rows() as u64);
                }
                Ok(PartitionWrite {
                    partition_id: part.id,
                    rows_written: rows,
                    bytes_written: 64,
                    artifact_ids: vec!["mem://lineage".to_owned()],
                })
            }

            async fn commit(
                &self,
                _ctx: &Ctx,
                _stage: StageHandle,
                writes: Vec<PartitionWrite>,
            ) -> unbak_core::Result<CommitInfo> {
                Ok(CommitInfo {
                    commit_id: "commit-lineage".to_owned(),
                    partitions_committed: writes.len(),
                    total_rows: writes.iter().map(|w| w.rows_written).sum(),
                    total_bytes: writes.iter().map(|w| w.bytes_written).sum(),
                })
            }

            async fn abort(&self, _ctx: &Ctx, _stage: StageHandle) -> unbak_core::Result<()> {
                Ok(())
            }
        }

        let table = TableId::new("dbo", "Patients");
        let meta = TableMeta {
            id: table.clone(),
            columns: vec![
                ColumnMeta {
                    name: "PatID".to_owned(),
                    ordinal: 0,
                    native_type: NativeType::new("bigint"),
                    logical_type: LogicalType::Int64,
                    nullable: false,
                    is_primary_key: true,
                },
                ColumnMeta {
                    name: "PatMRN".to_owned(),
                    ordinal: 1,
                    native_type: NativeType::new("nvarchar(32)"),
                    logical_type: LogicalType::Utf8,
                    nullable: false,
                    is_primary_key: false,
                },
                ColumnMeta {
                    name: "HiddenFilter".to_owned(),
                    ordinal: 2,
                    native_type: NativeType::new("nvarchar(16)"),
                    logical_type: LogicalType::Utf8,
                    nullable: false,
                    is_primary_key: false,
                },
            ],
            primary_key: vec!["PatID".to_owned()],
            foreign_keys: Vec::new(),
            estimated_rows: Some(1),
            estimated_bytes: Some(32),
        };
        let input_schema = Arc::new(Schema::new(vec![
            Field::new("PatID", DataType::Int64, false),
            Field::new("PatMRN", DataType::Utf8, false),
            Field::new("HiddenFilter", DataType::Utf8, false),
        ]));
        let batch = RecordBatch::try_new(
            Arc::clone(&input_schema),
            vec![
                Arc::new(Int64Array::from(vec![1])),
                Arc::new(StringArray::from(vec!["MRN-1"])),
                Arc::new(StringArray::from(vec!["active"])),
            ],
        )
        .expect("batch");

        let mut backend_inner = InMemoryPostgresBackend::new();
        backend_inner
            .add_table_batches(meta, &[batch])
            .expect("add table");
        let source = PostgresSource::new(Arc::new(backend_inner) as _)
            .with_config(PostgresConfig::default());
        let sink = CountingSink {
            mapper: DummyTypeMapper,
        };
        let transforms: Vec<Arc<dyn Transform>> = vec![Arc::new(RenamingTransform)];
        let selection = Selection::new(
            table.clone(),
            Projection::new(vec![
                "PatID".to_owned(),
                "PatMRN".to_owned(),
                "HiddenFilter".to_owned(),
            ])
            .expect("projection"),
        );
        let partition = Partition::new(
            "run-lineage",
            selection,
            PartitionSpec::Range {
                ordinal: 0,
                start_offset: 0,
                end_offset: 2,
            },
            Some(1),
        );
        let stage = StageHandle {
            stage_id: "stage-lineage".to_owned(),
            target_table: table,
            mode: WriteMode::Raw,
        };
        let budget = Arc::new(ByteBudget::new(8 * 1024 * 1024).expect("budget"));
        let ctx = Ctx::new(RunId::new("run-lineage"), budget, CancellationToken::new());

        let runner = WorkerRunner::new(WorkerConfig::new("w-lineage")).expect("runner");
        let report = runner
            .execute_partition(&ctx, &source, &transforms, &sink, &stage, &partition)
            .await
            .expect("execute_partition");

        assert_eq!(report.stats.rows_out, 1);
        assert_eq!(report.lineage.len(), 2);
        assert_eq!(report.lineage[0].source_column, "PatID");
        assert_eq!(report.lineage[0].dest_column, "patient_id");
        assert_eq!(report.lineage[1].source_column, "PatMRN");
        assert_eq!(report.lineage[1].dest_column, "patient_mrn");
    }
}
