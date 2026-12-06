//! Sink schema, staging, per-partition write manifest, and commit metadata types.

use arrow_schema::SchemaRef;

use crate::catalog::TableId;
use crate::plan::PartitionId;

/// Target table shape mode requested from a [`crate::Sink`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum WriteMode {
    /// Raw mode: mirrors source nullability and writes directly to stage tables before swap.
    Raw,
    /// Lake mode: analytics/lake-friendly schema (for example Iceberg Parquet or ClickHouse
    /// Nullable non-PK columns with `_version`).
    Lake,
}

/// Target table definition passed to [`crate::Sink::prepare`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TargetSchema {
    /// Destination table identifier.
    pub table: TableId,
    /// Canonical Arrow schema (carrying `unbak.logical_type` field metadata where needed).
    pub arrow_schema: SchemaRef,
    /// Primary key or ordering key column names in order.
    pub primary_key: Vec<String>,
}

/// Opaque staging handle created once per run by [`crate::Sink::prepare`] and passed to all
/// worker [`crate::Sink::write`] calls and the coordinator's [`crate::Sink::commit`] /
/// [`crate::Sink::abort`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StageHandle {
    /// Sink-assigned staging table, prefix, or transaction identifier.
    pub stage_id: String,
    /// Destination table being staged.
    pub target_table: TableId,
    /// Target write mode selected during [`crate::Sink::prepare`].
    pub mode: WriteMode,
}

/// Manifest returned by [`crate::Sink::write`] for a single completed partition.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PartitionWrite {
    /// Deterministic identifier of the partition that was written.
    pub partition_id: PartitionId,
    /// Total rows written for this partition.
    pub rows_written: u64,
    /// Total encoded payload bytes written for this partition.
    pub bytes_written: u64,
    /// Sink-specific artifact identifiers (for example ClickHouse block dedup tokens or
    /// Iceberg data-file paths).
    pub artifact_ids: Vec<String>,
}

/// Summary returned by [`crate::Sink::commit`] after atomically publishing all partitions of a run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommitInfo {
    /// Sink-assigned commit, snapshot, or swap identifier.
    pub commit_id: String,
    /// Number of distinct partitions committed.
    pub partitions_committed: usize,
    /// Total rows published across all committed partitions.
    pub total_rows: u64,
    /// Total bytes published across all committed partitions.
    pub total_bytes: u64,
}
