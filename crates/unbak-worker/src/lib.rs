//! Partition-aware worker execution engine and control-plane lease loop for unbak (ADR 0010).
//!
//! Provides:
//! - [`WorkerRunner`] and [`WorkerConfig`] executing `Source -> Transform* -> Sink` under a
//!   bounded [`unbak_core::ByteBudget`] and [`tokio_util::sync::CancellationToken`].
//! - [`PartitionLeaseClient`] and [`HttpLeaseClient`] for leasing partitions, sending heartbeats,
//!   and reporting idempotent completion or failure to `unbak-server`.
//! - [`PartitionExecutionReport`] and [`PartitionStats`] for value-free stats and lineage reporting.

#![forbid(unsafe_code)]

pub mod client;
pub mod discovery;
pub mod error;
pub mod lineage;
pub mod runner;

pub use client::{HttpLeaseClient, PartitionLeaseClient};
pub use discovery::{
    DEFAULT_DISCOVERY_LEASE_TTL_SECS, DefaultSnapshotDiscoverer, DiscoveryLeaseClient,
    SnapshotDiscoverer, catalog_to_dtos, poll_discovery_once,
};
pub use error::{Result, WorkerError};
pub use lineage::{PartitionExecutionReport, PartitionStats};
pub use runner::{DEFAULT_BYTE_BUDGET, DEFAULT_CHANNEL_CAPACITY, WorkerConfig, WorkerRunner};
