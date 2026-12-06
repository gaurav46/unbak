//! [`unbak_core::Source`] implementation for SQL Server `.bak` files (`MssqlBakSource`).
//!
//! Supports both uncompressed MTF (`TAPE`) backups and compressed `MSSQLBAK` v2 (MS-XCA XPRESS)
//! backups. Enforces:
//! - Mandatory projection pushdown (ADR 0006): unselected columns are never sliced or decoded.
//! - Deterministic data-only [`unbak_core::PartitionId`] planning (ADR 0010).
//! - Bounded memory accounting via [`unbak_core::ByteBudget`].
//! - Cooperative cancellation via [`tokio_util::sync::CancellationToken`].

use std::collections::HashSet;
use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use arrow_array::RecordBatch;
use async_trait::async_trait;
use futures::stream;
use unbak_core::{
    BudgetPermit, Catalog, Ctx, Error as CoreError, Partition, PartitionSpec, Projection, ReadMode,
    ReadPlan, Result as CoreResult, SampleRequest, Selection, SendableBatchStream, Source,
    SourceCaps,
};

use crate::arrow_builder::ProjectedBatchBuilder;
use crate::catalog::{DiscoveredBackup, PhysicalColumn, TablePhysicalLayout, discover_catalog};
use crate::container::{
    BakContainer, ContainerFormat, MAX_TOTAL_UNCOMPRESSED_BYTES, decompress_mssqlbak_v2_budgeted,
};
use crate::error::{BakError, BakResult};
use crate::mtf::{extract_mqda_pages, iter_mqda_pages_with_offsets};
use crate::page::{PAGE_SIZE, Page, PageType, is_zeroed_page};
use crate::record::parse_record;

/// Default target Arrow `RecordBatch` payload size in bytes (4 MiB).
const DEFAULT_TARGET_BATCH_BYTES: usize = 4 * 1024 * 1024;

/// Default maximum compressed chunks grouped into a single streaming partition
/// (`1024 * 64 KiB = 64 MiB` uncompressed per partition in P0).
const DEFAULT_CHUNKS_PER_PARTITION: usize = 1024;

/// Configuration parameters for [`MssqlBakSource`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MssqlBakConfig {
    /// Target Arrow batch size in accumulated payload bytes before flushing a `RecordBatch`.
    pub target_batch_bytes: usize,
    /// Decompression-bomb cap for total uncompressed MTF bytes materialized in memory.
    pub max_uncompressed_bytes: usize,
    /// Number of compressed container chunks grouped into one streaming partition.
    pub chunks_per_partition: usize,
}

impl Default for MssqlBakConfig {
    fn default() -> Self {
        Self {
            target_batch_bytes: DEFAULT_TARGET_BATCH_BYTES,
            max_uncompressed_bytes: MAX_TOTAL_UNCOMPRESSED_BYTES,
            chunks_per_partition: DEFAULT_CHUNKS_PER_PARTITION,
        }
    }
}

#[derive(Debug, Clone)]
enum BakInput {
    Path(PathBuf),
    Bytes(Arc<[u8]>),
}

/// Clean-room SQL Server `.bak` connector implementing [`unbak_core::Source`].
#[derive(Debug, Clone)]
pub struct MssqlBakSource {
    input: BakInput,
    config: MssqlBakConfig,
}

impl MssqlBakSource {
    /// Construct a source backed by a local `.bak` file path with default configuration.
    #[must_use]
    pub fn from_path(path: impl AsRef<Path>) -> Self {
        Self {
            input: BakInput::Path(path.as_ref().to_path_buf()),
            config: MssqlBakConfig::default(),
        }
    }

    /// Construct a source backed by an in-memory byte buffer (useful for unit tests and fuzzing).
    #[must_use]
    pub fn from_bytes(bytes: impl Into<Arc<[u8]>>) -> Self {
        Self {
            input: BakInput::Bytes(bytes.into()),
            config: MssqlBakConfig::default(),
        }
    }

    /// Override configuration parameters on this source.
    #[must_use]
    pub fn with_config(mut self, config: MssqlBakConfig) -> Self {
        self.config = config;
        self
    }

    /// Load the raw `.bak` bytes under `ctx.budget()` and `ctx.cancel()`.
    async fn load_raw_input(&self, ctx: &Ctx) -> CoreResult<(Arc<[u8]>, BudgetPermit)> {
        if ctx.is_cancelled() {
            return Err(CoreError::Cancelled);
        }

        match &self.input {
            BakInput::Bytes(bytes) => {
                let permit = ctx
                    .budget()
                    .acquire_cancellable(bytes.len(), ctx.cancel())
                    .await?;
                Ok((Arc::clone(bytes), permit))
            }
            BakInput::Path(path) => {
                let open_path = path.clone();
                let (file, file_len) = tokio::task::spawn_blocking(
                    move || -> std::io::Result<(std::fs::File, u64)> {
                        let file = std::fs::File::open(&open_path)?;
                        let len = file.metadata()?.len();
                        Ok((file, len))
                    },
                )
                .await
                .map_err(|_| CoreError::transient("source_mssql_bak", "file open task aborted"))?
                .map_err(CoreError::Io)?;

                let len_usize = usize::try_from(file_len).map_err(|_| {
                    CoreError::data("source_mssql_bak", "backup file length exceeds usize")
                })?;

                let permit = ctx
                    .budget()
                    .acquire_cancellable(len_usize, ctx.cancel())
                    .await?;

                let raw = tokio::task::spawn_blocking(move || -> std::io::Result<Vec<u8>> {
                    let mut buf = Vec::with_capacity(len_usize);
                    // Read at most `file_len + 1` bytes from the already-open file descriptor so
                    // concurrent file growth cannot exceed the ByteBudget reservation.
                    file.take(file_len.saturating_add(1))
                        .read_to_end(&mut buf)?;
                    Ok(buf)
                })
                .await
                .map_err(|_| CoreError::transient("source_mssql_bak", "file read task aborted"))?
                .map_err(CoreError::Io)?;

                if raw.len() != len_usize {
                    return Err(CoreError::data(
                        "source_mssql_bak",
                        "backup file size changed while reading",
                    ));
                }

                Ok((Arc::from(raw), permit))
            }
        }
    }

    /// Materialize the uncompressed MTF byte buffer (either zero-copy view for `TAPE` or
    /// budgeted decompression for `MSSQLBAK` v2), plus the parsed [`BakContainer`].
    async fn load_mtf_stream(
        &self,
        ctx: &Ctx,
    ) -> CoreResult<(BakContainer, MtfBuffer, BudgetPermit)> {
        let (raw, raw_permit) = self.load_raw_input(ctx).await?;
        let container = BakContainer::parse(&raw).map_err(CoreError::from)?;

        match container.format {
            ContainerFormat::MtfUncompressed => Ok((container, MtfBuffer::Shared(raw), raw_permit)),
            ContainerFormat::MssqlBakV2 { .. } => {
                let max_bytes = self.config.max_uncompressed_bytes;
                let (mtf_vec, mtf_permit) =
                    decompress_mssqlbak_v2_budgeted(&raw, max_bytes, ctx.budget(), ctx.cancel())
                        .await
                        .map_err(CoreError::from)?;
                // Release the compressed input buffer and its permit immediately once decompressed.
                drop(raw);
                drop(raw_permit);
                Ok((container, MtfBuffer::Owned(mtf_vec), mtf_permit))
            }
        }
    }

    /// Decode projected batches for `selection`, optionally scoped to a partition `spec` and/or
    /// capped at `max_rows`, returning the batches paired with a [`BudgetPermit`] covering their
    /// Arrow buffer memory.
    async fn decode_table_batches(
        &self,
        ctx: &Ctx,
        selection: &Selection,
        spec: Option<&PartitionSpec>,
        max_rows: Option<usize>,
    ) -> CoreResult<(Vec<RecordBatch>, BudgetPermit)> {
        if ctx.is_cancelled() {
            return Err(CoreError::Cancelled);
        }

        let (container, mtf_buf, mtf_permit) = self.load_mtf_stream(ctx).await?;
        let byte_range = resolve_partition_byte_range(&container, spec)?;
        // Clamp effective batch bytes to the configured ByteBudget capacity so the builder
        // working set never exceeds the acquired permit.
        let effective_batch_bytes = self
            .config
            .target_batch_bytes
            .min(ctx.budget().capacity())
            .max(1);
        let cancel = ctx.cancel().clone();
        let table_id = selection.table.clone();
        let projection = selection.projection.clone();

        // Reserve budget for the active Arrow batch builder working set.
        let batch_permit = ctx
            .budget()
            .acquire_cancellable(effective_batch_bytes, ctx.cancel())
            .await?;

        let result = tokio::task::spawn_blocking(move || -> BakResult<Vec<RecordBatch>> {
            let pages = extract_mqda_pages(mtf_buf.as_slice())?;
            let discovered = discover_catalog(&pages)?;
            decode_projected_from_mtf_range(
                mtf_buf.as_slice(),
                &discovered,
                &table_id,
                &projection,
                byte_range,
                effective_batch_bytes,
                max_rows,
                &cancel,
            )
        })
        .await
        .map_err(|_| CoreError::transient("source_mssql_bak", "decode worker task aborted"))?;

        drop(batch_permit);
        drop(mtf_permit);

        let batches = result.map_err(CoreError::from)?;
        let batches_bytes = batches
            .iter()
            .try_fold(0usize, |acc, b| acc.checked_add(b.get_array_memory_size()))
            .ok_or_else(|| {
                CoreError::data("source_mssql_bak", "output batch memory size overflow")
            })?;
        let output_permit = ctx
            .budget()
            .acquire_cancellable(batches_bytes, ctx.cancel())
            .await?;

        Ok((batches, output_permit))
    }
}

fn resolve_partition_byte_range(
    container: &BakContainer,
    spec: Option<&PartitionSpec>,
) -> CoreResult<Option<(u64, u64)>> {
    let Some(spec) = spec else {
        return Ok(None);
    };
    match *spec {
        PartitionSpec::Streaming {
            stripe,
            start_block,
            end_block,
        } => {
            if stripe != 0 {
                return Err(CoreError::data(
                    "source_mssql_bak",
                    "multi-stripe backups (stripe > 0) are not supported in P0",
                ));
            }
            if end_block <= start_block {
                return Err(CoreError::data(
                    "source_mssql_bak",
                    "empty or inverted streaming partition block range",
                ));
            }
            match container.format {
                ContainerFormat::MtfUncompressed => {
                    if start_block == 0 && end_block == 1 {
                        Ok(Some((0, container.total_uncompressed_bytes)))
                    } else {
                        Err(CoreError::data(
                            "source_mssql_bak",
                            "streaming block range out of bounds for uncompressed MTF backup",
                        ))
                    }
                }
                ContainerFormat::MssqlBakV2 { .. } => {
                    let s = usize::try_from(start_block).map_err(|_| {
                        CoreError::data("source_mssql_bak", "start_block exceeds usize")
                    })?;
                    let e = usize::try_from(end_block).map_err(|_| {
                        CoreError::data("source_mssql_bak", "end_block exceeds usize")
                    })?;
                    if e > container.chunks.len() {
                        return Err(CoreError::data(
                            "source_mssql_bak",
                            "streaming block range exceeds container chunk count",
                        ));
                    }
                    let start_off = container.chunks[s].uncompressed_offset;
                    let last = container.chunks[e - 1];
                    let end_off = last
                        .uncompressed_offset
                        .checked_add(u64::try_from(last.uncompressed_len).unwrap_or(0))
                        .ok_or_else(|| {
                            CoreError::data("source_mssql_bak", "partition byte range overflow")
                        })?;
                    Ok(Some((start_off, end_off)))
                }
            }
        }
        _ => Err(CoreError::data(
            "source_mssql_bak",
            "only PartitionSpec::Streaming is supported by mssql-bak in P0",
        )),
    }
}

enum MtfBuffer {
    Shared(Arc<[u8]>),
    Owned(Vec<u8>),
}

impl MtfBuffer {
    fn as_slice(&self) -> &[u8] {
        match self {
            Self::Shared(s) => s,
            Self::Owned(v) => v,
        }
    }
}

/// Core synchronous table decode loop used by `MssqlBakSource::read` and benchmarks.
///
/// Routes only data pages belonging to `table_id`'s `IN_ROW_DATA` allocation units and decodes
/// strictly the projected columns in `projection` order.
///
/// # Errors
/// Returns [`BakError`] if the table/column is missing, cancelled, or any page/record/value is
/// malformed.
pub fn decode_projected_from_mtf(
    mtf_bytes: &[u8],
    discovered: &DiscoveredBackup,
    table_id: &unbak_core::TableId,
    projection: &Projection,
    target_batch_bytes: usize,
    max_rows: Option<usize>,
    cancel: &tokio_util::sync::CancellationToken,
) -> BakResult<Vec<RecordBatch>> {
    decode_projected_from_mtf_range(
        mtf_bytes,
        discovered,
        table_id,
        projection,
        None,
        target_batch_bytes,
        max_rows,
        cancel,
    )
}

#[allow(clippy::too_many_arguments)]
fn decode_projected_from_mtf_range(
    mtf_bytes: &[u8],
    discovered: &DiscoveredBackup,
    table_id: &unbak_core::TableId,
    projection: &Projection,
    mtf_byte_range: Option<(u64, u64)>,
    target_batch_bytes: usize,
    max_rows: Option<usize>,
    cancel: &tokio_util::sync::CancellationToken,
) -> BakResult<Vec<RecordBatch>> {
    let table_meta = discovered
        .catalog
        .table(table_id)
        .ok_or_else(|| BakError::UnknownTable {
            table: table_id.to_string(),
        })?;
    let layout = discovered
        .layouts
        .get(table_id)
        .ok_or_else(|| BakError::UnknownTable {
            table: table_id.to_string(),
        })?;

    let projected_schema = table_meta
        .projected_arrow_schema(projection)
        .map_err(BakError::Core)?;
    let projected_cols = resolve_projected_columns(layout, projection)?;
    let target_aus: HashSet<u64> = layout.allocation_unit_ids.iter().copied().collect();

    let mut builder = ProjectedBatchBuilder::new(projected_schema, &projected_cols)?;
    let mut batches = Vec::new();
    let mut emitted_rows = 0usize;

    iter_mqda_pages_with_offsets(mtf_bytes, |page_mtf_offset, raw_page| {
        if cancel.is_cancelled() {
            return Err(BakError::Core(CoreError::Cancelled));
        }
        if let Some((start_off, end_off)) = mtf_byte_range
            && (page_mtf_offset < start_off || page_mtf_offset >= end_off)
        {
            return Ok(());
        }
        if let Some(limit) = max_rows
            && emitted_rows >= limit
        {
            return Ok(());
        }
        if raw_page.len() != PAGE_SIZE || is_zeroed_page(raw_page) {
            return Ok(());
        }

        let page = Page::parse(raw_page)?;
        let hdr = page.header();
        if hdr.page_type != PageType::Data || hdr.level != 0 {
            return Ok(());
        }
        if !target_aus.contains(&hdr.allocation_unit_id()) {
            return Ok(());
        }

        for slot in 0..hdr.slot_count {
            if let Some(limit) = max_rows
                && emitted_rows >= limit
            {
                break;
            }
            let Some(rec_slice) = page.record_slice(slot)? else {
                continue;
            };
            let rec = parse_record(rec_slice, hdr.file_id, hdr.page_id, slot)?;
            if !rec.record_type().is_live_data() {
                continue;
            }

            builder.append_record(&rec)?;
            emitted_rows += 1;

            if builder.estimated_bytes() >= target_batch_bytes {
                batches.push(builder.finish_batch()?);
            }
        }

        Ok(())
    })?;

    if builder.row_count() > 0 {
        batches.push(builder.finish_batch()?);
    }

    tracing::debug!(
        table = %table_id,
        projected_columns = projection.len(),
        rows = emitted_rows,
        batches = batches.len(),
        "decoded SQL Server backup partition"
    );

    Ok(batches)
}

fn resolve_projected_columns(
    layout: &TablePhysicalLayout,
    projection: &Projection,
) -> BakResult<Vec<PhysicalColumn>> {
    let mut out = Vec::with_capacity(projection.len());
    for col_name in projection.columns() {
        let col = layout
            .columns
            .iter()
            .find(|c| c.name == *col_name)
            .ok_or_else(|| {
                BakError::Core(CoreError::UnknownColumn {
                    table: layout.table_id.to_string(),
                    column: col_name.clone(),
                })
            })?;
        out.push(col.clone());
    }
    Ok(out)
}

#[async_trait]
impl Source for MssqlBakSource {
    fn kind(&self) -> &'static str {
        "mssql-bak"
    }

    fn capabilities(&self) -> SourceCaps {
        SourceCaps {
            projection_pushdown: true,
            predicate_pushdown: false,
            partitionable: true,
            selective_read: false,
            columnstore: false,
            incremental: false,
        }
    }

    async fn discover(&self, ctx: &Ctx) -> CoreResult<Catalog> {
        let (_container, mtf_buf, mtf_permit) = self.load_mtf_stream(ctx).await?;
        let discovered = tokio::task::spawn_blocking(move || -> BakResult<DiscoveredBackup> {
            let pages = extract_mqda_pages(mtf_buf.as_slice())?;
            discover_catalog(&pages)
        })
        .await
        .map_err(|_| CoreError::transient("source_mssql_bak", "discover task aborted"))?
        .map_err(CoreError::from)?;

        drop(mtf_permit);

        tracing::debug!(
            database = discovered
                .catalog
                .database_name
                .as_deref()
                .unwrap_or("<unknown>"),
            tables = discovered.catalog.tables.len(),
            "discovered SQL Server backup catalog"
        );

        Ok(discovered.catalog)
    }

    async fn sample(&self, ctx: &Ctx, req: SampleRequest) -> CoreResult<SendableBatchStream> {
        let sel = Selection::new(req.table, req.projection);
        let (batches, permit) = self
            .decode_table_batches(ctx, &sel, None, Some(req.max_rows))
            .await?;
        Ok(budgeted_batch_stream(batches, permit))
    }

    async fn plan(&self, ctx: &Ctx, sel: &Selection) -> CoreResult<ReadPlan> {
        let (container, mtf_buf, mtf_permit) = self.load_mtf_stream(ctx).await?;
        let discovered = tokio::task::spawn_blocking(move || -> BakResult<DiscoveredBackup> {
            let pages = extract_mqda_pages(mtf_buf.as_slice())?;
            discover_catalog(&pages)
        })
        .await
        .map_err(|_| CoreError::transient("source_mssql_bak", "plan task aborted"))?
        .map_err(CoreError::from)?;
        drop(mtf_permit);

        let table_meta = discovered.catalog.table(&sel.table).ok_or_else(|| {
            CoreError::from(BakError::UnknownTable {
                table: sel.table.to_string(),
            })
        })?;

        // Validate projection against discovered schema (deny-by-default, ADR 0006).
        let resolved_projection = sel.projection.resolve(table_meta)?;
        let resolved_sel = Selection {
            table: sel.table.clone(),
            projection: resolved_projection,
            row_predicate: sel.row_predicate.clone(),
        };

        let mut warnings = Vec::new();
        if resolved_sel.row_predicate.is_some() {
            warnings.push(
                "row_predicate is not pushed down by mssql-bak; caller must evaluate predicate on output batches"
                    .to_owned(),
            );
        }

        // Deterministic data-only partition boundaries (ADR 0010).
        let partitions = match container.format {
            ContainerFormat::MtfUncompressed => {
                let spec = PartitionSpec::Streaming {
                    stripe: 0,
                    start_block: 0,
                    end_block: 1,
                };
                vec![Partition::new(
                    self.kind(),
                    resolved_sel,
                    spec,
                    Some(container.total_uncompressed_bytes),
                )]
            }
            ContainerFormat::MssqlBakV2 { .. } => {
                let total_chunks = container.chunks.len();
                let step = self.config.chunks_per_partition.max(1);
                let mut parts = Vec::new();
                let mut start = 0usize;
                while start < total_chunks {
                    let end = start.saturating_add(step).min(total_chunks);
                    let est_bytes: u64 = container.chunks[start..end]
                        .iter()
                        .map(|c| u64::try_from(c.payload_len).unwrap_or(u64::MAX))
                        .fold(0u64, u64::saturating_add);
                    let start_u64 = u64::try_from(start).unwrap_or(u64::MAX);
                    let end_u64 = u64::try_from(end).unwrap_or(u64::MAX);
                    let spec = PartitionSpec::Streaming {
                        stripe: 0,
                        start_block: start_u64,
                        end_block: end_u64,
                    };
                    parts.push(Partition::new(
                        self.kind(),
                        resolved_sel.clone(),
                        spec,
                        Some(est_bytes),
                    ));
                    start = end;
                }
                parts
            }
        };

        Ok(ReadPlan {
            mode: ReadMode::Streaming,
            partitions,
            estimated_bytes: Some(container.total_uncompressed_bytes),
            estimated_rows: table_meta.estimated_rows,
            warnings,
        })
    }

    async fn read(&self, ctx: &Ctx, part: &Partition) -> CoreResult<SendableBatchStream> {
        let (batches, permit) = self
            .decode_table_batches(ctx, &part.selection, Some(&part.spec), None)
            .await?;
        Ok(budgeted_batch_stream(batches, permit))
    }
}

/// Stream decoded [`RecordBatch`] values while retaining their [`BudgetPermit`] until the stream
/// is exhausted or dropped.
fn budgeted_batch_stream(batches: Vec<RecordBatch>, permit: BudgetPermit) -> SendableBatchStream {
    let s = stream::unfold(
        (batches.into_iter(), Some(permit)),
        |(mut iter, mut held_permit)| async move {
            if let Some(batch) = iter.next() {
                Some((Ok(batch), (iter, held_permit)))
            } else {
                drop(held_permit.take());
                None
            }
        },
    );
    Box::pin(s)
}
