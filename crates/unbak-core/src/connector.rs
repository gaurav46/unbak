//! The `Source`, `Sink` and `Transform` contracts (v0, ADR 0011).

use std::pin::Pin;

use arrow::datatypes::SchemaRef;
use arrow::record_batch::RecordBatch;
use async_trait::async_trait;
use futures::Stream;
use unbak_types::TypeMapper;

use crate::catalog::Catalog;
use crate::ctx::Ctx;
use crate::error::{Error, Result};
use crate::ids::{PartitionId, RunId, TableRef};
use crate::plan::{Partition, ReadPlan, SampleRequest, Selection, SourceCaps};

/// A stream of Arrow record batches that can move between tasks.
///
/// Batches are sized by bytes (configuration), and their buffers are accounted in the worker's
/// [`crate::ByteBudget`].
pub type SendableBatchStream = Pin<Box<dyn Stream<Item = Result<RecordBatch>> + Send>>;

/// Wraps an iterator of batches as a [`SendableBatchStream`] (tests and small sources).
///
/// ```
/// use futures::StreamExt;
/// use unbak_core::batch_stream;
///
/// # tokio::runtime::Builder::new_current_thread().build().unwrap().block_on(async {
/// let mut stream = batch_stream(Vec::new());
/// assert!(stream.next().await.is_none());
/// # });
/// ```
pub fn batch_stream<I>(batches: I) -> SendableBatchStream
where
    I: IntoIterator<Item = Result<RecordBatch>>,
    I::IntoIter: Send + 'static,
{
    Box::pin(futures::stream::iter(batches))
}

/// Reads data: discovers a catalog, plans partitions, and reads one leased partition at a time.
///
/// Contract:
///
/// - **Projection is mandatory** (ADR 0006): [`Source::read`] and [`Source::sample`] emit, and
///   decode, only the projected columns, in projection order, with the schema from
///   [`ReadPlan::tables`].
/// - **Partitions are data-only** (ADR 0010): [`Source::plan`] on the same input and selection
///   returns the same partitions with the same ids, and [`Source::read`] of a partition returns
///   byte-identical batches every time.
/// - Data-sized memory comes from [`Ctx::budget`]; reads stop when [`Ctx::cancellation`] fires.
/// - Errors never contain row values.
#[async_trait]
pub trait Source: Send + Sync {
    /// Connector kind, for example `mssql-bak`. Registry key.
    fn kind(&self) -> &'static str;

    /// What the source supports beyond the mandatory contract.
    fn capabilities(&self) -> SourceCaps;

    /// The type mapper for this source's native types.
    fn type_mapper(&self) -> &dyn TypeMapper;

    /// Discovers schemas, tables, columns, keys and stats.
    async fn discover(&self, ctx: &Ctx) -> Result<Catalog>;

    /// Sample rows for classification. Only the projected columns.
    async fn sample(&self, ctx: &Ctx, request: &SampleRequest) -> Result<SendableBatchStream> {
        let _ = (ctx, request);
        Err(Error::unsupported(format!(
            "sampling by source {}",
            self.kind()
        )))
    }

    /// Plans the run: read mode, partitions and output schemas.
    async fn plan(&self, ctx: &Ctx, selection: &Selection) -> Result<ReadPlan>;

    /// Reads one leased partition.
    async fn read(&self, ctx: &Ctx, partition: &Partition) -> Result<SendableBatchStream>;
}

/// How a sink applies a run to its target tables.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[non_exhaustive]
pub enum WriteMode {
    /// Add the run's rows to the existing data.
    Append,
    /// Replace the target's data with the run's rows atomically at commit (stage and swap).
    Replace,
}

/// One target table and the Arrow schema it receives.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TargetTable {
    /// Target table name.
    pub table: TableRef,
    /// Schema of the batches written to it (logical types in field metadata).
    pub schema: SchemaRef,
}

/// Everything a run writes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TargetSchema {
    /// Target tables.
    pub tables: Vec<TargetTable>,
}

/// The state of a prepared run in a sink, produced once by [`Sink::prepare`] and passed to every
/// worker's [`Sink::write`] and to the coordinator's [`Sink::commit`] or [`Sink::abort`].
///
/// `state` is sink-defined and must be serializable by the control plane as plain bytes (stage
/// table names, Iceberg table location). It must not contain secrets.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StageHandle {
    /// The run.
    pub run_id: RunId,
    /// The sink kind that created it.
    pub sink_kind: String,
    /// Sink-defined state.
    pub state: Vec<u8>,
}

/// What one partition wrote, recorded before its lease completes (ADR 0010).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PartitionWrite {
    /// The partition.
    pub partition: PartitionId,
    /// Rows written.
    pub rows: u64,
    /// Bytes written (encoded).
    pub bytes: u64,
    /// Sink-defined manifest: ClickHouse block ids, Iceberg data-file entries.
    pub manifest: Vec<u8>,
}

impl PartitionWrite {
    /// Checks that `writes` holds each partition at most once; sinks call this in
    /// [`Sink::commit`].
    ///
    /// # Errors
    /// [`Error::InvalidInput`] naming the duplicated partition.
    pub fn check_unique(writes: &[Self]) -> Result<()> {
        let mut seen = std::collections::BTreeSet::new();
        match writes.iter().find(|w| !seen.insert(w.partition)) {
            Some(dup) => Err(Error::invalid_input(
                "commit",
                format!("partition {} written twice", dup.partition),
            )),
            None => Ok(()),
        }
    }
}

/// The result of a commit.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommitInfo {
    /// Rows committed.
    pub rows: u64,
    /// Partitions committed.
    pub partitions: u64,
    /// Sink-defined snapshot or swap identifier, if any.
    pub snapshot: Option<String>,
}

/// Writes data: prepares once, writes partitions in parallel, commits once.
///
/// Contract:
///
/// - [`Sink::prepare`] runs once per run; [`Sink::write`] runs on many workers concurrently, one
///   call per leased partition; [`Sink::commit`] or [`Sink::abort`] runs once, on the coordinator.
/// - **Idempotent writes**: writing the same partition again (a re-lease) must not duplicate
///   data. Use the [`PartitionId`] in file names and dedup tokens.
/// - Nothing is visible to readers before [`Sink::commit`].
#[async_trait]
pub trait Sink: Send + Sync {
    /// Connector kind, for example `clickhouse`. Registry key.
    fn kind(&self) -> &'static str;

    /// Maps logical types to this sink's DDL.
    fn type_mapper(&self) -> &dyn TypeMapper;

    /// Creates stage tables or the pending table state for a run.
    async fn prepare(
        &self,
        ctx: &Ctx,
        schema: &TargetSchema,
        mode: WriteMode,
    ) -> Result<StageHandle>;

    /// Writes one partition's batches into the stage.
    async fn write(
        &self,
        ctx: &Ctx,
        handle: &StageHandle,
        partition: &Partition,
        batches: SendableBatchStream,
    ) -> Result<PartitionWrite>;

    /// Makes all partition writes visible at once.
    async fn commit(
        &self,
        ctx: &Ctx,
        handle: StageHandle,
        writes: Vec<PartitionWrite>,
    ) -> Result<CommitInfo>;

    /// Discards the stage.
    async fn abort(&self, ctx: &Ctx, handle: StageHandle) -> Result<()>;
}

/// A batch-to-batch operation: de-identification, row filters, casts.
///
/// Synchronous and CPU-bound; the runtime calls it from a blocking pool. It must be
/// deterministic for a given input and key set (ADR 0010).
pub trait Transform: Send + Sync {
    /// Name for logs and lineage, for example `tokenize`.
    fn name(&self) -> &str;

    /// The schema [`Transform::apply`] produces for `input`.
    ///
    /// # Errors
    /// [`Error::InvalidInput`] if `input` lacks a column the transform needs.
    fn output_schema(&self, input: &SchemaRef) -> Result<SchemaRef>;

    /// Transforms one batch.
    ///
    /// # Errors
    /// Any [`Error`]; it must not quote cell values.
    fn apply(&self, batch: RecordBatch) -> Result<RecordBatch>;
}
