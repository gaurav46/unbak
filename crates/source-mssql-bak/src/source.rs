//! [`unbak_core::Source`] implementation for SQL Server `.bak` files (`MssqlBakSource`).
//!
//! Supports uncompressed MTF (`TAPE`) backups and compressed `MSSQLBAK` v2 (MS-XCA XPRESS)
//! backups, `NONE` and `ROW` (`CD`) data compression, in-row and row-overflow LOBs, IAM/PFS
//! selective mode, fuzzy-backup page-LSN measurement, and bounded backpressured streaming.
//!
//! Enforces:
//! - Mandatory projection pushdown (ADR 0006): unselected columns are never sliced, decoded, or
//!   LOB-fetched.
//! - Deterministic data-only [`unbak_core::PartitionId`] planning (ADR 0010).
//! - Bounded memory accounting via [`unbak_core::ByteBudget`] with per-batch permits over a
//!   bounded `tokio::sync::mpsc` channel.
//! - Cooperative cancellation via [`tokio_util::sync::CancellationToken`].

use std::collections::{BTreeSet, HashMap, HashSet};
use std::io::Read as _;
use std::ops::ControlFlow;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use arrow_array::RecordBatch;
use async_trait::async_trait;
use futures::stream;
use tokio::sync::{OnceCell, mpsc};
use unbak_core::{
    BudgetPermit, ByteBudget, Catalog, Ctx, Error as CoreError, Partition, PartitionSpec,
    Projection, ReadMode, ReadPlan, Result as CoreResult, SampleRequest, Selection,
    SendableBatchStream, Source, SourceCaps,
};

use crate::arrow_builder::ProjectedBatchBuilder;
use crate::catalog::{DiscoveredBackup, PhysicalColumn, TablePhysicalLayout, discover_catalog};
use crate::container::{
    BakContainer, ChunkKind, ContainerFormat, MAX_TOTAL_UNCOMPRESSED_BYTES,
    decompress_mssqlbak_v2_budgeted,
};
use crate::error::{BakError, BakResult};
use crate::fuzzy::{FuzzyBackupReport, measure_fuzzy_backup};
use crate::lob::{DEFAULT_MAX_LOB_BYTES, LobPageStore};
use crate::mtf::{extract_mqda_pages, iter_mqda_pages_with_offsets};
use crate::page::{PAGE_SIZE, Page, PageType, is_zeroed_page};
use crate::page_compression::{PageCompressionInfo, is_page_compressed};
use crate::reader::{BakReadAt, BakReader};
use crate::record::parse_record;
use crate::record_cd::{is_cd_record, parse_cd_record, parse_cd_record_page};
use crate::selective::{
    AllocationIndex, ExtentRange, PageId, SelectiveReadStats, chunks_overlapping_page,
    decompress_selected_chunks_from_reader, slice_page_from_runs,
};
use crate::xpress::XpressHuffmanDecoder;

/// Default target Arrow `RecordBatch` payload size in bytes (4 MiB).
const DEFAULT_TARGET_BATCH_BYTES: usize = 4 * 1024 * 1024;

/// Default maximum compressed chunks grouped into a single streaming partition
/// (`1024 * 64 KiB = 64 MiB` uncompressed per partition).
const DEFAULT_CHUNKS_PER_PARTITION: usize = 1024;

/// Default bounded channel depth between the blocking decoder task and the async stream consumer.
pub const DEFAULT_STREAM_CHANNEL_CAPACITY: usize = 4;

/// Default maximum fraction of container chunks for automatically choosing [`ReadMode::Selective`].
const DEFAULT_SELECTIVE_MAX_CHUNK_FRACTION: f64 = 0.25;

/// Default maximum extents grouped into a single [`PartitionSpec::Selective`] partition (64 extents = 4 MiB).
const DEFAULT_EXTENTS_PER_SELECTIVE_PARTITION: u64 = 64;

/// Upper bound on uncompressed bytes decompressed in one Streaming `MSSQLBAK` v2 window (8 MiB).
/// Dynamically clamped further whenever `ctx.budget()` has less available headroom.
const DEFAULT_STREAMING_WINDOW_BYTES: usize = 8 * 1024 * 1024;

/// Upper bound on bytes read in one Streaming uncompressed MTF window (1 MiB, aligned to `PAGE_SIZE`).
const DEFAULT_UNCOMPRESSED_READ_WINDOW_BYTES: usize = 1024 * 1024;

/// Configuration parameters for [`MssqlBakSource`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct MssqlBakConfig {
    /// Target Arrow batch size in accumulated payload bytes before flushing a `RecordBatch`.
    pub target_batch_bytes: usize,
    /// Decompression-bomb cap for total uncompressed MTF bytes materialized in memory.
    pub max_uncompressed_bytes: usize,
    /// Number of compressed container chunks grouped into one streaming partition.
    pub chunks_per_partition: usize,
    /// Bounded `mpsc` channel capacity between the blocking decoder and async consumer.
    pub channel_capacity: usize,
    /// Maximum assembled byte length for a single projected row-overflow or LOB value.
    pub max_lob_bytes: usize,
    /// Optional explicit read-mode override (`None` selects automatically between `Selective` and
    /// `Streaming` based on IAM extent selectivity).
    pub read_mode: Option<ReadMode>,
    /// Maximum fraction (`0.0..=1.0`) of container chunks touched by a table for automatic
    /// [`ReadMode::Selective`] selection.
    pub selective_max_chunk_fraction: f64,
    /// Maximum uniform extents grouped into one [`PartitionSpec::Selective`] partition.
    pub extents_per_selective_partition: u64,
}

impl Default for MssqlBakConfig {
    fn default() -> Self {
        Self {
            target_batch_bytes: DEFAULT_TARGET_BATCH_BYTES,
            max_uncompressed_bytes: MAX_TOTAL_UNCOMPRESSED_BYTES,
            chunks_per_partition: DEFAULT_CHUNKS_PER_PARTITION,
            channel_capacity: DEFAULT_STREAM_CHANNEL_CAPACITY,
            max_lob_bytes: DEFAULT_MAX_LOB_BYTES,
            read_mode: None,
            selective_max_chunk_fraction: DEFAULT_SELECTIVE_MAX_CHUNK_FRACTION,
            extents_per_selective_partition: DEFAULT_EXTENTS_PER_SELECTIVE_PARTITION,
        }
    }
}

#[derive(Debug, Clone)]
enum BakInput {
    Path(PathBuf),
    Bytes(Arc<[u8]>),
    Custom(Arc<dyn BakReadAt>),
}

/// Immutable metadata snapshot derived solely from the backup input bytes (ADR 0010).
#[derive(Debug)]
struct CachedBackupMetadata {
    container: BakContainer,
    discovered: DiscoveredBackup,
    alloc_index: AllocationIndex,
    /// Coalesced sorted `(pages_start, pages_end)` logical MTF byte spans of all 8 KiB `MQDA` pages.
    mqda_spans: Vec<(u64, u64)>,
    /// Fallback mapping from LOB allocation unit ID to `TextMix`/`TextTree` MTF page offsets.
    lob_page_offsets_by_au: HashMap<u64, Vec<u64>>,
    fuzzy_report: FuzzyBackupReport,
}

/// Clean-room SQL Server `.bak` connector implementing [`unbak_core::Source`].
#[derive(Debug, Clone)]
pub struct MssqlBakSource {
    input: BakInput,
    config: MssqlBakConfig,
    metadata_cache: Arc<OnceCell<Arc<CachedBackupMetadata>>>,
}

impl MssqlBakSource {
    /// Construct a source backed by a local `.bak` file path with default configuration.
    #[must_use]
    pub fn from_path(path: impl AsRef<Path>) -> Self {
        Self {
            input: BakInput::Path(path.as_ref().to_path_buf()),
            config: MssqlBakConfig::default(),
            metadata_cache: Arc::new(OnceCell::new()),
        }
    }

    /// Construct a source backed by an in-memory byte buffer (useful for unit tests and fuzzing).
    #[must_use]
    pub fn from_bytes(bytes: impl Into<Arc<[u8]>>) -> Self {
        Self {
            input: BakInput::Bytes(bytes.into()),
            config: MssqlBakConfig::default(),
            metadata_cache: Arc::new(OnceCell::new()),
        }
    }

    /// Construct a source backed by a custom random-access [`BakReadAt`] reader.
    #[must_use]
    pub fn from_reader(reader: Arc<dyn BakReadAt>) -> Self {
        Self {
            input: BakInput::Custom(reader),
            config: MssqlBakConfig::default(),
            metadata_cache: Arc::new(OnceCell::new()),
        }
    }

    /// Override configuration parameters on this source.
    #[must_use]
    pub fn with_config(mut self, config: MssqlBakConfig) -> Self {
        self.config = config;
        self
    }

    /// Measure fuzzy-backup page-LSN consistency across this backup for compliance reporting.
    ///
    /// # Errors
    /// Returns [`CoreError`] on I/O, cancellation, budget exhaustion, or corrupt backup pages.
    pub async fn measure_fuzzy_backup(&self, ctx: &Ctx) -> CoreResult<FuzzyBackupReport> {
        let meta = self.ensure_metadata(ctx).await?;
        Ok(meta.fuzzy_report.clone())
    }

    /// Compute the exact compressed-chunk selectivity statistics for a planned [`Partition`].
    ///
    /// For [`PartitionSpec::Selective`] on `MSSQLBAK` v2 backups, reports only the compressed
    /// chunks overlapping the partition's target extents; for [`PartitionSpec::Streaming`],
    /// reports the partition's block slice.
    ///
    /// # Errors
    /// Returns [`CoreError`] if the backup cannot be inspected or the partition spec is invalid.
    pub async fn selective_read_stats(
        &self,
        ctx: &Ctx,
        part: &Partition,
    ) -> CoreResult<SelectiveReadStats> {
        let meta = self.ensure_metadata(ctx).await?;
        let total_chunks = meta.container.chunks.len();
        let total_compressed_bytes: u64 = meta
            .container
            .chunks
            .iter()
            .map(|c| u64::try_from(c.payload_len).unwrap_or(0))
            .fold(0u64, u64::saturating_add);

        let chunk_indices = match part.spec {
            PartitionSpec::Selective {
                file_id,
                start_extent,
                end_extent,
            } => {
                let range = ExtentRange {
                    file_id,
                    start_extent,
                    end_extent,
                };
                meta.alloc_index
                    .chunks_for_extent_range(&meta.container, range)
            }
            PartitionSpec::Streaming {
                stripe: 0,
                start_block,
                end_block,
            } => {
                let s = usize::try_from(start_block).unwrap_or(0);
                let e = usize::try_from(end_block).unwrap_or(0).min(total_chunks);
                (s..e).collect()
            }
            _ => Vec::new(),
        };

        let compressed_bytes_read: u64 = chunk_indices
            .iter()
            .filter_map(|&idx| meta.container.chunks.get(idx))
            .map(|c| u64::try_from(c.payload_len).unwrap_or(0))
            .fold(0u64, u64::saturating_add);

        Ok(SelectiveReadStats {
            total_chunks,
            chunks_decompressed: chunk_indices.len(),
            compressed_bytes_read,
            total_compressed_bytes,
        })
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
            BakInput::Custom(reader) => {
                let total_u64 = reader.len();
                let len_usize = usize::try_from(total_u64).map_err(|_| {
                    CoreError::data("source_mssql_bak", "backup reader length exceeds usize")
                })?;
                let permit = ctx
                    .budget()
                    .acquire_cancellable(len_usize, ctx.cancel())
                    .await?;
                let reader_clone = Arc::clone(reader);
                let raw = tokio::task::spawn_blocking(move || -> std::io::Result<Vec<u8>> {
                    let mut buf = vec![0u8; len_usize];
                    reader_clone.read_exact_at(0, &mut buf)?;
                    Ok(buf)
                })
                .await
                .map_err(|_| CoreError::transient("source_mssql_bak", "reader task aborted"))?
                .map_err(CoreError::Io)?;
                Ok((Arc::from(raw), permit))
            }
        }
    }

    /// Open a safe random-access [`BakReader`] for range reads without loading the full `.bak`.
    async fn open_reader(&self, ctx: &Ctx) -> CoreResult<BakReader> {
        if ctx.is_cancelled() {
            return Err(CoreError::Cancelled);
        }
        match &self.input {
            BakInput::Bytes(bytes) => Ok(BakReader::from_bytes(Arc::clone(bytes))),
            BakInput::Custom(reader) => Ok(BakReader::from_custom(Arc::clone(reader))),
            BakInput::Path(path) => {
                let open_path = path.clone();
                tokio::task::spawn_blocking(move || BakReader::open_path(&open_path))
                    .await
                    .map_err(|_| {
                        CoreError::transient("source_mssql_bak", "file open task aborted")
                    })?
                    .map_err(CoreError::from)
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

    /// Discover and cache immutable catalog, IAM/PFS allocation index, and fuzzy-LSN metadata.
    async fn ensure_metadata(&self, ctx: &Ctx) -> CoreResult<Arc<CachedBackupMetadata>> {
        if ctx.is_cancelled() {
            return Err(CoreError::Cancelled);
        }
        let cached = self
            .metadata_cache
            .get_or_try_init(|| async {
                let (container, mtf_buf, mtf_permit) = self.load_mtf_stream(ctx).await?;
                let meta =
                    tokio::task::spawn_blocking(move || -> BakResult<CachedBackupMetadata> {
                        let mtf = mtf_buf.as_slice();
                        let pages = extract_mqda_pages(mtf)?;
                        let discovered = discover_catalog(&pages)?;
                        let fuzzy_report = measure_fuzzy_backup(&pages, &discovered, None)?;

                        let mut relevant_aus = HashSet::new();
                        for layout in discovered.layouts.values() {
                            for &au in &layout.allocation_unit_ids {
                                relevant_aus.insert(au);
                            }
                            for &au in &layout.lob_allocation_unit_ids {
                                relevant_aus.insert(au);
                            }
                        }

                        let mut page_offsets = Vec::with_capacity(pages.len());
                        let mut mqda_spans: Vec<(u64, u64)> = Vec::new();
                        let mut lob_page_offsets_by_au: HashMap<u64, Vec<u64>> = HashMap::new();
                        iter_mqda_pages_with_offsets(mtf, |off, raw_page| {
                            page_offsets.push((off, raw_page));
                            let page_end = off.saturating_add(PAGE_SIZE as u64);
                            if let Some((_, last_end)) = mqda_spans.last_mut()
                                && *last_end == off
                            {
                                *last_end = page_end;
                            } else {
                                mqda_spans.push((off, page_end));
                            }
                            if raw_page.len() == PAGE_SIZE
                                && !is_zeroed_page(raw_page)
                                && let Ok(page) = Page::parse(raw_page)
                            {
                                let hdr = page.header();
                                if matches!(hdr.page_type, PageType::TextMix | PageType::TextTree)
                                    && relevant_aus.contains(&hdr.allocation_unit_id())
                                {
                                    lob_page_offsets_by_au
                                        .entry(hdr.allocation_unit_id())
                                        .or_default()
                                        .push(off);
                                }
                            }
                            Ok(ControlFlow::Continue(()))
                        })?;
                        let alloc_index =
                            AllocationIndex::from_mtf_pages_for_aus(page_offsets, &relevant_aus)?;

                        Ok(CachedBackupMetadata {
                            container,
                            discovered,
                            alloc_index,
                            mqda_spans,
                            lob_page_offsets_by_au,
                            fuzzy_report,
                        })
                    })
                    .await
                    .map_err(|_| CoreError::transient("source_mssql_bak", "metadata task aborted"))?
                    .map_err(CoreError::from)?;

                drop(mtf_permit);
                Ok::<Arc<CachedBackupMetadata>, CoreError>(Arc::new(meta))
            })
            .await?;

        Ok(Arc::clone(cached))
    }

    /// Stream projected Arrow [`RecordBatch`]es through a bounded `tokio::sync::mpsc` channel
    /// with per-batch [`BudgetPermit`] handoff and true end-to-end backpressure (G3).
    #[allow(clippy::too_many_lines)]
    async fn stream_table_batches(
        &self,
        ctx: &Ctx,
        selection: &Selection,
        spec: Option<&PartitionSpec>,
        max_rows: Option<usize>,
    ) -> CoreResult<SendableBatchStream> {
        if ctx.is_cancelled() {
            return Err(CoreError::Cancelled);
        }

        let meta = self.ensure_metadata(ctx).await?;

        // Validate table & projection up front before spawning the decoder task.
        let table_meta = meta
            .discovered
            .catalog
            .table(&selection.table)
            .ok_or_else(|| {
                CoreError::from(BakError::UnknownTable {
                    table: selection.table.to_string(),
                })
            })?;
        let layout = meta
            .discovered
            .layouts
            .get(&selection.table)
            .ok_or_else(|| {
                CoreError::from(BakError::UnknownTable {
                    table: selection.table.to_string(),
                })
            })?;
        let projected_schema = table_meta.projected_arrow_schema(&selection.projection)?;
        let projected_cols =
            resolve_projected_columns(layout, &selection.projection).map_err(CoreError::from)?;

        let channel_cap = self.config.channel_capacity.max(1);
        let max_lob_bytes = self.config.max_lob_bytes;
        let max_uncomp = self.config.max_uncompressed_bytes;
        let target_batch_bytes = self.config.target_batch_bytes;
        let budget = Arc::clone(ctx.budget());
        let cancel = ctx.cancel().clone();
        let table_id = selection.table.clone();
        let target_aus: HashSet<u64> = layout.allocation_unit_ids.iter().copied().collect();
        let cd_bit_mask = layout.cd_bit_column_mask();

        // Resolve targeted LOB page offsets (and v2 chunk indices) ONLY if at least one projected
        // column is variable-length (ADR 0006).
        let (lob_chunks, lob_page_offsets) =
            resolve_projected_lob_targets(&meta, layout, &projected_cols);

        // Dispatch into range-read Selective or Streaming paths reusing cached `meta.container`
        // (never re-reading the full `.bak` or re-running `BakContainer::parse`).
        match spec {
            Some(PartitionSpec::Selective {
                file_id,
                start_extent,
                end_extent,
            }) => {
                if *end_extent <= *start_extent {
                    return Err(CoreError::data(
                        "source_mssql_bak",
                        "empty or inverted selective partition extent range",
                    ));
                }
                let extent_range = ExtentRange {
                    file_id: *file_id,
                    start_extent: *start_extent,
                    end_extent: *end_extent,
                };
                let reader = self.open_reader(ctx).await?;
                let (tx, rx) = mpsc::channel(channel_cap);
                let rt_handle = tokio::runtime::Handle::current();

                match meta.container.format {
                    ContainerFormat::MssqlBakV2 { .. } => {
                        let target_chunks = meta
                            .alloc_index
                            .chunks_for_extent_range(&meta.container, extent_range);

                        tokio::task::spawn_blocking(move || {
                            let res = run_selective_v2_decode(
                                &reader,
                                &meta,
                                extent_range,
                                &target_chunks,
                                &lob_chunks,
                                &lob_page_offsets,
                                &target_aus,
                                &cd_bit_mask,
                                projected_schema,
                                &projected_cols,
                                max_uncomp,
                                max_lob_bytes,
                                target_batch_bytes,
                                channel_cap,
                                max_rows,
                                &table_id,
                                &budget,
                                &cancel,
                                &rt_handle,
                                &tx,
                            );
                            if let Err(err) = res {
                                forward_stream_error(
                                    &rt_handle,
                                    &tx,
                                    &cancel,
                                    CoreError::from(err),
                                );
                            }
                        });
                    }
                    ContainerFormat::MtfUncompressed => {
                        tokio::task::spawn_blocking(move || {
                            let res = run_selective_uncompressed_decode(
                                &reader,
                                &meta,
                                extent_range,
                                &lob_page_offsets,
                                &target_aus,
                                &cd_bit_mask,
                                projected_schema,
                                &projected_cols,
                                max_lob_bytes,
                                target_batch_bytes,
                                channel_cap,
                                max_rows,
                                &table_id,
                                &budget,
                                &cancel,
                                &rt_handle,
                                &tx,
                            );
                            if let Err(err) = res {
                                forward_stream_error(
                                    &rt_handle,
                                    &tx,
                                    &cancel,
                                    CoreError::from(err),
                                );
                            }
                        });
                    }
                }

                Ok(channel_batch_stream(rx))
            }
            Some(PartitionSpec::Streaming { .. }) | None => match meta.container.format {
                ContainerFormat::MssqlBakV2 { .. } => {
                    let (start_block, end_block, start_off, end_off) =
                        resolve_streaming_v2_bounds(&meta.container, spec)?;
                    let reader = self.open_reader(ctx).await?;
                    let (tx, rx) = mpsc::channel(channel_cap);
                    let rt_handle = tokio::runtime::Handle::current();

                    tokio::task::spawn_blocking(move || {
                        let res = run_streaming_v2_decode(
                            &reader,
                            &meta,
                            start_block,
                            end_block,
                            start_off,
                            end_off,
                            &lob_chunks,
                            &lob_page_offsets,
                            &target_aus,
                            &cd_bit_mask,
                            projected_schema,
                            &projected_cols,
                            max_uncomp,
                            max_lob_bytes,
                            target_batch_bytes,
                            channel_cap,
                            max_rows,
                            &table_id,
                            &budget,
                            &cancel,
                            &rt_handle,
                            &tx,
                        );
                        if let Err(err) = res {
                            forward_stream_error(&rt_handle, &tx, &cancel, CoreError::from(err));
                        }
                    });

                    Ok(channel_batch_stream(rx))
                }
                ContainerFormat::MtfUncompressed => {
                    let (start_off, end_off) =
                        resolve_streaming_uncompressed_bounds(&meta.container, spec)?;
                    let reader = self.open_reader(ctx).await?;
                    let (tx, rx) = mpsc::channel(channel_cap);
                    let rt_handle = tokio::runtime::Handle::current();

                    tokio::task::spawn_blocking(move || {
                        let res = run_streaming_uncompressed_decode(
                            &reader,
                            &meta,
                            start_off,
                            end_off,
                            &lob_page_offsets,
                            &target_aus,
                            &cd_bit_mask,
                            projected_schema,
                            &projected_cols,
                            max_lob_bytes,
                            target_batch_bytes,
                            channel_cap,
                            max_rows,
                            &table_id,
                            &budget,
                            &cancel,
                            &rt_handle,
                            &tx,
                        );
                        if let Err(err) = res {
                            forward_stream_error(&rt_handle, &tx, &cancel, CoreError::from(err));
                        }
                    });

                    Ok(channel_batch_stream(rx))
                }
            },
            Some(_) => Err(CoreError::data(
                "source_mssql_bak",
                "unsupported PartitionSpec variant for mssql-bak",
            )),
        }
    }
}

/// Resolve targeted LOB chunk indices (for `MSSQLBAK` v2) and LOB page MTF offsets ONLY when at
/// least one projected column is variable-length (ADR 0006).
fn resolve_projected_lob_targets(
    meta: &CachedBackupMetadata,
    layout: &TablePhysicalLayout,
    projected_cols: &[PhysicalColumn],
) -> (Vec<usize>, Vec<u64>) {
    let has_projected_var = projected_cols.iter().any(|c| c.leaf_offset < 0);
    if !has_projected_var || layout.lob_allocation_unit_ids.is_empty() {
        return (Vec::new(), Vec::new());
    }

    let lob_aus: HashSet<u64> = layout.lob_allocation_unit_ids.iter().copied().collect();
    let lob_pages = meta.alloc_index.page_set_for_aus(&lob_aus);
    let mut offsets: Vec<u64> = Vec::with_capacity(lob_pages.len());
    for &pid in lob_pages.iter() {
        if let Some(&off) = meta.alloc_index.page_mtf_offsets.get(&pid) {
            offsets.push(off);
        }
    }

    // Fallback for synthetic backups that carry TextMix/TextTree pages without IAM/PFS pages.
    if offsets.is_empty() {
        for &au in &layout.lob_allocation_unit_ids {
            if let Some(au_offsets) = meta.lob_page_offsets_by_au.get(&au) {
                offsets.extend_from_slice(au_offsets);
            }
        }
    }

    offsets.sort_unstable();
    offsets.dedup();

    let lob_chunks = if matches!(meta.container.format, ContainerFormat::MssqlBakV2 { .. }) {
        let mut cset = BTreeSet::new();
        for &off in &offsets {
            for c_idx in chunks_overlapping_page(&meta.container, off) {
                cset.insert(c_idx);
            }
        }
        cset.into_iter().collect()
    } else {
        Vec::new()
    };

    (lob_chunks, offsets)
}

fn compute_effective_batch_bytes(
    target_batch_bytes: usize,
    budget: &ByteBudget,
    held_by_self: usize,
    channel_cap: usize,
) -> usize {
    let remaining_capacity = budget.capacity().saturating_sub(held_by_self);
    let slots = channel_cap.saturating_add(1).max(1);
    let per_slot = (remaining_capacity / slots).max(1);
    target_batch_bytes
        .min(remaining_capacity.max(1))
        .min(per_slot)
        .max(1)
}

/// Acquire `bytes` from `budget` cooperatively while failing fast with [`CoreError::BudgetExceeded`]
/// if `bytes` cannot fit alongside `held_by_self` (preventing self-deadlock).
fn acquire_cancellable_checked(
    budget: &ByteBudget,
    bytes: usize,
    held_by_self: usize,
    cancel: &tokio_util::sync::CancellationToken,
    rt_handle: &tokio::runtime::Handle,
) -> BakResult<BudgetPermit> {
    let max_acquirable = budget.capacity().saturating_sub(held_by_self);
    if bytes > max_acquirable {
        return Err(BakError::Core(CoreError::BudgetExceeded {
            requested: bytes.saturating_add(held_by_self),
            capacity: budget.capacity(),
        }));
    }
    rt_handle
        .block_on(budget.acquire_cancellable(bytes, cancel))
        .map_err(BakError::Core)
}

/// Resolve `(start_block, end_block, start_off, end_off)` for Streaming/Sample on `MSSQLBAK` v2.
fn resolve_streaming_v2_bounds(
    container: &BakContainer,
    spec: Option<&PartitionSpec>,
) -> CoreResult<(usize, usize, u64, u64)> {
    let Some(spec) = spec else {
        return Ok((
            0,
            container.chunks.len(),
            0,
            container.total_uncompressed_bytes,
        ));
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
                    "multi-stripe backups (stripe > 0) are not yet supported",
                ));
            }
            if end_block <= start_block {
                return Err(CoreError::data(
                    "source_mssql_bak",
                    "empty or inverted streaming partition block range",
                ));
            }
            let s = usize::try_from(start_block)
                .map_err(|_| CoreError::data("source_mssql_bak", "start_block exceeds usize"))?;
            let e = usize::try_from(end_block)
                .map_err(|_| CoreError::data("source_mssql_bak", "end_block exceeds usize"))?;
            let first = container.chunks.get(s).ok_or_else(|| {
                CoreError::data(
                    "source_mssql_bak",
                    "streaming start_block exceeds container chunk count",
                )
            })?;
            let last = e
                .checked_sub(1)
                .and_then(|idx| container.chunks.get(idx))
                .ok_or_else(|| {
                    CoreError::data(
                        "source_mssql_bak",
                        "streaming end_block exceeds container chunk count",
                    )
                })?;
            let start_off = first.uncompressed_offset;
            let end_off = last
                .uncompressed_offset
                .checked_add(u64::try_from(last.uncompressed_len).unwrap_or(0))
                .ok_or_else(|| {
                    CoreError::data("source_mssql_bak", "partition byte range overflow")
                })?;
            Ok((s, e, start_off, end_off))
        }
        _ => Err(CoreError::data(
            "source_mssql_bak",
            "unsupported PartitionSpec variant for mssql-bak",
        )),
    }
}

/// Resolve `(start_off, end_off)` for Streaming/Sample on uncompressed MTF (`TAPE`).
fn resolve_streaming_uncompressed_bounds(
    container: &BakContainer,
    spec: Option<&PartitionSpec>,
) -> CoreResult<(u64, u64)> {
    let Some(spec) = spec else {
        return Ok((0, container.total_uncompressed_bytes));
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
                    "multi-stripe backups (stripe > 0) are not yet supported",
                ));
            }
            if end_block <= start_block {
                return Err(CoreError::data(
                    "source_mssql_bak",
                    "empty or inverted streaming partition block range",
                ));
            }
            if start_block == 0 && end_block == 1 {
                Ok((0, container.total_uncompressed_bytes))
            } else {
                Err(CoreError::data(
                    "source_mssql_bak",
                    "streaming block range out of bounds for uncompressed MTF backup",
                ))
            }
        }
        _ => Err(CoreError::data(
            "source_mssql_bak",
            "unsupported PartitionSpec variant for mssql-bak",
        )),
    }
}

/// Collect all 8 KiB `MQDA` page MTF offsets in `[range_start, range_end)` from coalesced
/// `mqda_spans`, preserving exact ascending MTF stream order.
fn collect_mqda_page_offsets(
    mqda_spans: &[(u64, u64)],
    range_start: u64,
    range_end: u64,
) -> Vec<u64> {
    let mut out = Vec::new();
    let page_sz = PAGE_SIZE as u64;
    for &(span_start, span_end) in mqda_spans {
        if span_end <= range_start {
            continue;
        }
        if span_start >= range_end {
            break;
        }
        let first_page = if range_start <= span_start {
            span_start
        } else {
            let delta = range_start - span_start;
            let skip = delta.div_ceil(page_sz);
            span_start.saturating_add(skip.saturating_mul(page_sz))
        };
        let mut off = first_page;
        while off < span_end && off < range_end {
            out.push(off);
            off = off.saturating_add(page_sz);
        }
    }
    out
}

/// Range-read targeted uncompressed 8 KiB LOB pages into a single `ByteBudget`-accounted buffer.
fn read_uncompressed_lob_pages(
    reader: &BakReader,
    lob_page_offsets: &[u64],
    budget: &ByteBudget,
    cancel: &tokio_util::sync::CancellationToken,
    rt_handle: &tokio::runtime::Handle,
) -> BakResult<(Vec<u8>, Option<BudgetPermit>)> {
    if lob_page_offsets.is_empty() {
        return Ok((Vec::new(), None));
    }
    let total_bytes = lob_page_offsets
        .len()
        .checked_mul(PAGE_SIZE)
        .ok_or(BakError::Overflow {
            context: "uncompressed_lob_buffer_len",
        })?;
    let permit = acquire_cancellable_checked(budget, total_bytes, 0, cancel, rt_handle)?;
    let mut buf = vec![0u8; total_bytes];
    for (idx, &mtf_off) in lob_page_offsets.iter().enumerate() {
        if cancel.is_cancelled() {
            return Err(BakError::Core(CoreError::Cancelled));
        }
        let start = idx * PAGE_SIZE;
        reader.read_range_checked(
            mtf_off,
            &mut buf[start..start + PAGE_SIZE],
            "uncompressed_lob_page",
        )?;
    }
    Ok((buf, Some(permit)))
}

#[allow(clippy::too_many_arguments, clippy::too_many_lines)]
fn run_selective_v2_decode(
    reader: &BakReader,
    meta: &CachedBackupMetadata,
    range: ExtentRange,
    target_chunks: &[usize],
    lob_chunks: &[usize],
    lob_page_offsets: &[u64],
    target_aus: &HashSet<u64>,
    cd_bit_mask: &[bool],
    projected_schema: arrow_schema::SchemaRef,
    projected_cols: &[PhysicalColumn],
    max_uncomp: usize,
    max_lob_bytes: usize,
    target_batch_bytes: usize,
    channel_cap: usize,
    max_rows: Option<usize>,
    table_id: &unbak_core::TableId,
    budget: &ByteBudget,
    cancel: &tokio_util::sync::CancellationToken,
    rt_handle: &tokio::runtime::Handle,
    tx: &mpsc::Sender<CoreResult<(RecordBatch, BudgetPermit)>>,
) -> BakResult<()> {
    let mut combined_chunks = Vec::with_capacity(target_chunks.len() + lob_chunks.len());
    combined_chunks.extend_from_slice(target_chunks);
    combined_chunks.extend_from_slice(lob_chunks);

    // Range-read ONLY `combined_chunks` from `reader`, decompress into budgeted runs, and release
    // the compressed read & scratch buffers before decoding or emitting any Arrow batches.
    let (runs, stats) = decompress_selected_chunks_from_reader(
        reader,
        &meta.container,
        &combined_chunks,
        max_uncomp,
        Some(budget),
        Some(cancel),
    )?;

    let held_by_self = runs
        .iter()
        .map(crate::selective::DecompressedChunkRun::permit_bytes)
        .fold(0usize, usize::saturating_add);
    let effective_batch_bytes =
        compute_effective_batch_bytes(target_batch_bytes, budget, held_by_self, channel_cap);

    // Build zero-copy LOB store from ONLY the relevant selectively decompressed LOB page offsets.
    let mut lob_store = LobPageStore::new();
    for &mtf_off in lob_page_offsets {
        if let Some(raw_page) = slice_page_from_runs(&runs, mtf_off) {
            let _ = lob_store.insert_page(raw_page)?;
        }
    }
    let lob_ref = (lob_store.page_count() > 0).then_some(&lob_store);

    let mut builder = ProjectedBatchBuilder::new(projected_schema, projected_cols)?;
    let mut emitted_rows = 0usize;
    let mut batches_sent = 0usize;

    let fid_i16 = i16::try_from(range.file_id).map_err(|_| BakError::Overflow {
        context: "selective_file_id",
    })?;
    let start_pid = i32::try_from(range.start_extent.saturating_mul(8)).unwrap_or(0);
    let end_pid = i32::try_from(range.end_extent.saturating_mul(8)).unwrap_or(i32::MAX);
    let lower = PageId::new(fid_i16, start_pid);
    let upper = PageId::new(fid_i16, end_pid);

    for (&pid, &mtf_off) in meta.alloc_index.page_mtf_offsets.range(lower..upper) {
        if cancel.is_cancelled() {
            return Err(BakError::Core(CoreError::Cancelled));
        }
        if pid.file_id != fid_i16 {
            break;
        }
        if let Some(limit) = max_rows
            && emitted_rows >= limit
        {
            break;
        }
        let Some(raw_page) = slice_page_from_runs(&runs, mtf_off) else {
            continue;
        };
        if raw_page.len() != PAGE_SIZE || is_zeroed_page(raw_page) {
            continue;
        }
        let page = Page::parse(raw_page)?;
        let hdr = page.header();
        if hdr.page_type != PageType::Data || hdr.level != 0 {
            continue;
        }
        if !target_aus.contains(&hdr.allocation_unit_id()) {
            continue;
        }

        let stop = decode_page_slots_to_channel(
            &page,
            cd_bit_mask,
            lob_ref,
            max_lob_bytes,
            effective_batch_bytes,
            held_by_self,
            max_rows,
            &mut emitted_rows,
            &mut batches_sent,
            &mut builder,
            budget,
            cancel,
            rt_handle,
            tx,
        )?;
        if stop {
            return Ok(());
        }
    }

    if builder.row_count() > 0 {
        let batch = builder.finish_batch()?;
        let _ = send_budgeted_batch(batch, budget, held_by_self, cancel, rt_handle, tx)?;
        batches_sent += 1;
    }

    tracing::debug!(
        table = %table_id,
        mode = "selective",
        chunks_decompressed = stats.chunks_decompressed,
        total_chunks = stats.total_chunks,
        rows = emitted_rows,
        batches = batches_sent,
        "decoded SQL Server selective backup partition"
    );

    Ok(())
}

/// Selective range-read decoder for uncompressed `TAPE` MTF backups: reads ONLY the targeted 8 KiB
/// page offsets (plus projected LOB page offsets) directly from [`BakReader`].
#[allow(clippy::too_many_arguments, clippy::too_many_lines)]
fn run_selective_uncompressed_decode(
    reader: &BakReader,
    meta: &CachedBackupMetadata,
    range: ExtentRange,
    lob_page_offsets: &[u64],
    target_aus: &HashSet<u64>,
    cd_bit_mask: &[bool],
    projected_schema: arrow_schema::SchemaRef,
    projected_cols: &[PhysicalColumn],
    max_lob_bytes: usize,
    target_batch_bytes: usize,
    channel_cap: usize,
    max_rows: Option<usize>,
    table_id: &unbak_core::TableId,
    budget: &ByteBudget,
    cancel: &tokio_util::sync::CancellationToken,
    rt_handle: &tokio::runtime::Handle,
    tx: &mpsc::Sender<CoreResult<(RecordBatch, BudgetPermit)>>,
) -> BakResult<()> {
    let (lob_buf, lob_permit) =
        read_uncompressed_lob_pages(reader, lob_page_offsets, budget, cancel, rt_handle)?;
    let lob_held = lob_permit.as_ref().map_or(0, BudgetPermit::bytes);

    let mut lob_store = LobPageStore::new();
    for raw_page in lob_buf.as_chunks::<PAGE_SIZE>().0 {
        let _ = lob_store.insert_page(raw_page.as_slice())?;
    }
    let lob_ref = (lob_store.page_count() > 0).then_some(&lob_store);

    let page_permit = acquire_cancellable_checked(budget, PAGE_SIZE, lob_held, cancel, rt_handle)?;
    let held_by_self = lob_held.saturating_add(page_permit.bytes());
    let effective_batch_bytes =
        compute_effective_batch_bytes(target_batch_bytes, budget, held_by_self, channel_cap);

    let mut page_buf = [0u8; PAGE_SIZE];
    let mut builder = ProjectedBatchBuilder::new(projected_schema, projected_cols)?;
    let mut emitted_rows = 0usize;
    let mut batches_sent = 0usize;
    let mut pages_read = 0usize;

    let fid_i16 = i16::try_from(range.file_id).map_err(|_| BakError::Overflow {
        context: "selective_file_id",
    })?;
    let start_pid = i32::try_from(range.start_extent.saturating_mul(8)).unwrap_or(0);
    let end_pid = i32::try_from(range.end_extent.saturating_mul(8)).unwrap_or(i32::MAX);
    let lower = PageId::new(fid_i16, start_pid);
    let upper = PageId::new(fid_i16, end_pid);

    for (&pid, &mtf_off) in meta.alloc_index.page_mtf_offsets.range(lower..upper) {
        if cancel.is_cancelled() {
            return Err(BakError::Core(CoreError::Cancelled));
        }
        if pid.file_id != fid_i16 {
            break;
        }
        if let Some(limit) = max_rows
            && emitted_rows >= limit
        {
            break;
        }
        reader.read_range_checked(mtf_off, &mut page_buf, "selective_uncompressed_page")?;
        pages_read += 1;

        if is_zeroed_page(&page_buf) {
            continue;
        }
        let page = Page::parse(&page_buf)?;
        let hdr = page.header();
        if hdr.page_type != PageType::Data || hdr.level != 0 {
            continue;
        }
        if !target_aus.contains(&hdr.allocation_unit_id()) {
            continue;
        }

        let stop = decode_page_slots_to_channel(
            &page,
            cd_bit_mask,
            lob_ref,
            max_lob_bytes,
            effective_batch_bytes,
            held_by_self,
            max_rows,
            &mut emitted_rows,
            &mut batches_sent,
            &mut builder,
            budget,
            cancel,
            rt_handle,
            tx,
        )?;
        if stop {
            return Ok(());
        }
    }

    if builder.row_count() > 0 {
        let batch = builder.finish_batch()?;
        let _ = send_budgeted_batch(batch, budget, held_by_self, cancel, rt_handle, tx)?;
        batches_sent += 1;
    }

    drop(page_permit);
    drop(lob_store);
    drop(lob_buf);
    drop(lob_permit);

    tracing::debug!(
        table = %table_id,
        mode = "selective_uncompressed",
        pages_read,
        rows = emitted_rows,
        batches = batches_sent,
        "decoded SQL Server uncompressed selective backup partition"
    );

    Ok(())
}

/// Streaming range-read decoder for `MSSQLBAK` v2 backups: reads and decompresses ONLY chunks in
/// `[start_block..end_block)` (plus any boundary-straddling trailing chunk and projected LOB
/// chunks) in bounded chunk windows that fit inside `budget`.
#[allow(clippy::too_many_arguments, clippy::too_many_lines)]
fn run_streaming_v2_decode(
    reader: &BakReader,
    meta: &CachedBackupMetadata,
    start_block: usize,
    end_block: usize,
    start_off: u64,
    end_off: u64,
    lob_chunks: &[usize],
    lob_page_offsets: &[u64],
    target_aus: &HashSet<u64>,
    cd_bit_mask: &[bool],
    projected_schema: arrow_schema::SchemaRef,
    projected_cols: &[PhysicalColumn],
    max_uncomp: usize,
    max_lob_bytes: usize,
    target_batch_bytes: usize,
    channel_cap: usize,
    max_rows: Option<usize>,
    table_id: &unbak_core::TableId,
    budget: &ByteBudget,
    cancel: &tokio_util::sync::CancellationToken,
    rt_handle: &tokio::runtime::Handle,
    tx: &mpsc::Sender<CoreResult<(RecordBatch, BudgetPermit)>>,
) -> BakResult<()> {
    // Targeted LOB decompression ONLY when a projected column is variable-length (ADR 0006).
    let (lob_runs, _lob_stats) = if lob_chunks.is_empty() {
        (
            Vec::new(),
            SelectiveReadStats {
                total_chunks: meta.container.chunks.len(),
                chunks_decompressed: 0,
                compressed_bytes_read: 0,
                total_compressed_bytes: 0,
            },
        )
    } else {
        decompress_selected_chunks_from_reader(
            reader,
            &meta.container,
            lob_chunks,
            max_uncomp,
            Some(budget),
            Some(cancel),
        )?
    };
    let lob_held = lob_runs
        .iter()
        .map(crate::selective::DecompressedChunkRun::permit_bytes)
        .fold(0usize, usize::saturating_add);

    let mut lob_store = LobPageStore::new();
    for &mtf_off in lob_page_offsets {
        if let Some(raw_page) = slice_page_from_runs(&lob_runs, mtf_off) {
            let _ = lob_store.insert_page(raw_page)?;
        }
    }
    let lob_ref = (lob_store.page_count() > 0).then_some(&lob_store);

    let mut builder = ProjectedBatchBuilder::new(projected_schema, projected_cols)?;
    let mut emitted_rows = 0usize;
    let mut batches_sent = 0usize;
    let mut receiver_closed = false;
    let mut cumulative_uncomp = 0usize;
    let mut xpress_decoder = XpressHuffmanDecoder::new();
    let mut zstd_decoder = None;

    let avail_for_windows = budget.capacity().saturating_sub(lob_held);
    let window_target = (avail_for_windows / 2).clamp(1, DEFAULT_STREAMING_WINDOW_BYTES);

    let mut w_start = start_block;
    while w_start < end_block && !receiver_closed {
        if cancel.is_cancelled() {
            return Err(BakError::Core(CoreError::Cancelled));
        }
        if let Some(limit) = max_rows
            && emitted_rows >= limit
        {
            break;
        }

        // Grow a bounded chunk window `[w_start..w_end)` fitting within `window_target` (always
        // advancing by at least one chunk).
        let mut w_end = w_start;
        let mut window_uncomp = 0usize;
        while w_end < end_block {
            let chunk_len = meta.container.chunks[w_end].uncompressed_len;
            let next_uncomp = window_uncomp
                .checked_add(chunk_len)
                .ok_or(BakError::Overflow {
                    context: "streaming_window_uncomp",
                })?;
            if w_end > w_start && next_uncomp > window_target {
                break;
            }
            window_uncomp = next_uncomp;
            w_end += 1;
        }

        let win_start_off = meta.container.chunks[w_start]
            .uncompressed_offset
            .max(start_off);
        let last_win_chunk = &meta.container.chunks[w_end - 1];
        let win_end_off = last_win_chunk
            .uncompressed_offset
            .checked_add(u64::try_from(last_win_chunk.uncompressed_len).unwrap_or(0))
            .ok_or(BakError::Overflow {
                context: "streaming_window_end_off",
            })?
            .min(end_off);

        let page_offsets = collect_mqda_page_offsets(&meta.mqda_spans, win_start_off, win_end_off);
        if page_offsets.is_empty() {
            w_start = w_end;
            continue;
        }

        // If the last page starting in this window straddles `win_end_off`, include trailing
        // chunk(s) covering `last_page_off + PAGE_SIZE` (normally 1 trailing chunk).
        let mut decomp_end = w_end;
        if let Some(&last_page_off) = page_offsets.last() {
            let last_page_end =
                last_page_off
                    .checked_add(PAGE_SIZE as u64)
                    .ok_or(BakError::Overflow {
                        context: "streaming_last_page_end",
                    })?;
            while decomp_end < meta.container.chunks.len() {
                let prev = &meta.container.chunks[decomp_end - 1];
                let covered_end = prev
                    .uncompressed_offset
                    .saturating_add(u64::try_from(prev.uncompressed_len).unwrap_or(0));
                if covered_end >= last_page_end {
                    break;
                }
                decomp_end += 1;
            }
        }

        let mut decomp_uncomp = 0usize;
        let mut max_payload_len = 0usize;
        let mut max_chunk_uncomp = 0usize;
        for chunk in &meta.container.chunks[w_start..decomp_end] {
            decomp_uncomp =
                decomp_uncomp
                    .checked_add(chunk.uncompressed_len)
                    .ok_or(BakError::Overflow {
                        context: "streaming_decomp_uncomp",
                    })?;
            max_payload_len = max_payload_len.max(chunk.payload_len);
            if chunk.kind == ChunkKind::Compressed {
                max_chunk_uncomp = max_chunk_uncomp.max(chunk.uncompressed_len);
            }
        }

        cumulative_uncomp =
            cumulative_uncomp
                .checked_add(window_uncomp)
                .ok_or(BakError::Overflow {
                    context: "streaming_cumulative_uncomp",
                })?;
        if cumulative_uncomp > max_uncomp || decomp_uncomp > max_uncomp {
            return Err(BakError::DecompressionBomb {
                context: "streaming_v2_window",
                actual: cumulative_uncomp.max(decomp_uncomp),
                limit: max_uncomp,
            });
        }

        let scratch_bytes =
            max_payload_len
                .checked_add(max_chunk_uncomp)
                .ok_or(BakError::Overflow {
                    context: "streaming_scratch_bytes",
                })?;
        let total_window_and_scratch =
            decomp_uncomp
                .checked_add(scratch_bytes)
                .ok_or(BakError::Overflow {
                    context: "streaming_window_plus_scratch",
                })?;

        let mut window_permit = acquire_cancellable_checked(
            budget,
            total_window_and_scratch,
            lob_held,
            cancel,
            rt_handle,
        )?;
        let mut comp_scratch = Vec::with_capacity(max_payload_len);
        let mut uncomp_scratch = Vec::with_capacity(max_chunk_uncomp);
        let mut window_buf = Vec::with_capacity(decomp_uncomp);

        meta.container.decompress_chunk_range_from_reader(
            reader,
            w_start,
            decomp_end,
            decomp_uncomp,
            &mut xpress_decoder,
            &mut zstd_decoder,
            &mut comp_scratch,
            &mut uncomp_scratch,
            &mut window_buf,
            Some(cancel),
        )?;

        // Release temporary compressed read and decompression scratch buffers immediately.
        drop(comp_scratch);
        drop(uncomp_scratch);
        if scratch_bytes > 0 {
            window_permit.release(scratch_bytes)?;
        }

        let held_by_self = lob_held.saturating_add(window_permit.bytes());
        let effective_batch_bytes =
            compute_effective_batch_bytes(target_batch_bytes, budget, held_by_self, channel_cap);
        let buf_base_off = meta.container.chunks[w_start].uncompressed_offset;

        for page_mtf_offset in page_offsets {
            if cancel.is_cancelled() {
                return Err(BakError::Core(CoreError::Cancelled));
            }
            if let Some(limit) = max_rows
                && emitted_rows >= limit
            {
                break;
            }
            let rel_start =
                usize::try_from(page_mtf_offset.saturating_sub(buf_base_off)).map_err(|_| {
                    BakError::Overflow {
                        context: "streaming_page_rel_start",
                    }
                })?;
            let rel_end = rel_start.checked_add(PAGE_SIZE).ok_or(BakError::Overflow {
                context: "streaming_page_rel_end",
            })?;
            let Some(raw_page) = window_buf.get(rel_start..rel_end) else {
                continue;
            };
            if is_zeroed_page(raw_page) {
                continue;
            }
            let page = Page::parse(raw_page)?;
            let hdr = page.header();
            if hdr.page_type != PageType::Data || hdr.level != 0 {
                continue;
            }
            if !target_aus.contains(&hdr.allocation_unit_id()) {
                continue;
            }

            if decode_page_slots_to_channel(
                &page,
                cd_bit_mask,
                lob_ref,
                max_lob_bytes,
                effective_batch_bytes,
                held_by_self,
                max_rows,
                &mut emitted_rows,
                &mut batches_sent,
                &mut builder,
                budget,
                cancel,
                rt_handle,
                tx,
            )? {
                receiver_closed = true;
                break;
            }
        }

        drop(window_buf);
        drop(window_permit);
        w_start = w_end;
    }

    if !receiver_closed && builder.row_count() > 0 {
        let batch = builder.finish_batch()?;
        let _ = send_budgeted_batch(batch, budget, lob_held, cancel, rt_handle, tx)?;
        batches_sent += 1;
    }

    tracing::debug!(
        table = %table_id,
        mode = "streaming_v2",
        start_block,
        end_block,
        rows = emitted_rows,
        batches = batches_sent,
        "decoded SQL Server streaming backup partition"
    );

    Ok(())
}

/// Streaming range-read decoder for uncompressed `TAPE` MTF backups: reads `MQDA` pages in
/// `[start_off, end_off)` in bounded `ByteBudget`-accounted windows, stopping immediately at
/// `end_off`, `max_rows`, or when the receiver closes.
#[allow(clippy::too_many_arguments, clippy::too_many_lines)]
fn run_streaming_uncompressed_decode(
    reader: &BakReader,
    meta: &CachedBackupMetadata,
    start_off: u64,
    end_off: u64,
    lob_page_offsets: &[u64],
    target_aus: &HashSet<u64>,
    cd_bit_mask: &[bool],
    projected_schema: arrow_schema::SchemaRef,
    projected_cols: &[PhysicalColumn],
    max_lob_bytes: usize,
    target_batch_bytes: usize,
    channel_cap: usize,
    max_rows: Option<usize>,
    table_id: &unbak_core::TableId,
    budget: &ByteBudget,
    cancel: &tokio_util::sync::CancellationToken,
    rt_handle: &tokio::runtime::Handle,
    tx: &mpsc::Sender<CoreResult<(RecordBatch, BudgetPermit)>>,
) -> BakResult<()> {
    let (lob_buf, lob_permit) =
        read_uncompressed_lob_pages(reader, lob_page_offsets, budget, cancel, rt_handle)?;
    let lob_held = lob_permit.as_ref().map_or(0, BudgetPermit::bytes);

    let mut lob_store = LobPageStore::new();
    for raw_page in lob_buf.as_chunks::<PAGE_SIZE>().0 {
        let _ = lob_store.insert_page(raw_page.as_slice())?;
    }
    let lob_ref = (lob_store.page_count() > 0).then_some(&lob_store);

    let avail = budget.capacity().saturating_sub(lob_held);
    let max_window_pages =
        ((avail / 2).min(DEFAULT_UNCOMPRESSED_READ_WINDOW_BYTES) / PAGE_SIZE).max(1);

    let mut builder = ProjectedBatchBuilder::new(projected_schema, projected_cols)?;
    let mut emitted_rows = 0usize;
    let mut batches_sent = 0usize;
    let mut receiver_closed = false;

    let page_sz_u64 = PAGE_SIZE as u64;

    'spans: for &(span_start, span_end) in &meta.mqda_spans {
        if span_end <= start_off {
            continue;
        }
        if span_start >= end_off {
            break;
        }
        let mut cur_off = if start_off <= span_start {
            span_start
        } else {
            let delta = start_off - span_start;
            let skip = delta.div_ceil(page_sz_u64);
            span_start.saturating_add(skip.saturating_mul(page_sz_u64))
        };
        let span_limit = span_end.min(end_off);

        while cur_off < span_limit && !receiver_closed {
            if cancel.is_cancelled() {
                return Err(BakError::Core(CoreError::Cancelled));
            }
            if let Some(limit) = max_rows
                && emitted_rows >= limit
            {
                break 'spans;
            }

            let remaining_pages = usize::try_from((span_limit - cur_off) / page_sz_u64)
                .unwrap_or(max_window_pages)
                .max(1);
            let pages_this_read = remaining_pages.min(max_window_pages);
            let read_bytes = pages_this_read * PAGE_SIZE;

            let win_permit =
                acquire_cancellable_checked(budget, read_bytes, lob_held, cancel, rt_handle)?;
            let mut win_buf = vec![0u8; read_bytes];
            reader.read_range_checked(cur_off, &mut win_buf, "streaming_uncompressed_window")?;

            let held_by_self = lob_held.saturating_add(win_permit.bytes());
            let effective_batch_bytes = compute_effective_batch_bytes(
                target_batch_bytes,
                budget,
                held_by_self,
                channel_cap,
            );

            for raw_page in win_buf.as_chunks::<PAGE_SIZE>().0 {
                let raw_page = raw_page.as_slice();
                if cancel.is_cancelled() {
                    return Err(BakError::Core(CoreError::Cancelled));
                }
                if let Some(limit) = max_rows
                    && emitted_rows >= limit
                {
                    drop(win_buf);
                    drop(win_permit);
                    break 'spans;
                }
                if is_zeroed_page(raw_page) {
                    continue;
                }
                let page = Page::parse(raw_page)?;
                let hdr = page.header();
                if hdr.page_type != PageType::Data || hdr.level != 0 {
                    continue;
                }
                if !target_aus.contains(&hdr.allocation_unit_id()) {
                    continue;
                }

                if decode_page_slots_to_channel(
                    &page,
                    cd_bit_mask,
                    lob_ref,
                    max_lob_bytes,
                    effective_batch_bytes,
                    held_by_self,
                    max_rows,
                    &mut emitted_rows,
                    &mut batches_sent,
                    &mut builder,
                    budget,
                    cancel,
                    rt_handle,
                    tx,
                )? {
                    receiver_closed = true;
                    break;
                }
            }

            drop(win_buf);
            drop(win_permit);
            cur_off = cur_off.saturating_add(u64::try_from(read_bytes).unwrap_or(u64::MAX));
        }
    }

    if !receiver_closed && builder.row_count() > 0 {
        let batch = builder.finish_batch()?;
        let _ = send_budgeted_batch(batch, budget, lob_held, cancel, rt_handle, tx)?;
        batches_sent += 1;
    }

    drop(lob_store);
    drop(lob_buf);
    drop(lob_permit);

    tracing::debug!(
        table = %table_id,
        mode = "streaming_uncompressed",
        rows = emitted_rows,
        batches = batches_sent,
        "decoded SQL Server uncompressed streaming backup partition"
    );

    Ok(())
}

/// Decode live records (uncompressed or `ROW`-compressed `CD`) on `page` into `builder`,
/// flushing batches over `tx` whenever `builder.estimated_bytes() >= effective_batch_bytes`.
///
/// Returns `Ok(true)` if the stream consumer dropped its receiver and decoding should halt.
#[allow(clippy::too_many_arguments)]
fn decode_page_slots_to_channel(
    page: &Page<'_>,
    cd_bit_mask: &[bool],
    lob_store: Option<&LobPageStore<'_>>,
    max_lob_bytes: usize,
    effective_batch_bytes: usize,
    held_by_self: usize,
    max_rows: Option<usize>,
    emitted_rows: &mut usize,
    batches_sent: &mut usize,
    builder: &mut ProjectedBatchBuilder,
    budget: &ByteBudget,
    cancel: &tokio_util::sync::CancellationToken,
    rt_handle: &tokio::runtime::Handle,
    tx: &mpsc::Sender<CoreResult<(RecordBatch, BudgetPermit)>>,
) -> BakResult<bool> {
    let hdr = page.header();
    let page_ci = if is_page_compressed(page) {
        Some(PageCompressionInfo::parse(page, cd_bit_mask)?)
    } else {
        None
    };
    let start_slot: u16 = u16::from(page_ci.is_some());

    for slot in start_slot..hdr.slot_count {
        if let Some(limit) = max_rows
            && *emitted_rows >= limit
        {
            break;
        }
        let Some(rec_slice) = page.record_slice(slot)? else {
            continue;
        };

        if let Some(ci) = page_ci.as_ref() {
            let cd = parse_cd_record_page(rec_slice, cd_bit_mask, hdr.file_id, hdr.page_id, slot)?;
            if !cd.is_live_data() {
                continue;
            }
            builder.append_page_cd_record_with_lob(
                &cd,
                ci,
                lob_store,
                max_lob_bytes,
                Some(budget),
            )?;
        } else if is_cd_record(rec_slice) {
            let cd = parse_cd_record(rec_slice, cd_bit_mask, hdr.file_id, hdr.page_id, slot)?;
            if !cd.is_live_data() {
                continue;
            }
            builder.append_cd_record_with_lob(&cd, lob_store, max_lob_bytes, Some(budget))?;
        } else {
            let rec = parse_record(rec_slice, hdr.file_id, hdr.page_id, slot)?;
            if !rec.record_type().is_live_data() {
                continue;
            }
            builder.append_record_with_lob(&rec, lob_store, max_lob_bytes, Some(budget))?;
        }

        *emitted_rows += 1;

        if builder.estimated_bytes() >= effective_batch_bytes {
            let batch = builder.finish_batch()?;
            if !send_budgeted_batch(batch, budget, held_by_self, cancel, rt_handle, tx)? {
                return Ok(true);
            }
            *batches_sent += 1;
        }
    }
    Ok(false)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SendOutcome {
    Sent,
    Closed,
    Cancelled,
}

fn send_cancellable<T>(
    rt_handle: &tokio::runtime::Handle,
    tx: &mpsc::Sender<T>,
    cancel: &tokio_util::sync::CancellationToken,
    item: T,
) -> SendOutcome {
    if cancel.is_cancelled() {
        return SendOutcome::Cancelled;
    }
    rt_handle.block_on(async {
        tokio::select! {
            biased;
            () = cancel.cancelled() => SendOutcome::Cancelled,
            res = tx.send(item) => {
                if res.is_ok() {
                    SendOutcome::Sent
                } else {
                    SendOutcome::Closed
                }
            }
        }
    })
}

fn forward_stream_error(
    rt_handle: &tokio::runtime::Handle,
    tx: &mpsc::Sender<CoreResult<(RecordBatch, BudgetPermit)>>,
    cancel: &tokio_util::sync::CancellationToken,
    err: CoreError,
) {
    if cancel.is_cancelled() {
        // Never block when already cancelled; deliver error if capacity exists, then drop permits.
        let _ = tx.try_send(Err(err));
    } else {
        let _ = send_cancellable(rt_handle, tx, cancel, Err(err));
    }
}

/// Acquire a per-batch [`BudgetPermit`] (failing fast rather than self-deadlocking when
/// `batch_bytes > budget.capacity() - held_by_self`) and transmit `(batch, permit)` over the
/// bounded channel while cooperatively observing `cancel`.
///
/// Returns `Ok(false)` if the stream receiver was dropped.
fn send_budgeted_batch(
    batch: RecordBatch,
    budget: &ByteBudget,
    held_by_self: usize,
    cancel: &tokio_util::sync::CancellationToken,
    rt_handle: &tokio::runtime::Handle,
    tx: &mpsc::Sender<CoreResult<(RecordBatch, BudgetPermit)>>,
) -> BakResult<bool> {
    let batch_bytes = batch.get_array_memory_size();
    let max_acquirable = budget.capacity().saturating_sub(held_by_self);
    if batch_bytes > max_acquirable {
        return Err(BakError::Core(CoreError::BudgetExceeded {
            requested: batch_bytes.saturating_add(held_by_self),
            capacity: budget.capacity(),
        }));
    }
    let permit = rt_handle
        .block_on(budget.acquire_cancellable(batch_bytes, cancel))
        .map_err(BakError::Core)?;
    match send_cancellable(rt_handle, tx, cancel, Ok((batch, permit))) {
        SendOutcome::Sent => Ok(true),
        SendOutcome::Closed => Ok(false),
        SendOutcome::Cancelled => Err(BakError::Core(CoreError::Cancelled)),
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

/// Core synchronous table decode loop used by benchmarks and standalone decoding helpers.
///
/// Routes only data pages belonging to `table_id`'s `IN_ROW_DATA` allocation units, decodes both
/// uncompressed and `ROW`-compressed (`CD`) records, resolves projected row-overflow/LOB columns,
/// and decodes strictly the projected columns in `projection` order (ADR 0006).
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

#[allow(clippy::too_many_arguments, clippy::too_many_lines)]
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
    let cd_bit_mask = layout.cd_bit_column_mask();

    let has_projected_var = projected_cols.iter().any(|c| c.leaf_offset < 0);
    let mut lob_store = LobPageStore::new();
    if has_projected_var {
        iter_mqda_pages_with_offsets(mtf_bytes, |_off, raw_page| {
            let _ = lob_store.insert_page(raw_page)?;
            Ok(ControlFlow::Continue(()))
        })?;
    }
    let lob_ref = (lob_store.page_count() > 0).then_some(&lob_store);

    let mut builder = ProjectedBatchBuilder::new(projected_schema, &projected_cols)?;
    let mut batches = Vec::new();
    let mut emitted_rows = 0usize;

    iter_mqda_pages_with_offsets(mtf_bytes, |page_mtf_offset, raw_page| {
        if cancel.is_cancelled() {
            return Err(BakError::Core(CoreError::Cancelled));
        }
        if let Some((start_off, end_off)) = mtf_byte_range {
            if page_mtf_offset >= end_off {
                return Ok(ControlFlow::Break(()));
            }
            if page_mtf_offset < start_off {
                return Ok(ControlFlow::Continue(()));
            }
        }
        if let Some(limit) = max_rows
            && emitted_rows >= limit
        {
            return Ok(ControlFlow::Break(()));
        }
        if raw_page.len() != PAGE_SIZE || is_zeroed_page(raw_page) {
            return Ok(ControlFlow::Continue(()));
        }

        let page = Page::parse(raw_page)?;
        let hdr = page.header();
        if hdr.page_type != PageType::Data || hdr.level != 0 {
            return Ok(ControlFlow::Continue(()));
        }
        if !target_aus.contains(&hdr.allocation_unit_id()) {
            return Ok(ControlFlow::Continue(()));
        }

        let page_ci = if is_page_compressed(&page) {
            Some(PageCompressionInfo::parse(&page, &cd_bit_mask)?)
        } else {
            None
        };
        let start_slot: u16 = u16::from(page_ci.is_some());

        for slot in start_slot..hdr.slot_count {
            if let Some(limit) = max_rows
                && emitted_rows >= limit
            {
                break;
            }
            let Some(rec_slice) = page.record_slice(slot)? else {
                continue;
            };
            if let Some(ci) = page_ci.as_ref() {
                let cd =
                    parse_cd_record_page(rec_slice, &cd_bit_mask, hdr.file_id, hdr.page_id, slot)?;
                if !cd.is_live_data() {
                    continue;
                }
                builder.append_page_cd_record_with_lob(
                    &cd,
                    ci,
                    lob_ref,
                    DEFAULT_MAX_LOB_BYTES,
                    None,
                )?;
            } else if is_cd_record(rec_slice) {
                let cd = parse_cd_record(rec_slice, &cd_bit_mask, hdr.file_id, hdr.page_id, slot)?;
                if !cd.is_live_data() {
                    continue;
                }
                builder.append_cd_record_with_lob(&cd, lob_ref, DEFAULT_MAX_LOB_BYTES, None)?;
            } else {
                let rec = parse_record(rec_slice, hdr.file_id, hdr.page_id, slot)?;
                if !rec.record_type().is_live_data() {
                    continue;
                }
                builder.append_record_with_lob(&rec, lob_ref, DEFAULT_MAX_LOB_BYTES, None)?;
            }
            emitted_rows += 1;

            if builder.estimated_bytes() >= target_batch_bytes {
                batches.push(builder.finish_batch()?);
            }
        }

        if let Some(limit) = max_rows
            && emitted_rows >= limit
        {
            return Ok(ControlFlow::Break(()));
        }

        Ok(ControlFlow::Continue(()))
    })?;

    if builder.row_count() > 0 {
        batches.push(builder.finish_batch()?);
    }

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
            selective_read: true,
            columnstore: true,
            incremental: false,
        }
    }

    async fn discover(&self, ctx: &Ctx) -> CoreResult<Catalog> {
        let meta = self.ensure_metadata(ctx).await?;

        tracing::debug!(
            database = meta
                .discovered
                .catalog
                .database_name
                .as_deref()
                .unwrap_or("<unknown>"),
            tables = meta.discovered.catalog.tables.len(),
            fuzzy_pages = meta.fuzzy_report.pages_modified_during_backup,
            "discovered SQL Server backup catalog"
        );

        Ok(meta.discovered.catalog.clone())
    }

    async fn sample(&self, ctx: &Ctx, req: SampleRequest) -> CoreResult<SendableBatchStream> {
        let sel = Selection::new(req.table, req.projection);
        self.stream_table_batches(ctx, &sel, None, Some(req.max_rows))
            .await
    }

    #[allow(clippy::too_many_lines, clippy::cast_precision_loss)]
    async fn plan(&self, ctx: &Ctx, sel: &Selection) -> CoreResult<ReadPlan> {
        let meta = self.ensure_metadata(ctx).await?;

        let table_meta = meta.discovered.catalog.table(&sel.table).ok_or_else(|| {
            CoreError::from(BakError::UnknownTable {
                table: sel.table.to_string(),
            })
        })?;
        let layout = meta.discovered.layouts.get(&sel.table).ok_or_else(|| {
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
        if meta.fuzzy_report.affected_tables.contains(&sel.table) {
            warnings.push(format!(
                "fuzzy backup detected: {} pages modified after checkpoint LSN during backup",
                meta.fuzzy_report.pages_modified_during_backup
            ));
        }

        // Evaluate IAM + PFS selective extent plan for the requested table.
        let target_aus: HashSet<u64> = layout.allocation_unit_ids.iter().copied().collect();
        let page_set = meta.alloc_index.page_set_for_aus(&target_aus);
        let extent_ranges = page_set.extent_ranges(self.config.extents_per_selective_partition);

        let use_selective = match self.config.read_mode {
            Some(ReadMode::Selective) => !extent_ranges.is_empty(),
            Some(ReadMode::Streaming | ReadMode::Columnstore) => false,
            None => {
                if matches!(meta.container.format, ContainerFormat::MssqlBakV2 { .. })
                    && !extent_ranges.is_empty()
                    && !meta.container.chunks.is_empty()
                    && self.config.chunks_per_partition == DEFAULT_CHUNKS_PER_PARTITION
                {
                    let mut unique_chunks = BTreeSet::new();
                    for &range in &extent_ranges {
                        for c in meta
                            .alloc_index
                            .chunks_for_extent_range(&meta.container, range)
                        {
                            unique_chunks.insert(c);
                        }
                    }
                    let frac = unique_chunks.len() as f64 / meta.container.chunks.len() as f64;
                    !unique_chunks.is_empty() && frac <= self.config.selective_max_chunk_fraction
                } else {
                    false
                }
            }
        };

        if use_selective {
            let mut partitions = Vec::with_capacity(extent_ranges.len());
            let mut all_unique_chunks = BTreeSet::new();

            for range in extent_ranges {
                let spec = PartitionSpec::Selective {
                    file_id: range.file_id,
                    start_extent: range.start_extent,
                    end_extent: range.end_extent,
                };
                let est_bytes = match meta.container.format {
                    ContainerFormat::MssqlBakV2 { .. } => {
                        let chunks = meta
                            .alloc_index
                            .chunks_for_extent_range(&meta.container, range);
                        let mut sum = 0u64;
                        for c_idx in chunks {
                            all_unique_chunks.insert(c_idx);
                            if let Some(c) = meta.container.chunks.get(c_idx) {
                                sum = sum.saturating_add(u64::try_from(c.payload_len).unwrap_or(0));
                            }
                        }
                        sum
                    }
                    ContainerFormat::MtfUncompressed => range
                        .end_extent
                        .saturating_sub(range.start_extent)
                        .saturating_mul(8)
                        .saturating_mul(PAGE_SIZE as u64),
                };

                partitions.push(Partition::new(
                    self.kind(),
                    resolved_sel.clone(),
                    spec,
                    Some(est_bytes),
                ));
            }

            let estimated_bytes = match meta.container.format {
                ContainerFormat::MssqlBakV2 { .. } => all_unique_chunks
                    .iter()
                    .filter_map(|&idx| meta.container.chunks.get(idx))
                    .map(|c| u64::try_from(c.payload_len).unwrap_or(0))
                    .fold(0u64, u64::saturating_add),
                ContainerFormat::MtfUncompressed => u64::try_from(page_set.len())
                    .unwrap_or(0)
                    .saturating_mul(PAGE_SIZE as u64),
            };

            return Ok(ReadPlan {
                mode: ReadMode::Selective,
                partitions,
                estimated_bytes: Some(estimated_bytes),
                estimated_rows: table_meta.estimated_rows,
                warnings,
            });
        }

        // Deterministic streaming partition boundaries (ADR 0010).
        let partitions = match meta.container.format {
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
                    Some(meta.container.total_uncompressed_bytes),
                )]
            }
            ContainerFormat::MssqlBakV2 { .. } => {
                let total_chunks = meta.container.chunks.len();
                let step = self.config.chunks_per_partition.max(1);
                let mut parts = Vec::new();
                let mut start = 0usize;
                while start < total_chunks {
                    let end = start.saturating_add(step).min(total_chunks);
                    let est_bytes: u64 = meta.container.chunks[start..end]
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
            estimated_bytes: Some(meta.container.total_uncompressed_bytes),
            estimated_rows: table_meta.estimated_rows,
            warnings,
        })
    }

    async fn read(&self, ctx: &Ctx, part: &Partition) -> CoreResult<SendableBatchStream> {
        self.stream_table_batches(ctx, &part.selection, Some(&part.spec), None)
            .await
    }
}

/// Stream decoded [`RecordBatch`] values from a bounded `tokio::sync::mpsc` channel while holding
/// each batch's [`BudgetPermit`] until the consumer advances to the next batch (or drops the
/// stream), providing end-to-end backpressure and flat worker memory (G3).
fn channel_batch_stream(
    rx: mpsc::Receiver<CoreResult<(RecordBatch, BudgetPermit)>>,
) -> SendableBatchStream {
    let s = stream::unfold(
        (rx, None::<BudgetPermit>),
        |(mut rx, prev_permit)| async move {
            // Release the previous batch's ByteBudget permit before awaiting the next batch.
            drop(prev_permit);
            match rx.recv().await {
                Some(Ok((batch, permit))) => Some((Ok(batch), (rx, Some(permit)))),
                Some(Err(err)) => Some((Err(err), (rx, None))),
                None => None,
            }
        },
    );
    Box::pin(s)
}
