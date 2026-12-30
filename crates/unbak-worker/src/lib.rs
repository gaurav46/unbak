//! Partition-aware worker execution engine and control-plane lease loop for unbak (ADR 0010).
//!
//! Provides:
//! - [`WorkerRunner`] and [`WorkerConfig`] executing `Source -> Transform* -> Sink` under a
//!   bounded [`unbak_core::ByteBudget`] and [`tokio_util::sync::CancellationToken`].
//! - [`PartitionLeaseClient`] and [`HttpLeaseClient`] for leasing partitions, sending heartbeats,
//!   and reporting idempotent completion or failure to `unbak-server`.
//! - [`PartitionExecutionReport`] and [`PartitionStats`] for value-free stats and lineage reporting.

#![forbid(unsafe_code)]

pub mod aggregate;
pub mod client;
pub mod dead_letter;
pub mod discovery;
pub mod error;
pub mod json_schema;
pub mod lineage;
pub(crate) mod local_path;
pub mod metrics;
pub mod post_job;
pub mod probes;
pub mod runner;
pub mod ssh;
pub mod subset;
pub mod watermark;

pub use aggregate::{
    AGGREGATE_ENTRY_BYTES, AggregateAccum, AggregateAccumulatingTransform,
    AggregateInjectTransform, AggregateStore, DEFAULT_AGGREGATE_MEMORY_BUDGET,
};
pub use client::{
    DiscoveryLeaseClient, HttpLeaseClient, LoginRetryPolicy, PartitionLeaseClient, ProbeLeaseClient,
};
pub use dead_letter::{
    DEAD_LETTER_ENVELOPE_PURPOSE, DeadLetterAccumulator, DeadLetterContext, DeadLetterStore,
    DeadLetterSummary, InMemoryDeadLetterStore, LocalFileDeadLetterStore,
    build_dead_letter_context_for_partition, classify_rejection_reason,
    decrypt_dead_letter_artifact, excluded_columns_from_compiled_policy,
};
pub use discovery::{
    DEFAULT_DISCOVERY_SAMPLE_ROWS, DEFAULT_DISCOVERY_TABLE_CONCURRENCY, DiscoveryOptions,
    MAX_DISCOVERY_TABLE_CONCURRENCY, UNIFORM_LOCAL_SOURCE_ERROR,
    discover_and_classify_source_with_concurrency, poll_discovery_once_with,
    poll_discovery_once_with_options, sanitize_discovery_error,
};
pub use error::{DeadLetterThresholdExceeded, FailureOrigin, Result, WorkerError};
pub use lineage::{PartitionExecutionReport, PartitionStats};
pub use metrics::{PROMETHEUS_CONTENT_TYPE, WorkerMetrics, build_metrics_router};
pub use post_job::{
    PostJobExecutionSummary, PostJobFailurePolicy, PostJobScriptOutcome, PostJobScriptSpec,
    PostJobScriptStatus, execute_post_job_scripts,
};
#[cfg(feature = "test-support")]
pub use probes::execute_probe_job;
pub use probes::{
    DEFAULT_MAX_CONCURRENT_PROBES, WORKER_PROBE_TIMEOUT, WorkerProbeRuntime, poll_probe_once,
};
pub use runner::{
    DEFAULT_BYTE_BUDGET, DEFAULT_CANCEL_GRACE_PERIOD, DEFAULT_CHANNEL_CAPACITY, WorkerConfig,
    WorkerRunner, parse_partition_checkpoint,
};
pub use ssh::{SshLoopbackForwarder, SshTunnelCredentials, SshTunnelError, SshTunnelSession};
pub use subset::{
    DEFAULT_KEPT_KEY_MEMORY_BUDGET, DestinationMetadataTransform, FilterCombineMode,
    ForeignKeyFilterTransform, KeptKeyStore, KeyDigest, MultiTableExecutionReport,
    RootSampleTransform, TableExecutionReport,
};
pub use watermark::{
    InMemoryWatermarkStore, TableWatermarkState, WatermarkFilterAndTrackTransform, WatermarkStore,
    WatermarkTracker, WatermarkValue, compose_watermark_predicate,
};
