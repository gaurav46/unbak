//! Per-partition execution statistics, column lineage edges, and completion reports.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use unbak_core::PartitionWrite;
use unbak_server::models::{DeadLetterArtifact, ReportedLineageEdge};

/// Value-free row and byte statistics collected while executing one partition.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct PartitionStats {
    /// Total Arrow batches read from the source.
    pub batches_processed: u64,
    /// Total rows read from the source before row filtering.
    pub rows_in: u64,
    /// Total rows written to the sink after transforms.
    pub rows_out: u64,
    /// Total malformed rows quarantined to dead-letter storage.
    #[serde(default)]
    pub rows_rejected: u64,
    /// Value-free rejection reason counts (`reason_category -> rejected_row_count`).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub rejection_reasons: BTreeMap<String, u64>,
    /// Value-free dead-letter artifact references written for this partition.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub dead_letter_artifacts: Vec<DeadLetterArtifact>,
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
