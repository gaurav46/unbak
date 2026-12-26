//! Version 0 plugin trait contracts: [`Source`], [`Sink`], and [`Transform`].
//!
//! Changes to any trait in this module require a new ADR and architect review (see ADR 0011).

use std::pin::Pin;

use arrow_array::RecordBatch;
use arrow_schema::SchemaRef;
use async_trait::async_trait;
use futures::Stream;
use unbak_types::TypeMapper;

use crate::catalog::{Catalog, SourceCaps};
use crate::checkpoint::PartitionCheckpoint;
use crate::ctx::Ctx;
use crate::error::Result;
use crate::plan::{Partition, ReadPlan, SampleRequest, Selection};
use crate::sink::{
    CommitInfo, PartitionWrite, PostCommitSqlOutcome, PostCommitSqlRequest, StageHandle,
    TargetSchema, WriteMode,
};

/// Asynchronous stream of Arrow [`RecordBatch`] values exchanged between pipeline stages.
pub type SendableBatchStream = Pin<Box<dyn Stream<Item = Result<RecordBatch>> + Send>>;

/// Partition-aware data source contract (v0).
///
/// Sources discover schemas, emit bounded samples for classification, plan deterministic
/// data-only partitions, and stream projected Arrow [`RecordBatch`]es for individual leased
/// partitions.
///
/// Implementations must honor `Selection::projection` at the I/O and decode layer (ADR 0006),
/// reserve data-scaled memory through `ctx.budget()`, and observe `ctx.cancel()`.
#[async_trait]
pub trait Source: Send + Sync {
    /// Connector identifier (for example `"mssql-bak"`, `"postgres"`, `"mysql"`).
    fn kind(&self) -> &'static str;

    /// Discover schemas, tables, columns, keys, and optional size estimates.
    async fn discover(&self, ctx: &Ctx) -> Result<Catalog>;

    /// Stream up to `req.max_rows` rows of the projected columns for classification sampling.
    async fn sample(&self, ctx: &Ctx, req: SampleRequest) -> Result<SendableBatchStream>;

    /// Plan the read strategy and deterministic partition list for `sel`.
    ///
    /// Repeated calls over identical input data and `sel` must produce identical partition IDs
    /// and boundaries (ADR 0010).
    async fn plan(&self, ctx: &Ctx, sel: &Selection) -> Result<ReadPlan>;

    /// Stream Arrow [`RecordBatch`]es for one leased [`Partition`].
    ///
    /// Re-reading the same partition over identical input data must produce byte-identical output
    /// in the exact column order specified by `part.selection.projection`.
    async fn read(&self, ctx: &Ctx, part: &Partition) -> Result<SendableBatchStream>;

    /// Stream Arrow [`RecordBatch`]es for one leased [`Partition`], optionally resuming from a
    /// prior value-free [`PartitionCheckpoint`].
    ///
    /// Sources that do not support mid-partition resumption inherit the default implementation
    /// which delegates directly to [`Self::read`].
    async fn read_from_checkpoint(
        &self,
        ctx: &Ctx,
        part: &Partition,
        _checkpoint: Option<&PartitionCheckpoint>,
    ) -> Result<SendableBatchStream> {
        self.read(ctx, part).await
    }

    /// Declare optional capabilities supported by this source.
    fn capabilities(&self) -> SourceCaps;
}

/// Partition-aware, stage-and-commit sink contract (v0).
///
/// A coordinator invokes [`Self::prepare`] once per run to obtain a [`StageHandle`], N workers
/// invoke [`Self::write`] in parallel for distinct partitions, and the coordinator atomically
/// publishes all partitions with [`Self::commit`] (or cleans up with [`Self::abort`]).
#[async_trait]
pub trait Sink: Send + Sync {
    /// Connector identifier (for example `"clickhouse"`, `"iceberg"`).
    fn kind(&self) -> &'static str;

    /// Prepare staging structures once per run and return a [`StageHandle`].
    async fn prepare(
        &self,
        ctx: &Ctx,
        schema: &TargetSchema,
        mode: WriteMode,
    ) -> Result<StageHandle>;

    /// Write all batches for one leased [`Partition`] into the staged target.
    ///
    /// Implementations must reject or deduplicate conflicting writes for the same
    /// [`crate::PartitionId`] according to their idempotency guarantees.
    async fn write(
        &self,
        ctx: &Ctx,
        handle: &StageHandle,
        part: &Partition,
        batches: SendableBatchStream,
    ) -> Result<PartitionWrite>;

    /// Write un-flushed batches for one leased [`Partition`] when resuming from an optional
    /// prior [`PartitionCheckpoint`], combining prior staged artifacts into the returned
    /// [`PartitionWrite`] and advancing `ctx.checkpoint_tracker()` at durable flush boundaries.
    ///
    /// Sinks that do not coordinate with checkpoints inherit the default implementation which
    /// delegates directly to [`Self::write`].
    async fn write_from_checkpoint(
        &self,
        ctx: &Ctx,
        handle: &StageHandle,
        part: &Partition,
        batches: SendableBatchStream,
        _checkpoint: Option<&PartitionCheckpoint>,
    ) -> Result<PartitionWrite> {
        self.write(ctx, handle, part, batches).await
    }

    /// Atomically publish all staged partition writes once per run.
    ///
    /// Implementations must reject duplicate [`crate::PartitionId`] entries in `writes` with
    /// [`crate::Error::DuplicatePartition`].
    async fn commit(
        &self,
        ctx: &Ctx,
        handle: StageHandle,
        writes: Vec<PartitionWrite>,
    ) -> Result<CommitInfo>;

    /// Clean up staging artifacts when a run is cancelled or fails before commit.
    async fn abort(&self, ctx: &Ctx, handle: StageHandle) -> Result<()>;

    /// Return the sink's [`TypeMapper`] for translating [`unbak_types::LogicalType`] into DDL.
    fn type_mapper(&self) -> &dyn TypeMapper;

    /// Optionally execute a governed post-commit SQL script after [`Self::commit`] succeeds.
    ///
    /// Implementations must observe `ctx.cancel()` and `request.timeout`, and must sanitize SQL
    /// error diagnostics so raw destination row values and sink credentials are never exposed.
    /// Sinks that do not support post-commit SQL inherit this default error.
    async fn execute_post_commit_sql(
        &self,
        _ctx: &Ctx,
        _request: &PostCommitSqlRequest,
    ) -> Result<PostCommitSqlOutcome> {
        Err(crate::Error::data(
            "Sink::execute_post_commit_sql",
            format!(
                "sink `{}` does not support post-commit SQL execution",
                self.kind()
            ),
        ))
    }
}

/// Synchronous Arrow-to-Arrow batch transformation contract (v0).
///
/// Used for de-identification operators, row filters, and type casts inside the worker pipeline.
pub trait Transform: Send + Sync {
    /// Static operator name for lineage and diagnostics (must never include data values).
    fn name(&self) -> &'static str;

    /// Compute the output Arrow [`SchemaRef`] produced when given `input`.
    fn output_schema(&self, input: &SchemaRef) -> Result<SchemaRef>;

    /// Transform a single Arrow [`RecordBatch`].
    fn apply(&self, batch: RecordBatch) -> Result<RecordBatch>;
}
