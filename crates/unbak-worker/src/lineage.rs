//! Per-partition execution statistics, column lineage edges, and completion reports.

use serde::{Deserialize, Serialize};
use unbak_core::PartitionWrite;
use unbak_server::models::ReportedLineageEdge;

/// Value-free row and byte statistics collected while executing one partition.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct PartitionStats {
    /// Total Arrow batches read from the source.
    pub batches_processed: u64,
    /// Total rows read from the source before row filtering.
    pub rows_in: u64,
    /// Total rows written to the sink after transforms.
    pub rows_out: u64,
    /// Total encoded bytes reported by the sink.
    pub bytes_written: u64,
    /// Peak Arrow batch memory reserved from the worker [`unbak_core::ByteBudget`].
    pub peak_batch_bytes: usize,
}

/// Complete report emitted by [`crate::WorkerRunner::execute_partition`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PartitionExecutionReport {
    /// Sink-produced write manifest for this partition.
    pub write: PartitionWrite,
    /// Execution counters for telemetry and compliance reporting.
    pub stats: PartitionStats,
    /// Column lineage edges recorded across the applied transform chain.
    pub lineage: Vec<ReportedLineageEdge>,
}
