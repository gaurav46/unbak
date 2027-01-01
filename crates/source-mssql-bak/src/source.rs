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

use std::cmp::Reverse;
use std::collections::{BTreeMap, BinaryHeap, HashMap, HashSet};
use std::ops::{ControlFlow, Range};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use arrow_array::RecordBatch;
use async_trait::async_trait;
use futures::stream;
use tokio::sync::{OnceCell, mpsc};
use tokio_util::sync::CancellationToken;
use unbak_core::channel::{SendOutcome, send_cancellable_blocking};
use unbak_core::{
    BudgetPermit, ByteBudget, Catalog, Ctx, Error as CoreError, Partition, PartitionSpec,
    Projection, ReadMode, ReadPlan, Result as CoreResult, SampleRequest, Selection,
    SendableBatchStream, Source, SourceCaps,
};

use crate::arrow_builder::ProjectedBatchBuilder;
use crate::catalog::{
    CatalogAccumulator, DiscoveredBackup, PhysicalColumn, SkippedColumn, SkippedColumnReason,
    TablePhysicalLayout,
};
use crate::container::{
    BakContainer, ChunkKind, CompressedChunkDesc, ContainerFormat,
    DEFAULT_COALESCED_CHUNK_SPAN_BYTES, MAX_TOTAL_UNCOMPRESSED_BYTES,
    coalesced_chunk_scratch_bytes, container_header_window_bytes,
};
use crate::error::{BakError, BakResult};
use crate::fuzzy::{FuzzyBackupReport, StreamingFuzzyLsnAccumulator};
use crate::lob::{
    DEFAULT_MAX_LOB_BYTES, LazyLobPageFetcher, LobAddress, LobPageLocation, LobPageLruCache,
    LobStoreRef,
};
use crate::mtf::{MTF_CARRY_BUFFER_BYTES, MtfStreamParser};
use crate::page::{PAGE_SIZE, Page, PageType, has_formatted_header, is_zeroed_page};
use crate::page_compression::{PageCompressionInfoRef, is_page_compressed};
use crate::reader::{
    BakReadAt, BakReader, ReadRange, max_coalesced_span_len_by, next_coalesced_span_by,
};
use crate::record::parse_record;
use crate::record_cd::{
    CdRecordScratch, is_cd_record, parse_cd_record_into, parse_cd_record_page_into,
};
use crate::selective::{
    AllocationIndex, AllocationIndexBuilder, DecompressedChunkRun, ExtentRange, PageId,
    SelectedChunksPlan, SelectiveDecompressScratch, SelectiveReadStats,
    chunk_range_overlapping_page_with_hint, decompress_selected_chunks_with_permit,
    geometric_target_capacity, plan_selected_chunk_runs, slice_page_from_runs,
};
use crate::xpress::XpressHuffmanDecoder;
use crate::zstd_codec::ZstdChunkDecoder;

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

/// Default maximum memory reserved for the partition-local LRU cache of 8 KiB LOB pages (4 MiB).
const DEFAULT_LOB_CACHE_BYTES: usize = 4 * 1024 * 1024;

/// Maximum inter-page byte gap bridged when coalescing uncompressed 8 KiB page reads (0 bytes:
/// strictly contiguous pages only so unallocated or foreign-table pages are never read).
const MAX_PAGE_COALESCE_GAP_BYTES: u64 = 0;

/// Default upper bound on a single coalesced uncompressed 8 KiB page span read (64 KiB = 1 extent).
const DEFAULT_COALESCED_PAGE_SPAN_BYTES: usize = 8 * PAGE_SIZE;

/// Maximum number of leaf `PageType::Data` MTF page offsets retained per allocation unit in
/// `CachedBackupMetadata` for fast `sample()` startup. Tables with more leaf pages set
/// `SampleAuOffsets::truncated = true` and seamlessly resume via `AllocationIndex` selective
/// ranges or streaming fallback if `max_rows` exceeds the cached prefix.
const DEFAULT_SAMPLE_PREFIX_PAGES_PER_AU: usize = 64;

/// Fixed per-AU offset vector growth increment (elements) for deterministic `ByteBudget`
/// pre-reservation during metadata scanning.
const SAMPLE_OFFSET_CHUNK: usize = 8;

/// Conservative `ByteBudget` charge per newly tracked allocation unit in
/// `data_page_offsets_by_au` (key + `SampleAuOffsets` value + hash table overhead).
const SAMPLE_AU_ENTRY_BYTES: usize = 64;

/// Worst-case `ByteBudget` growth in `data_page_offsets_by_au` for a single observed page.
const SAMPLE_MAX_BYTES_PER_PAGE: usize =
    SAMPLE_AU_ENTRY_BYTES + SAMPLE_OFFSET_CHUNK * std::mem::size_of::<u64>();

/// Upper bound on remaining selective continuation pages materialized in memory when a truncated
/// AU exhausts its sample prefix; larger tables fall back to bounded streaming.
const MAX_SELECTIVE_SAMPLE_CONTINUATION_PAGES: usize = 16_384;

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
    /// Upper bound in bytes for the partition-local bounded LRU cache of 8 KiB LOB pages.
    pub lob_cache_bytes: usize,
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
            lob_cache_bytes: DEFAULT_LOB_CACHE_BYTES,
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

/// Bounded prefix of leaf `PageType::Data` (`level == 0`) MTF offsets for a single allocation unit
/// collected during metadata scanning.
#[derive(Debug, Default, Clone)]
struct SampleAuOffsets {
    offsets: Vec<u64>,
    truncated: bool,
}

/// Immutable metadata snapshot derived solely from the backup input bytes (ADR 0010).
#[derive(Debug)]
struct CachedBackupMetadata {
    container: BakContainer,
    discovered: DiscoveredBackup,
    alloc_index: AllocationIndex,
    /// Coalesced sorted `(pages_start, pages_end)` logical MTF byte spans of all 8 KiB `MQDA` pages.
    mqda_spans: Vec<(u64, u64)>,
    /// Bounded prefix of leaf `PageType::Data` (`level == 0`) MTF page offsets per allocation unit
    /// in MTF stream order, with truncation flags for continuation past the prefix.
    data_page_offsets_by_au: HashMap<u64, SampleAuOffsets>,
    /// Compact sorted, deduplicated `(PageId, LobPageLocation)` index for lazy on-demand
    /// LOB resolution with ADR 0006 cross-table isolation.
    lob_page_locations: Vec<(PageId, LobPageLocation)>,
    /// Maximum compressed payload length across `ChunkKind::Compressed` v2 chunks (0 for MTF).
    v2_max_comp_payload: usize,
    /// Maximum uncompressed output length across all v2 chunks (0 for MTF).
    v2_max_chunk_uncomp: usize,
    /// Total compressed payload bytes across non-`ChunkKind::Sfmb` v2 chunks (0 for MTF).
    v2_total_compressed_bytes: u64,
    fuzzy_report: FuzzyBackupReport,
}

impl CachedBackupMetadata {
    fn v2_lob_decomp_scratch_bytes(&self) -> usize {
        self.v2_max_comp_payload
            .saturating_add(self.v2_max_chunk_uncomp)
    }

    fn lob_page_location(&self, pid: PageId) -> Option<LobPageLocation> {
        self.lob_page_locations
            .binary_search_by_key(&pid, |&(p, _)| p)
            .ok()
            .map(|idx| self.lob_page_locations[idx].1)
    }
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
    #[cfg(any(test, feature = "test-support"))]
    pub async fn selective_read_stats(
        &self,
        ctx: &Ctx,
        part: &Partition,
    ) -> CoreResult<SelectiveReadStats> {
        if ctx.is_cancelled() {
            return Err(CoreError::Cancelled);
        }
        let meta = self.ensure_metadata(ctx).await?;
        let spec = part.spec.clone();
        let cancel = ctx.cancel().clone();

        tokio::task::spawn_blocking(move || -> CoreResult<SelectiveReadStats> {
            if cancel.is_cancelled() {
                return Err(CoreError::Cancelled);
            }
            let total_chunks = meta.container.chunks.len();
            let total_compressed_bytes: u64 = meta
                .container
                .chunks
                .iter()
                .map(|c| u64::try_from(c.payload_len).unwrap_or(0))
                .fold(0u64, u64::saturating_add);

            let chunk_indices = match spec {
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
                    meta.alloc_index.chunks_for_extent_range_cancellable(
                        &meta.container,
                        range,
                        Some(&cancel),
                    )?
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

            if cancel.is_cancelled() {
                return Err(CoreError::Cancelled);
            }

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
        })
        .await
        .map_err(|_| {
            CoreError::transient("source_mssql_bak", "selective read stats task aborted")
        })?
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

    /// Index the container and perform a single-pass, bounded-window MTF metadata scan and
    /// finalization backed by [`BakReader`], executing Phase 2 window scanning and Phase 3
    /// finalization in one blocking task with reused scratch/window buffers, strict `ByteBudget`
    /// accounting, and cooperative cancellation.
    async fn scan_metadata_windowed(&self, ctx: &Ctx) -> CoreResult<CachedBackupMetadata> {
        if ctx.is_cancelled() {
            return Err(CoreError::Cancelled);
        }

        let reader = Arc::new(self.open_reader(ctx).await?);

        // Phase 1: Index container headers (`TAPE` or `MSSQLBAK` v2 via a bounded sliding window).
        let header_buf_bytes = container_header_window_bytes(reader.len());
        let header_permit = ctx
            .budget()
            .acquire_cancellable(header_buf_bytes, ctx.cancel())
            .await?;
        let reader_for_hdr = Arc::clone(&reader);
        let cancel_for_hdr = ctx.cancel().clone();
        let budget_for_hdr = Arc::clone(ctx.budget());
        let rt_for_hdr = tokio::runtime::Handle::current();
        let (container, chunk_permit) = tokio::task::spawn_blocking(move || {
            let _permit = header_permit;
            BakContainer::parse_from_reader_budgeted(
                reader_for_hdr.as_ref(),
                &cancel_for_hdr,
                &budget_for_hdr,
                &rt_for_hdr,
            )
        })
        .await
        .map_err(|_| CoreError::transient("source_mssql_bak", "container parse task aborted"))?
        .map_err(CoreError::from)?;

        if ctx.is_cancelled() {
            return Err(CoreError::Cancelled);
        }

        let rt_handle = tokio::runtime::Handle::current();
        let budget = Arc::clone(ctx.budget());
        let cancel = ctx.cancel().clone();
        let max_uncompressed_bytes = self.config.max_uncompressed_bytes;

        tokio::task::spawn_blocking(move || -> BakResult<CachedBackupMetadata> {
            if cancel.is_cancelled() {
                return Err(BakError::Core(CoreError::Cancelled));
            }

            let mut scan_state = Box::new(MetadataScanState::new(Arc::clone(&budget)));
            if let Some(permit) = chunk_permit {
                scan_state.acc.merge_permit(permit)?;
            }
            let rt = MetadataScanRuntime {
                budget: budget.as_ref(),
                rt_handle: &rt_handle,
                cancel: &cancel,
            };

            // Phase 2: Stream MTF windows through the incremental parser into fused page
            // accumulators, reusing scratch/window buffers across windows and dropping all
            // window buffers and permits before Phase 3 finalization.
            match container.format {
                ContainerFormat::MssqlBakV2 { algorithm, .. } => {
                    scan_metadata_v2_windows(
                        reader.as_ref(),
                        &container,
                        algorithm.max_chunk_output(),
                        max_uncompressed_bytes,
                        &rt,
                        &mut scan_state,
                    )?;
                }
                ContainerFormat::MtfUncompressed => {
                    scan_metadata_uncompressed_windows(reader.as_ref(), &rt, &mut scan_state)?;
                }
            }

            if cancel.is_cancelled() {
                return Err(BakError::Core(CoreError::Cancelled));
            }

            // Phase 3: Finalize MTF framing and resolve catalog, fuzzy report, and allocation
            // index on this blocking thread after all scratch/window buffers and permits are
            // released.
            let state = *scan_state;
            state.mtf_parser.finish()?;
            state.acc.finish(container)
        })
        .await
        .map_err(|_| CoreError::transient("source_mssql_bak", "metadata scan task aborted"))?
        .map_err(CoreError::from)
    }

    /// Discover and cache immutable catalog, IAM/PFS allocation index, and fuzzy-LSN metadata.
    async fn ensure_metadata(&self, ctx: &Ctx) -> CoreResult<Arc<CachedBackupMetadata>> {
        if ctx.is_cancelled() {
            return Err(CoreError::Cancelled);
        }
        let cached = self
            .metadata_cache
            .get_or_try_init(|| async {
                let meta = self.scan_metadata_windowed(ctx).await?;
                Ok::<Arc<CachedBackupMetadata>, CoreError>(Arc::new(meta))
            })
            .await?;

        Ok(Arc::clone(cached))
    }

    /// Stream projected Arrow [`RecordBatch`]es through a bounded `tokio::sync::mpsc` channel
    /// with per-batch [`BudgetPermit`] handoff and true end-to-end backpressure (G3).
    #[expect(clippy::too_many_lines)]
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
        if layout.data_compressed {
            // A sample may be empty, so one such table does not stop the rest from being profiled.
            if max_rows.is_some() {
                tracing::warn!(
                    object_id = layout.object_id,
                    "table is compressed and cannot be decoded; returning an empty sample"
                );
                return Ok(Box::pin(stream::empty()));
            }
            return Err(compressed_table_error());
        }

        let channel_cap = self.config.channel_capacity.max(1);
        let max_lob_bytes = self.config.max_lob_bytes;
        let lob_cache_bytes = self.config.lob_cache_bytes;
        let max_uncomp = self.config.max_uncompressed_bytes;
        let target_batch_bytes = self.config.target_batch_bytes;
        let budget = Arc::clone(ctx.budget());
        let cancel = ctx.cancel().clone();
        let table_id = selection.table.clone();
        let target_aus: HashSet<u64> = layout.allocation_unit_ids.iter().copied().collect();
        let cd_bit_mask = layout.cd_bit_column_mask();

        if cancel.is_cancelled() {
            return Err(CoreError::Cancelled);
        }
        if spec.is_none() && max_rows == Some(0) {
            return Ok(Box::pin(stream::empty()));
        }

        // Offload CPU-bound sample offset indexing, LOB target resolution, and range-read
        // Selective/Streaming dispatch setup onto Tokio's blocking pool while preserving upfront
        // validation error propagation.
        let (projected_cols, Some(dispatch)) = prepare_decode_dispatch(
            Arc::clone(&meta),
            table_id.clone(),
            projected_cols,
            spec.cloned(),
            max_uncomp,
            cancel.clone(),
        )
        .await?
        else {
            return Ok(Box::pin(stream::empty()));
        };
        let reader = self.open_reader(ctx).await?;
        let (tx, rx) = mpsc::channel(channel_cap);
        let rt_handle = tokio::runtime::Handle::current();

        tokio::task::spawn_blocking(move || {
            let res = (|| -> BakResult<()> {
                let initial_batch_bytes = if target_batch_bytes == 0 {
                    0
                } else {
                    compute_effective_batch_bytes(target_batch_bytes, &budget, 0, channel_cap)
                };
                let mut decode_ctx = DecodeContext {
                    meta: Some(Arc::clone(&meta)),
                    target_aus,
                    cd_bit_mask,
                    max_lob_bytes,
                    lob_cache_bytes,
                    target_batch_bytes,
                    channel_cap,
                    max_rows,
                    table_id,
                    budget: Arc::clone(&budget),
                    cancel: cancel.clone(),
                    rt_handle: rt_handle.clone(),
                    tx: tx.clone(),
                    builder: ProjectedBatchBuilder::with_capacity_hint(
                        projected_schema,
                        &projected_cols,
                        initial_batch_bytes,
                        max_rows,
                    )?,
                    cd_row_scratch: CdRecordScratch::new(),
                    cd_anchor_scratch: CdRecordScratch::new(),
                    emitted_rows: 0,
                    batches_sent: 0,
                    receiver_closed: false,
                };
                run_dispatched_decode(&reader, &meta, dispatch, &mut decode_ctx)
            })();
            if let Err(err) = res {
                forward_stream_error(&rt_handle, &tx, &cancel, CoreError::from(err));
            }
        });

        Ok(channel_batch_stream(rx))
    }
}

fn run_dispatched_decode(
    reader: &BakReader,
    meta: &CachedBackupMetadata,
    dispatch: DecodeDispatch,
    decode_ctx: &mut DecodeContext,
) -> BakResult<()> {
    match dispatch {
        DecodeDispatch::SelectiveV2 {
            extent_range,
            allowed_lob_aus,
            max_uncomp,
        } => {
            let mut source = SelectiveV2Source::new(
                reader,
                meta,
                extent_range,
                allowed_lob_aus,
                max_uncomp,
                decode_ctx,
            )?;
            run_decode_loop(&mut source, decode_ctx)
        }
        DecodeDispatch::SelectiveUncompressed {
            extent_range,
            allowed_lob_aus,
        } => {
            let mut source = SelectiveUncompressedSource::new(
                reader,
                meta,
                extent_range,
                allowed_lob_aus,
                decode_ctx,
            )?;
            run_decode_loop(&mut source, decode_ctx)
        }
        DecodeDispatch::StreamingV2 {
            bounds,
            allowed_lob_aus,
            max_uncomp,
        } => {
            let mut source = StreamingV2Source::new(
                reader,
                meta,
                bounds,
                allowed_lob_aus,
                max_uncomp,
                decode_ctx,
            )?;
            run_decode_loop(&mut source, decode_ctx)
        }
        DecodeDispatch::StreamingUncompressed {
            start_off,
            end_off,
            allowed_lob_aus,
        } => {
            let mut source = StreamingUncompressedSource::new(
                reader,
                meta,
                start_off,
                end_off,
                allowed_lob_aus,
                decode_ctx,
            )?;
            run_decode_loop(&mut source, decode_ctx)
        }
        DecodeDispatch::SampleIndexedV2 {
            data_au_ids,
            allowed_lob_aus,
            max_uncomp,
        } => {
            let mut source = SampleIndexedV2Source::new(
                reader,
                meta,
                &data_au_ids,
                allowed_lob_aus,
                max_uncomp,
                decode_ctx,
            )?;
            run_decode_loop(&mut source, decode_ctx)
        }
        DecodeDispatch::SampleIndexedUncompressed {
            data_au_ids,
            allowed_lob_aus,
        } => {
            let mut source = SampleIndexedUncompressedSource::new(
                reader,
                meta,
                &data_au_ids,
                allowed_lob_aus,
                decode_ctx,
            )?;
            run_decode_loop(&mut source, decode_ctx)
        }
    }
}

#[derive(Clone, Copy)]
struct StreamingV2Bounds {
    start_block: usize,
    end_block: usize,
    start_off: u64,
    end_off: u64,
}

enum DecodeDispatch {
    SelectiveV2 {
        extent_range: ExtentRange,
        allowed_lob_aus: Arc<HashSet<u64>>,
        max_uncomp: usize,
    },
    SelectiveUncompressed {
        extent_range: ExtentRange,
        allowed_lob_aus: Arc<HashSet<u64>>,
    },
    StreamingV2 {
        bounds: StreamingV2Bounds,
        allowed_lob_aus: Arc<HashSet<u64>>,
        max_uncomp: usize,
    },
    StreamingUncompressed {
        start_off: u64,
        end_off: u64,
        allowed_lob_aus: Arc<HashSet<u64>>,
    },
    SampleIndexedV2 {
        data_au_ids: Vec<u64>,
        allowed_lob_aus: Arc<HashSet<u64>>,
        max_uncomp: usize,
    },
    SampleIndexedUncompressed {
        data_au_ids: Vec<u64>,
        allowed_lob_aus: Arc<HashSet<u64>>,
    },
}

async fn prepare_decode_dispatch(
    meta: Arc<CachedBackupMetadata>,
    table_id: unbak_core::TableId,
    projected_cols: Vec<PhysicalColumn>,
    spec: Option<PartitionSpec>,
    max_uncomp: usize,
    cancel: CancellationToken,
) -> CoreResult<(Vec<PhysicalColumn>, Option<DecodeDispatch>)> {
    tokio::task::spawn_blocking(
        move || -> CoreResult<(Vec<PhysicalColumn>, Option<DecodeDispatch>)> {
            if cancel.is_cancelled() {
                return Err(CoreError::Cancelled);
            }
            let layout = meta.discovered.layouts.get(&table_id).ok_or_else(|| {
                CoreError::from(BakError::UnknownTable {
                    table: table_id.to_string(),
                })
            })?;
            // Lazy LOB resolution only permits following pointers into this table's own LOB
            // allocation units, and ONLY when at least one projected column is variable-length
            // (ADR 0006). Zero LOB pages or chunks are collected or read upfront.
            let allowed_lob_aus = if has_projected_var_column(&projected_cols) {
                Arc::new(layout.lob_allocation_unit_ids.iter().copied().collect())
            } else {
                Arc::new(HashSet::new())
            };
            // Dispatch sample requests (`spec = None`) to lazy indexed leaf data-page sampling
            // with O(K) AU checks and unified on-demand LOB resolution.
            let dispatch = if spec.is_none() {
                let has_data_pages = layout.allocation_unit_ids.iter().any(|au| {
                    meta.data_page_offsets_by_au
                        .get(au)
                        .is_some_and(|entry| !entry.offsets.is_empty())
                });
                if !has_data_pages {
                    return Ok((projected_cols, None));
                }
                let data_au_ids = layout.allocation_unit_ids.clone();
                match meta.container.format {
                    ContainerFormat::MssqlBakV2 { .. } => DecodeDispatch::SampleIndexedV2 {
                        data_au_ids,
                        allowed_lob_aus,
                        max_uncomp,
                    },
                    ContainerFormat::MtfUncompressed => DecodeDispatch::SampleIndexedUncompressed {
                        data_au_ids,
                        allowed_lob_aus,
                    },
                }
            } else {
                // Dispatch into range-read Selective or Streaming paths reusing cached
                // `meta.container` (never re-reading the full `.bak` or re-running
                // `BakContainer::parse`).
                resolve_decode_dispatch(
                    &meta,
                    spec.as_ref(),
                    allowed_lob_aus,
                    max_uncomp,
                    Some(&cancel),
                )?
            };
            if cancel.is_cancelled() {
                return Err(CoreError::Cancelled);
            }
            Ok((projected_cols, Some(dispatch)))
        },
    )
    .await
    .map_err(|_| CoreError::transient("source_mssql_bak", "decode dispatch task aborted"))?
}

fn resolve_decode_dispatch(
    meta: &CachedBackupMetadata,
    spec: Option<&PartitionSpec>,
    allowed_lob_aus: Arc<HashSet<u64>>,
    max_uncomp: usize,
    cancel: Option<&CancellationToken>,
) -> CoreResult<DecodeDispatch> {
    if cancel.is_some_and(CancellationToken::is_cancelled) {
        return Err(CoreError::Cancelled);
    }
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
            match meta.container.format {
                ContainerFormat::MssqlBakV2 { .. } => Ok(DecodeDispatch::SelectiveV2 {
                    extent_range,
                    allowed_lob_aus,
                    max_uncomp,
                }),
                ContainerFormat::MtfUncompressed => Ok(DecodeDispatch::SelectiveUncompressed {
                    extent_range,
                    allowed_lob_aus,
                }),
            }
        }
        Some(PartitionSpec::Streaming { .. }) | None => match meta.container.format {
            ContainerFormat::MssqlBakV2 { .. } => {
                let bounds = resolve_streaming_v2_bounds(&meta.container, spec)?;
                Ok(DecodeDispatch::StreamingV2 {
                    bounds,
                    allowed_lob_aus,
                    max_uncomp,
                })
            }
            ContainerFormat::MtfUncompressed => {
                let (start_off, end_off) =
                    resolve_streaming_uncompressed_bounds(&meta.container, spec)?;
                Ok(DecodeDispatch::StreamingUncompressed {
                    start_off,
                    end_off,
                    allowed_lob_aus,
                })
            }
        },
        Some(_) => Err(CoreError::data(
            "source_mssql_bak",
            "unsupported PartitionSpec variant for mssql-bak",
        )),
    }
}

/// Whether any projected column is variable-length and may therefore hold a LOB pointer.
fn has_projected_var_column(projected_cols: &[PhysicalColumn]) -> bool {
    projected_cols.iter().any(|c| c.leaf_offset < 0)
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

/// Compute a bounded `batch_reserve` permit size to acquire alongside window working permits.
///
/// Caps the reserve at `headroom / 2` so held working permits plus `batch_reserve` always leave
/// headroom for channel slots and downstream consumers in [`compute_effective_batch_bytes`].
fn compute_batch_reserve_bytes(
    window_data_bytes: usize,
    target_batch_bytes: usize,
    budget: &ByteBudget,
    base_held: usize,
) -> usize {
    let headroom = budget.capacity().saturating_sub(base_held);
    if headroom == 0 {
        return 0;
    }
    let max_for_headroom = headroom / 2;
    let desired_for_window = window_data_bytes
        .saturating_mul(2)
        .max(target_batch_bytes.min(DEFAULT_STREAMING_WINDOW_BYTES))
        .min(DEFAULT_STREAMING_WINDOW_BYTES);
    desired_for_window.min(max_for_headroom)
}

/// Acquire a per-batch permit by calling `ByteBudget::try_acquire` first and falling back to
/// splitting `batch_bytes` from the pre-reserved `batch_reserve` pool on contention.
fn try_acquire_or_split_batch_permit(
    budget: &ByteBudget,
    batch_reserve: &mut BudgetPermit,
    batch_bytes: usize,
) -> BakResult<Option<BudgetPermit>> {
    match budget.try_acquire(batch_bytes).map_err(BakError::Core)? {
        Some(permit) => Ok(Some(permit)),
        None if batch_reserve.bytes() >= batch_bytes => Ok(Some(
            batch_reserve.split(batch_bytes).map_err(BakError::Core)?,
        )),
        None => Ok(None),
    }
}

/// Resolve `(file_id, lower_page_id, upper_page_id)` for a selective extent range, rejecting
/// overflowing `file_id` or `start_extent` instead of wrapping to page `0`.
fn resolve_selective_page_bounds(range: ExtentRange) -> BakResult<(i16, PageId, PageId)> {
    let fid_i16 = i16::try_from(range.file_id).map_err(|_| BakError::Overflow {
        context: "selective_file_id",
    })?;
    let start_pid = range
        .start_extent
        .checked_mul(8)
        .and_then(|v| i32::try_from(v).ok())
        .ok_or(BakError::Overflow {
            context: "selective_start_extent",
        })?;
    let end_pid = range
        .end_extent
        .checked_mul(8)
        .and_then(|v| i32::try_from(v).ok())
        .unwrap_or(i32::MAX);
    Ok((
        fid_i16,
        PageId::new(fid_i16, start_pid),
        PageId::new(fid_i16, end_pid),
    ))
}

fn validate_streaming_partition_spec(spec: &PartitionSpec) -> CoreResult<(u64, u64)> {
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
            Ok((start_block, end_block))
        }
        _ => Err(CoreError::data(
            "source_mssql_bak",
            "unsupported PartitionSpec variant for mssql-bak",
        )),
    }
}

/// Resolve `(start_block, end_block, start_off, end_off)` for Streaming/Sample on `MSSQLBAK` v2.
fn resolve_streaming_v2_bounds(
    container: &BakContainer,
    spec: Option<&PartitionSpec>,
) -> CoreResult<StreamingV2Bounds> {
    let Some(spec) = spec else {
        return Ok(StreamingV2Bounds {
            start_block: 0,
            end_block: container.chunks.len(),
            start_off: 0,
            end_off: container.total_uncompressed_bytes,
        });
    };
    let (start_block, end_block) = validate_streaming_partition_spec(spec)?;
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
        .ok_or_else(|| CoreError::data("source_mssql_bak", "partition byte range overflow"))?;
    Ok(StreamingV2Bounds {
        start_block: s,
        end_block: e,
        start_off,
        end_off,
    })
}

/// Resolve `(start_off, end_off)` for Streaming/Sample on uncompressed MTF (`TAPE`).
fn resolve_streaming_uncompressed_bounds(
    container: &BakContainer,
    spec: Option<&PartitionSpec>,
) -> CoreResult<(u64, u64)> {
    let Some(spec) = spec else {
        return Ok((0, container.total_uncompressed_bytes));
    };
    let (start_block, end_block) = validate_streaming_partition_spec(spec)?;
    if start_block == 0 && end_block == 1 {
        Ok((0, container.total_uncompressed_bytes))
    } else {
        Err(CoreError::data(
            "source_mssql_bak",
            "streaming block range out of bounds for uncompressed MTF backup",
        ))
    }
}

/// Collect all 8 KiB `MQDA` page MTF offsets in `[range_start, range_end)` from coalesced
/// `mqda_spans` starting at `span_idx`, writing into `out` in ascending MTF stream order.
fn collect_mqda_page_offsets_from(
    mqda_spans: &[(u64, u64)],
    span_idx: usize,
    range_start: u64,
    range_end: u64,
    out: &mut Vec<u64>,
) {
    out.clear();
    if range_start >= range_end {
        return;
    }
    let page_sz = PAGE_SIZE as u64;
    for &(span_start, span_end) in mqda_spans.get(span_idx..).unwrap_or(&[]) {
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
}

/// Collect all 8 KiB `MQDA` page MTF offsets in `[range_start, range_end)` from coalesced
/// `mqda_spans`, preserving exact ascending MTF stream order.
#[cfg(test)]
fn collect_mqda_page_offsets(
    mqda_spans: &[(u64, u64)],
    range_start: u64,
    range_end: u64,
) -> Vec<u64> {
    let mut out = Vec::new();
    collect_mqda_page_offsets_from(mqda_spans, 0, range_start, range_end, &mut out);
    out
}

/// Compute the maximum coalesced byte span length for sorted 8 KiB page offsets capped at
/// `max_span_bytes` (strictly contiguous pages with 0-byte gap).
fn max_coalesced_page_span_bytes(page_offsets: &[u64], max_span_bytes: usize) -> BakResult<usize> {
    max_coalesced_span_len_by(
        page_offsets.len(),
        MAX_PAGE_COALESCE_GAP_BYTES,
        max_span_bytes,
        |i| {
            let offset = *page_offsets.get(i).ok_or(BakError::Overflow {
                context: "coalesced_page_offset_index",
            })?;
            Ok(ReadRange {
                offset,
                len: PAGE_SIZE,
            })
        },
    )
}

/// Reusable bounded buffer for reading coalesced contiguous 8 KiB page spans and slicing individual
/// pages in memory.
struct CoalescedPageSpanBuffer {
    buf: Vec<u8>,
    loaded_first_idx: usize,
    loaded_end_idx: usize,
}

impl CoalescedPageSpanBuffer {
    fn empty() -> Self {
        Self {
            buf: Vec::new(),
            loaded_first_idx: 0,
            loaded_end_idx: 0,
        }
    }

    fn with_capacity(capacity: usize) -> Self {
        Self {
            buf: Vec::with_capacity(capacity),
            loaded_first_idx: 0,
            loaded_end_idx: 0,
        }
    }

    fn release(&mut self) {
        self.buf = Vec::new();
        self.loaded_first_idx = 0;
        self.loaded_end_idx = 0;
    }

    fn load_page<'a>(
        &'a mut self,
        reader: &BakReader,
        target_pages: &[u64],
        idx: usize,
        max_span_bytes: usize,
        context: &'static str,
    ) -> BakResult<&'a [u8]> {
        if idx < self.loaded_first_idx || idx >= self.loaded_end_idx {
            let span = next_coalesced_span_by(
                target_pages.len(),
                idx,
                MAX_PAGE_COALESCE_GAP_BYTES,
                max_span_bytes,
                |i| {
                    let offset = *target_pages.get(i).ok_or(BakError::Overflow { context })?;
                    Ok(ReadRange {
                        offset,
                        len: PAGE_SIZE,
                    })
                },
            )?
            .ok_or(BakError::UnexpectedEof {
                context,
                offset: idx,
                needed: PAGE_SIZE,
            })?;
            self.buf.resize(span.len, 0);
            reader.read_range_checked(span.offset, self.buf.as_mut_slice(), context)?;
            self.loaded_first_idx = span.first_item;
            self.loaded_end_idx = span.end_item;
        }
        let page_in_span = idx
            .checked_sub(self.loaded_first_idx)
            .ok_or(BakError::Overflow { context })?;
        let byte_start = page_in_span
            .checked_mul(PAGE_SIZE)
            .ok_or(BakError::Overflow { context })?;
        let byte_end = byte_start
            .checked_add(PAGE_SIZE)
            .ok_or(BakError::Overflow { context })?;
        self.buf
            .get(byte_start..byte_end)
            .ok_or(BakError::UnexpectedEof {
                context,
                offset: byte_start,
                needed: PAGE_SIZE,
            })
    }
}

/// Range-read targeted uncompressed 8 KiB LOB pages into a caller-budgeted buffer by coalescing
/// contiguous page spans up to [`DEFAULT_COALESCED_PAGE_SPAN_BYTES`] without direct slice indexing.
#[cfg(test)]
fn read_uncompressed_lob_pages_into(
    reader: &BakReader,
    lob_page_offsets: &[u64],
    total_bytes: usize,
    cancel: &tokio_util::sync::CancellationToken,
) -> BakResult<Vec<u8>> {
    if lob_page_offsets.is_empty() {
        return Ok(Vec::new());
    }
    let mut buf = vec![0u8; total_bytes];
    let mut idx = 0usize;
    while let Some(span) = next_coalesced_span_by(
        lob_page_offsets.len(),
        idx,
        MAX_PAGE_COALESCE_GAP_BYTES,
        DEFAULT_COALESCED_PAGE_SPAN_BYTES,
        |i| {
            let offset = *lob_page_offsets.get(i).ok_or(BakError::Overflow {
                context: "uncompressed_lob_page_index",
            })?;
            Ok(ReadRange {
                offset,
                len: PAGE_SIZE,
            })
        },
    )? {
        if cancel.is_cancelled() {
            return Err(BakError::Core(CoreError::Cancelled));
        }
        let byte_start = span
            .first_item
            .checked_mul(PAGE_SIZE)
            .ok_or(BakError::Overflow {
                context: "uncompressed_lob_span_start",
            })?;
        let byte_end = byte_start.checked_add(span.len).ok_or(BakError::Overflow {
            context: "uncompressed_lob_span_end",
        })?;
        let dest = buf
            .get_mut(byte_start..byte_end)
            .ok_or(BakError::UnexpectedEof {
                context: "uncompressed_lob_page",
                offset: byte_start,
                needed: span.len,
            })?;
        reader.read_range_checked(span.offset, dest, "uncompressed_lob_page")?;
        idx = span.end_item;
    }
    Ok(buf)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct StreamingV2SliceBudget {
    decomp_uncomp: usize,
    comp_scratch_bytes: usize,
    total_window_and_scratch: usize,
}

fn compute_streaming_v2_slice_budget(
    decomp_slice: &[CompressedChunkDesc],
    avail_for_windows: usize,
    decomp_uncomp_ctx: &'static str,
    window_plus_scratch_ctx: &'static str,
) -> BakResult<StreamingV2SliceBudget> {
    let mut decomp_uncomp = 0usize;
    for chunk in decomp_slice {
        decomp_uncomp =
            decomp_uncomp
                .checked_add(chunk.uncompressed_len)
                .ok_or(BakError::Overflow {
                    context: decomp_uncomp_ctx,
                })?;
    }

    let span_cap = avail_for_windows
        .saturating_sub(decomp_uncomp)
        .min(DEFAULT_COALESCED_CHUNK_SPAN_BYTES);
    let comp_scratch_bytes = coalesced_chunk_scratch_bytes(decomp_slice, span_cap)?;

    let total_window_and_scratch =
        decomp_uncomp
            .checked_add(comp_scratch_bytes)
            .ok_or(BakError::Overflow {
                context: window_plus_scratch_ctx,
            })?;

    Ok(StreamingV2SliceBudget {
        decomp_uncomp,
        comp_scratch_bytes,
        total_window_and_scratch,
    })
}

struct StreamingV2WindowPlan {
    page_offsets: Vec<u64>,
    decomp_end: usize,
    decomp_uncomp: usize,
    comp_scratch_bytes: usize,
    total_window_and_scratch: usize,
    buf_base_off: u64,
}

fn streaming_v2_window_end_off(
    chunks: &[CompressedChunkDesc],
    w_end: usize,
    end_off: u64,
) -> BakResult<u64> {
    let last_win_chunk =
        w_end
            .checked_sub(1)
            .and_then(|idx| chunks.get(idx))
            .ok_or(BakError::InvalidContainer {
                offset: 0,
                detail: "streaming window end chunk index out of bounds",
            })?;
    let raw_end = last_win_chunk
        .uncompressed_offset
        .checked_add(u64::try_from(last_win_chunk.uncompressed_len).unwrap_or(0))
        .ok_or(BakError::Overflow {
            context: "streaming_window_end_off",
        })?;
    Ok(raw_end.min(end_off))
}

fn compute_initial_decomp_end(
    chunks: &[CompressedChunkDesc],
    w_end: usize,
    page_offsets: &[u64],
) -> BakResult<usize> {
    let mut decomp_end = w_end;
    if let Some(&last_page_off) = page_offsets.last() {
        let last_page_end =
            last_page_off
                .checked_add(PAGE_SIZE as u64)
                .ok_or(BakError::Overflow {
                    context: "streaming_last_page_end",
                })?;
        while decomp_end < chunks.len() {
            let prev = decomp_end
                .checked_sub(1)
                .and_then(|idx| chunks.get(idx))
                .ok_or(BakError::InvalidContainer {
                    offset: 0,
                    detail: "streaming straddling chunk index out of bounds",
                })?;
            let covered_end = prev
                .uncompressed_offset
                .saturating_add(u64::try_from(prev.uncompressed_len).unwrap_or(0));
            if covered_end >= last_page_end {
                break;
            }
            decomp_end = decomp_end.checked_add(1).ok_or(BakError::Overflow {
                context: "streaming_decomp_end",
            })?;
        }
    }
    Ok(decomp_end)
}

fn shrink_decomp_end(
    chunks: &[CompressedChunkDesc],
    w_end: usize,
    mut decomp_end: usize,
    last_page_end: u64,
) -> BakResult<usize> {
    while decomp_end > w_end {
        let prev = decomp_end
            .checked_sub(2)
            .and_then(|idx| chunks.get(idx))
            .ok_or(BakError::InvalidContainer {
                offset: 0,
                detail: "streaming straddling chunk index out of bounds",
            })?;
        let covered_end = prev
            .uncompressed_offset
            .saturating_add(u64::try_from(prev.uncompressed_len).unwrap_or(0));
        if covered_end < last_page_end {
            break;
        }
        decomp_end -= 1;
    }
    Ok(decomp_end)
}

fn initial_window_uncomp_and_max_payload(
    chunks: &[CompressedChunkDesc],
    w_start: usize,
    decomp_end: usize,
) -> BakResult<(usize, usize)> {
    let initial_slice = chunks
        .get(w_start..decomp_end)
        .ok_or(BakError::InvalidContainer {
            offset: 0,
            detail: "streaming decomp chunk slice out of bounds",
        })?;
    let mut initial_uncomp = 0usize;
    let mut initial_max_payload = 0usize;
    for chunk in initial_slice {
        initial_uncomp =
            initial_uncomp
                .checked_add(chunk.uncompressed_len)
                .ok_or(BakError::Overflow {
                    context: "streaming_decomp_uncomp",
                })?;
        initial_max_payload = initial_max_payload.max(chunk.payload_len);
    }
    let initial_plus_payload =
        initial_uncomp
            .checked_add(initial_max_payload)
            .ok_or(BakError::Overflow {
                context: "streaming_window_plus_scratch",
            })?;
    Ok((initial_uncomp, initial_plus_payload))
}

#[cfg(test)]
fn build_streaming_v2_window_plan(
    meta: &CachedBackupMetadata,
    w_start: usize,
    w_end: usize,
    start_off: u64,
    end_off: u64,
    avail_for_windows: usize,
) -> BakResult<StreamingV2WindowPlan> {
    let first_chunk = meta
        .container
        .chunks
        .get(w_start)
        .ok_or(BakError::InvalidContainer {
            offset: 0,
            detail: "streaming window start chunk index out of bounds",
        })?;
    let last_win_chunk = w_end
        .checked_sub(1)
        .and_then(|idx| meta.container.chunks.get(idx))
        .ok_or(BakError::InvalidContainer {
            offset: 0,
            detail: "streaming window end chunk index out of bounds",
        })?;

    let win_start_off = first_chunk.uncompressed_offset.max(start_off);
    let win_end_off = last_win_chunk
        .uncompressed_offset
        .checked_add(u64::try_from(last_win_chunk.uncompressed_len).unwrap_or(0))
        .ok_or(BakError::Overflow {
            context: "streaming_window_end_off",
        })?
        .min(end_off);

    let page_offsets = collect_mqda_page_offsets(&meta.mqda_spans, win_start_off, win_end_off);
    if page_offsets.is_empty() {
        return Ok(StreamingV2WindowPlan {
            page_offsets,
            decomp_end: w_end,
            decomp_uncomp: 0,
            comp_scratch_bytes: 0,
            total_window_and_scratch: 0,
            buf_base_off: first_chunk.uncompressed_offset,
        });
    }

    // If the last page starting in this window straddles `win_end_off`, include trailing chunk(s)
    // covering `last_page_off + PAGE_SIZE` (normally 1 trailing chunk).
    let mut decomp_end = w_end;
    if let Some(&last_page_off) = page_offsets.last() {
        let last_page_end =
            last_page_off
                .checked_add(PAGE_SIZE as u64)
                .ok_or(BakError::Overflow {
                    context: "streaming_last_page_end",
                })?;
        while decomp_end < meta.container.chunks.len() {
            let prev = decomp_end
                .checked_sub(1)
                .and_then(|idx| meta.container.chunks.get(idx))
                .ok_or(BakError::InvalidContainer {
                    offset: 0,
                    detail: "streaming straddling chunk index out of bounds",
                })?;
            let covered_end = prev
                .uncompressed_offset
                .saturating_add(u64::try_from(prev.uncompressed_len).unwrap_or(0));
            if covered_end >= last_page_end {
                break;
            }
            decomp_end = decomp_end.checked_add(1).ok_or(BakError::Overflow {
                context: "streaming_decomp_end",
            })?;
        }
    }

    let decomp_slice =
        meta.container
            .chunks
            .get(w_start..decomp_end)
            .ok_or(BakError::InvalidContainer {
                offset: 0,
                detail: "streaming decomp chunk slice out of bounds",
            })?;
    let budget = compute_streaming_v2_slice_budget(
        decomp_slice,
        avail_for_windows,
        "streaming_decomp_uncomp",
        "streaming_window_plus_scratch",
    )?;

    Ok(StreamingV2WindowPlan {
        page_offsets,
        decomp_end,
        decomp_uncomp: budget.decomp_uncomp,
        comp_scratch_bytes: budget.comp_scratch_bytes,
        total_window_and_scratch: budget.total_window_and_scratch,
        buf_base_off: first_chunk.uncompressed_offset,
    })
}

/// Collect all targeted 8 KiB page MTF offsets within `range` from `alloc_index`.
fn collect_selective_target_pages(
    alloc_index: &AllocationIndex,
    range: ExtentRange,
) -> BakResult<Vec<u64>> {
    let (fid_i16, lower, upper) = resolve_selective_page_bounds(range)?;
    if lower >= upper {
        return Ok(Vec::new());
    }
    Ok(alloc_index
        .page_mtf_offsets_in_range(lower, upper)
        .take_while(|&(pid, _)| pid.file_id == fid_i16)
        .map(|(_, mtf_off)| mtf_off)
        .collect())
}

enum PageDecodeOutcome {
    Done,
    ReceiverClosed,
    NeedBlockingSend {
        batch: RecordBatch,
        next_slot: u16,
        page_done: bool,
    },
}

/// Shared decode parameters and mutable accumulation state across all SQL Server backup decoders.
struct DecodeContext {
    /// Decides which page copies are live, or `None` in tests that decode hand-built pages.
    meta: Option<Arc<CachedBackupMetadata>>,
    target_aus: HashSet<u64>,
    cd_bit_mask: Vec<bool>,
    max_lob_bytes: usize,
    lob_cache_bytes: usize,
    target_batch_bytes: usize,
    channel_cap: usize,
    max_rows: Option<usize>,
    table_id: unbak_core::TableId,
    budget: Arc<ByteBudget>,
    cancel: tokio_util::sync::CancellationToken,
    rt_handle: tokio::runtime::Handle,
    tx: mpsc::Sender<CoreResult<(RecordBatch, BudgetPermit)>>,
    builder: ProjectedBatchBuilder,
    cd_row_scratch: CdRecordScratch,
    cd_anchor_scratch: CdRecordScratch,
    emitted_rows: usize,
    batches_sent: usize,
    receiver_closed: bool,
}

impl DecodeContext {
    fn reached_max_rows(&self) -> bool {
        self.max_rows
            .is_some_and(|limit| self.emitted_rows >= limit)
    }

    fn remaining_rows(&self) -> Option<usize> {
        self.max_rows
            .map(|limit| limit.saturating_sub(self.emitted_rows))
    }

    fn effective_batch_bytes(&self, held_by_self: usize) -> usize {
        compute_effective_batch_bytes(
            self.target_batch_bytes,
            &self.budget,
            held_by_self,
            self.channel_cap,
        )
    }

    /// Filter a single 8 KiB raw page slice and decode its live slots into the batch builder.
    #[expect(clippy::too_many_arguments)]
    fn process_page(
        &mut self,
        mtf_offset: u64,
        raw_page: &[u8],
        lob_store: Option<&mut LobStoreRef<'_>>,
        effective_batch_bytes: usize,
        lob_reserved_bytes: usize,
        resume_slot: Option<u16>,
        batch_reserve: &mut BudgetPermit,
    ) -> BakResult<PageDecodeOutcome> {
        if self.cancel.is_cancelled() {
            return Err(BakError::Core(CoreError::Cancelled));
        }
        if self.reached_max_rows() {
            return Ok(PageDecodeOutcome::Done);
        }
        if raw_page.len() != PAGE_SIZE || is_zeroed_page(raw_page) {
            return Ok(PageDecodeOutcome::Done);
        }
        // The metadata scan already failed if any allocated page lacks a formatted header, so the
        // ones left here are unused and hold no rows.
        if !has_formatted_header(raw_page) {
            return Ok(PageDecodeOutcome::Done);
        }
        let page = Page::parse(raw_page)?;
        let hdr = page.header();
        if hdr.page_type != PageType::Data || hdr.level != 0 {
            return Ok(PageDecodeOutcome::Done);
        }
        let au_id = hdr.allocation_unit_id();
        if !self.target_aus.contains(&au_id) {
            return Ok(PageDecodeOutcome::Done);
        }
        let pid = PageId::new(hdr.file_id, hdr.page_id);
        if self
            .meta
            .as_ref()
            .is_some_and(|meta| !meta.alloc_index.is_live_page(au_id, pid, mtf_offset))
        {
            return Ok(PageDecodeOutcome::Done);
        }
        self.decode_page_slots(
            &page,
            lob_store,
            effective_batch_bytes,
            lob_reserved_bytes,
            resume_slot,
            batch_reserve,
        )
    }

    /// Decode live records (uncompressed, `ROW`-compressed `CD`, or `PAGE`-compressed) on `page`
    /// into `self.builder`, flushing batches over `self.tx` whenever
    /// `self.builder.estimated_bytes() >= effective_batch_bytes`.
    ///
    /// Uses non-blocking `ByteBudget::try_acquire` first, splits from the pre-reserved
    /// `batch_reserve` pool on contention, and returns [`PageDecodeOutcome::NeedBlockingSend`]
    /// only if `batch_reserve` cannot cover the batch so the caller can release all permits before
    /// waiting cooperatively on `ByteBudget::acquire_cancellable`.
    #[expect(clippy::too_many_lines)]
    fn decode_page_slots(
        &mut self,
        page: &Page<'_>,
        mut lob_store: Option<&mut LobStoreRef<'_>>,
        effective_batch_bytes: usize,
        lob_reserved_bytes: usize,
        resume_slot: Option<u16>,
        batch_reserve: &mut BudgetPermit,
    ) -> BakResult<PageDecodeOutcome> {
        let hdr = page.header();
        let max_cd_col = self.builder.max_projected_cd_ordinal();
        let page_ci = if is_page_compressed(page) {
            Some(PageCompressionInfoRef::parse_into(
                page,
                &self.cd_bit_mask,
                max_cd_col,
                &mut self.cd_anchor_scratch,
            )?)
        } else {
            None
        };
        let min_slot: u16 = u16::from(page_ci.is_some());
        let start_slot = resume_slot.unwrap_or(min_slot).max(min_slot);

        for slot in start_slot..hdr.slot_count {
            if self
                .max_rows
                .is_some_and(|limit| self.emitted_rows >= limit)
            {
                break;
            }
            let Some(rec_slice) = page.record_slice(slot)? else {
                continue;
            };

            if let Some(ci) = page_ci {
                let cd = parse_cd_record_page_into(
                    rec_slice,
                    &self.cd_bit_mask,
                    hdr.file_id,
                    hdr.page_id,
                    slot,
                    max_cd_col,
                    &mut self.cd_row_scratch,
                )?;
                if !cd.is_live_data() {
                    continue;
                }
                self.builder.append_page_cd_record_ref_with_lob_reserve(
                    cd,
                    ci,
                    lob_store.as_deref_mut(),
                    self.max_lob_bytes,
                    Some(&self.budget),
                    lob_reserved_bytes,
                )?;
            } else if is_cd_record(rec_slice) {
                let cd = parse_cd_record_into(
                    rec_slice,
                    &self.cd_bit_mask,
                    hdr.file_id,
                    hdr.page_id,
                    slot,
                    max_cd_col,
                    &mut self.cd_row_scratch,
                )?;
                if !cd.is_live_data() {
                    continue;
                }
                self.builder.append_cd_record_ref_with_lob_reserve(
                    cd,
                    lob_store.as_deref_mut(),
                    self.max_lob_bytes,
                    Some(&self.budget),
                    lob_reserved_bytes,
                )?;
            } else {
                let rec = parse_record(rec_slice, hdr.file_id, hdr.page_id, slot)?;
                if !rec.record_type().is_live_data() {
                    continue;
                }
                // A sample need not hold every row, so one huge value does not make it fail.
                if self.max_rows.is_some()
                    && self.builder.exceeds_lob_limit(&rec, self.max_lob_bytes)?
                {
                    tracing::warn!(
                        max_lob_bytes = self.max_lob_bytes,
                        "left a row out of the sample because one of its values is too large"
                    );
                    continue;
                }
                self.builder.append_record_with_lob_reserve(
                    &rec,
                    lob_store.as_deref_mut(),
                    self.max_lob_bytes,
                    Some(&self.budget),
                    lob_reserved_bytes,
                )?;
            }

            self.emitted_rows += 1;

            if self.builder.estimated_bytes() >= effective_batch_bytes {
                let remaining_rows = self
                    .max_rows
                    .map(|limit| limit.saturating_sub(self.emitted_rows));
                let batch = if self.tx.is_closed() {
                    self.builder.finish_batch()?
                } else {
                    self.builder
                        .finish_batch_with_next_capacity(effective_batch_bytes, remaining_rows)?
                };
                let batch_bytes = batch.get_array_memory_size();
                let next_slot = slot.saturating_add(1);
                let page_done = next_slot >= hdr.slot_count;
                match try_acquire_or_split_batch_permit(&self.budget, batch_reserve, batch_bytes)? {
                    Some(permit) => match send_cancellable_blocking(
                        &self.rt_handle,
                        &self.tx,
                        &self.cancel,
                        Ok((batch, permit)),
                    ) {
                        SendOutcome::Sent => {
                            self.batches_sent += 1;
                        }
                        SendOutcome::Closed => return Ok(PageDecodeOutcome::ReceiverClosed),
                        SendOutcome::Cancelled => return Err(BakError::Core(CoreError::Cancelled)),
                    },
                    None => {
                        return Ok(PageDecodeOutcome::NeedBlockingSend {
                            batch,
                            next_slot,
                            page_done,
                        });
                    }
                }
            }
        }
        Ok(PageDecodeOutcome::Done)
    }

    /// Acquire a per-batch [`BudgetPermit`] cooperatively (caller MUST hold 0 bytes of `budget` so
    /// blocking acquisition can never deadlock) and transmit `(batch, permit)` over the bounded
    /// channel while observing `self.cancel`.
    ///
    /// Returns `Ok(false)` if the stream receiver was dropped.
    fn send_batch_blocking(&self, batch: RecordBatch) -> BakResult<bool> {
        let batch_bytes = batch.get_array_memory_size();
        let permit = self
            .rt_handle
            .block_on(self.budget.acquire_cancellable(batch_bytes, &self.cancel))
            .map_err(BakError::Core)?;
        match send_cancellable_blocking(
            &self.rt_handle,
            &self.tx,
            &self.cancel,
            Ok((batch, permit)),
        ) {
            SendOutcome::Sent => Ok(true),
            SendOutcome::Closed => Ok(false),
            SendOutcome::Cancelled => Err(BakError::Core(CoreError::Cancelled)),
        }
    }

    /// Flush any remaining buffered rows as a final batch (caller MUST hold 0 bytes of `budget`).
    fn flush_final_batch(&mut self) -> BakResult<()> {
        if !self.receiver_closed && self.builder.row_count() > 0 {
            let batch = self.builder.finish_batch()?;
            let _ = self.send_batch_blocking(batch)?;
            self.batches_sent += 1;
        }
        Ok(())
    }
}

enum WindowOutcome {
    /// Current window finished normally (either all pages processed or `max_rows` reached).
    Continue,
    /// Downstream receiver was dropped; terminate without flushing.
    ReceiverClosed,
    /// `ByteBudget::try_acquire` returned `None`; window buffers, `LobPageStore`, and window
    /// permits have already been dropped by lexical scope.
    NeedBlockingSend(RecordBatch),
}

/// Static-dispatch page window producer for the unified SQL Server backup decode loop.
trait PageWindowSource {
    /// Returns `true` while additional pages or chunk windows remain to decode.
    fn has_more(&self) -> bool;

    /// Acquire working permits for the next window, build a stack-scoped `LobPageStore`, and
    /// feed raw 8 KiB page slices to [`DecodeContext::process_page`].
    ///
    /// When returning [`WindowOutcome::NeedBlockingSend`], all window-scoped buffers and permits
    /// are dropped by lexical scope before returning.
    fn decode_next_window(&mut self, ctx: &mut DecodeContext) -> BakResult<WindowOutcome>;

    /// Drop any persistent cross-window permits (such as cached LOB buffers/runs) so 0 bytes of
    /// `ByteBudget` are held before blocking batch sends or final batch flushing.
    fn release_persistent_permits(&mut self);

    /// Emit mode-specific `tracing::debug!` completion summary.
    fn log_summary(&self, ctx: &DecodeContext);
}

/// Unified decode loop driving all four SQL Server backup format and read-mode strategies.
fn run_decode_loop<S: PageWindowSource>(source: &mut S, ctx: &mut DecodeContext) -> BakResult<()> {
    while source.has_more() && !ctx.receiver_closed {
        if ctx.cancel.is_cancelled() {
            return Err(BakError::Core(CoreError::Cancelled));
        }
        if ctx.reached_max_rows() {
            break;
        }

        match source.decode_next_window(ctx)? {
            WindowOutcome::Continue => {}
            WindowOutcome::ReceiverClosed => {
                ctx.receiver_closed = true;
                break;
            }
            WindowOutcome::NeedBlockingSend(batch) => {
                // Window buffers, LobPageStore, and window permits were dropped on return from
                // `decode_next_window`. Release persistent permits too so 0 bytes of ByteBudget
                // are held before waiting cooperatively in `send_batch_blocking`.
                source.release_persistent_permits();
                if !ctx.send_batch_blocking(batch)? {
                    ctx.receiver_closed = true;
                    break;
                }
                ctx.batches_sent += 1;
            }
        }
    }

    // Release persistent permits before flushing the final batch.
    source.release_persistent_permits();
    ctx.flush_final_batch()?;
    source.log_summary(ctx);
    Ok(())
}

#[derive(Debug, Default, Clone, Copy)]
struct LazyLobStats {
    pages_read: usize,
    cache_hits: usize,
    chunks_decompressed: usize,
    bytes_read: u64,
}

impl LazyLobStats {
    fn accumulate(&mut self, other: Self) {
        self.pages_read = self.pages_read.saturating_add(other.pages_read);
        self.cache_hits = self.cache_hits.saturating_add(other.cache_hits);
        self.chunks_decompressed = self
            .chunks_decompressed
            .saturating_add(other.chunks_decompressed);
        self.bytes_read = self.bytes_read.saturating_add(other.bytes_read);
    }
}

/// Compute `(lob_cache_bytes, lob_decomp_scratch_bytes)` for a partitioned decoder.
///
/// Returns `(0, 0)` when the table has no projected variable-length columns or no LOB allocation
/// units (zero overhead). Otherwise clamps the LRU cache to both `MssqlBakConfig::lob_cache_bytes`
/// and a quarter of the remaining `ByteBudget` headroom (aligned to `PAGE_SIZE`, minimum 1 page).
fn compute_lazy_lob_budget(
    has_lob_capability: bool,
    is_v2: bool,
    meta: &CachedBackupMetadata,
    ctx: &DecodeContext,
    reserved_window_bytes: usize,
) -> BakResult<(usize, usize)> {
    if !has_lob_capability {
        return Ok((0, 0));
    }
    let lob_decomp_scratch = if is_v2 {
        meta.v2_lob_decomp_scratch_bytes()
    } else {
        0
    };
    let config_cache_pages = (ctx.lob_cache_bytes / PAGE_SIZE).max(1);
    let headroom = ctx
        .budget
        .capacity()
        .saturating_sub(reserved_window_bytes)
        .saturating_sub(lob_decomp_scratch);
    let budget_cache_pages = ((headroom / 4) / PAGE_SIZE).max(1);
    let effective_pages = config_cache_pages.min(budget_cache_pages);
    let lob_cache_bytes = effective_pages
        .checked_mul(PAGE_SIZE)
        .ok_or(BakError::Overflow {
            context: "lob_cache_effective_bytes",
        })?;
    Ok((lob_cache_bytes, lob_decomp_scratch))
}

/// Partition-local on-demand LOB resolver backed by a bounded LRU cache of 8 KiB pages and
/// pre-reserved `ByteBudget` permits. Never calls `ByteBudget::acquire_cancellable`.
///
/// Fields are ordered so `comp_scratch` and `uncomp_scratch` drop before `decomp_scratch_permit`
/// releases bytes back to `ByteBudget`.
struct LazyLobResolver<'a> {
    reader: &'a BakReader,
    meta: &'a CachedBackupMetadata,
    allowed_lob_aus: Arc<HashSet<u64>>,
    cancel: CancellationToken,
    cache: LobPageLruCache,
    max_uncomp: usize,
    comp_scratch: Vec<u8>,
    uncomp_scratch: Vec<u8>,
    last_chunk_idx: Option<usize>,
    xpress_decoder: XpressHuffmanDecoder,
    zstd_decoder: Option<ZstdChunkDecoder>,
    permit: BudgetPermit,
    decomp_scratch_permit: Option<BudgetPermit>,
    stats: LazyLobStats,
}

impl<'a> LazyLobResolver<'a> {
    fn new(
        reader: &'a BakReader,
        meta: &'a CachedBackupMetadata,
        allowed_lob_aus: Arc<HashSet<u64>>,
        cancel: CancellationToken,
        lob_cache_bytes: usize,
        max_uncomp: usize,
        permit: BudgetPermit,
    ) -> Self {
        let max_pages = (lob_cache_bytes / PAGE_SIZE).max(1);
        Self {
            reader,
            meta,
            allowed_lob_aus,
            cancel,
            cache: LobPageLruCache::new(max_pages),
            max_uncomp,
            comp_scratch: Vec::new(),
            uncomp_scratch: Vec::new(),
            last_chunk_idx: None,
            xpress_decoder: XpressHuffmanDecoder::new(),
            zstd_decoder: None,
            permit,
            decomp_scratch_permit: None,
            stats: LazyLobStats::default(),
        }
    }

    fn permit_bytes(&self) -> usize {
        self.permit
            .bytes()
            .saturating_add(self.decomp_scratch_permit_bytes())
    }

    fn decomp_scratch_permit_bytes(&self) -> usize {
        self.decomp_scratch_permit
            .as_ref()
            .map_or(0, BudgetPermit::bytes)
    }

    fn decomp_scratch_capacity_bytes(&self) -> usize {
        self.comp_scratch
            .capacity()
            .saturating_add(self.uncomp_scratch.capacity())
    }

    fn has_decomp_scratch(&self) -> bool {
        self.decomp_scratch_permit_bytes() > 0 || self.decomp_scratch_capacity_bytes() > 0
    }

    fn merge_decomp_scratch_permit(&mut self, permit: BudgetPermit) -> BakResult<()> {
        if let Some(existing) = self.decomp_scratch_permit.as_mut() {
            existing.merge(permit).map_err(BakError::Core)?;
        } else {
            self.decomp_scratch_permit = Some(permit);
        }
        Ok(())
    }

    fn shrink_decomp_scratch_permit(&mut self, release_bytes: usize) -> BakResult<()> {
        if release_bytes > 0
            && let Some(existing) = self.decomp_scratch_permit.as_mut()
        {
            existing.release(release_bytes).map_err(BakError::Core)?;
        }
        Ok(())
    }

    fn stats(&self) -> LazyLobStats {
        self.stats
    }

    /// Release temporary v2 chunk decompression buffers and any retained `ByteBudget` scratch
    /// permit (freeing vectors before releasing the permit).
    fn clear_decomp_scratch(&mut self) {
        self.comp_scratch = Vec::new();
        self.uncomp_scratch = Vec::new();
        self.last_chunk_idx = None;
        self.decomp_scratch_permit = None;
    }

    fn read_v2_lob_page(
        &mut self,
        mtf_offset: u64,
        addr: LobAddress,
        page_buf: &mut [u8; PAGE_SIZE],
    ) -> BakResult<()> {
        let Some(chunk_range) = chunk_range_overlapping_page_with_hint(
            &self.meta.container,
            mtf_offset,
            self.last_chunk_idx,
        ) else {
            return Err(BakError::InvalidLob {
                file_id: addr.file_id,
                page_id: addr.page_id,
                slot: addr.slot,
                detail: "referenced LOB/TextMix/TextTree page not found in store",
            });
        };
        let page_start = mtf_offset;
        let page_end = page_start
            .checked_add(PAGE_SIZE as u64)
            .ok_or(BakError::Overflow {
                context: "lazy_lob_page_end",
            })?;
        let mut copied = 0usize;
        for c_idx in chunk_range {
            if self.cancel.is_cancelled() {
                return Err(BakError::Core(CoreError::Cancelled));
            }
            if self.last_chunk_idx != Some(c_idx) {
                self.last_chunk_idx = None;
                let payload_len = self.meta.container.decompress_single_chunk_from_reader(
                    self.reader,
                    c_idx,
                    self.max_uncomp,
                    &mut self.xpress_decoder,
                    &mut self.zstd_decoder,
                    &mut self.comp_scratch,
                    &mut self.uncomp_scratch,
                    Some(&self.cancel),
                )?;
                self.last_chunk_idx = Some(c_idx);
                self.stats.chunks_decompressed = self.stats.chunks_decompressed.saturating_add(1);
                self.stats.bytes_read = self
                    .stats
                    .bytes_read
                    .saturating_add(u64::try_from(payload_len).unwrap_or(0));
            }
            let chunk =
                self.meta
                    .container
                    .chunks
                    .get(c_idx)
                    .ok_or(BakError::InvalidContainer {
                        offset: 0,
                        detail: "lazy LOB chunk index out of bounds",
                    })?;
            let n = copy_chunk_overlap_into_page(
                &self.uncomp_scratch,
                chunk.uncompressed_offset,
                chunk.uncompressed_len,
                page_start,
                page_end,
                addr,
                page_buf,
            )?;
            copied = copied.checked_add(n).ok_or(BakError::Overflow {
                context: "lazy_lob_copied_len",
            })?;
        }

        if copied != PAGE_SIZE {
            return Err(BakError::InvalidLob {
                file_id: addr.file_id,
                page_id: addr.page_id,
                slot: addr.slot,
                detail: "referenced LOB/TextMix/TextTree page truncated across chunks",
            });
        }
        Ok(())
    }
}

fn copy_chunk_overlap_into_page(
    uncomp_scratch: &[u8],
    chunk_start: u64,
    chunk_len: usize,
    page_start: u64,
    page_end: u64,
    addr: LobAddress,
    page_buf: &mut [u8; PAGE_SIZE],
) -> BakResult<usize> {
    let chunk_len_u64 = u64::try_from(chunk_len).map_err(|_| BakError::Overflow {
        context: "lazy_lob_chunk_len",
    })?;
    let chunk_end = chunk_start
        .checked_add(chunk_len_u64)
        .ok_or(BakError::Overflow {
            context: "lazy_lob_chunk_end",
        })?;
    let overlap_start = page_start.max(chunk_start);
    let overlap_end = page_end.min(chunk_end);
    if overlap_end <= overlap_start {
        return Ok(0);
    }
    let src_start =
        usize::try_from(overlap_start - chunk_start).map_err(|_| BakError::Overflow {
            context: "lazy_lob_src_start",
        })?;
    let src_end = usize::try_from(overlap_end - chunk_start).map_err(|_| BakError::Overflow {
        context: "lazy_lob_src_end",
    })?;
    let dst_start =
        usize::try_from(overlap_start - page_start).map_err(|_| BakError::Overflow {
            context: "lazy_lob_dst_start",
        })?;
    let dst_end = usize::try_from(overlap_end - page_start).map_err(|_| BakError::Overflow {
        context: "lazy_lob_dst_end",
    })?;
    let src = uncomp_scratch
        .get(src_start..src_end)
        .ok_or(BakError::InvalidLob {
            file_id: addr.file_id,
            page_id: addr.page_id,
            slot: addr.slot,
            detail: "decompressed LOB chunk slice out of bounds",
        })?;
    let dst = page_buf
        .get_mut(dst_start..dst_end)
        .ok_or(BakError::InvalidLob {
            file_id: addr.file_id,
            page_id: addr.page_id,
            slot: addr.slot,
            detail: "target LOB page slice out of bounds",
        })?;
    dst.copy_from_slice(src);
    Ok(src.len())
}

#[derive(Clone, Copy)]
enum ActiveWindowSlice<'a> {
    Runs(&'a [DecompressedChunkRun]),
    Buffer { base_off: u64, buf: &'a [u8] },
}

impl<'a> ActiveWindowSlice<'a> {
    fn slice_page(self, mtf_offset: u64) -> Option<&'a [u8]> {
        match self {
            Self::Runs(runs) => slice_page_from_runs(runs, mtf_offset),
            Self::Buffer { base_off, buf } => {
                let rel = usize::try_from(mtf_offset.checked_sub(base_off)?).ok()?;
                let end = rel.checked_add(PAGE_SIZE)?;
                buf.get(rel..end)
            }
        }
    }
}

struct WindowBackedLazyLob<'r, 'src, 'w> {
    resolver: &'r mut LazyLobResolver<'src>,
    window: ActiveWindowSlice<'w>,
}

impl LazyLobPageFetcher for WindowBackedLazyLob<'_, '_, '_> {
    fn fetch_page(&mut self, addr: LobAddress) -> BakResult<&[u8]> {
        self.resolver
            .fetch_page_with_window(addr, Some(self.window))
    }
}

impl LazyLobResolver<'_> {
    fn validate_lob_page(
        &self,
        raw_slice: &[u8],
        addr: LobAddress,
        key: (i16, i32),
    ) -> BakResult<()> {
        if is_zeroed_page(raw_slice) {
            return Err(BakError::InvalidLob {
                file_id: addr.file_id,
                page_id: addr.page_id,
                slot: addr.slot,
                detail: "referenced LOB/TextMix/TextTree page is zeroed",
            });
        }
        let page = Page::parse(raw_slice)?;
        let hdr = page.header();
        if !matches!(hdr.page_type, PageType::TextMix | PageType::TextTree)
            || (hdr.file_id, hdr.page_id) != key
            || !self.allowed_lob_aus.contains(&hdr.allocation_unit_id())
        {
            return Err(BakError::InvalidLob {
                file_id: addr.file_id,
                page_id: addr.page_id,
                slot: addr.slot,
                detail: "referenced LOB/TextMix/TextTree page header mismatch",
            });
        }
        Ok(())
    }

    fn fetch_page_with_window<'a>(
        &'a mut self,
        addr: LobAddress,
        active_window: Option<ActiveWindowSlice<'a>>,
    ) -> BakResult<&'a [u8]> {
        if self.cancel.is_cancelled() {
            return Err(BakError::Core(CoreError::Cancelled));
        }
        let key = (addr.file_id, addr.page_id);
        if let Some(idx) = self.cache.get_index(key) {
            self.stats.cache_hits = self.stats.cache_hits.saturating_add(1);
            return Ok(self.cache.page_by_index(idx));
        }

        let pid = PageId::new(addr.file_id, addr.page_id);
        let Some(loc) = self.meta.lob_page_location(pid) else {
            return Err(BakError::InvalidLob {
                file_id: addr.file_id,
                page_id: addr.page_id,
                slot: addr.slot,
                detail: "referenced LOB/TextMix/TextTree page not found in store",
            });
        };
        if !self.allowed_lob_aus.contains(&loc.au_id) {
            return Err(BakError::InvalidLob {
                file_id: addr.file_id,
                page_id: addr.page_id,
                slot: addr.slot,
                detail: "referenced LOB/TextMix/TextTree page not found in store",
            });
        }

        if let Some(in_win) = active_window.and_then(|w| w.slice_page(loc.mtf_offset)) {
            self.validate_lob_page(in_win, addr, key)?;
            return Ok(in_win);
        }

        let mut page_buf = [0u8; PAGE_SIZE];
        match self.meta.container.format {
            ContainerFormat::MtfUncompressed => {
                if self.cancel.is_cancelled() {
                    return Err(BakError::Core(CoreError::Cancelled));
                }
                self.reader.read_range_checked(
                    loc.mtf_offset,
                    &mut page_buf,
                    "lazy_lob_uncompressed_page",
                )?;
                self.stats.bytes_read = self.stats.bytes_read.saturating_add(PAGE_SIZE as u64);
            }
            ContainerFormat::MssqlBakV2 { .. } => {
                self.read_v2_lob_page(loc.mtf_offset, addr, &mut page_buf)?;
            }
        }

        self.validate_lob_page(&page_buf, addr, key)?;
        self.stats.pages_read = self.stats.pages_read.saturating_add(1);
        Ok(self.cache.insert(key, &page_buf))
    }
}

impl LazyLobPageFetcher for LazyLobResolver<'_> {
    fn fetch_page(&mut self, addr: LobAddress) -> BakResult<&[u8]> {
        self.fetch_page_with_window(addr, None)
    }
}

struct WindowDecodeParams<'a> {
    lob_ref: Option<LobStoreRef<'a>>,
    effective_batch_bytes: usize,
    lob_reserved_bytes: usize,
}

enum WindowPage<'a> {
    /// Page slice borrowed from an already-materialized window buffer, decompressed run,
    /// or reusable coalesced span buffer, with its MTF byte offset.
    Borrowed(u64, &'a [u8]),
    /// Page offset is unavailable in the current window; advance `*page_idx` and continue.
    Skip,
    /// No more pages remain in this window.
    End,
}

/// Lending provider yielding raw 8 KiB page slices borrowed directly from provider state.
trait WindowPageProvider {
    fn next_page(&mut self, idx: usize) -> BakResult<WindowPage<'_>>;
}

/// Lightweight [`WindowPageProvider`] adapter for closures borrowing from an immutable window slice.
struct FnPageProvider<'a, F>(F, std::marker::PhantomData<&'a ()>);

impl<'a, F> FnPageProvider<'a, F>
where
    F: FnMut(usize) -> BakResult<WindowPage<'a>>,
{
    fn new(f: F) -> Self {
        Self(f, std::marker::PhantomData)
    }
}

impl<'a, F> WindowPageProvider for FnPageProvider<'a, F>
where
    F: FnMut(usize) -> BakResult<WindowPage<'a>>,
{
    fn next_page(&mut self, idx: usize) -> BakResult<WindowPage<'_>> {
        (self.0)(idx)
    }
}

/// Lending [`WindowPageProvider`] borrowing 8 KiB pages directly from a [`CoalescedPageSpanBuffer`].
struct CoalescedSpanPageProvider<'a> {
    span_buf: &'a mut CoalescedPageSpanBuffer,
    reader: &'a BakReader,
    target_pages: &'a [u64],
    max_span_bytes: usize,
    context: &'static str,
    pages_read: &'a mut usize,
}

impl WindowPageProvider for CoalescedSpanPageProvider<'_> {
    fn next_page(&mut self, idx: usize) -> BakResult<WindowPage<'_>> {
        if idx >= self.target_pages.len() {
            return Ok(WindowPage::End);
        }
        let raw_page = self.span_buf.load_page(
            self.reader,
            self.target_pages,
            idx,
            self.max_span_bytes,
            self.context,
        )?;
        *self.pages_read = self.pages_read.saturating_add(1);
        let mtf_offset = *self.target_pages.get(idx).ok_or(BakError::Overflow {
            context: "coalesced_page_offset_index",
        })?;
        Ok(WindowPage::Borrowed(mtf_offset, raw_page))
    }
}

enum WindowLoopOutcome {
    /// All pages in the current window were processed.
    Finished,
    /// `ctx.reached_max_rows()` triggered before finishing the window.
    MaxRowsReached,
    /// Downstream receiver was dropped.
    ReceiverClosed,
    /// A batch must be sent cooperatively after window permits drop; `*page_idx` and
    /// `*resume_slot` have already been updated for resumption.
    NeedBlockingSend(RecordBatch),
}

/// Shared inner page-decode loop for a single window across [`PageWindowSource`] implementations.
///
/// Runs the canonical loop preamble before each page: checks `ctx.cancel.is_cancelled()` first
/// (returning `Err(BakError::Core(CoreError::Cancelled))`) and then `ctx.reached_max_rows()`
/// (returning `Ok(WindowLoopOutcome::MaxRowsReached)`). This matches [`run_decode_loop`] and
/// [`DecodeContext::process_page`], intentionally aligning [`StreamingUncompressedSource`] so that
/// concurrent cancellation and `max_rows` immediately return `CoreError::Cancelled` instead of
/// deferring cancellation to `run_decode_loop`.
fn decode_page_window<P: WindowPageProvider>(
    ctx: &mut DecodeContext,
    mut params: WindowDecodeParams<'_>,
    batch_reserve: &mut BudgetPermit,
    page_idx: &mut usize,
    resume_slot: &mut Option<u16>,
    mut provider: P,
) -> BakResult<WindowLoopOutcome> {
    loop {
        if ctx.cancel.is_cancelled() {
            return Err(BakError::Core(CoreError::Cancelled));
        }
        if ctx.reached_max_rows() {
            return Ok(WindowLoopOutcome::MaxRowsReached);
        }
        let (mtf_offset, raw_page) = match provider.next_page(*page_idx)? {
            WindowPage::Borrowed(mtf_offset, page) => (mtf_offset, page),
            WindowPage::Skip => {
                *page_idx += 1;
                *resume_slot = None;
                continue;
            }
            WindowPage::End => return Ok(WindowLoopOutcome::Finished),
        };
        match ctx.process_page(
            mtf_offset,
            raw_page,
            params.lob_ref.as_mut(),
            params.effective_batch_bytes,
            params.lob_reserved_bytes,
            *resume_slot,
            batch_reserve,
        )? {
            PageDecodeOutcome::Done => {
                *page_idx += 1;
                *resume_slot = None;
            }
            PageDecodeOutcome::ReceiverClosed => return Ok(WindowLoopOutcome::ReceiverClosed),
            PageDecodeOutcome::NeedBlockingSend {
                batch,
                next_slot,
                page_done,
            } => {
                if page_done {
                    *page_idx += 1;
                    *resume_slot = None;
                } else {
                    *resume_slot = Some(next_slot);
                }
                return Ok(WindowLoopOutcome::NeedBlockingSend(batch));
            }
        }
    }
}

struct SelectiveV2Plan {
    plan: SelectedChunksPlan,
    lob_persistent_bytes: usize,
    lob_scratch_bytes: usize,
    batch_reserve_bytes: usize,
    combined_peak: usize,
}

#[derive(Clone, Copy)]
struct V2PlanLobBudget {
    /// Bytes held outside the window permit (e.g. persistent `LazyLobResolver` LRU cache).
    external_held_bytes: usize,
    /// Bytes retained inside the window permit for per-window LOB decompression scratch.
    persistent_bytes: usize,
    /// Bytes retained inside the window permit for LOB assembly scratch.
    scratch_bytes: usize,
    scratch_overflow_ctx: &'static str,
    batch_reserve_overflow_ctx: &'static str,
}

fn finalize_selective_v2_plan(
    plan: SelectedChunksPlan,
    lob: V2PlanLobBudget,
    ctx: &DecodeContext,
) -> BakResult<SelectiveV2Plan> {
    let window_base = plan
        .total_uncomp
        .checked_add(lob.persistent_bytes)
        .and_then(|v| v.checked_add(lob.scratch_bytes))
        .ok_or(BakError::Overflow {
            context: lob.scratch_overflow_ctx,
        })?;
    let base_held = window_base
        .checked_add(lob.external_held_bytes)
        .ok_or(BakError::Overflow {
            context: lob.scratch_overflow_ctx,
        })?;
    let batch_reserve_bytes = compute_batch_reserve_bytes(
        plan.total_uncomp,
        ctx.target_batch_bytes,
        &ctx.budget,
        base_held,
    );
    let keep_after_decomp =
        window_base
            .checked_add(batch_reserve_bytes)
            .ok_or(BakError::Overflow {
                context: lob.batch_reserve_overflow_ctx,
            })?;
    let combined_peak = plan.peak_bytes()?.max(keep_after_decomp);
    Ok(SelectiveV2Plan {
        plan,
        lob_persistent_bytes: lob.persistent_bytes,
        lob_scratch_bytes: lob.scratch_bytes,
        batch_reserve_bytes,
        combined_peak,
    })
}

fn build_selective_v2_window_plan_from_runs(
    meta: &CachedBackupMetadata,
    runs: Vec<(usize, usize)>,
    lob_cache_bytes: usize,
    lob_decomp_scratch: usize,
    max_uncomp: usize,
    ctx: &DecodeContext,
) -> BakResult<SelectiveV2Plan> {
    let avail_for_windows = ctx.budget.capacity().saturating_sub(lob_cache_bytes);
    let plan = plan_selected_chunk_runs(
        &meta.container,
        runs,
        max_uncomp,
        Some(avail_for_windows),
        meta.v2_total_compressed_bytes,
    )?;
    let desired_lob_scratch = lob_cache_bytes.min(ctx.max_lob_bytes);
    let post_decomp_base = lob_cache_bytes
        .saturating_add(plan.total_uncomp)
        .saturating_add(lob_decomp_scratch);
    let post_decomp_headroom = ctx.budget.capacity().saturating_sub(post_decomp_base);
    let lob_scratch_bytes = desired_lob_scratch.min(post_decomp_headroom / 2);
    finalize_selective_v2_plan(
        plan,
        V2PlanLobBudget {
            external_held_bytes: lob_cache_bytes,
            persistent_bytes: lob_decomp_scratch,
            scratch_bytes: lob_scratch_bytes,
            scratch_overflow_ctx: "selective_v2_lob_scratch",
            batch_reserve_overflow_ctx: "selective_v2_batch_reserve",
        },
        ctx,
    )
}

fn release_lob_resolver(resolver: &mut Option<LazyLobResolver<'_>>, stats: &mut LazyLobStats) {
    if let Some(r) = resolver.take() {
        stats.accumulate(r.stats());
    }
}

fn clear_lob_decomp_scratch(resolver: &mut Option<LazyLobResolver<'_>>) {
    if let Some(r) = resolver.as_mut() {
        r.clear_decomp_scratch();
    }
}

fn map_v2_window_outcome<W>(
    outcome: WindowLoopOutcome,
    active_window: &mut Option<W>,
    narrow_active: impl FnOnce(&mut W) -> BakResult<bool>,
) -> BakResult<WindowOutcome> {
    match outcome {
        WindowLoopOutcome::Finished | WindowLoopOutcome::MaxRowsReached => {
            *active_window = None;
            Ok(WindowOutcome::Continue)
        }
        WindowLoopOutcome::ReceiverClosed => Ok(WindowOutcome::ReceiverClosed),
        WindowLoopOutcome::NeedBlockingSend(batch) => {
            if let Some(active) = active_window.as_mut()
                && !narrow_active(active)?
            {
                *active_window = None;
            }
            Ok(WindowOutcome::NeedBlockingSend(batch))
        }
    }
}

struct PersistentLobAcquire<'a, 'b> {
    resolver: &'b mut Option<LazyLobResolver<'a>>,
    stats: &'b mut LazyLobStats,
    cfg: StreamingLobPermitConfig<'a, 'b>,
}

fn try_acquire_reused_v2_window_permit(
    container: &BakContainer,
    scratch: &mut SelectiveDecompressScratch,
    plan: &SelectiveV2Plan,
    lob_ready: bool,
    lob_resolver: Option<&mut Option<LazyLobResolver<'_>>>,
    ctx: &DecodeContext,
) -> BakResult<Option<BudgetPermit>> {
    if !lob_ready {
        return Ok(None);
    }
    if scratch.permit_bytes() == 0 {
        return Ok(None);
    }
    let retained_comp = scratch
        .comp_scratch_capacity()
        .max(plan.plan.comp_scratch_bytes);
    let planned_runs = scratch.trim_unused_and_plan_run_bytes(container, &plan.plan)?;
    let held_scratch = scratch.permit_bytes();
    if held_scratch == 0 {
        return Ok(None);
    }
    let Some(keep_permit) = plan
        .lob_persistent_bytes
        .checked_add(plan.lob_scratch_bytes)
        .and_then(|v| v.checked_add(plan.batch_reserve_bytes))
    else {
        return Ok(None);
    };
    let Some(decomp_peak) = planned_runs.checked_add(retained_comp) else {
        return Ok(None);
    };
    let Some(post_decomp_peak) = planned_runs.checked_add(keep_permit) else {
        return Ok(None);
    };
    let needed_peak = decomp_peak.max(post_decomp_peak).max(plan.combined_peak);
    if needed_peak <= held_scratch {
        return Ok(scratch.take_scratch_permit());
    }
    let delta = needed_peak - held_scratch;
    if delta > ctx.budget.capacity() {
        return Ok(None);
    }
    let extra = match ctx.budget.try_acquire(delta).map_err(BakError::Core)? {
        Some(extra) => Some(extra),
        None => {
            if let Some(resolver) = lob_resolver
                && resolver
                    .as_ref()
                    .is_some_and(LazyLobResolver::has_decomp_scratch)
            {
                clear_lob_decomp_scratch(resolver);
                ctx.budget.try_acquire(delta).map_err(BakError::Core)?
            } else {
                None
            }
        }
    };
    match extra {
        Some(extra) => {
            let Some(mut permit) = scratch.take_scratch_permit() else {
                return Ok(None);
            };
            permit.merge(extra).map_err(BakError::Core)?;
            Ok(Some(permit))
        }
        None => Ok(None),
    }
}

fn retain_or_release_v2_scratch_permit(
    scratch: &mut SelectiveDecompressScratch,
    combined_permit: &mut BudgetPermit,
    keep_permit: usize,
    ctx: &DecodeContext,
) -> BakResult<()> {
    let actual_scratch = scratch.scratch_capacity_bytes();
    if actual_scratch == 0 {
        scratch.release_scratch_buffers();
        return Ok(());
    }
    let Some(desired_total) = keep_permit.checked_add(actual_scratch) else {
        scratch.release_scratch_buffers();
        return Ok(());
    };
    if combined_permit.bytes() >= desired_total {
        let scratch_permit = combined_permit.split(actual_scratch)?;
        scratch.set_scratch_permit(scratch_permit);
        return Ok(());
    }
    let deficit = desired_total - combined_permit.bytes();
    if deficit <= ctx.budget.capacity()
        && let Some(extra) = ctx.budget.try_acquire(deficit).map_err(BakError::Core)?
    {
        combined_permit.merge(extra).map_err(BakError::Core)?;
        let scratch_permit = combined_permit.split(actual_scratch)?;
        scratch.set_scratch_permit(scratch_permit);
    } else {
        // Under tight ByteBudget contention, release the scratch vectors and permit while
        // keeping the XPRESS/ZSTD decoders warm.
        scratch.release_scratch_buffers();
    }
    Ok(())
}

fn retain_or_release_lob_decomp_scratch_permit(
    resolver: &mut Option<LazyLobResolver<'_>>,
    source_permit: &mut BudgetPermit,
    max_scratch_bytes: usize,
    ctx: &DecodeContext,
) -> BakResult<()> {
    let Some(r) = resolver.as_mut() else {
        return Ok(());
    };
    let actual_scratch = r.decomp_scratch_capacity_bytes();
    if actual_scratch == 0 || actual_scratch > max_scratch_bytes {
        r.clear_decomp_scratch();
        return Ok(());
    }
    let held = r.decomp_scratch_permit_bytes();
    if held == actual_scratch {
        return Ok(());
    }
    if held > actual_scratch {
        r.shrink_decomp_scratch_permit(held - actual_scratch)?;
        return Ok(());
    }
    let needed = actual_scratch - held;
    if source_permit.bytes() >= needed {
        let extra = source_permit.split(needed)?;
        r.merge_decomp_scratch_permit(extra)?;
        return Ok(());
    }
    let from_source = source_permit.bytes();
    let deficit = needed - from_source;
    if deficit <= ctx.budget.capacity()
        && let Some(mut extra) = ctx.budget.try_acquire(deficit).map_err(BakError::Core)?
    {
        if from_source > 0 {
            let source_part = source_permit.split(from_source)?;
            extra.merge(source_part).map_err(BakError::Core)?;
        }
        r.merge_decomp_scratch_permit(extra)?;
    } else {
        r.clear_decomp_scratch();
    }
    Ok(())
}

fn finish_lob_decomp_scratch_for_window(
    decode_result: &BakResult<WindowLoopOutcome>,
    resolver: &mut Option<LazyLobResolver<'_>>,
    source_permit: &mut BudgetPermit,
    max_scratch_bytes: usize,
    ctx: &DecodeContext,
) -> BakResult<()> {
    match decode_result {
        Ok(WindowLoopOutcome::Finished | WindowLoopOutcome::MaxRowsReached) => {
            if let Err(err) = retain_or_release_lob_decomp_scratch_permit(
                resolver,
                source_permit,
                max_scratch_bytes,
                ctx,
            ) {
                clear_lob_decomp_scratch(resolver);
                return Err(err);
            }
        }
        Ok(WindowLoopOutcome::NeedBlockingSend(_) | WindowLoopOutcome::ReceiverClosed) | Err(_) => {
            clear_lob_decomp_scratch(resolver);
        }
    }
    Ok(())
}

fn finish_v2_window_scratch(
    decode_result: &BakResult<WindowLoopOutcome>,
    lob_finish_res: &BakResult<()>,
    runs: Vec<DecompressedChunkRun>,
    decomp_scratch: &mut SelectiveDecompressScratch,
    max_pool_bytes: usize,
) {
    if let (Ok(WindowLoopOutcome::Finished | WindowLoopOutcome::MaxRowsReached), Ok(())) =
        (decode_result, lob_finish_res)
    {
        decomp_scratch.recycle_runs(runs, max_pool_bytes);
    } else {
        drop(runs);
        decomp_scratch.release_scratch_buffers();
    }
}

fn held_v2_window_bytes(
    runs: &[DecompressedChunkRun],
    lob_resolver: Option<&LazyLobResolver<'_>>,
    decomp_scratch: &SelectiveDecompressScratch,
    lob_persistent_permit: &BudgetPermit,
    lob_scratch_permit: &BudgetPermit,
    batch_reserve: &BudgetPermit,
) -> usize {
    let lob_held = lob_resolver.map_or(0, LazyLobResolver::permit_bytes);
    let scratch_held = decomp_scratch.permit_bytes();
    runs.iter()
        .map(DecompressedChunkRun::permit_bytes)
        .fold(0usize, usize::saturating_add)
        .saturating_add(lob_held)
        .saturating_add(scratch_held)
        .saturating_add(lob_persistent_permit.bytes())
        .saturating_add(lob_scratch_permit.bytes())
        .saturating_add(batch_reserve.bytes())
}

fn acquire_and_decompress_v2_plan(
    reader: &BakReader,
    container: &BakContainer,
    plan: &SelectiveV2Plan,
    scratch: &mut SelectiveDecompressScratch,
    ctx: &DecodeContext,
    keep_permit_overflow_ctx: &'static str,
    mut persistent_lob: Option<PersistentLobAcquire<'_, '_>>,
) -> BakResult<(SelectiveV2Window, SelectiveReadStats)> {
    let lob_ready = persistent_lob
        .as_ref()
        .is_none_or(|lob| lob.cfg.lob_cache_bytes == 0 || lob.resolver.is_some());
    let mut combined_permit = if let Some(permit) = try_acquire_reused_v2_window_permit(
        container,
        scratch,
        plan,
        lob_ready,
        persistent_lob.as_mut().map(|lob| &mut *lob.resolver),
        ctx,
    )? {
        permit
    } else {
        // Release retained scratch buffers and permit before any blocking `acquire_cancellable`
        // to prevent hold-and-wait deadlock under ByteBudget contention.
        scratch.release_scratch_buffers();
        match persistent_lob {
            Some(lob) => acquire_streaming_window_permit(
                lob.resolver,
                lob.stats,
                &lob.cfg,
                plan.combined_peak,
                ctx,
            )?,
            None => ctx
                .rt_handle
                .block_on(
                    ctx.budget
                        .acquire_cancellable(plan.combined_peak, &ctx.cancel),
                )
                .map_err(BakError::Core)?,
        }
    };
    let (runs, stats) = match decompress_selected_chunks_with_permit(
        reader,
        container,
        &plan.plan,
        scratch,
        Some(&mut combined_permit),
        Some(&ctx.cancel),
    ) {
        Ok(res) => res,
        Err(err) => {
            scratch.release_scratch_buffers();
            return Err(err);
        }
    };
    let keep_permit = plan
        .lob_persistent_bytes
        .checked_add(plan.lob_scratch_bytes)
        .and_then(|v| v.checked_add(plan.batch_reserve_bytes))
        .ok_or(BakError::Overflow {
            context: keep_permit_overflow_ctx,
        })?;
    if let Err(err) =
        retain_or_release_v2_scratch_permit(scratch, &mut combined_permit, keep_permit, ctx)
    {
        scratch.release_scratch_buffers();
        return Err(err);
    }
    if combined_permit.bytes() > keep_permit {
        combined_permit.release(combined_permit.bytes() - keep_permit)?;
    }
    let lob_persistent_permit = combined_permit.split(plan.lob_persistent_bytes)?;
    let batch_reserve = combined_permit.split(plan.batch_reserve_bytes)?;
    let lob_scratch_permit = combined_permit;
    Ok((
        SelectiveV2Window {
            runs,
            lob_persistent_permit,
            lob_scratch_permit,
            batch_reserve,
        },
        stats,
    ))
}

struct SelectiveTargetPage {
    mtf_off: u64,
    chunk_range: Range<usize>,
}

struct ActiveSelectiveV2Window {
    end_page_idx: usize,
    page_idx: usize,
    resume_slot: Option<u16>,
    plan: SelectiveV2Plan,
}

fn sum_chunk_range_uncomp_and_max_payload(
    container: &BakContainer,
    range: Range<usize>,
) -> BakResult<(usize, usize)> {
    let slice = container
        .chunks
        .get(range)
        .ok_or(BakError::InvalidContainer {
            offset: 0,
            detail: "selective window chunk index out of bounds",
        })?;
    let mut total_uncomp = 0usize;
    let mut max_payload = 0usize;
    for chunk in slice {
        total_uncomp =
            total_uncomp
                .checked_add(chunk.uncompressed_len)
                .ok_or(BakError::Overflow {
                    context: "selective_window_uncomp",
                })?;
        max_payload = max_payload.max(chunk.payload_len);
    }
    Ok((total_uncomp, max_payload))
}

/// Reusable planning scratch for merging and deduplicating sorted chunk ranges in place across
/// selective v2 windows, budget shrink loops, and backpressure yield narrowing.
#[derive(Default)]
struct SelectivePlanScratch {
    seen_runs: Vec<(usize, usize)>,
    chunk_boundaries: Vec<usize>,
    range_scratch: Vec<(usize, usize)>,
}

impl SelectivePlanScratch {
    fn reset_window(&mut self) {
        self.seen_runs.clear();
        self.chunk_boundaries.clear();
    }

    #[cfg(test)]
    fn uncovered_uncomp_bytes(
        &self,
        container: &BakContainer,
        range: Range<usize>,
    ) -> BakResult<usize> {
        self.uncovered_uncomp_and_max_payload(container, range)
            .map(|(uncomp, _)| uncomp)
    }

    fn uncovered_uncomp_and_max_payload(
        &self,
        container: &BakContainer,
        range: Range<usize>,
    ) -> BakResult<(usize, usize)> {
        if range.is_empty() {
            return Ok((0, 0));
        }
        let (r_start, r_end) = (range.start, range.end);
        if let Some(&(last_start, last_end)) = self.seen_runs.last() {
            if r_start >= last_start && r_end <= last_end {
                return Ok((0, 0));
            }
            if r_start >= last_end {
                return sum_chunk_range_uncomp_and_max_payload(container, r_start..r_end);
            }
        } else {
            return sum_chunk_range_uncomp_and_max_payload(container, r_start..r_end);
        }

        let mut added_uncomp = 0usize;
        let mut max_payload = 0usize;
        let mut cur = r_start;
        let idx = self.seen_runs.partition_point(|&(_, end)| end <= r_start);
        for &(s, e) in self.seen_runs.get(idx..).unwrap_or(&[]) {
            if s >= r_end {
                break;
            }
            if cur < s {
                let (seg_uncomp, seg_max_payload) =
                    sum_chunk_range_uncomp_and_max_payload(container, cur..s)?;
                added_uncomp = added_uncomp
                    .checked_add(seg_uncomp)
                    .ok_or(BakError::Overflow {
                        context: "selective_window_uncomp",
                    })?;
                max_payload = max_payload.max(seg_max_payload);
            }
            cur = cur.max(e);
            if cur >= r_end {
                break;
            }
        }
        if cur < r_end {
            let (seg_uncomp, seg_max_payload) =
                sum_chunk_range_uncomp_and_max_payload(container, cur..r_end)?;
            added_uncomp = added_uncomp
                .checked_add(seg_uncomp)
                .ok_or(BakError::Overflow {
                    context: "selective_window_uncomp",
                })?;
            max_payload = max_payload.max(seg_max_payload);
        }
        Ok((added_uncomp, max_payload))
    }

    fn insert_range(&mut self, range: Range<usize>) {
        if range.is_empty() {
            return;
        }
        let (mut new_start, mut new_end) = (range.start, range.end);
        if let Some(&mut (last_start, ref mut last_end)) = self.seen_runs.last_mut() {
            if new_start >= last_start && new_end <= *last_end {
                return;
            }
            if new_start == *last_end {
                *last_end = new_end;
                return;
            }
            if new_start > *last_end {
                self.seen_runs.push((new_start, new_end));
                return;
            }
        } else {
            self.seen_runs.push((new_start, new_end));
            return;
        }

        let first = self.seen_runs.partition_point(|&(_, end)| end < new_start);
        let mut last = first;
        while let Some(&(s, e)) = self.seen_runs.get(last) {
            if s > new_end {
                break;
            }
            new_start = new_start.min(s);
            new_end = new_end.max(e);
            last += 1;
        }
        if first == last {
            self.seen_runs.insert(first, (new_start, new_end));
        } else {
            self.seen_runs[first] = (new_start, new_end);
            if last > first + 1 {
                self.seen_runs.drain((first + 1)..last);
            }
        }
    }

    fn coalesce_range_scratch(&mut self) -> usize {
        if self.range_scratch.is_empty() {
            return 0;
        }
        if !self.range_scratch.is_sorted() {
            self.range_scratch.sort_unstable();
        }
        let mut write = 0usize;
        let mut unique_count = 0usize;
        for read in 0..self.range_scratch.len() {
            let (s, e) = self.range_scratch[read];
            if write > 0 && s <= self.range_scratch[write - 1].1 {
                let prev_end = self.range_scratch[write - 1].1;
                if e > prev_end {
                    unique_count = unique_count.saturating_add(e - prev_end);
                    self.range_scratch[write - 1].1 = e;
                }
            } else {
                self.range_scratch[write] = (s, e);
                unique_count = unique_count.saturating_add(e - s);
                write += 1;
            }
        }
        self.range_scratch.truncate(write);
        unique_count
    }

    fn collect_runs_from_pages(&mut self, pages: &[SelectiveTargetPage]) -> usize {
        self.range_scratch.clear();
        for page in pages {
            if !page.chunk_range.is_empty() {
                self.range_scratch
                    .push((page.chunk_range.start, page.chunk_range.end));
            }
        }
        self.coalesce_range_scratch()
    }

    fn collect_runs_from_offsets(&mut self, container: &BakContainer, offsets: &[u64]) -> usize {
        self.range_scratch.clear();
        let mut hint_idx: Option<usize> = None;
        for &mtf_off in offsets {
            if let Some(range) =
                chunk_range_overlapping_page_with_hint(container, mtf_off, hint_idx)
            {
                hint_idx = range.end.checked_sub(1);
                self.range_scratch.push((range.start, range.end));
            }
        }
        self.coalesce_range_scratch()
    }
}

struct V2WindowDecodeCore<'a> {
    reader: &'a BakReader,
    meta: &'a CachedBackupMetadata,
    allowed_lob_aus: Arc<HashSet<u64>>,
    lob_cache_bytes: usize,
    lob_decomp_scratch: usize,
    lob_resolver: Option<LazyLobResolver<'a>>,
    decomp_scratch: SelectiveDecompressScratch,
    plan_scratch: SelectivePlanScratch,
    max_uncomp: usize,
    avail_for_windows: usize,
    lob_stats: LazyLobStats,
    lob_overflow_ctx: &'static str,
    keep_permit_overflow_ctx: &'static str,
}

impl<'a> V2WindowDecodeCore<'a> {
    fn new(
        reader: &'a BakReader,
        meta: &'a CachedBackupMetadata,
        allowed_lob_aus: Arc<HashSet<u64>>,
        max_uncomp: usize,
        ctx: &DecodeContext,
        lob_overflow_ctx: &'static str,
        keep_permit_overflow_ctx: &'static str,
    ) -> BakResult<Self> {
        let has_lob = !allowed_lob_aus.is_empty();
        let min_window = meta.v2_max_chunk_uncomp.max(PAGE_SIZE);
        let (lob_cache_bytes, lob_decomp_scratch) =
            compute_lazy_lob_budget(has_lob, true, meta, ctx, min_window)?;
        let avail_for_windows = ctx.budget.capacity().saturating_sub(lob_cache_bytes);
        Ok(Self {
            reader,
            meta,
            allowed_lob_aus,
            lob_cache_bytes,
            lob_decomp_scratch,
            lob_resolver: None,
            decomp_scratch: SelectiveDecompressScratch::new(),
            plan_scratch: SelectivePlanScratch::default(),
            max_uncomp,
            avail_for_windows,
            lob_stats: LazyLobStats::default(),
            lob_overflow_ctx,
            keep_permit_overflow_ctx,
        })
    }

    fn max_run_pool_bytes(&self) -> usize {
        self.avail_for_windows
            .min(DEFAULT_STREAMING_WINDOW_BYTES)
            .min(self.max_uncomp)
    }

    fn acquire_and_decompress_plan(
        &mut self,
        plan: &SelectiveV2Plan,
        ctx: &DecodeContext,
    ) -> BakResult<(SelectiveV2Window, SelectiveReadStats)> {
        let cfg = StreamingLobPermitConfig {
            reader: self.reader,
            meta: self.meta,
            allowed_lob_aus: &self.allowed_lob_aus,
            lob_cache_bytes: self.lob_cache_bytes,
            max_lob_uncomp: self.max_uncomp,
            overflow_ctx: self.lob_overflow_ctx,
        };
        acquire_and_decompress_v2_plan(
            self.reader,
            &self.meta.container,
            plan,
            &mut self.decomp_scratch,
            ctx,
            self.keep_permit_overflow_ctx,
            Some(PersistentLobAcquire {
                resolver: &mut self.lob_resolver,
                stats: &mut self.lob_stats,
                cfg,
            }),
        )
    }

    fn decode_window_runs<F>(
        &mut self,
        window: SelectiveV2Window,
        ctx: &mut DecodeContext,
        page_idx: &mut usize,
        resume_slot: &mut Option<u16>,
        mut page_offset_at: F,
    ) -> BakResult<WindowLoopOutcome>
    where
        F: FnMut(usize) -> Option<u64>,
    {
        let SelectiveV2Window {
            runs,
            mut lob_persistent_permit,
            lob_scratch_permit,
            mut batch_reserve,
        } = window;

        let held_by_self = held_v2_window_bytes(
            &runs,
            self.lob_resolver.as_ref(),
            &self.decomp_scratch,
            &lob_persistent_permit,
            &lob_scratch_permit,
            &batch_reserve,
        );
        let effective_batch_bytes = ctx.effective_batch_bytes(held_by_self);

        let decode_result = {
            let mut backed = self
                .lob_resolver
                .as_mut()
                .map(|resolver| WindowBackedLazyLob {
                    resolver,
                    window: ActiveWindowSlice::Runs(&runs),
                });
            let lob_ref = backed
                .as_mut()
                .map(|r| LobStoreRef::Lazy(r as &mut dyn LazyLobPageFetcher));
            decode_page_window(
                ctx,
                WindowDecodeParams {
                    lob_ref,
                    effective_batch_bytes,
                    lob_reserved_bytes: lob_scratch_permit.bytes(),
                },
                &mut batch_reserve,
                page_idx,
                resume_slot,
                FnPageProvider::new(|idx| {
                    let Some(mtf_off) = page_offset_at(idx) else {
                        return Ok(WindowPage::End);
                    };
                    Ok(match slice_page_from_runs(&runs, mtf_off) {
                        Some(raw_page) => WindowPage::Borrowed(mtf_off, raw_page),
                        None => WindowPage::Skip,
                    })
                }),
            )
        };
        let lob_finish_res = finish_lob_decomp_scratch_for_window(
            &decode_result,
            &mut self.lob_resolver,
            &mut lob_persistent_permit,
            self.lob_decomp_scratch,
            ctx,
        );
        let max_pool_bytes = self.max_run_pool_bytes();
        finish_v2_window_scratch(
            &decode_result,
            &lob_finish_res,
            runs,
            &mut self.decomp_scratch,
            max_pool_bytes,
        );
        lob_finish_res?;
        decode_result
    }

    fn narrow_plan_if_smaller(
        &self,
        plan: &mut SelectiveV2Plan,
        rem_unique: usize,
        ctx: &DecodeContext,
    ) -> BakResult<()> {
        if rem_unique < plan.plan.unique_count {
            *plan = build_selective_v2_window_plan_from_runs(
                self.meta,
                self.plan_scratch.range_scratch.clone(),
                self.lob_cache_bytes,
                self.lob_decomp_scratch,
                self.max_uncomp,
                ctx,
            )?;
        }
        Ok(())
    }

    fn release_persistent_permits(&mut self) {
        self.decomp_scratch.release_scratch_buffers();
        release_lob_resolver(&mut self.lob_resolver, &mut self.lob_stats);
    }
}

struct SelectiveV2Source<'a> {
    core: V2WindowDecodeCore<'a>,
    target_pages: Vec<SelectiveTargetPage>,
    window_target: usize,
    next_page_idx: usize,
    active_window: Option<ActiveSelectiveV2Window>,
    stats: SelectiveReadStats,
    #[cfg(test)]
    plan_build_calls: usize,
}

impl<'a> SelectiveV2Source<'a> {
    fn new(
        reader: &'a BakReader,
        meta: &'a CachedBackupMetadata,
        range: ExtentRange,
        allowed_lob_aus: Arc<HashSet<u64>>,
        max_uncomp: usize,
        ctx: &DecodeContext,
    ) -> BakResult<Self> {
        let raw_pages = collect_selective_target_pages(&meta.alloc_index, range)?;
        let mut target_pages = Vec::with_capacity(raw_pages.len());
        let mut last_chunk_idx: Option<usize> = None;
        for mtf_off in raw_pages {
            if ctx.cancel.is_cancelled() {
                return Err(BakError::Core(CoreError::Cancelled));
            }
            let chunk_range = match chunk_range_overlapping_page_with_hint(
                &meta.container,
                mtf_off,
                last_chunk_idx,
            ) {
                Some(range) => {
                    last_chunk_idx = range.end.checked_sub(1);
                    range
                }
                None => 0..0,
            };
            target_pages.push(SelectiveTargetPage {
                mtf_off,
                chunk_range,
            });
        }

        let core = V2WindowDecodeCore::new(
            reader,
            meta,
            allowed_lob_aus,
            max_uncomp,
            ctx,
            "selective_v2_lob_plus_window",
            "selective_v2_keep_permit",
        )?;
        let window_target = (core.avail_for_windows / 2)
            .clamp(1, DEFAULT_STREAMING_WINDOW_BYTES)
            .min(max_uncomp.max(1));

        Ok(Self {
            core,
            target_pages,
            window_target,
            next_page_idx: 0,
            active_window: None,
            stats: SelectiveReadStats {
                total_chunks: meta.container.chunks.len(),
                chunks_decompressed: 0,
                compressed_bytes_read: 0,
                total_compressed_bytes: 0,
            },
            #[cfg(test)]
            plan_build_calls: 0,
        })
    }

    fn build_window_plan(
        &mut self,
        runs: Vec<(usize, usize)>,
        ctx: &DecodeContext,
    ) -> BakResult<SelectiveV2Plan> {
        #[cfg(test)]
        {
            self.plan_build_calls += 1;
        }
        build_selective_v2_window_plan_from_runs(
            self.core.meta,
            runs,
            self.core.lob_cache_bytes,
            self.core.lob_decomp_scratch,
            self.core.max_uncomp,
            ctx,
        )
    }

    fn window_exceeds_budget(
        &self,
        plan: &SelectiveV2Plan,
        max_window_bytes: usize,
    ) -> BakResult<bool> {
        let peak = plan.plan.peak_bytes()?;
        Ok(peak > max_window_bytes
            || plan
                .plan
                .total_uncomp
                .saturating_add(self.core.lob_decomp_scratch)
                > self.core.avail_for_windows)
    }

    fn build_plan_for_page_prefix(
        &mut self,
        start_idx: usize,
        end_idx: usize,
        ctx: &DecodeContext,
    ) -> BakResult<SelectiveV2Plan> {
        let _ = self
            .core
            .plan_scratch
            .collect_runs_from_pages(&self.target_pages[start_idx..end_idx]);
        let runs = self.core.plan_scratch.range_scratch.clone();
        self.build_window_plan(runs, ctx)
    }

    fn shrink_window_binary_search(
        &mut self,
        start_idx: usize,
        max_window_bytes: usize,
        ctx: &DecodeContext,
    ) -> BakResult<(usize, SelectiveV2Plan)> {
        let mut probe = self.core.plan_scratch.chunk_boundaries.len() - 1;
        let mut step = 1usize;
        let mut hi_fail: Option<usize> = None;

        let (lo_ok, mut best_end, mut best_plan) = loop {
            let cand_end = self.core.plan_scratch.chunk_boundaries[probe];
            let cand_plan = self.build_plan_for_page_prefix(start_idx, cand_end, ctx)?;
            if self.window_exceeds_budget(&cand_plan, max_window_bytes)? {
                if probe == 0 {
                    return Ok((cand_end, cand_plan));
                }
                hi_fail = Some(probe);
                probe = probe.saturating_sub(step);
                step = step.saturating_mul(2);
            } else {
                break (probe, cand_end, cand_plan);
            }
        };

        if let Some(fail_idx) = hi_fail
            && lo_ok + 1 < fail_idx
        {
            let mut lo = lo_ok + 1;
            let mut hi = fail_idx - 1;
            while lo <= hi {
                let mid = lo.midpoint(hi);
                let cand_end = self.core.plan_scratch.chunk_boundaries[mid];
                let cand_plan = self.build_plan_for_page_prefix(start_idx, cand_end, ctx)?;
                if self.window_exceeds_budget(&cand_plan, max_window_bytes)? {
                    hi = mid - 1;
                } else {
                    best_end = cand_end;
                    best_plan = cand_plan;
                    lo = mid + 1;
                }
            }
        }

        Ok((best_end, best_plan))
    }

    fn shrink_window_to_budget(
        &mut self,
        start_idx: usize,
        mut end_idx: usize,
        mut win_plan: SelectiveV2Plan,
        max_window_bytes: usize,
        runs_monotonic: bool,
        ctx: &DecodeContext,
    ) -> BakResult<(usize, SelectiveV2Plan)> {
        if !self.window_exceeds_budget(&win_plan, max_window_bytes)?
            || self.core.plan_scratch.chunk_boundaries.is_empty()
        {
            return Ok((end_idx, win_plan));
        }

        // When `avail_for_windows - max_window_bytes >= DEFAULT_COALESCED_CHUNK_SPAN_BYTES`,
        // `span_cap` in `plan_selected_chunk_runs` is constant at
        // `DEFAULT_COALESCED_CHUNK_SPAN_BYTES` across all boundaries (since greedy sizing
        // guarantees `total_uncomp <= max_window_bytes`). Combined with monotonic chunk runs,
        // `peak_bytes` is monotonically non-decreasing across `chunk_boundaries`, so galloping
        // plus binary search finds the exact same largest fitting boundary as linear popping in
        // O(log k) <= O(log B) plan checks.
        if self.core.avail_for_windows.saturating_sub(max_window_bytes)
            >= DEFAULT_COALESCED_CHUNK_SPAN_BYTES
            && runs_monotonic
        {
            return self.shrink_window_binary_search(start_idx, max_window_bytes, ctx);
        }

        while self.window_exceeds_budget(&win_plan, max_window_bytes)? {
            let Some(prev_end) = self.core.plan_scratch.chunk_boundaries.pop() else {
                break;
            };
            end_idx = prev_end;
            win_plan = self.build_plan_for_page_prefix(start_idx, end_idx, ctx)?;
        }
        Ok((end_idx, win_plan))
    }

    /// Partition the next bounded slice of `self.target_pages[self.next_page_idx..]` whose
    /// combined uncompressed and scratch bytes fit within `DEFAULT_STREAMING_WINDOW_BYTES` and
    /// available `ByteBudget` headroom, always advancing by at least one target page.
    fn prepare_next_window(&mut self, ctx: &DecodeContext) -> BakResult<bool> {
        let start_idx = self.next_page_idx;
        if start_idx >= self.target_pages.len() {
            return Ok(false);
        }

        let max_window_bytes = self
            .core
            .avail_for_windows
            .min(DEFAULT_STREAMING_WINDOW_BYTES);
        let mut end_idx = start_idx;
        let mut greedy_uncomp = 0usize;
        let mut greedy_max_payload = 0usize;
        let mut runs_monotonic = true;
        self.core.plan_scratch.reset_window();

        while let Some(page) = self.target_pages.get(end_idx) {
            if ctx.cancel.is_cancelled() {
                return Err(BakError::Core(CoreError::Cancelled));
            }
            let (added_uncomp, added_max_payload) =
                self.core.plan_scratch.uncovered_uncomp_and_max_payload(
                    &self.core.meta.container,
                    page.chunk_range.clone(),
                )?;
            let next_uncomp =
                greedy_uncomp
                    .checked_add(added_uncomp)
                    .ok_or(BakError::Overflow {
                        context: "selective_window_uncomp",
                    })?;
            let next_max_payload = greedy_max_payload.max(added_max_payload);
            // `coalesced_chunk_scratch_bytes` is always at least the max `payload_len` across
            // covered chunks. Use `checked_add` so oversized chunk descriptors still fall through
            // to `plan.plan.peak_bytes()?` and surface `BakError::Overflow`.
            let lower_bound_exceeds_window = next_uncomp
                .checked_add(next_max_payload)
                .is_some_and(|min_peak| min_peak > max_window_bytes);
            let lower_bound_exceeds_lob = next_uncomp.saturating_add(self.core.lob_decomp_scratch)
                > self.core.avail_for_windows;
            if end_idx > start_idx
                && added_uncomp > 0
                && (next_uncomp > self.window_target
                    || lower_bound_exceeds_window
                    || lower_bound_exceeds_lob)
            {
                break;
            }
            if end_idx > start_idx && added_uncomp > 0 {
                self.core.plan_scratch.chunk_boundaries.push(end_idx);
            }
            if !page.chunk_range.is_empty()
                && self
                    .core
                    .plan_scratch
                    .seen_runs
                    .last()
                    .is_some_and(|&(last_start, _)| page.chunk_range.start < last_start)
            {
                runs_monotonic = false;
            }
            self.core
                .plan_scratch
                .insert_range(page.chunk_range.clone());
            greedy_uncomp = next_uncomp;
            greedy_max_payload = next_max_payload;
            end_idx += 1;
        }

        let initial_runs = self.core.plan_scratch.seen_runs.clone();
        let initial_plan = self.build_window_plan(initial_runs, ctx)?;
        let (end_idx, win_plan) = self.shrink_window_to_budget(
            start_idx,
            end_idx,
            initial_plan,
            max_window_bytes,
            runs_monotonic,
            ctx,
        )?;

        self.next_page_idx = end_idx;
        self.active_window = Some(ActiveSelectiveV2Window {
            end_page_idx: end_idx,
            page_idx: start_idx,
            resume_slot: None,
            plan: win_plan,
        });
        Ok(true)
    }

    fn acquire_and_decompress_active_window(
        &mut self,
        ctx: &DecodeContext,
    ) -> BakResult<Option<SelectiveV2Window>> {
        if self.active_window.is_none() && !self.prepare_next_window(ctx)? {
            return Ok(None);
        }
        let Some(active) = self.active_window.as_ref() else {
            return Ok(None);
        };
        let (window, stats) = self.core.acquire_and_decompress_plan(&active.plan, ctx)?;
        self.stats.chunks_decompressed = self
            .stats
            .chunks_decompressed
            .saturating_add(stats.chunks_decompressed);
        self.stats.compressed_bytes_read = self
            .stats
            .compressed_bytes_read
            .saturating_add(stats.compressed_bytes_read);
        self.stats.total_compressed_bytes = stats.total_compressed_bytes;
        Ok(Some(window))
    }
}

struct SelectiveV2Window {
    runs: Vec<DecompressedChunkRun>,
    lob_persistent_permit: BudgetPermit,
    lob_scratch_permit: BudgetPermit,
    batch_reserve: BudgetPermit,
}

impl PageWindowSource for SelectiveV2Source<'_> {
    fn has_more(&self) -> bool {
        self.active_window.is_some() || self.next_page_idx < self.target_pages.len()
    }

    fn decode_next_window(&mut self, ctx: &mut DecodeContext) -> BakResult<WindowOutcome> {
        let Some(window) = self.acquire_and_decompress_active_window(ctx)? else {
            return Ok(WindowOutcome::Continue);
        };
        let Some(active) = self.active_window.as_mut() else {
            return Ok(WindowOutcome::Continue);
        };
        let end_page_idx = active.end_page_idx;
        let target_pages = &self.target_pages;
        let outcome = self.core.decode_window_runs(
            window,
            ctx,
            &mut active.page_idx,
            &mut active.resume_slot,
            |idx| {
                if idx >= end_page_idx {
                    return None;
                }
                target_pages.get(idx).map(|page| page.mtf_off)
            },
        )?;
        map_v2_window_outcome(outcome, &mut self.active_window, |active| {
            if active.page_idx >= active.end_page_idx {
                return Ok(false);
            }
            let rem_pages = self
                .target_pages
                .get(active.page_idx..active.end_page_idx)
                .unwrap_or(&[]);
            let rem_unique = self.core.plan_scratch.collect_runs_from_pages(rem_pages);
            self.core
                .narrow_plan_if_smaller(&mut active.plan, rem_unique, ctx)?;
            Ok(true)
        })
    }

    fn release_persistent_permits(&mut self) {
        self.core.release_persistent_permits();
    }

    fn log_summary(&self, ctx: &DecodeContext) {
        tracing::debug!(
            table = %ctx.table_id,
            mode = "selective",
            chunks_decompressed = self.stats.chunks_decompressed,
            total_chunks = self.stats.total_chunks,
            compressed_bytes_read = self.stats.compressed_bytes_read,
            lob_pages_read = self.core.lob_stats.pages_read,
            lob_cache_hits = self.core.lob_stats.cache_hits,
            lob_chunks_decompressed = self.core.lob_stats.chunks_decompressed,
            rows = ctx.emitted_rows,
            batches = ctx.batches_sent,
            "decoded SQL Server selective backup partition"
        );
    }
}

/// Selective range-read decoder for uncompressed `TAPE` MTF backups: reads ONLY the targeted 8 KiB
/// data pages (coalescing contiguous spans up to [`DEFAULT_COALESCED_PAGE_SPAN_BYTES`]) and
/// fetches off-row LOB pages lazily on demand through a bounded LRU cache.
struct SelectiveUncompressedSource<'a> {
    reader: &'a BakReader,
    meta: &'a CachedBackupMetadata,
    target_pages: Vec<u64>,
    allowed_lob_aus: Arc<HashSet<u64>>,
    lob_cache_bytes: usize,
    lob_scratch_bytes: usize,
    page_span_buf_bytes: usize,
    working_bytes: usize,
    lob_resolver: Option<LazyLobResolver<'a>>,
    span_buf: CoalescedPageSpanBuffer,
    span_buf_permit: Option<BudgetPermit>,
    page_idx: usize,
    resume_slot: Option<u16>,
    pages_read: usize,
    lob_stats: LazyLobStats,
}

impl<'a> SelectiveUncompressedSource<'a> {
    fn new(
        reader: &'a BakReader,
        meta: &'a CachedBackupMetadata,
        range: ExtentRange,
        allowed_lob_aus: Arc<HashSet<u64>>,
        ctx: &DecodeContext,
    ) -> BakResult<Self> {
        let target_pages = collect_selective_target_pages(&meta.alloc_index, range)?;
        let (lob_cache_bytes, lob_scratch_bytes, page_span_buf_bytes, working_bytes) =
            if target_pages.is_empty() {
                (0, 0, 0, 0)
            } else {
                let has_lob = !allowed_lob_aus.is_empty();
                let (lob_cache_bytes, _) =
                    compute_lazy_lob_budget(has_lob, false, meta, ctx, PAGE_SIZE)?;
                let base_working_bytes =
                    lob_cache_bytes
                        .checked_add(PAGE_SIZE)
                        .ok_or(BakError::Overflow {
                            context: "selective_uncompressed_working_bytes",
                        })?;
                let lob_scratch_bytes = lob_cache_bytes
                    .min(ctx.max_lob_bytes)
                    .min(ctx.budget.capacity().saturating_sub(base_working_bytes));
                let min_working_bytes = base_working_bytes.checked_add(lob_scratch_bytes).ok_or(
                    BakError::Overflow {
                        context: "selective_uncompressed_working_bytes",
                    },
                )?;
                let extra_headroom = ctx.budget.capacity().saturating_sub(min_working_bytes) / 2;
                let max_extra = (extra_headroom / PAGE_SIZE).saturating_mul(PAGE_SIZE);
                let budget_span_cap = PAGE_SIZE
                    .saturating_add(max_extra)
                    .min(DEFAULT_COALESCED_PAGE_SPAN_BYTES);
                let page_span_buf_bytes =
                    max_coalesced_page_span_bytes(&target_pages, budget_span_cap)?.max(PAGE_SIZE);
                let working_bytes = lob_cache_bytes
                    .checked_add(page_span_buf_bytes)
                    .and_then(|v| v.checked_add(lob_scratch_bytes))
                    .ok_or(BakError::Overflow {
                        context: "selective_uncompressed_working_bytes",
                    })?;
                (
                    lob_cache_bytes,
                    lob_scratch_bytes,
                    page_span_buf_bytes,
                    working_bytes,
                )
            };

        Ok(Self {
            reader,
            meta,
            target_pages,
            allowed_lob_aus,
            lob_cache_bytes,
            lob_scratch_bytes,
            page_span_buf_bytes,
            working_bytes,
            lob_resolver: None,
            span_buf: CoalescedPageSpanBuffer::empty(),
            span_buf_permit: None,
            page_idx: 0,
            resume_slot: None,
            pages_read: 0,
            lob_stats: LazyLobStats::default(),
        })
    }

    fn acquire_window_permit(
        &mut self,
        batch_reserve_bytes: usize,
        ctx: &DecodeContext,
    ) -> BakResult<BudgetPermit> {
        let per_window_bytes = self
            .lob_scratch_bytes
            .checked_add(batch_reserve_bytes)
            .ok_or(BakError::Overflow {
                context: "selective_uncompressed_acquire_bytes",
            })?;

        // Fast path: if both persistent caches (`span_buf_permit` and `lob_resolver` when needed)
        // are already warm across a `WindowOutcome::Continue` boundary, acquire only the
        // per-window scratch + batch reserve non-blockingly so warm LOB pages and unread
        // prefetched span pages survive.
        if self.span_buf_permit.is_some()
            && (self.lob_cache_bytes == 0 || self.lob_resolver.is_some())
            && let Some(p) = ctx
                .budget
                .try_acquire(per_window_bytes)
                .map_err(BakError::Core)?
        {
            return Ok(p);
        }

        // Release any held span buffer permit (and warm LOB resolver if span was held) so
        // `acquire_streaming_window_permit` never blocks while holding `span_buf_permit`.
        if self.span_buf_permit.is_some() {
            self.release_persistent_permits();
        }
        let span_plus_window_bytes = self
            .page_span_buf_bytes
            .checked_add(per_window_bytes)
            .ok_or(BakError::Overflow {
                context: "selective_uncompressed_acquire_bytes",
            })?;
        let cfg = StreamingLobPermitConfig {
            reader: self.reader,
            meta: self.meta,
            allowed_lob_aus: &self.allowed_lob_aus,
            lob_cache_bytes: self.lob_cache_bytes,
            max_lob_uncomp: MAX_TOTAL_UNCOMPRESSED_BYTES,
            overflow_ctx: "selective_uncompressed_lob_plus_win",
        };
        let mut acquired = acquire_streaming_window_permit(
            &mut self.lob_resolver,
            &mut self.lob_stats,
            &cfg,
            span_plus_window_bytes,
            ctx,
        )?;
        let span_permit = acquired.split(self.page_span_buf_bytes)?;
        self.span_buf = CoalescedPageSpanBuffer::with_capacity(self.page_span_buf_bytes);
        self.span_buf_permit = Some(span_permit);
        Ok(acquired)
    }
}

impl PageWindowSource for SelectiveUncompressedSource<'_> {
    fn has_more(&self) -> bool {
        self.page_idx < self.target_pages.len()
    }

    fn decode_next_window(&mut self, ctx: &mut DecodeContext) -> BakResult<WindowOutcome> {
        let remaining_data_bytes = self
            .target_pages
            .len()
            .saturating_sub(self.page_idx)
            .saturating_mul(PAGE_SIZE);
        let batch_reserve_bytes = compute_batch_reserve_bytes(
            remaining_data_bytes,
            ctx.target_batch_bytes,
            &ctx.budget,
            self.working_bytes,
        );
        let mut win_permit = self.acquire_window_permit(batch_reserve_bytes, ctx)?;
        let mut batch_reserve = win_permit.split(batch_reserve_bytes)?;
        let lob_held = self
            .lob_resolver
            .as_ref()
            .map_or(0, LazyLobResolver::permit_bytes);
        let span_held = self.span_buf_permit.as_ref().map_or(0, BudgetPermit::bytes);
        let effective_batch_bytes = ctx.effective_batch_bytes(
            win_permit
                .bytes()
                .saturating_add(lob_held)
                .saturating_add(span_held)
                .saturating_add(batch_reserve.bytes()),
        );
        let lob_ref = self
            .lob_resolver
            .as_mut()
            .map(|r| LobStoreRef::Lazy(r as &mut dyn LazyLobPageFetcher));
        let provider = CoalescedSpanPageProvider {
            span_buf: &mut self.span_buf,
            reader: self.reader,
            target_pages: &self.target_pages,
            max_span_bytes: self.page_span_buf_bytes,
            context: "selective_uncompressed_page",
            pages_read: &mut self.pages_read,
        };
        let outcome = decode_page_window(
            ctx,
            WindowDecodeParams {
                lob_ref,
                effective_batch_bytes,
                lob_reserved_bytes: self.lob_scratch_bytes,
            },
            &mut batch_reserve,
            &mut self.page_idx,
            &mut self.resume_slot,
            provider,
        )?;
        match outcome {
            WindowLoopOutcome::Finished | WindowLoopOutcome::MaxRowsReached => {
                Ok(WindowOutcome::Continue)
            }
            WindowLoopOutcome::ReceiverClosed => Ok(WindowOutcome::ReceiverClosed),
            WindowLoopOutcome::NeedBlockingSend(batch) => {
                Ok(WindowOutcome::NeedBlockingSend(batch))
            }
        }
    }

    fn release_persistent_permits(&mut self) {
        release_lob_resolver(&mut self.lob_resolver, &mut self.lob_stats);
        self.span_buf.release();
        self.span_buf_permit = None;
    }

    fn log_summary(&self, ctx: &DecodeContext) {
        tracing::debug!(
            table = %ctx.table_id,
            mode = "selective_uncompressed",
            pages_read = self.pages_read,
            lob_pages_read = self.lob_stats.pages_read,
            lob_cache_hits = self.lob_stats.cache_hits,
            rows = ctx.emitted_rows,
            batches = ctx.batches_sent,
            "decoded SQL Server uncompressed selective backup partition"
        );
    }
}

/// Lazy cursor yielding leaf `PageType::Data` MTF page offsets for a table's `IN_ROW_DATA`
/// allocation units in strictly increasing, deduplicated MTF stream order.
///
/// Uses a zero-allocation direct slice index fast path for single-AU tables (`K == 1`) and a
/// deduplicating min-heap k-way merge for multi-AU tables (`K > 1`), relying on the invariant that
/// `MetadataScanAccumulator::observe_page` appends per-AU offsets in MTF stream order.
enum TableDataPageCursor<'a> {
    Empty,
    Single {
        offsets: &'a [u64],
        pos: usize,
    },
    Owned {
        offsets: Vec<u64>,
        pos: usize,
    },
    Multi {
        slices: Vec<&'a [u64]>,
        heap: BinaryHeap<(Reverse<u64>, usize, usize)>,
    },
}

impl<'a> TableDataPageCursor<'a> {
    fn new(meta: &'a CachedBackupMetadata, au_ids: &[u64]) -> Self {
        let mut slices: Vec<&'a [u64]> = Vec::new();
        if au_ids.len() <= 1 {
            for &au in au_ids {
                if let Some(entry) = meta.data_page_offsets_by_au.get(&au)
                    && !entry.offsets.is_empty()
                {
                    slices.push(entry.offsets.as_slice());
                }
            }
        } else {
            let mut seen = HashSet::with_capacity(au_ids.len());
            for &au in au_ids {
                if seen.insert(au)
                    && let Some(entry) = meta.data_page_offsets_by_au.get(&au)
                    && !entry.offsets.is_empty()
                {
                    slices.push(entry.offsets.as_slice());
                }
            }
        }
        Self::from_slices(slices)
    }

    fn from_owned(offsets: Vec<u64>) -> Self {
        if offsets.is_empty() {
            Self::Empty
        } else {
            Self::Owned { offsets, pos: 0 }
        }
    }

    fn from_slices(slices: Vec<&'a [u64]>) -> Self {
        let non_empty: Vec<&'a [u64]> = slices.into_iter().filter(|s| !s.is_empty()).collect();
        match non_empty.len() {
            0 => Self::Empty,
            1 => Self::Single {
                offsets: non_empty[0],
                pos: 0,
            },
            n => {
                let mut heap = BinaryHeap::with_capacity(n);
                for (slice_idx, slice) in non_empty.iter().enumerate() {
                    if let Some(&first) = slice.first() {
                        heap.push((Reverse(first), slice_idx, 0));
                    }
                }
                Self::Multi {
                    slices: non_empty,
                    heap,
                }
            }
        }
    }

    fn peek(&self) -> Option<u64> {
        match self {
            Self::Empty => None,
            Self::Single { offsets, pos } => offsets.get(*pos).copied(),
            Self::Owned { offsets, pos } => offsets.get(*pos).copied(),
            Self::Multi { heap, .. } => heap.peek().map(|&(Reverse(off), _, _)| off),
        }
    }

    fn is_empty(&self) -> bool {
        self.peek().is_none()
    }

    fn next(&mut self) -> Option<u64> {
        match self {
            Self::Empty => None,
            Self::Single { offsets, pos } => {
                let val = *offsets.get(*pos)?;
                *pos += 1;
                while offsets.get(*pos).copied() == Some(val) {
                    *pos += 1;
                }
                Some(val)
            }
            Self::Owned { offsets, pos } => {
                let val = *offsets.get(*pos)?;
                *pos += 1;
                while offsets.get(*pos).copied() == Some(val) {
                    *pos += 1;
                }
                Some(val)
            }
            Self::Multi { slices, heap } => {
                let (Reverse(val), s_idx, e_idx) = heap.pop()?;
                Self::advance_slice_past(slices, heap, s_idx, e_idx, val);
                while let Some(&(Reverse(top), dup_s, dup_e)) = heap.peek() {
                    if top != val {
                        break;
                    }
                    let _ = heap.pop();
                    Self::advance_slice_past(slices, heap, dup_s, dup_e, val);
                }
                Some(val)
            }
        }
    }

    fn advance_slice_past(
        slices: &[&'a [u64]],
        heap: &mut BinaryHeap<(Reverse<u64>, usize, usize)>,
        slice_idx: usize,
        cur_idx: usize,
        val: u64,
    ) {
        let Some(slice) = slices.get(slice_idx) else {
            return;
        };
        let mut next_idx = cur_idx + 1;
        while let Some(&next_off) = slice.get(next_idx) {
            if next_off != val {
                heap.push((Reverse(next_off), slice_idx, next_idx));
                return;
            }
            next_idx += 1;
        }
    }
}

/// Compute the earliest MTF offset at which any allocation unit in `data_au_ids` was truncated
/// by the per-AU sample prefix cap. All leaf data pages across `data_au_ids` with
/// `mtf_offset <= watermark` are guaranteed to be present in `data_page_offsets_by_au`.
fn compute_truncation_watermark(meta: &CachedBackupMetadata, data_au_ids: &[u64]) -> Option<u64> {
    data_au_ids
        .iter()
        .filter_map(|au| meta.data_page_offsets_by_au.get(au))
        .filter(|entry| entry.truncated)
        .filter_map(|entry| entry.offsets.last().copied())
        .min()
}

/// Attempt to collect remaining target page MTF offsets (`>= resume_start_off`) in MTF stream
/// order using `AllocationIndex` selective ranges when every AU in `data_au_ids` has IAM
/// coverage and the remaining page count stays within [`MAX_SELECTIVE_SAMPLE_CONTINUATION_PAGES`].
///
/// Returns `Ok(None)` when IAM coverage is absent/incomplete or the remaining page count exceeds
/// the selective continuation cap, signaling the caller to fall back to bounded streaming.
fn try_collect_selective_continuation_pages(
    meta: &CachedBackupMetadata,
    data_au_ids: &[u64],
    resume_start_off: u64,
) -> BakResult<Option<Vec<u64>>> {
    if data_au_ids.is_empty() || meta.alloc_index.iam_pages().is_empty() {
        return Ok(None);
    }
    let all_aus_have_iam = data_au_ids
        .iter()
        .all(|au| meta.alloc_index.has_iam_for_au(*au));
    if !all_aus_have_iam {
        return Ok(None);
    }
    let target_aus: HashSet<u64> = data_au_ids.iter().copied().collect();
    let ranges = meta
        .alloc_index
        .extent_ranges_for_aus(&target_aus, u64::MAX);
    if ranges.is_empty() {
        return Ok(None);
    }
    let mut offsets = Vec::new();
    for range in ranges {
        let (fid_i16, lower, upper) = resolve_selective_page_bounds(range)?;
        if lower >= upper {
            continue;
        }
        for (pid, mtf_off) in meta.alloc_index.page_mtf_offsets_in_range(lower, upper) {
            if pid.file_id != fid_i16 {
                break;
            }
            if mtf_off >= resume_start_off {
                if offsets.len() >= MAX_SELECTIVE_SAMPLE_CONTINUATION_PAGES {
                    return Ok(None);
                }
                offsets.push(mtf_off);
            }
        }
    }
    offsets.sort_unstable();
    offsets.dedup();
    Ok(Some(offsets))
}

fn streaming_v2_bounds_from_offset(
    container: &BakContainer,
    resume_start_off: u64,
) -> StreamingV2Bounds {
    let start_block = container.chunks.partition_point(|chunk| {
        let c_end = chunk
            .uncompressed_offset
            .saturating_add(u64::try_from(chunk.uncompressed_len).unwrap_or(0));
        c_end <= resume_start_off
    });
    StreamingV2Bounds {
        start_block,
        end_block: container.chunks.len(),
        start_off: resume_start_off,
        end_off: container.total_uncompressed_bytes,
    }
}

struct ActiveSampleV2Window {
    page_offsets: Vec<u64>,
    page_idx: usize,
    resume_slot: Option<u16>,
    plan: SelectiveV2Plan,
}

/// Indexed leaf-page sampler for compressed `MSSQLBAK` v2 backups with lazy k-way data page
/// streaming and unified on-demand [`LazyLobResolver`] resolution.
///
/// Pulls only the next chunk-aligned window of target data pages from [`TableDataPageCursor`],
/// decompresses each data chunk once, reuses already-decompressed window runs via
/// [`ActiveWindowSlice::Runs`] before fetching external LOB chunks, and stops immediately once
/// `max_rows` is reached. If any table AU was truncated by the per-AU prefix cap and `max_rows`
/// is not reached at the truncation watermark, sampling seamlessly resumes past the watermark via
/// `AllocationIndex` selective ranges or [`StreamingV2Source`] fallback.
struct SampleIndexedV2Source<'a> {
    core: V2WindowDecodeCore<'a>,
    data_au_ids: Vec<u64>,
    cursor: TableDataPageCursor<'a>,
    truncation_watermark: Option<u64>,
    streaming_fallback: Option<Box<StreamingV2Source<'a>>>,
    last_chunk_idx: Option<usize>,
    active_window: Option<ActiveSampleV2Window>,
    chunks_decompressed: usize,
}

impl<'a> SampleIndexedV2Source<'a> {
    fn new(
        reader: &'a BakReader,
        meta: &'a CachedBackupMetadata,
        data_au_ids: &[u64],
        allowed_lob_aus: Arc<HashSet<u64>>,
        max_uncomp: usize,
        ctx: &DecodeContext,
    ) -> BakResult<Self> {
        let cursor = TableDataPageCursor::new(meta, data_au_ids);
        let truncation_watermark = compute_truncation_watermark(meta, data_au_ids);
        let core = V2WindowDecodeCore::new(
            reader,
            meta,
            allowed_lob_aus,
            max_uncomp,
            ctx,
            "sample_v2_lob_plus_window",
            "sample_v2_keep_permit",
        )?;
        Ok(Self {
            core,
            data_au_ids: data_au_ids.to_vec(),
            cursor,
            truncation_watermark,
            streaming_fallback: None,
            last_chunk_idx: None,
            active_window: None,
            chunks_decompressed: 0,
        })
    }

    fn next_bounded_offset(&mut self) -> Option<u64> {
        let next = self.cursor.peek()?;
        if self.truncation_watermark.is_some_and(|wm| next > wm) {
            return None;
        }
        self.cursor.next()
    }

    fn transition_past_watermark(&mut self, ctx: &DecodeContext) -> BakResult<bool> {
        let Some(wm) = self.truncation_watermark.take() else {
            return Ok(false);
        };
        let Some(resume_start_off) = wm.checked_add(PAGE_SIZE as u64) else {
            self.cursor = TableDataPageCursor::Empty;
            self.last_chunk_idx = None;
            return Ok(false);
        };
        if let Some(rem_offsets) = try_collect_selective_continuation_pages(
            self.core.meta,
            &self.data_au_ids,
            resume_start_off,
        )? {
            self.cursor = TableDataPageCursor::from_owned(rem_offsets);
            self.last_chunk_idx = None;
            return Ok(!self.cursor.is_empty());
        }
        // Release prefix persistent permits before handing off to bounded streaming fallback so
        // `ByteBudget` never encounters hold-and-wait across phases.
        self.release_persistent_permits();
        self.cursor = TableDataPageCursor::Empty;
        self.last_chunk_idx = None;
        let bounds = streaming_v2_bounds_from_offset(&self.core.meta.container, resume_start_off);
        let fallback = StreamingV2Source::new(
            self.core.reader,
            self.core.meta,
            bounds,
            Arc::clone(&self.core.allowed_lob_aus),
            self.core.max_uncomp,
            ctx,
        )?;
        self.streaming_fallback = Some(Box::new(fallback));
        Ok(false)
    }

    /// Pull the next chunk-aligned window of target data page offsets from `self.cursor` whose
    /// overlapping compressed chunks are contained within the first page's overlapping chunks,
    /// ensuring zero extraneous chunk decompressions.
    fn prepare_next_window(&mut self, ctx: &DecodeContext) -> BakResult<bool> {
        loop {
            while let Some(first_off) = self.next_bounded_offset() {
                let Some(base_range) = chunk_range_overlapping_page_with_hint(
                    &self.core.meta.container,
                    first_off,
                    self.last_chunk_idx,
                ) else {
                    continue;
                };
                self.last_chunk_idx = base_range.end.checked_sub(1);
                let mut page_offsets = vec![first_off];
                while let Some(next_off) = self.cursor.peek() {
                    if self.truncation_watermark.is_some_and(|wm| next_off > wm) {
                        break;
                    }
                    let Some(next_range) = chunk_range_overlapping_page_with_hint(
                        &self.core.meta.container,
                        next_off,
                        self.last_chunk_idx,
                    ) else {
                        break;
                    };
                    if next_range.start >= base_range.start && next_range.end <= base_range.end {
                        let _ = self.cursor.next();
                        self.last_chunk_idx = next_range.end.checked_sub(1);
                        page_offsets.push(next_off);
                    } else {
                        break;
                    }
                }
                let plan = build_selective_v2_window_plan_from_runs(
                    self.core.meta,
                    vec![(base_range.start, base_range.end)],
                    self.core.lob_cache_bytes,
                    self.core.lob_decomp_scratch,
                    self.core.max_uncomp,
                    ctx,
                )?;
                self.active_window = Some(ActiveSampleV2Window {
                    page_offsets,
                    page_idx: 0,
                    resume_slot: None,
                    plan,
                });
                return Ok(true);
            }
            if !self.transition_past_watermark(ctx)? {
                return Ok(false);
            }
        }
    }

    fn acquire_and_decompress_active_window(
        &mut self,
        ctx: &DecodeContext,
    ) -> BakResult<Option<SelectiveV2Window>> {
        if self.active_window.is_none() && !self.prepare_next_window(ctx)? {
            return Ok(None);
        }
        let Some(active) = self.active_window.as_ref() else {
            return Ok(None);
        };
        let (window, stats) = self.core.acquire_and_decompress_plan(&active.plan, ctx)?;
        self.chunks_decompressed = self
            .chunks_decompressed
            .saturating_add(stats.chunks_decompressed);
        Ok(Some(window))
    }
}

impl PageWindowSource for SampleIndexedV2Source<'_> {
    fn has_more(&self) -> bool {
        if let Some(fallback) = self.streaming_fallback.as_ref() {
            return fallback.has_more();
        }
        self.active_window.is_some()
            || !self.cursor.is_empty()
            || self.truncation_watermark.is_some()
    }

    fn decode_next_window(&mut self, ctx: &mut DecodeContext) -> BakResult<WindowOutcome> {
        if let Some(fallback) = self.streaming_fallback.as_mut() {
            return fallback.decode_next_window(ctx);
        }
        let Some(window) = self.acquire_and_decompress_active_window(ctx)? else {
            return Ok(WindowOutcome::Continue);
        };
        let Some(active) = self.active_window.as_mut() else {
            return Ok(WindowOutcome::Continue);
        };
        let page_offsets = &active.page_offsets;
        let outcome = self.core.decode_window_runs(
            window,
            ctx,
            &mut active.page_idx,
            &mut active.resume_slot,
            |idx| page_offsets.get(idx).copied(),
        )?;
        map_v2_window_outcome(outcome, &mut self.active_window, |active| {
            let Some(rem_pages) = active.page_offsets.get(active.page_idx..) else {
                return Ok(false);
            };
            if rem_pages.is_empty() {
                return Ok(false);
            }
            let rem_unique = self
                .core
                .plan_scratch
                .collect_runs_from_offsets(&self.core.meta.container, rem_pages);
            if rem_unique == 0 {
                return Ok(false);
            }
            self.core
                .narrow_plan_if_smaller(&mut active.plan, rem_unique, ctx)?;
            Ok(true)
        })
    }

    fn release_persistent_permits(&mut self) {
        if let Some(fallback) = self.streaming_fallback.as_mut() {
            fallback.release_persistent_permits();
        }
        self.core.release_persistent_permits();
    }

    fn log_summary(&self, ctx: &DecodeContext) {
        tracing::debug!(
            table = %ctx.table_id,
            mode = "sample_indexed_v2",
            chunks_decompressed = self.chunks_decompressed,
            total_chunks = self.core.meta.container.chunks.len(),
            lob_pages_read = self.core.lob_stats.pages_read,
            lob_cache_hits = self.core.lob_stats.cache_hits,
            lob_chunks_decompressed = self.core.lob_stats.chunks_decompressed,
            streaming_fallback = self.streaming_fallback.is_some(),
            rows = ctx.emitted_rows,
            batches = ctx.batches_sent,
            "sampled SQL Server v2 backup via lazy indexed leaf page cursor"
        );
    }
}

/// Indexed leaf-page sampler for uncompressed `TAPE` MTF backups with lazy k-way data page
/// streaming and unified on-demand [`LazyLobResolver`] resolution.
///
/// Pulls a bounded lookahead slice of at most `budget_span_cap / PAGE_SIZE` offsets from
/// [`TableDataPageCursor`], preserves contiguous span coalescing via [`CoalescedPageSpanBuffer`],
/// resolves LOBs lazily via [`LazyLobResolver`], and stops immediately at `max_rows`. If any
/// table AU was truncated by the per-AU prefix cap and `max_rows` is not reached at the
/// truncation watermark, sampling seamlessly resumes past the watermark via `AllocationIndex`
/// selective ranges or [`StreamingUncompressedSource`] fallback.
struct SampleIndexedUncompressedSource<'a> {
    reader: &'a BakReader,
    meta: &'a CachedBackupMetadata,
    data_au_ids: Vec<u64>,
    cursor: TableDataPageCursor<'a>,
    truncation_watermark: Option<u64>,
    streaming_fallback: Option<Box<StreamingUncompressedSource<'a>>>,
    lookahead: Vec<u64>,
    lookahead_idx: usize,
    allowed_lob_aus: Arc<HashSet<u64>>,
    lob_cache_bytes: usize,
    lob_scratch_bytes: usize,
    max_span_cap: usize,
    lob_resolver: Option<LazyLobResolver<'a>>,
    resume_slot: Option<u16>,
    pages_read: usize,
    lob_stats: LazyLobStats,
}

impl<'a> SampleIndexedUncompressedSource<'a> {
    fn new(
        reader: &'a BakReader,
        meta: &'a CachedBackupMetadata,
        data_au_ids: &[u64],
        allowed_lob_aus: Arc<HashSet<u64>>,
        ctx: &DecodeContext,
    ) -> BakResult<Self> {
        let cursor = TableDataPageCursor::new(meta, data_au_ids);
        let truncation_watermark = compute_truncation_watermark(meta, data_au_ids);
        let has_lob = !allowed_lob_aus.is_empty();
        let (lob_cache_bytes, _) = compute_lazy_lob_budget(has_lob, false, meta, ctx, PAGE_SIZE)?;
        let base_working_bytes =
            lob_cache_bytes
                .checked_add(PAGE_SIZE)
                .ok_or(BakError::Overflow {
                    context: "sample_uncompressed_working_bytes",
                })?;
        let lob_scratch_bytes = lob_cache_bytes
            .min(ctx.max_lob_bytes)
            .min(ctx.budget.capacity().saturating_sub(base_working_bytes));
        let min_working_bytes =
            base_working_bytes
                .checked_add(lob_scratch_bytes)
                .ok_or(BakError::Overflow {
                    context: "sample_uncompressed_working_bytes",
                })?;
        let extra_headroom = ctx.budget.capacity().saturating_sub(min_working_bytes) / 2;
        let max_extra = (extra_headroom / PAGE_SIZE).saturating_mul(PAGE_SIZE);
        let max_span_cap = PAGE_SIZE
            .saturating_add(max_extra)
            .min(DEFAULT_COALESCED_PAGE_SPAN_BYTES);
        let max_lookahead_pages = (max_span_cap / PAGE_SIZE).max(1);

        Ok(Self {
            reader,
            meta,
            data_au_ids: data_au_ids.to_vec(),
            cursor,
            truncation_watermark,
            streaming_fallback: None,
            lookahead: Vec::with_capacity(max_lookahead_pages),
            lookahead_idx: 0,
            allowed_lob_aus,
            lob_cache_bytes,
            lob_scratch_bytes,
            max_span_cap,
            lob_resolver: None,
            resume_slot: None,
            pages_read: 0,
            lob_stats: LazyLobStats::default(),
        })
    }

    fn refill_lookahead(&mut self, max_lookahead_pages: usize) -> usize {
        if self.lookahead_idx > 0 {
            self.lookahead.drain(..self.lookahead_idx);
            self.lookahead_idx = 0;
        }
        while self.lookahead.len() < max_lookahead_pages {
            let Some(next) = self.cursor.peek() else {
                break;
            };
            if self.truncation_watermark.is_some_and(|wm| next > wm) {
                break;
            }
            let Some(off) = self.cursor.next() else {
                break;
            };
            self.lookahead.push(off);
        }
        self.lookahead.len().min(max_lookahead_pages)
    }

    fn transition_past_watermark(&mut self, ctx: &DecodeContext) -> BakResult<bool> {
        let Some(wm) = self.truncation_watermark.take() else {
            return Ok(false);
        };
        let Some(resume_start_off) = wm.checked_add(PAGE_SIZE as u64) else {
            self.cursor = TableDataPageCursor::Empty;
            return Ok(false);
        };
        if let Some(rem_offsets) = try_collect_selective_continuation_pages(
            self.meta,
            &self.data_au_ids,
            resume_start_off,
        )? {
            self.cursor = TableDataPageCursor::from_owned(rem_offsets);
            return Ok(!self.cursor.is_empty());
        }
        self.release_persistent_permits();
        self.cursor = TableDataPageCursor::Empty;
        let end_off = self
            .meta
            .mqda_spans
            .last()
            .map_or(resume_start_off, |&(_, e)| e);
        let fallback = StreamingUncompressedSource::new(
            self.reader,
            self.meta,
            resume_start_off,
            end_off,
            Arc::clone(&self.allowed_lob_aus),
            ctx,
        )?;
        self.streaming_fallback = Some(Box::new(fallback));
        Ok(false)
    }

    fn plan_window_budget(
        &self,
        active_pages: &[u64],
        budget_span_cap: usize,
        ctx: &DecodeContext,
    ) -> BakResult<(usize, usize, usize)> {
        let page_span_buf_bytes =
            max_coalesced_page_span_bytes(active_pages, budget_span_cap)?.max(PAGE_SIZE);
        let window_bytes = page_span_buf_bytes
            .checked_add(self.lob_scratch_bytes)
            .ok_or(BakError::Overflow {
                context: "sample_uncompressed_working_bytes",
            })?;
        let base_held =
            self.lob_cache_bytes
                .checked_add(window_bytes)
                .ok_or(BakError::Overflow {
                    context: "sample_uncompressed_working_bytes",
                })?;
        let remaining_data_bytes = active_pages.len().saturating_mul(PAGE_SIZE);
        let batch_reserve_bytes = compute_batch_reserve_bytes(
            remaining_data_bytes,
            ctx.target_batch_bytes,
            &ctx.budget,
            base_held,
        );
        let win_and_reserve =
            window_bytes
                .checked_add(batch_reserve_bytes)
                .ok_or(BakError::Overflow {
                    context: "sample_uncompressed_acquire_bytes",
                })?;
        Ok((page_span_buf_bytes, batch_reserve_bytes, win_and_reserve))
    }
}

impl PageWindowSource for SampleIndexedUncompressedSource<'_> {
    fn has_more(&self) -> bool {
        if let Some(fallback) = self.streaming_fallback.as_ref() {
            return fallback.has_more();
        }
        self.lookahead_idx < self.lookahead.len()
            || !self.cursor.is_empty()
            || self.truncation_watermark.is_some()
    }

    fn decode_next_window(&mut self, ctx: &mut DecodeContext) -> BakResult<WindowOutcome> {
        if let Some(fallback) = self.streaming_fallback.as_mut() {
            return fallback.decode_next_window(ctx);
        }
        let row_cap_bytes = ctx
            .remaining_rows()
            .map_or(DEFAULT_COALESCED_PAGE_SPAN_BYTES, |rem| {
                rem.max(1)
                    .saturating_mul(PAGE_SIZE)
                    .min(DEFAULT_COALESCED_PAGE_SPAN_BYTES)
            });
        let budget_span_cap = self.max_span_cap.min(row_cap_bytes).max(PAGE_SIZE);
        let max_lookahead_pages = (budget_span_cap / PAGE_SIZE).max(1);
        let mut active_len = self.refill_lookahead(max_lookahead_pages);
        if active_len == 0 {
            if self.transition_past_watermark(ctx)? {
                active_len = self.refill_lookahead(max_lookahead_pages);
            }
            if active_len == 0 {
                return Ok(WindowOutcome::Continue);
            }
        }

        let (page_span_buf_bytes, batch_reserve_bytes, win_and_reserve) =
            self.plan_window_budget(&self.lookahead[..active_len], budget_span_cap, ctx)?;

        let cfg = StreamingLobPermitConfig {
            reader: self.reader,
            meta: self.meta,
            allowed_lob_aus: &self.allowed_lob_aus,
            lob_cache_bytes: self.lob_cache_bytes,
            max_lob_uncomp: MAX_TOTAL_UNCOMPRESSED_BYTES,
            overflow_ctx: "sample_uncompressed_lob_plus_win",
        };
        let mut win_permit = acquire_streaming_window_permit(
            &mut self.lob_resolver,
            &mut self.lob_stats,
            &cfg,
            win_and_reserve,
            ctx,
        )?;
        let mut batch_reserve = win_permit.split(batch_reserve_bytes)?;

        let lob_held = self
            .lob_resolver
            .as_ref()
            .map_or(0, LazyLobResolver::permit_bytes);
        let effective_batch_bytes = ctx.effective_batch_bytes(
            win_permit
                .bytes()
                .saturating_add(lob_held)
                .saturating_add(batch_reserve.bytes()),
        );
        let active_pages = &self.lookahead[..active_len];
        let mut span_buf = CoalescedPageSpanBuffer::with_capacity(page_span_buf_bytes);
        let lob_ref = self
            .lob_resolver
            .as_mut()
            .map(|r| LobStoreRef::Lazy(r as &mut dyn LazyLobPageFetcher));
        let provider = CoalescedSpanPageProvider {
            span_buf: &mut span_buf,
            reader: self.reader,
            target_pages: active_pages,
            max_span_bytes: page_span_buf_bytes,
            context: "sample_indexed_uncompressed_page",
            pages_read: &mut self.pages_read,
        };
        let outcome = decode_page_window(
            ctx,
            WindowDecodeParams {
                lob_ref,
                effective_batch_bytes,
                lob_reserved_bytes: self.lob_scratch_bytes,
            },
            &mut batch_reserve,
            &mut self.lookahead_idx,
            &mut self.resume_slot,
            provider,
        )?;
        match outcome {
            WindowLoopOutcome::Finished | WindowLoopOutcome::MaxRowsReached => {
                Ok(WindowOutcome::Continue)
            }
            WindowLoopOutcome::ReceiverClosed => Ok(WindowOutcome::ReceiverClosed),
            WindowLoopOutcome::NeedBlockingSend(batch) => {
                Ok(WindowOutcome::NeedBlockingSend(batch))
            }
        }
    }

    fn release_persistent_permits(&mut self) {
        if let Some(fallback) = self.streaming_fallback.as_mut() {
            fallback.release_persistent_permits();
        }
        release_lob_resolver(&mut self.lob_resolver, &mut self.lob_stats);
    }

    fn log_summary(&self, ctx: &DecodeContext) {
        tracing::debug!(
            table = %ctx.table_id,
            mode = "sample_indexed_uncompressed",
            pages_read = self.pages_read,
            lob_pages_read = self.lob_stats.pages_read,
            lob_cache_hits = self.lob_stats.cache_hits,
            streaming_fallback = self.streaming_fallback.is_some(),
            rows = ctx.emitted_rows,
            batches = ctx.batches_sent,
            "sampled SQL Server uncompressed backup via lazy indexed leaf page cursor"
        );
    }
}

struct ActiveV2Window {
    w_start: usize,
    plan: StreamingV2WindowPlan,
    page_idx: usize,
    resume_slot: Option<u16>,
}

/// Narrow `active` so fallback resume reads and decompresses only chunks overlapping
/// `active.plan.page_offsets[active.page_idx..]`. Returns `Ok(false)` if no pages remain.
fn narrow_active_v2_window(
    container: &BakContainer,
    active: &mut ActiveV2Window,
    avail_for_windows: usize,
) -> BakResult<bool> {
    let Some(&first_rem_off) = active.plan.page_offsets.get(active.page_idx) else {
        return Ok(false);
    };
    let mut resume_w_start = active.w_start;
    while resume_w_start < active.plan.decomp_end {
        let Some(chunk) = container.chunks.get(resume_w_start) else {
            break;
        };
        let chunk_end = chunk
            .uncompressed_offset
            .saturating_add(u64::try_from(chunk.uncompressed_len).unwrap_or(0));
        if chunk_end > first_rem_off {
            break;
        }
        resume_w_start += 1;
    }
    if resume_w_start >= active.plan.decomp_end {
        return Ok(false);
    }
    if resume_w_start == active.w_start {
        return Ok(true);
    }

    let decomp_slice = container
        .chunks
        .get(resume_w_start..active.plan.decomp_end)
        .ok_or(BakError::InvalidContainer {
            offset: 0,
            detail: "streaming resume chunk slice out of bounds",
        })?;
    let first_chunk = decomp_slice.first().ok_or(BakError::InvalidContainer {
        offset: 0,
        detail: "empty streaming resume chunk slice",
    })?;
    let budget = compute_streaming_v2_slice_budget(
        decomp_slice,
        avail_for_windows,
        "streaming_resume_decomp_uncomp",
        "streaming_resume_window_plus_scratch",
    )?;

    active.w_start = resume_w_start;
    active.plan.decomp_uncomp = budget.decomp_uncomp;
    active.plan.comp_scratch_bytes = budget.comp_scratch_bytes;
    active.plan.total_window_and_scratch = budget.total_window_and_scratch;
    active.plan.buf_base_off = first_chunk.uncompressed_offset;
    Ok(true)
}

struct StreamingLobPermitConfig<'a, 'b> {
    reader: &'a BakReader,
    meta: &'a CachedBackupMetadata,
    allowed_lob_aus: &'b Arc<HashSet<u64>>,
    lob_cache_bytes: usize,
    max_lob_uncomp: usize,
    overflow_ctx: &'static str,
}

fn acquire_streaming_window_permit<'a>(
    lob_resolver: &mut Option<LazyLobResolver<'a>>,
    lob_stats: &mut LazyLobStats,
    cfg: &StreamingLobPermitConfig<'a, '_>,
    window_bytes: usize,
    ctx: &DecodeContext,
) -> BakResult<BudgetPermit> {
    if cfg.lob_cache_bytes == 0 {
        return ctx
            .rt_handle
            .block_on(ctx.budget.acquire_cancellable(window_bytes, &ctx.cancel))
            .map_err(BakError::Core);
    }
    if lob_resolver.is_some() {
        if let Some(p) = ctx
            .budget
            .try_acquire(window_bytes)
            .map_err(BakError::Core)?
        {
            return Ok(p);
        }
        if lob_resolver
            .as_ref()
            .is_some_and(LazyLobResolver::has_decomp_scratch)
        {
            clear_lob_decomp_scratch(lob_resolver);
            if let Some(p) = ctx
                .budget
                .try_acquire(window_bytes)
                .map_err(BakError::Core)?
            {
                return Ok(p);
            }
        }
    }
    // Release held LOB permits before waiting so we never hold-and-wait.
    release_lob_resolver(lob_resolver, lob_stats);
    let combined_bytes =
        cfg.lob_cache_bytes
            .checked_add(window_bytes)
            .ok_or(BakError::Overflow {
                context: cfg.overflow_ctx,
            })?;
    let mut combined = ctx
        .rt_handle
        .block_on(ctx.budget.acquire_cancellable(combined_bytes, &ctx.cancel))
        .map_err(BakError::Core)?;
    let lob_permit = combined.split(cfg.lob_cache_bytes)?;
    *lob_resolver = Some(LazyLobResolver::new(
        cfg.reader,
        cfg.meta,
        Arc::clone(cfg.allowed_lob_aus),
        ctx.cancel.clone(),
        cfg.lob_cache_bytes,
        cfg.max_lob_uncomp,
        lob_permit,
    ));
    Ok(combined)
}

/// Reusable `ByteBudget`-accounted compressed-read scratch and decompressed window buffers for
/// `StreamingV2Source` across consecutive streaming windows.
///
/// Fields are ordered so `comp_scratch` and `window_buf` drop before `permit` releases bytes
/// back to `ByteBudget`.
struct StreamingV2WindowScratch {
    comp_scratch: Vec<u8>,
    window_buf: Vec<u8>,
    permit: Option<BudgetPermit>,
}

impl StreamingV2WindowScratch {
    fn new() -> Self {
        Self {
            comp_scratch: Vec::new(),
            window_buf: Vec::new(),
            permit: None,
        }
    }

    /// Release both buffers and any retained `ByteBudget` permit, dropping heap allocations
    /// before returning bytes to `ByteBudget`.
    fn release_buffers(&mut self) {
        self.comp_scratch = Vec::new();
        self.window_buf = Vec::new();
        self.permit = None;
    }

    /// Ensure both buffers have at least the required capacities without shrinking existing
    /// allocations, clearing any prior window bytes.
    fn ensure_capacity(&mut self, comp_bytes: usize, window_bytes: usize) {
        self.comp_scratch.clear();
        if self.comp_scratch.capacity() < comp_bytes {
            self.comp_scratch.reserve_exact(comp_bytes);
        }
        self.window_buf.clear();
        if self.window_buf.capacity() < window_bytes {
            self.window_buf.reserve_exact(window_bytes);
        }
    }

    fn comp_scratch_capacity(&self) -> usize {
        self.comp_scratch.capacity()
    }

    fn window_buf_capacity(&self) -> usize {
        self.window_buf.capacity()
    }

    fn permit_bytes(&self) -> usize {
        self.permit.as_ref().map_or(0, BudgetPermit::bytes)
    }

    fn take_permit(&mut self) -> Option<BudgetPermit> {
        self.permit.take()
    }

    fn set_permit(&mut self, permit: BudgetPermit) {
        self.permit = Some(permit);
    }

    #[cfg(test)]
    fn comp_scratch_ptr(&self) -> *const u8 {
        self.comp_scratch.as_ptr()
    }

    #[cfg(test)]
    fn window_buf_ptr(&self) -> *const u8 {
        self.window_buf.as_ptr()
    }
}

fn try_acquire_reused_streaming_v2_permit(
    scratch: &mut StreamingV2WindowScratch,
    decomp_uncomp: usize,
    comp_scratch_bytes: usize,
    decode_overhead: usize,
    lob_ready: bool,
    ctx: &DecodeContext,
) -> BakResult<Option<BudgetPermit>> {
    if !lob_ready {
        return Ok(None);
    }
    let held_scratch = scratch.permit_bytes();
    if held_scratch == 0 {
        return Ok(None);
    }
    let retained_comp = scratch.comp_scratch_capacity().max(comp_scratch_bytes);
    let retained_window = scratch.window_buf_capacity().max(decomp_uncomp);
    let Some(decomp_peak) = retained_window.checked_add(retained_comp) else {
        return Ok(None);
    };
    let Some(decode_peak) = retained_window.checked_add(decode_overhead) else {
        return Ok(None);
    };
    let needed_peak = decomp_peak.max(decode_peak);
    if needed_peak <= held_scratch {
        return Ok(scratch.take_permit());
    }
    let delta = needed_peak - held_scratch;
    if delta > ctx.budget.capacity() {
        return Ok(None);
    }
    match ctx.budget.try_acquire(delta).map_err(BakError::Core)? {
        Some(extra) => {
            let Some(mut permit) = scratch.take_permit() else {
                return Ok(None);
            };
            permit.merge(extra).map_err(BakError::Core)?;
            Ok(Some(permit))
        }
        None => Ok(None),
    }
}

fn retain_streaming_v2_window_permits(
    scratch: &mut StreamingV2WindowScratch,
    combined_permit: &mut BudgetPermit,
    decode_overhead: usize,
    ctx: &DecodeContext,
) -> BakResult<()> {
    scratch.comp_scratch.clear();
    let actual_window = scratch.window_buf_capacity();
    let actual_comp = scratch.comp_scratch_capacity();

    let retain_comp = if actual_comp > 0
        && let Some(desired_with_comp) = decode_overhead
            .checked_add(actual_window)
            .and_then(|v| v.checked_add(actual_comp))
    {
        if combined_permit.bytes() >= desired_with_comp {
            true
        } else {
            let deficit = desired_with_comp - combined_permit.bytes();
            if deficit <= ctx.budget.capacity()
                && let Some(extra) = ctx.budget.try_acquire(deficit).map_err(BakError::Core)?
            {
                combined_permit.merge(extra).map_err(BakError::Core)?;
                true
            } else {
                false
            }
        }
    } else {
        false
    };

    if !retain_comp {
        scratch.comp_scratch = Vec::new();
    }

    let retained_bytes = if retain_comp {
        actual_window
            .checked_add(actual_comp)
            .ok_or(BakError::Overflow {
                context: "streaming_v2_retained_window_scratch",
            })?
    } else {
        actual_window
    };

    let desired_total = decode_overhead
        .checked_add(retained_bytes)
        .ok_or(BakError::Overflow {
            context: "streaming_v2_retained_total",
        })?;
    if combined_permit.bytes() < desired_total {
        let deficit = desired_total - combined_permit.bytes();
        let extra = ctx
            .budget
            .try_acquire(deficit)
            .map_err(BakError::Core)?
            .ok_or(BakError::Core(CoreError::BudgetExceeded {
                requested: desired_total,
                capacity: ctx.budget.capacity(),
            }))?;
        combined_permit.merge(extra).map_err(BakError::Core)?;
    }

    let window_scratch_permit = combined_permit.split(retained_bytes)?;
    scratch.set_permit(window_scratch_permit);
    if combined_permit.bytes() > decode_overhead {
        let excess = combined_permit.bytes() - decode_overhead;
        combined_permit.release(excess)?;
    }
    Ok(())
}

/// Streaming range-read decoder for `MSSQLBAK` v2 backups: reads and decompresses ONLY chunks in
/// `[start_block..end_block)` (plus any boundary-straddling trailing chunk) in bounded chunk
/// windows that fit inside `budget`, resolving off-row LOB pages lazily via a bounded LRU cache.
struct StreamingV2Source<'a> {
    reader: &'a BakReader,
    meta: &'a CachedBackupMetadata,
    start_block: usize,
    end_block: usize,
    start_off: u64,
    end_off: u64,
    allowed_lob_aus: Arc<HashSet<u64>>,
    lob_cache_bytes: usize,
    lob_decomp_scratch: usize,
    lob_resolver: Option<LazyLobResolver<'a>>,
    lob_stats: LazyLobStats,
    window_scratch: StreamingV2WindowScratch,
    max_uncomp: usize,
    avail_for_windows: usize,
    window_target: usize,
    xpress_decoder: XpressHuffmanDecoder,
    zstd_decoder: Option<ZstdChunkDecoder>,
    next_w_start: usize,
    mqda_span_idx: usize,
    page_offsets_buf: Vec<u64>,
    shrink_prefix: Vec<(usize, usize)>,
    active_window: Option<ActiveV2Window>,
}

impl<'a> StreamingV2Source<'a> {
    fn new(
        reader: &'a BakReader,
        meta: &'a CachedBackupMetadata,
        bounds: StreamingV2Bounds,
        allowed_lob_aus: Arc<HashSet<u64>>,
        max_uncomp: usize,
        ctx: &DecodeContext,
    ) -> BakResult<Self> {
        let has_lob = !allowed_lob_aus.is_empty();
        let min_window = meta.v2_max_chunk_uncomp.max(PAGE_SIZE);
        let (lob_cache_bytes, lob_decomp_scratch) =
            compute_lazy_lob_budget(has_lob, true, meta, ctx, min_window)?;
        let avail_for_windows = ctx.budget.capacity().saturating_sub(lob_cache_bytes);
        let window_target = (avail_for_windows / 2).clamp(1, DEFAULT_STREAMING_WINDOW_BYTES);
        let mqda_span_idx = meta
            .mqda_spans
            .partition_point(|&(_, span_end)| span_end <= bounds.start_off);

        Ok(Self {
            reader,
            meta,
            start_block: bounds.start_block,
            end_block: bounds.end_block,
            start_off: bounds.start_off,
            end_off: bounds.end_off,
            allowed_lob_aus,
            lob_cache_bytes,
            lob_decomp_scratch,
            lob_resolver: None,
            lob_stats: LazyLobStats::default(),
            window_scratch: StreamingV2WindowScratch::new(),
            max_uncomp,
            avail_for_windows,
            window_target,
            xpress_decoder: XpressHuffmanDecoder::new(),
            zstd_decoder: None,
            next_w_start: bounds.start_block,
            mqda_span_idx,
            page_offsets_buf: Vec::new(),
            shrink_prefix: Vec::new(),
            active_window: None,
        })
    }

    fn advance_mqda_span_cursor(&mut self, committed_end_off: u64) {
        while let Some(&(_, span_end)) = self.meta.mqda_spans.get(self.mqda_span_idx) {
            if span_end <= committed_end_off {
                self.mqda_span_idx += 1;
            } else {
                break;
            }
        }
    }

    fn recycle_page_offsets(&mut self, mut buf: Vec<u64>) {
        buf.clear();
        if buf.capacity() > self.page_offsets_buf.capacity() {
            self.page_offsets_buf = buf;
        }
    }

    fn finish_window_outcome(&mut self, outcome: WindowLoopOutcome) -> BakResult<WindowOutcome> {
        match outcome {
            WindowLoopOutcome::Finished | WindowLoopOutcome::MaxRowsReached => {
                self.recycle_active_window();
                Ok(WindowOutcome::Continue)
            }
            WindowLoopOutcome::ReceiverClosed => Ok(WindowOutcome::ReceiverClosed),
            WindowLoopOutcome::NeedBlockingSend(batch) => {
                if let Some(active) = self.active_window.as_mut()
                    && !narrow_active_v2_window(
                        &self.meta.container,
                        active,
                        self.avail_for_windows,
                    )?
                {
                    self.recycle_active_window();
                }
                Ok(WindowOutcome::NeedBlockingSend(batch))
            }
        }
    }

    fn recycle_active_window(&mut self) {
        if let Some(active) = self.active_window.take() {
            self.recycle_page_offsets(active.plan.page_offsets);
        }
    }

    fn grow_greedy_window(&self, w_start: usize) -> BakResult<usize> {
        let mut w_end = w_start;
        let mut greedy_uncomp = 0usize;
        while w_end < self.end_block {
            let chunk =
                self.meta
                    .container
                    .chunks
                    .get(w_end)
                    .ok_or(BakError::InvalidContainer {
                        offset: 0,
                        detail: "streaming window chunk index out of bounds",
                    })?;
            let next_uncomp =
                greedy_uncomp
                    .checked_add(chunk.uncompressed_len)
                    .ok_or(BakError::Overflow {
                        context: "streaming_window_uncomp",
                    })?;
            if w_end > w_start && next_uncomp > self.window_target {
                break;
            }
            greedy_uncomp = next_uncomp;
            w_end += 1;
        }
        Ok(w_end)
    }

    fn shrink_window_incrementally(
        &mut self,
        w_start: usize,
        mut w_end: usize,
        mut decomp_end: usize,
        mut win_end_off: u64,
        page_offsets: &mut Vec<u64>,
    ) -> BakResult<(usize, usize, u64)> {
        let chunks = &self.meta.container.chunks;
        let decomp_slice = chunks
            .get(w_start..decomp_end)
            .ok_or(BakError::InvalidContainer {
                offset: 0,
                detail: "streaming decomp chunk slice out of bounds",
            })?;
        self.shrink_prefix.clear();
        self.shrink_prefix.reserve(decomp_slice.len() + 1);
        self.shrink_prefix.push((0, 0));
        let mut acc_uncomp = 0usize;
        let mut acc_max_payload = 0usize;
        for chunk in decomp_slice {
            acc_uncomp =
                acc_uncomp
                    .checked_add(chunk.uncompressed_len)
                    .ok_or(BakError::Overflow {
                        context: "streaming_decomp_uncomp",
                    })?;
            acc_max_payload = acc_max_payload.max(chunk.payload_len);
            self.shrink_prefix.push((acc_uncomp, acc_max_payload));
        }

        while w_end > w_start + 1 {
            let (cur_uncomp, cur_max_payload) = if page_offsets.is_empty() {
                (0, 0)
            } else {
                let prefix_idx =
                    decomp_end
                        .checked_sub(w_start)
                        .ok_or(BakError::InvalidContainer {
                            offset: 0,
                            detail: "streaming decomp chunk slice out of bounds",
                        })?;
                self.shrink_prefix
                    .get(prefix_idx)
                    .copied()
                    .ok_or(BakError::InvalidContainer {
                        offset: 0,
                        detail: "streaming decomp chunk slice out of bounds",
                    })?
            };
            let cur_plus_payload = cur_uncomp.saturating_add(cur_max_payload);
            let cur_plus_lob = cur_uncomp.saturating_add(self.lob_decomp_scratch);
            if cur_plus_payload <= self.avail_for_windows && cur_plus_lob <= self.avail_for_windows
            {
                break;
            }
            w_end -= 1;
            win_end_off = streaming_v2_window_end_off(chunks, w_end, self.end_off)?;
            while page_offsets.last().is_some_and(|&off| off >= win_end_off) {
                page_offsets.pop();
            }
            if let Some(&last_page_off) = page_offsets.last() {
                let last_page_end =
                    last_page_off
                        .checked_add(PAGE_SIZE as u64)
                        .ok_or(BakError::Overflow {
                            context: "streaming_last_page_end",
                        })?;
                decomp_end = shrink_decomp_end(chunks, w_end, decomp_end, last_page_end)?;
            } else {
                decomp_end = w_end;
            }
        }
        Ok((w_end, decomp_end, win_end_off))
    }

    fn finalize_window_budget(
        &self,
        w_start: usize,
        mut w_end: usize,
        mut decomp_end: usize,
        mut win_end_off: u64,
        page_offsets: &mut Vec<u64>,
    ) -> BakResult<(usize, usize, u64, StreamingV2SliceBudget)> {
        let chunks = &self.meta.container.chunks;
        let decomp_slice = chunks
            .get(w_start..decomp_end)
            .ok_or(BakError::InvalidContainer {
                offset: 0,
                detail: "streaming decomp chunk slice out of bounds",
            })?;
        let mut budget = compute_streaming_v2_slice_budget(
            decomp_slice,
            self.avail_for_windows,
            "streaming_decomp_uncomp",
            "streaming_window_plus_scratch",
        )?;
        // Verify exact feasibility against `compute_streaming_v2_slice_budget`, falling back safely
        // if an edge case requires shrinking by an additional chunk.
        while w_end > w_start + 1
            && (budget.total_window_and_scratch > self.avail_for_windows
                || budget.decomp_uncomp.saturating_add(self.lob_decomp_scratch)
                    > self.avail_for_windows)
        {
            w_end -= 1;
            win_end_off = streaming_v2_window_end_off(chunks, w_end, self.end_off)?;
            while page_offsets.last().is_some_and(|&off| off >= win_end_off) {
                page_offsets.pop();
            }
            if page_offsets.is_empty() {
                return Ok((
                    w_end,
                    w_end,
                    win_end_off,
                    StreamingV2SliceBudget {
                        decomp_uncomp: 0,
                        comp_scratch_bytes: 0,
                        total_window_and_scratch: 0,
                    },
                ));
            }
            let last_page_off = page_offsets
                .last()
                .copied()
                .ok_or(BakError::InvalidContainer {
                    offset: 0,
                    detail: "streaming window page offsets unexpectedly empty",
                })?;
            let last_page_end =
                last_page_off
                    .checked_add(PAGE_SIZE as u64)
                    .ok_or(BakError::Overflow {
                        context: "streaming_last_page_end",
                    })?;
            decomp_end = shrink_decomp_end(chunks, w_end, decomp_end, last_page_end)?;
            let slice = chunks
                .get(w_start..decomp_end)
                .ok_or(BakError::InvalidContainer {
                    offset: 0,
                    detail: "streaming decomp chunk slice out of bounds",
                })?;
            budget = compute_streaming_v2_slice_budget(
                slice,
                self.avail_for_windows,
                "streaming_decomp_uncomp",
                "streaming_window_plus_scratch",
            )?;
        }
        Ok((w_end, decomp_end, win_end_off, budget))
    }

    fn prepare_next_window(&mut self) -> BakResult<bool> {
        let w_start = self.next_w_start;
        if w_start >= self.end_block {
            return Ok(false);
        }

        // Grow a bounded chunk window `[w_start..w_end)` fitting within `window_target` (always
        // advancing by at least one chunk).
        let mut w_end = self.grow_greedy_window(w_start)?;
        let chunks = &self.meta.container.chunks;
        let first_chunk = chunks.get(w_start).ok_or(BakError::InvalidContainer {
            offset: 0,
            detail: "streaming window start chunk index out of bounds",
        })?;
        let buf_base_off = first_chunk.uncompressed_offset;
        let win_start_off = buf_base_off.max(self.start_off);
        let mut win_end_off = streaming_v2_window_end_off(chunks, w_end, self.end_off)?;

        let mut page_offsets = std::mem::take(&mut self.page_offsets_buf);
        collect_mqda_page_offsets_from(
            &self.meta.mqda_spans,
            self.mqda_span_idx,
            win_start_off,
            win_end_off,
            &mut page_offsets,
        );
        if page_offsets.is_empty() {
            if w_end > w_start + 1 && self.lob_decomp_scratch > self.avail_for_windows {
                w_end = w_start + 1;
                win_end_off = streaming_v2_window_end_off(chunks, w_end, self.end_off)?;
            }
            self.advance_mqda_span_cursor(win_end_off);
            self.recycle_page_offsets(page_offsets);
            self.next_w_start = w_end;
            return Ok(false);
        }

        let mut decomp_end = compute_initial_decomp_end(chunks, w_end, &page_offsets)?;
        let (initial_uncomp, initial_plus_payload) =
            initial_window_uncomp_and_max_payload(chunks, w_start, decomp_end)?;

        if w_end > w_start + 1
            && (initial_plus_payload > self.avail_for_windows
                || initial_uncomp.saturating_add(self.lob_decomp_scratch) > self.avail_for_windows)
        {
            (w_end, decomp_end, win_end_off) = self.shrink_window_incrementally(
                w_start,
                w_end,
                decomp_end,
                win_end_off,
                &mut page_offsets,
            )?;
            if page_offsets.is_empty() {
                self.advance_mqda_span_cursor(win_end_off);
                self.recycle_page_offsets(page_offsets);
                self.next_w_start = w_end;
                return Ok(false);
            }
        }

        let budget;
        (w_end, decomp_end, win_end_off, budget) = self.finalize_window_budget(
            w_start,
            w_end,
            decomp_end,
            win_end_off,
            &mut page_offsets,
        )?;
        self.advance_mqda_span_cursor(win_end_off);
        self.next_w_start = w_end;
        if page_offsets.is_empty() {
            self.recycle_page_offsets(page_offsets);
            return Ok(false);
        }

        if budget.decomp_uncomp > self.max_uncomp {
            self.recycle_page_offsets(page_offsets);
            return Err(BakError::DecompressionBomb {
                context: "streaming_v2_window",
                actual: budget.decomp_uncomp,
                limit: self.max_uncomp,
            });
        }

        self.active_window = Some(ActiveV2Window {
            w_start,
            plan: StreamingV2WindowPlan {
                page_offsets,
                decomp_end,
                decomp_uncomp: budget.decomp_uncomp,
                comp_scratch_bytes: budget.comp_scratch_bytes,
                total_window_and_scratch: budget.total_window_and_scratch,
                buf_base_off,
            },
            page_idx: 0,
            resume_slot: None,
        });
        Ok(true)
    }

    /// Acquire `window_permit` without hold-and-wait on `ByteBudget`:
    /// - If the lazy LOB resolver is already active, try non-blocking `try_acquire` first so the
    ///   LRU cache stays warm across windows with zero re-reads.
    /// - On contention or cold start, drop `lob_resolver` (reaching 0 held bytes) and acquire
    ///   `lob_persistent_bytes + win_peak` in a single atomic cooperative `acquire_cancellable`.
    fn acquire_window_permit(
        &mut self,
        win_peak: usize,
        ctx: &DecodeContext,
    ) -> BakResult<BudgetPermit> {
        let cfg = StreamingLobPermitConfig {
            reader: self.reader,
            meta: self.meta,
            allowed_lob_aus: &self.allowed_lob_aus,
            lob_cache_bytes: self.lob_cache_bytes,
            max_lob_uncomp: self.max_uncomp,
            overflow_ctx: "streaming_lob_plus_window",
        };
        acquire_streaming_window_permit(
            &mut self.lob_resolver,
            &mut self.lob_stats,
            &cfg,
            win_peak,
            ctx,
        )
    }

    fn decompress_active_window(
        &mut self,
        ctx: &DecodeContext,
    ) -> BakResult<Option<PreparedV2Window>> {
        if self.active_window.is_none() && !self.prepare_next_window()? {
            return Ok(None);
        }
        let Some(active) = self.active_window.as_ref() else {
            return Ok(None);
        };
        let w_start = active.w_start;
        let decomp_end = active.plan.decomp_end;
        let decomp_uncomp = active.plan.decomp_uncomp;
        let comp_scratch_bytes = active.plan.comp_scratch_bytes;
        let total_ws = active.plan.total_window_and_scratch;

        let desired_lob_scratch = self.lob_cache_bytes.min(ctx.max_lob_bytes);
        let post_decomp_base = self
            .lob_cache_bytes
            .saturating_add(decomp_uncomp)
            .saturating_add(self.lob_decomp_scratch);
        let post_decomp_headroom = ctx.budget.capacity().saturating_sub(post_decomp_base);
        let planned_comp_retain = if comp_scratch_bytes <= post_decomp_headroom / 2 {
            comp_scratch_bytes
        } else {
            0
        };
        let headroom_after_comp = post_decomp_headroom.saturating_sub(planned_comp_retain);
        let lob_scratch_bytes = desired_lob_scratch.min(headroom_after_comp / 2);
        let base_held = post_decomp_base
            .saturating_add(planned_comp_retain)
            .saturating_add(lob_scratch_bytes);
        let batch_reserve_bytes = compute_batch_reserve_bytes(
            decomp_uncomp,
            ctx.target_batch_bytes,
            &ctx.budget,
            base_held,
        );
        let decode_overhead = self
            .lob_decomp_scratch
            .checked_add(lob_scratch_bytes)
            .and_then(|v| v.checked_add(batch_reserve_bytes))
            .ok_or(BakError::Overflow {
                context: "streaming_window_lob_and_batch_reserve",
            })?;
        let keep_after_decomp = decomp_uncomp
            .checked_add(planned_comp_retain)
            .and_then(|v| v.checked_add(decode_overhead))
            .ok_or(BakError::Overflow {
                context: "streaming_window_plus_lob_and_batch_reserve",
            })?;
        let win_peak = total_ws.max(keep_after_decomp);

        let lob_ready = self.lob_cache_bytes == 0 || self.lob_resolver.is_some();
        let mut combined_permit = if let Some(permit) = try_acquire_reused_streaming_v2_permit(
            &mut self.window_scratch,
            decomp_uncomp,
            comp_scratch_bytes,
            decode_overhead,
            lob_ready,
            ctx,
        )? {
            permit
        } else {
            // Release retained window/scratch buffers and permit before any blocking
            // `acquire_cancellable` to prevent hold-and-wait deadlock under ByteBudget contention.
            self.window_scratch.release_buffers();
            self.acquire_window_permit(win_peak, ctx)?
        };

        self.window_scratch
            .ensure_capacity(comp_scratch_bytes, decomp_uncomp);

        if let Err(err) = self
            .meta
            .container
            .decompress_chunk_range_from_reader_with_cap(
                self.reader,
                w_start,
                decomp_end,
                decomp_uncomp,
                comp_scratch_bytes,
                &mut self.xpress_decoder,
                &mut self.zstd_decoder,
                &mut self.window_scratch.comp_scratch,
                &mut self.window_scratch.window_buf,
                Some(&ctx.cancel),
            )
        {
            self.window_scratch.release_buffers();
            return Err(err);
        }

        if let Err(err) = retain_streaming_v2_window_permits(
            &mut self.window_scratch,
            &mut combined_permit,
            decode_overhead,
            ctx,
        ) {
            self.window_scratch.release_buffers();
            return Err(err);
        }

        let batch_reserve = combined_permit.split(batch_reserve_bytes)?;

        Ok(Some(PreparedV2Window {
            lob_window_permit: combined_permit,
            batch_reserve,
            lob_scratch_bytes,
        }))
    }
}

struct PreparedV2Window {
    lob_window_permit: BudgetPermit,
    batch_reserve: BudgetPermit,
    lob_scratch_bytes: usize,
}

impl PageWindowSource for StreamingV2Source<'_> {
    fn has_more(&self) -> bool {
        self.active_window.is_some() || self.next_w_start < self.end_block
    }

    fn decode_next_window(&mut self, ctx: &mut DecodeContext) -> BakResult<WindowOutcome> {
        let Some(PreparedV2Window {
            mut lob_window_permit,
            mut batch_reserve,
            lob_scratch_bytes,
        }) = self.decompress_active_window(ctx)?
        else {
            return Ok(WindowOutcome::Continue);
        };

        let lob_held = self
            .lob_resolver
            .as_ref()
            .map_or(0, LazyLobResolver::permit_bytes);
        let scratch_held = self.window_scratch.permit_bytes();
        let effective_batch_bytes = ctx.effective_batch_bytes(
            lob_held
                .saturating_add(scratch_held)
                .saturating_add(lob_window_permit.bytes())
                .saturating_add(batch_reserve.bytes()),
        );

        let Some(active) = self.active_window.as_mut() else {
            self.window_scratch.release_buffers();
            return Ok(WindowOutcome::Continue);
        };
        let page_offsets = &active.plan.page_offsets;
        let buf_base_off = active.plan.buf_base_off;
        let window_buf = &self.window_scratch.window_buf;
        let decode_result = {
            let mut backed = self
                .lob_resolver
                .as_mut()
                .map(|resolver| WindowBackedLazyLob {
                    resolver,
                    window: ActiveWindowSlice::Buffer {
                        base_off: buf_base_off,
                        buf: window_buf,
                    },
                });
            let lob_ref = backed
                .as_mut()
                .map(|r| LobStoreRef::Lazy(r as &mut dyn LazyLobPageFetcher));
            decode_page_window(
                ctx,
                WindowDecodeParams {
                    lob_ref,
                    effective_batch_bytes,
                    lob_reserved_bytes: lob_scratch_bytes,
                },
                &mut batch_reserve,
                &mut active.page_idx,
                &mut active.resume_slot,
                FnPageProvider::new(|idx| {
                    let Some(&page_mtf_offset) = page_offsets.get(idx) else {
                        return Ok(WindowPage::End);
                    };
                    Ok(
                        match slice_window_page(window_buf, buf_base_off, page_mtf_offset)? {
                            Some(raw_page) => WindowPage::Borrowed(page_mtf_offset, raw_page),
                            None => WindowPage::Skip,
                        },
                    )
                }),
            )
        };
        match &decode_result {
            Ok(WindowLoopOutcome::Finished) => {
                self.window_scratch.window_buf.clear();
            }
            Ok(
                WindowLoopOutcome::MaxRowsReached
                | WindowLoopOutcome::NeedBlockingSend(_)
                | WindowLoopOutcome::ReceiverClosed,
            )
            | Err(_) => {
                self.window_scratch.release_buffers();
            }
        }
        if let Err(err) = finish_lob_decomp_scratch_for_window(
            &decode_result,
            &mut self.lob_resolver,
            &mut lob_window_permit,
            self.lob_decomp_scratch,
            ctx,
        ) {
            self.window_scratch.release_buffers();
            return Err(err);
        }
        self.finish_window_outcome(decode_result?)
    }

    fn release_persistent_permits(&mut self) {
        self.window_scratch.release_buffers();
        self.page_offsets_buf = Vec::new();
        self.shrink_prefix = Vec::new();
        release_lob_resolver(&mut self.lob_resolver, &mut self.lob_stats);
    }

    fn log_summary(&self, ctx: &DecodeContext) {
        tracing::debug!(
            table = %ctx.table_id,
            mode = "streaming_v2",
            start_block = self.start_block,
            end_block = self.end_block,
            lob_pages_read = self.lob_stats.pages_read,
            lob_cache_hits = self.lob_stats.cache_hits,
            lob_chunks_decompressed = self.lob_stats.chunks_decompressed,
            rows = ctx.emitted_rows,
            batches = ctx.batches_sent,
            "decoded SQL Server streaming backup partition"
        );
    }
}

fn slice_window_page(
    window_buf: &[u8],
    buf_base_off: u64,
    page_mtf_offset: u64,
) -> BakResult<Option<&[u8]>> {
    let rel_off = page_mtf_offset
        .checked_sub(buf_base_off)
        .ok_or(BakError::Overflow {
            context: "streaming_page_rel_start",
        })?;
    let rel_start = usize::try_from(rel_off).map_err(|_| BakError::Overflow {
        context: "streaming_page_rel_start",
    })?;
    let rel_end = rel_start.checked_add(PAGE_SIZE).ok_or(BakError::Overflow {
        context: "streaming_page_rel_end",
    })?;
    Ok(window_buf.get(rel_start..rel_end))
}

/// Reusable `ByteBudget`-accounted read window buffer for `StreamingUncompressedSource`.
///
/// Fields are ordered so `window_buf` drops before `permit` releases bytes back to `ByteBudget`.
struct StreamingUncompressedWindowBuffer {
    window_buf: Vec<u8>,
    permit: Option<BudgetPermit>,
}

impl StreamingUncompressedWindowBuffer {
    fn new() -> Self {
        Self {
            window_buf: Vec::new(),
            permit: None,
        }
    }

    /// Release the read buffer and any retained `ByteBudget` permit, dropping heap memory before
    /// returning bytes to `ByteBudget`.
    fn release(&mut self) {
        self.window_buf = Vec::new();
        self.permit = None;
    }

    fn capacity(&self) -> usize {
        self.window_buf.capacity()
    }

    fn permit_bytes(&self) -> usize {
        self.permit.as_ref().map_or(0, BudgetPermit::bytes)
    }

    fn take_permit(&mut self) -> Option<BudgetPermit> {
        self.permit.take()
    }

    fn set_permit(&mut self, permit: BudgetPermit) {
        self.permit = Some(permit);
    }

    /// Resize `window_buf` to `read_bytes` without reallocating when existing capacity is
    /// sufficient, returning `&mut [u8]` of exact length `read_bytes`.
    fn prepare_for_read(&mut self, read_bytes: usize) -> &mut [u8] {
        if self.window_buf.capacity() < read_bytes {
            self.window_buf.clear();
            self.window_buf.reserve_exact(read_bytes);
        }
        self.window_buf.resize(read_bytes, 0);
        &mut self.window_buf[..read_bytes]
    }

    fn as_slice(&self, read_bytes: usize) -> &[u8] {
        &self.window_buf[..read_bytes]
    }

    #[cfg(test)]
    fn buf_ptr(&self) -> *const u8 {
        self.window_buf.as_ptr()
    }
}

struct PreparedUncompressedWindow {
    lob_scratch_permit: BudgetPermit,
    batch_reserve: BudgetPermit,
    lob_scratch_bytes: usize,
}

/// Streaming range-read decoder for uncompressed `TAPE` MTF backups: reads `MQDA` pages in
/// `[start_off, end_off)` in bounded `ByteBudget`-accounted windows, resolving off-row LOB pages
/// lazily via a bounded LRU cache and stopping immediately at `end_off`, `max_rows`, or when the
/// receiver closes.
struct StreamingUncompressedSource<'a> {
    reader: &'a BakReader,
    meta: &'a CachedBackupMetadata,
    mqda_spans: &'a [(u64, u64)],
    start_off: u64,
    end_off: u64,
    allowed_lob_aus: Arc<HashSet<u64>>,
    lob_cache_bytes: usize,
    max_window_pages: usize,
    lob_resolver: Option<LazyLobResolver<'a>>,
    lob_stats: LazyLobStats,
    window_buf: StreamingUncompressedWindowBuffer,
    span_idx: usize,
    active_span: Option<(u64, u64)>,
    resume_slot: Option<u16>,
}

impl<'a> StreamingUncompressedSource<'a> {
    fn new(
        reader: &'a BakReader,
        meta: &'a CachedBackupMetadata,
        start_off: u64,
        end_off: u64,
        allowed_lob_aus: Arc<HashSet<u64>>,
        ctx: &DecodeContext,
    ) -> BakResult<Self> {
        let has_lob = !allowed_lob_aus.is_empty();
        let (lob_cache_bytes, _) = compute_lazy_lob_budget(has_lob, false, meta, ctx, PAGE_SIZE)?;
        let avail = ctx.budget.capacity().saturating_sub(lob_cache_bytes);
        if avail < PAGE_SIZE {
            return Err(BakError::Core(CoreError::BudgetExceeded {
                requested: lob_cache_bytes.saturating_add(PAGE_SIZE),
                capacity: ctx.budget.capacity(),
            }));
        }
        let max_window_pages = ((avail / 2).min(DEFAULT_UNCOMPRESSED_READ_WINDOW_BYTES)
            / PAGE_SIZE)
            .max(1)
            .min(avail / PAGE_SIZE);

        let mut source = Self {
            reader,
            meta,
            mqda_spans: &meta.mqda_spans,
            start_off,
            end_off,
            allowed_lob_aus,
            lob_cache_bytes,
            max_window_pages,
            lob_resolver: None,
            lob_stats: LazyLobStats::default(),
            window_buf: StreamingUncompressedWindowBuffer::new(),
            span_idx: 0,
            active_span: None,
            resume_slot: None,
        };
        source.advance_to_next_span();
        Ok(source)
    }

    fn advance_to_next_span(&mut self) {
        let page_sz_u64 = PAGE_SIZE as u64;
        while let Some(&(span_start, span_end)) = self.mqda_spans.get(self.span_idx) {
            self.span_idx += 1;
            if span_end <= self.start_off {
                continue;
            }
            if span_start >= self.end_off {
                self.span_idx = self.mqda_spans.len();
                break;
            }
            let cur_off = if self.start_off <= span_start {
                span_start
            } else {
                let delta = self.start_off - span_start;
                let skip = delta.div_ceil(page_sz_u64);
                span_start.saturating_add(skip.saturating_mul(page_sz_u64))
            };
            let span_limit = span_end.min(self.end_off);
            if cur_off < span_limit && span_limit.saturating_sub(cur_off) >= page_sz_u64 {
                self.active_span = Some((cur_off, span_limit));
                self.resume_slot = None;
                return;
            }
        }
        self.active_span = None;
    }

    /// Acquire `win_permit` (including `lob_scratch_bytes`) without hold-and-wait on `ByteBudget`:
    /// - Fast path: reuse warm `lob_resolver` via `try_acquire(win_and_scratch)`.
    /// - Contention path: drop `lob_resolver` (0 held bytes) and acquire
    ///   `lob_cache_bytes + win_and_scratch` in a single atomic cooperative `acquire_cancellable`.
    fn acquire_window_permit(
        &mut self,
        win_and_scratch: usize,
        ctx: &DecodeContext,
    ) -> BakResult<BudgetPermit> {
        let cfg = StreamingLobPermitConfig {
            reader: self.reader,
            meta: self.meta,
            allowed_lob_aus: &self.allowed_lob_aus,
            lob_cache_bytes: self.lob_cache_bytes,
            max_lob_uncomp: MAX_TOTAL_UNCOMPRESSED_BYTES,
            overflow_ctx: "streaming_uncompressed_lob_plus_win",
        };
        acquire_streaming_window_permit(
            &mut self.lob_resolver,
            &mut self.lob_stats,
            &cfg,
            win_and_scratch,
            ctx,
        )
    }

    fn advance_span_by_bytes(
        &mut self,
        cur_off: u64,
        span_limit: u64,
        advance_bytes: usize,
        resume_slot: Option<u16>,
    ) -> BakResult<()> {
        let page_sz_u64 = PAGE_SIZE as u64;
        let advance_u64 = u64::try_from(advance_bytes).map_err(|_| BakError::Overflow {
            context: "streaming_uncompressed_advance_u64",
        })?;
        let next_cur_off = cur_off.checked_add(advance_u64).ok_or(BakError::Overflow {
            context: "streaming_uncompressed_cur_off",
        })?;
        if next_cur_off < span_limit && span_limit.saturating_sub(next_cur_off) >= page_sz_u64 {
            self.active_span = Some((next_cur_off, span_limit));
            self.resume_slot = resume_slot;
        } else {
            self.advance_to_next_span();
        }
        Ok(())
    }
    fn compute_uncompressed_overhead(
        &self,
        window_bytes: usize,
        ctx: &DecodeContext,
    ) -> BakResult<(usize, usize, usize)> {
        let lob_scratch_bytes = self.lob_cache_bytes.min(ctx.max_lob_bytes).min(
            ctx.budget
                .capacity()
                .saturating_sub(self.lob_cache_bytes.saturating_add(window_bytes)),
        );
        let base_held = self
            .lob_cache_bytes
            .saturating_add(window_bytes)
            .saturating_add(lob_scratch_bytes);
        let batch_reserve_bytes = compute_batch_reserve_bytes(
            window_bytes,
            ctx.target_batch_bytes,
            &ctx.budget,
            base_held,
        );
        let total = window_bytes
            .checked_add(lob_scratch_bytes)
            .and_then(|v| v.checked_add(batch_reserve_bytes))
            .ok_or(BakError::Overflow {
                context: "streaming_uncompressed_win_plus_lob_and_batch_reserve",
            })?;
        Ok((lob_scratch_bytes, batch_reserve_bytes, total))
    }

    fn try_acquire_reused_uncompressed_permit(
        &mut self,
        read_bytes: usize,
        ctx: &DecodeContext,
    ) -> BakResult<Option<(BudgetPermit, usize, usize)>> {
        let lob_ready = self.lob_cache_bytes == 0 || self.lob_resolver.is_some();
        let held_window = self.window_buf.permit_bytes();
        if !lob_ready || held_window == 0 {
            return Ok(None);
        }
        let retained_window = self.window_buf.capacity().max(read_bytes);
        let (lob_scratch_bytes, batch_reserve_bytes, needed) =
            self.compute_uncompressed_overhead(retained_window, ctx)?;
        if needed <= held_window {
            return Ok(self
                .window_buf
                .take_permit()
                .map(|p| (p, lob_scratch_bytes, batch_reserve_bytes)));
        }
        let delta = needed - held_window;
        if delta > ctx.budget.capacity() {
            return Ok(None);
        }
        let Some(extra) = ctx.budget.try_acquire(delta).map_err(BakError::Core)? else {
            return Ok(None);
        };
        let Some(mut permit) = self.window_buf.take_permit() else {
            return Ok(None);
        };
        permit.merge(extra).map_err(BakError::Core)?;
        Ok(Some((permit, lob_scratch_bytes, batch_reserve_bytes)))
    }

    fn prepare_uncompressed_window(
        &mut self,
        cur_off: u64,
        read_bytes: usize,
        ctx: &DecodeContext,
    ) -> BakResult<PreparedUncompressedWindow> {
        let (mut win_permit, lob_scratch_bytes, batch_reserve_bytes) =
            if let Some(reused) = self.try_acquire_reused_uncompressed_permit(read_bytes, ctx)? {
                reused
            } else {
                // Release retained window buffer and permit before blocking in
                // `acquire_window_permit` to avoid hold-and-wait deadlock under contention.
                self.window_buf.release();
                let (lob_scratch_bytes, batch_reserve_bytes, win_and_reserve) =
                    self.compute_uncompressed_overhead(read_bytes, ctx)?;
                let permit = self.acquire_window_permit(win_and_reserve, ctx)?;
                (permit, lob_scratch_bytes, batch_reserve_bytes)
            };

        let buf_slice = self.window_buf.prepare_for_read(read_bytes);
        if let Err(err) =
            self.reader
                .read_range_checked(cur_off, buf_slice, "streaming_uncompressed_window")
        {
            self.window_buf.release();
            return Err(err);
        }

        let actual_cap = self.window_buf.capacity();
        let desired_total = actual_cap
            .checked_add(lob_scratch_bytes)
            .and_then(|v| v.checked_add(batch_reserve_bytes))
            .ok_or(BakError::Overflow {
                context: "streaming_uncompressed_actual_cap_total",
            })?;
        if win_permit.bytes() < desired_total {
            let deficit = desired_total - win_permit.bytes();
            let Some(extra) = ctx.budget.try_acquire(deficit).map_err(BakError::Core)? else {
                self.window_buf.release();
                return Err(BakError::Core(CoreError::BudgetExceeded {
                    requested: desired_total,
                    capacity: ctx.budget.capacity(),
                }));
            };
            win_permit.merge(extra).map_err(BakError::Core)?;
        }

        let window_buf_permit = win_permit.split(actual_cap)?;
        self.window_buf.set_permit(window_buf_permit);
        let batch_reserve = win_permit.split(batch_reserve_bytes)?;
        if win_permit.bytes() > lob_scratch_bytes {
            let excess = win_permit.bytes() - lob_scratch_bytes;
            win_permit.release(excess)?;
        }

        Ok(PreparedUncompressedWindow {
            lob_scratch_permit: win_permit,
            batch_reserve,
            lob_scratch_bytes,
        })
    }
}

impl PageWindowSource for StreamingUncompressedSource<'_> {
    fn has_more(&self) -> bool {
        self.active_span.is_some()
    }

    fn decode_next_window(&mut self, ctx: &mut DecodeContext) -> BakResult<WindowOutcome> {
        let Some((cur_off, span_limit)) = self.active_span else {
            return Ok(WindowOutcome::Continue);
        };
        let page_sz_u64 = PAGE_SIZE as u64;
        let remaining_pages_u64 = span_limit.saturating_sub(cur_off) / page_sz_u64;
        if remaining_pages_u64 == 0 {
            self.advance_to_next_span();
            return Ok(WindowOutcome::Continue);
        }
        let remaining_pages = usize::try_from(remaining_pages_u64).unwrap_or(self.max_window_pages);
        let pages_this_read = remaining_pages.min(self.max_window_pages);
        let read_bytes = pages_this_read
            .checked_mul(PAGE_SIZE)
            .ok_or(BakError::Overflow {
                context: "streaming_uncompressed_read_bytes",
            })?;

        let PreparedUncompressedWindow {
            lob_scratch_permit,
            mut batch_reserve,
            lob_scratch_bytes,
        } = self.prepare_uncompressed_window(cur_off, read_bytes, ctx)?;

        let lob_held = self
            .lob_resolver
            .as_ref()
            .map_or(0, LazyLobResolver::permit_bytes);
        let window_held = self.window_buf.permit_bytes();
        let effective_batch_bytes = ctx.effective_batch_bytes(
            lob_held
                .saturating_add(window_held)
                .saturating_add(lob_scratch_permit.bytes())
                .saturating_add(batch_reserve.bytes()),
        );

        let lob_ref = self
            .lob_resolver
            .as_mut()
            .map(|r| LobStoreRef::Lazy(r as &mut dyn LazyLobPageFetcher));

        let pages = self
            .window_buf
            .as_slice(read_bytes)
            .as_chunks::<PAGE_SIZE>()
            .0;
        let mut page_i = 0usize;
        let decode_result = decode_page_window(
            ctx,
            WindowDecodeParams {
                lob_ref,
                effective_batch_bytes,
                lob_reserved_bytes: lob_scratch_bytes,
            },
            &mut batch_reserve,
            &mut page_i,
            &mut self.resume_slot,
            FnPageProvider::new(|idx| {
                let Some(raw_page_arr) = pages.get(idx) else {
                    return Ok(WindowPage::End);
                };
                let mtf_offset = u64::try_from(idx)
                    .ok()
                    .and_then(|i| i.checked_mul(PAGE_SIZE as u64))
                    .and_then(|delta| cur_off.checked_add(delta))
                    .ok_or(BakError::Overflow {
                        context: "streaming_page_offset",
                    })?;
                Ok(WindowPage::Borrowed(mtf_offset, raw_page_arr.as_slice()))
            }),
        );
        match decode_result {
            Ok(WindowLoopOutcome::Finished) => {
                if let Err(err) = self.advance_span_by_bytes(cur_off, span_limit, read_bytes, None)
                {
                    self.window_buf.release();
                    return Err(err);
                }
                Ok(WindowOutcome::Continue)
            }
            Ok(WindowLoopOutcome::MaxRowsReached) => {
                self.window_buf.release();
                Ok(WindowOutcome::Continue)
            }
            Ok(WindowLoopOutcome::ReceiverClosed) => {
                self.window_buf.release();
                Ok(WindowOutcome::ReceiverClosed)
            }
            Ok(WindowLoopOutcome::NeedBlockingSend(batch)) => {
                // Advance `cur_off` to the next unprocessed page (`decode_page_window` already
                // incremented `page_i` and cleared `self.resume_slot` when the page completed);
                // release `window_buf` and its permit immediately so `run_decode_loop` holds 0
                // bytes before `send_batch_blocking`.
                self.window_buf.release();
                let advance_bytes = page_i.checked_mul(PAGE_SIZE).ok_or(BakError::Overflow {
                    context: "streaming_uncompressed_resume_advance",
                })?;
                self.advance_span_by_bytes(cur_off, span_limit, advance_bytes, self.resume_slot)?;
                Ok(WindowOutcome::NeedBlockingSend(batch))
            }
            Err(err) => {
                self.window_buf.release();
                Err(err)
            }
        }
    }

    fn release_persistent_permits(&mut self) {
        self.window_buf.release();
        release_lob_resolver(&mut self.lob_resolver, &mut self.lob_stats);
    }

    fn log_summary(&self, ctx: &DecodeContext) {
        tracing::debug!(
            table = %ctx.table_id,
            mode = "streaming_uncompressed",
            lob_pages_read = self.lob_stats.pages_read,
            lob_cache_hits = self.lob_stats.cache_hits,
            rows = ctx.emitted_rows,
            batches = ctx.batches_sent,
            "decoded SQL Server uncompressed streaming backup partition"
        );
    }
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
        let _ = send_cancellable_blocking(rt_handle, tx, cancel, Err(err));
    }
}

/// Planned `MSSQLBAK` v2 chunk window for metadata scanning.
#[derive(Debug, Clone, Copy)]
struct MetadataV2WindowPlan {
    w_start: usize,
    w_end: usize,
    window_uncomp: usize,
    comp_scratch_bytes: usize,
    permit_bytes: usize,
}

/// Plan the next bounded `MSSQLBAK` v2 chunk window `[w_start..w_end)` for metadata scanning,
/// enforcing per-chunk and per-window decompression-bomb limits and dynamic `ByteBudget` clamping.
fn plan_metadata_v2_window(
    container: &BakContainer,
    w_start: usize,
    max_chunk_cap: usize,
    max_uncompressed_bytes: usize,
    window_uncomp_cap: usize,
    budget_cap: usize,
) -> BakResult<MetadataV2WindowPlan> {
    let first = container
        .chunks
        .get(w_start)
        .ok_or(BakError::InvalidContainer {
            offset: 0,
            detail: "metadata window start chunk index out of bounds",
        })?;
    validate_metadata_v2_chunk(first, max_chunk_cap, max_uncompressed_bytes)?;

    let mut w_end = w_start.checked_add(1).ok_or(BakError::Overflow {
        context: "metadata_v2_window_end",
    })?;
    let mut window_uncomp = first.uncompressed_len;
    let mut max_payload_len = first.payload_len;

    while let Some(next_chunk) = container.chunks.get(w_end) {
        let Some(cand_uncomp) = window_uncomp.checked_add(next_chunk.uncompressed_len) else {
            break;
        };
        if cand_uncomp > window_uncomp_cap {
            break;
        }
        let cand_payload = max_payload_len.max(next_chunk.payload_len);
        let Some(cand_permit) = cand_uncomp
            .checked_add(cand_payload)
            .and_then(|v| v.checked_add(MTF_CARRY_BUFFER_BYTES))
        else {
            break;
        };
        if cand_permit > budget_cap {
            break;
        }

        validate_metadata_v2_chunk(next_chunk, max_chunk_cap, max_uncompressed_bytes)?;
        window_uncomp = cand_uncomp;
        max_payload_len = cand_payload;
        w_end += 1;
    }

    let fixed_bytes = window_uncomp.saturating_add(MTF_CARRY_BUFFER_BYTES);
    let span_cap = budget_cap
        .saturating_sub(fixed_bytes)
        .min(DEFAULT_COALESCED_CHUNK_SPAN_BYTES);
    let win_chunks = container
        .chunks
        .get(w_start..w_end)
        .ok_or(BakError::InvalidContainer {
            offset: 0,
            detail: "metadata window chunk slice out of bounds",
        })?;
    let comp_scratch_bytes = coalesced_chunk_scratch_bytes(win_chunks, span_cap)?;

    let permit_bytes = window_uncomp
        .checked_add(comp_scratch_bytes)
        .and_then(|v| v.checked_add(MTF_CARRY_BUFFER_BYTES))
        .ok_or(BakError::Overflow {
            context: "metadata_v2_window_permit",
        })?;

    Ok(MetadataV2WindowPlan {
        w_start,
        w_end,
        window_uncomp,
        comp_scratch_bytes,
        permit_bytes,
    })
}

fn validate_metadata_v2_chunk(
    chunk: &crate::container::CompressedChunkDesc,
    max_chunk_cap: usize,
    max_uncompressed_bytes: usize,
) -> BakResult<()> {
    if chunk.uncompressed_len > max_chunk_cap {
        return Err(BakError::DecompressionBomb {
            context: "mssqlbak_chunk_uncomp_len",
            actual: chunk.uncompressed_len,
            limit: max_chunk_cap,
        });
    }
    if chunk.uncompressed_len > max_uncompressed_bytes {
        return Err(BakError::DecompressionBomb {
            context: "mssqlbak_metadata_window",
            actual: chunk.uncompressed_len,
            limit: max_uncompressed_bytes,
        });
    }
    if matches!(chunk.kind, ChunkKind::Uncompressed | ChunkKind::Sfmb)
        && chunk.payload_len != chunk.uncompressed_len
    {
        return Err(BakError::InvalidContainer {
            offset: chunk.payload_offset,
            detail: "uncompressed chunk payload length does not match uncompressed length",
        });
    }
    Ok(())
}

/// Sort `(PageId, LobPageLocation)` entries stably by [`PageId`] and deduplicate in place
/// with last-writer-wins semantics.
fn sort_and_dedup_lob_locations_last_writer_wins(entries: &mut Vec<(PageId, LobPageLocation)>) {
    entries.sort_by_key(|&(pid, _)| pid);
    if entries.len() <= 1 {
        return;
    }
    let mut write = 0usize;
    let len = entries.len();
    for read in 0..len {
        let is_last_of_group = read + 1 == len || entries[read].0 != entries[read + 1].0;
        if is_last_of_group {
            entries[write] = entries[read];
            write += 1;
        }
    }
    entries.truncate(write);
}

/// Fused single-pass page accumulator collecting catalog, fuzzy-LSN, `mqda_spans`, bounded
/// per-AU sample prefixes, compact budgeted LOB offsets, and allocation index metadata without
/// retaining raw 8 KiB page bytes.
struct MetadataScanAccumulator {
    catalog: CatalogAccumulator,
    fuzzy: StreamingFuzzyLsnAccumulator,
    alloc_index: AllocationIndexBuilder,
    mqda_spans: Vec<(u64, u64)>,
    data_page_offsets_by_au: HashMap<u64, SampleAuOffsets>,
    lob_page_locations: Vec<(PageId, LobPageLocation)>,
    sample_prefix_cap: usize,
    sample_used_bytes: usize,
    sample_budgeted_bytes: usize,
    lob_budgeted_bytes: usize,
    /// Unused pages skipped because they were never formatted.
    unformatted_pages: u64,
    /// MTF offset and address of the last formatted page.
    last_page: Option<(u64, PageId)>,
    budget: Arc<ByteBudget>,
    // Declared last so all owned collections drop before releasing permits to `ByteBudget`.
    permit: Option<BudgetPermit>,
}

impl MetadataScanAccumulator {
    fn new(budget: Arc<ByteBudget>) -> Self {
        Self::new_with_sample_prefix_cap(budget, DEFAULT_SAMPLE_PREFIX_PAGES_PER_AU)
    }

    fn new_with_sample_prefix_cap(budget: Arc<ByteBudget>, sample_prefix_cap: usize) -> Self {
        Self {
            catalog: CatalogAccumulator::with_budget(Arc::clone(&budget)),
            fuzzy: StreamingFuzzyLsnAccumulator::new(),
            alloc_index: AllocationIndexBuilder::with_budget(Arc::clone(&budget)),
            mqda_spans: Vec::new(),
            data_page_offsets_by_au: HashMap::new(),
            lob_page_locations: Vec::new(),
            sample_prefix_cap: sample_prefix_cap.max(1),
            sample_used_bytes: 0,
            sample_budgeted_bytes: 0,
            lob_budgeted_bytes: 0,
            unformatted_pages: 0,
            last_page: None,
            budget,
            permit: None,
        }
    }

    fn permit_bytes(&self) -> usize {
        self.catalog
            .permit_bytes()
            .saturating_add(self.alloc_index.permit_bytes())
            .saturating_add(self.permit.as_ref().map_or(0, BudgetPermit::bytes))
    }

    fn target_lob_capacity_for_pages(
        &self,
        additional_pages: usize,
        max_lob_bytes: Option<usize>,
    ) -> usize {
        let elem_size = std::mem::size_of::<(PageId, LobPageLocation)>();
        let budget_limit = self.budget.capacity().saturating_sub(self.permit_bytes());
        let effective_limit = max_lob_bytes.map_or(budget_limit, |limit| limit.min(budget_limit));
        let max_add_elems = effective_limit / elem_size;
        geometric_target_capacity(
            self.lob_page_locations.len(),
            self.lob_page_locations.capacity(),
            additional_pages,
            Some(max_add_elems),
        )
    }

    fn additional_lob_budget_bytes_for_pages(
        &self,
        additional_pages: usize,
        max_lob_bytes: Option<usize>,
    ) -> usize {
        if additional_pages == 0 {
            return 0;
        }
        let target_lobs = self.target_lob_capacity_for_pages(additional_pages, max_lob_bytes);
        let lob_add = target_lobs.saturating_sub(self.lob_page_locations.capacity());
        lob_add.saturating_mul(std::mem::size_of::<(PageId, LobPageLocation)>())
    }

    fn additional_sample_budget_bytes_for_pages(&self, additional_pages: usize) -> usize {
        if additional_pages == 0 {
            return 0;
        }
        let headroom = self
            .sample_budgeted_bytes
            .saturating_sub(self.sample_used_bytes);
        let needed_headroom = additional_pages.saturating_mul(SAMPLE_MAX_BYTES_PER_PAGE);
        needed_headroom.saturating_sub(headroom)
    }

    fn window_alloc_and_lob_limits(
        &self,
        additional_pages: usize,
        fixed_bytes: usize,
        max_index_bytes: Option<usize>,
    ) -> (Option<usize>, Option<usize>) {
        let Some(limit) = max_index_bytes else {
            return (None, None);
        };
        let flex_limit = limit.saturating_sub(fixed_bytes);
        let lob_min_bytes = self
            .lob_page_locations
            .len()
            .saturating_add(additional_pages)
            .saturating_sub(self.lob_page_locations.capacity())
            .saturating_mul(std::mem::size_of::<(PageId, LobPageLocation)>());
        let alloc_limit = flex_limit.saturating_sub(lob_min_bytes);
        let alloc_bytes = self
            .alloc_index
            .additional_budget_bytes_for_pages(additional_pages, Some(alloc_limit));
        let lob_limit = flex_limit.saturating_sub(alloc_bytes);
        (Some(alloc_limit), Some(lob_limit))
    }

    fn additional_budget_bytes_for_pages(
        &self,
        additional_pages: usize,
        max_index_bytes: Option<usize>,
    ) -> usize {
        if additional_pages == 0 {
            return 0;
        }
        let catalog_bytes = self
            .catalog
            .additional_budget_bytes_for_pages(additional_pages);
        let sample_bytes = self.additional_sample_budget_bytes_for_pages(additional_pages);
        let fixed_bytes = catalog_bytes.saturating_add(sample_bytes);
        let (alloc_limit, lob_limit) =
            self.window_alloc_and_lob_limits(additional_pages, fixed_bytes, max_index_bytes);
        fixed_bytes
            .saturating_add(
                self.alloc_index
                    .additional_budget_bytes_for_pages(additional_pages, alloc_limit),
            )
            .saturating_add(self.additional_lob_budget_bytes_for_pages(additional_pages, lob_limit))
    }

    fn merge_permit(&mut self, permit: BudgetPermit) -> BakResult<()> {
        if permit.bytes() == 0 {
            return Ok(());
        }
        if let Some(active) = self.permit.as_mut() {
            active.merge(permit).map_err(BakError::Core)?;
        } else {
            self.permit = Some(permit);
        }
        Ok(())
    }

    fn reserve_with_permit(
        &mut self,
        additional_pages: usize,
        max_index_bytes: Option<usize>,
        mut permit: BudgetPermit,
    ) -> BakResult<()> {
        let catalog_bytes = self
            .catalog
            .additional_budget_bytes_for_pages(additional_pages);
        let sample_bytes = self.additional_sample_budget_bytes_for_pages(additional_pages);
        let fixed_bytes = catalog_bytes.saturating_add(sample_bytes);
        let (alloc_limit, lob_limit) =
            self.window_alloc_and_lob_limits(additional_pages, fixed_bytes, max_index_bytes);
        let alloc_bytes = self
            .alloc_index
            .additional_budget_bytes_for_pages(additional_pages, alloc_limit);
        let target_lobs = self.target_lob_capacity_for_pages(additional_pages, lob_limit);
        let lob_add = target_lobs.saturating_sub(self.lob_page_locations.capacity());
        let lob_bytes = lob_add.saturating_mul(std::mem::size_of::<(PageId, LobPageLocation)>());

        if catalog_bytes > 0 {
            let catalog_permit = permit.split(catalog_bytes).map_err(BakError::Core)?;
            self.catalog.reserve_with_permit(catalog_permit)?;
        }

        if alloc_bytes > 0 {
            let alloc_permit = permit.split(alloc_bytes).map_err(BakError::Core)?;
            self.alloc_index
                .reserve_with_permit(additional_pages, alloc_limit, alloc_permit)?;
        }

        self.merge_permit(permit)?;
        if lob_add > 0 {
            // `reserve_exact` counts from `len`, so reserving `target_lobs - len` grows capacity
            // to `target_lobs` (adding exactly `lob_add`).
            let reserve_from_len = target_lobs.saturating_sub(self.lob_page_locations.len());
            self.lob_page_locations.reserve_exact(reserve_from_len);
            self.lob_budgeted_bytes = self.lob_budgeted_bytes.saturating_add(lob_bytes);
        }
        if sample_bytes > 0 {
            self.sample_budgeted_bytes = self.sample_budgeted_bytes.saturating_add(sample_bytes);
        }
        Ok(())
    }

    fn ensure_sample_budget(&mut self, needed_bytes: usize) -> BakResult<()> {
        let new_used =
            self.sample_used_bytes
                .checked_add(needed_bytes)
                .ok_or(BakError::Overflow {
                    context: "metadata_sample_budget_used",
                })?;
        if new_used <= self.sample_budgeted_bytes {
            return Ok(());
        }
        let deficit = new_used - self.sample_budgeted_bytes;
        let extra = match self.budget.try_acquire(deficit) {
            Ok(Some(p)) => p,
            Ok(None) | Err(CoreError::BudgetExceeded { .. }) => {
                return Err(BakError::Core(CoreError::BudgetExceeded {
                    requested: self.permit_bytes().saturating_add(deficit),
                    capacity: self.budget.capacity(),
                }));
            }
            Err(err) => return Err(BakError::Core(err)),
        };
        self.merge_permit(extra)?;
        self.sample_budgeted_bytes = self.sample_budgeted_bytes.saturating_add(deficit);
        Ok(())
    }

    fn reserve_lob_slot_budgeted(&mut self) -> BakResult<()> {
        const INITIAL_LOB_CAP: usize = 16;

        if self.lob_page_locations.len() < self.lob_page_locations.capacity() {
            return Ok(());
        }
        let elem_size = std::mem::size_of::<(PageId, LobPageLocation)>();
        let cur_cap = self.lob_page_locations.capacity();
        let desired_add = if cur_cap == 0 {
            INITIAL_LOB_CAP
        } else {
            cur_cap
        };

        let try_acquire_add = |add: usize| -> BakResult<Option<BudgetPermit>> {
            let delta = add.checked_mul(elem_size).ok_or(BakError::Overflow {
                context: "metadata_lob_budget_mul",
            })?;
            match self.budget.try_acquire(delta) {
                Ok(Some(p)) => Ok(Some(p)),
                Ok(None) | Err(CoreError::BudgetExceeded { .. }) => Ok(None),
                Err(err) => Err(BakError::Core(err)),
            }
        };

        let avail_elems = self.budget.available() / elem_size;
        let mut step = desired_add;
        while step > 1 && step > avail_elems {
            step /= 2;
        }
        let mut acquired = None;
        while step > 0 {
            if let Some(p) = try_acquire_add(step)? {
                acquired = Some((step, p));
                break;
            }
            step /= 2;
        }
        let Some((actual_add, extra)) = acquired else {
            return Err(BakError::Core(CoreError::BudgetExceeded {
                requested: self.permit_bytes().saturating_add(elem_size),
                capacity: self.budget.capacity(),
            }));
        };
        let acquired = extra.bytes();
        self.merge_permit(extra)?;
        self.lob_budgeted_bytes = self.lob_budgeted_bytes.saturating_add(acquired);
        self.lob_page_locations.reserve_exact(actual_add);
        Ok(())
    }

    fn observe_leaf_data_page(&mut self, au_id: u64, off: u64) -> BakResult<()> {
        if let Some(entry) = self.data_page_offsets_by_au.get_mut(&au_id) {
            if entry.offsets.len() >= self.sample_prefix_cap {
                entry.truncated = true;
                return Ok(());
            }
            if entry.offsets.len() < entry.offsets.capacity() {
                entry.offsets.push(off);
                return Ok(());
            }
            let cur_cap = entry.offsets.capacity();
            let add_elems = SAMPLE_OFFSET_CHUNK.min(self.sample_prefix_cap.saturating_sub(cur_cap));
            let add_bytes = add_elems.saturating_mul(std::mem::size_of::<u64>());
            self.ensure_sample_budget(add_bytes)?;
            let entry = self
                .data_page_offsets_by_au
                .get_mut(&au_id)
                .ok_or_else(|| BakError::Core(CoreError::bug("missing sample AU entry")))?;
            entry.offsets.reserve_exact(add_elems);
            self.sample_used_bytes = self.sample_used_bytes.saturating_add(add_bytes);
            entry.offsets.push(off);
            return Ok(());
        }

        let initial_cap = SAMPLE_OFFSET_CHUNK.min(self.sample_prefix_cap);
        let needed_bytes = SAMPLE_AU_ENTRY_BYTES
            .saturating_add(initial_cap.saturating_mul(std::mem::size_of::<u64>()));
        self.ensure_sample_budget(needed_bytes)?;
        let mut offsets = Vec::with_capacity(initial_cap);
        offsets.push(off);
        self.data_page_offsets_by_au.insert(
            au_id,
            SampleAuOffsets {
                offsets,
                truncated: false,
            },
        );
        self.sample_used_bytes = self.sample_used_bytes.saturating_add(needed_bytes);
        Ok(())
    }

    /// Skip a page that was never formatted, but only if its `PFS` page marks it as unused.
    ///
    /// Such a page holds leftover disk content, so its address comes from its position in the
    /// extent instead of its header. `PFS` pages precede the pages they cover, so the answer is
    /// known by now. Anything else is treated as corruption rather than silently losing rows.
    fn observe_unformatted_page(&mut self, off: u64) -> BakResult<ControlFlow<()>> {
        let pid = self.page_id_from_extent_neighbour(off);
        if pid.is_some_and(|pid| self.alloc_index.pfs_allocation(pid) == Some(false)) {
            self.unformatted_pages = self.unformatted_pages.saturating_add(1);
            return Ok(ControlFlow::Continue(()));
        }
        let pid = pid.unwrap_or(PageId::new(0, 0));
        Err(BakError::InvalidPage {
            file_id: pid.file_id,
            page_id: pid.page_id,
            detail: "unrecognized header version on a page not known to be unused",
        })
    }

    /// Derive the address of the page at `off` from the last formatted page of the same extent.
    ///
    /// Backups copy whole extents, so the pages of one extent are stored back to back.
    fn page_id_from_extent_neighbour(&self, off: u64) -> Option<PageId> {
        let (last_off, last_pid) = self.last_page?;
        let &(span_start, _) = self.mqda_spans.last()?;
        if last_off < span_start {
            return None;
        }
        let pages_after = off.checked_sub(last_off)? / PAGE_SIZE as u64;
        let page_id = last_pid
            .page_id
            .checked_add(i32::try_from(pages_after).ok()?)?;
        let pid = PageId::new(last_pid.file_id, page_id);
        (pid.extent_id()? == last_pid.extent_id()?).then_some(pid)
    }

    fn observe_page(&mut self, off: u64, raw_page: &[u8]) -> BakResult<ControlFlow<()>> {
        let page_end = off.saturating_add(PAGE_SIZE as u64);
        if let Some((_, last_end)) = self.mqda_spans.last_mut()
            && *last_end == off
        {
            *last_end = page_end;
        } else {
            self.mqda_spans.push((off, page_end));
        }

        if raw_page.len() != PAGE_SIZE || is_zeroed_page(raw_page) {
            return Ok(ControlFlow::Continue(()));
        }
        if !has_formatted_header(raw_page) {
            return self.observe_unformatted_page(off);
        }

        let page = Page::parse(raw_page)?;
        self.catalog.observe_page(off, &page)?;
        if let Some(cp) = self.catalog.checkpoint_lsn() {
            self.fuzzy.set_checkpoint_lsn(cp);
        }
        let hdr = page.header();
        self.last_page = Some((off, PageId::new(hdr.file_id, hdr.page_id)));
        self.fuzzy.observe_page(hdr);
        self.alloc_index.observe_page(off, &page)?;

        if hdr.page_type == PageType::Data && hdr.level == 0 {
            self.observe_leaf_data_page(hdr.allocation_unit_id(), off)?;
        } else if matches!(hdr.page_type, PageType::TextMix | PageType::TextTree)
            && hdr.file_id > 0
            && hdr.page_id >= 0
        {
            self.reserve_lob_slot_budgeted()?;
            self.lob_page_locations.push((
                PageId::new(hdr.file_id, hdr.page_id),
                LobPageLocation {
                    au_id: hdr.allocation_unit_id(),
                    mtf_offset: off,
                },
            ));
        }

        Ok(ControlFlow::Continue(()))
    }

    fn finish(mut self, container: BakContainer) -> BakResult<CachedBackupMetadata> {
        let mut alloc_index = self.alloc_index.finish(None);
        let discovered = self.catalog.finish(&alloc_index)?;
        if self.unformatted_pages > 0 {
            tracing::debug!(
                pages = self.unformatted_pages,
                "skipped unused pages that were never formatted"
            );
        }
        log_skipped_columns(&discovered.skipped_columns);
        let fuzzy_report = self.fuzzy.finish(&discovered, None);

        let mut relevant_aus = HashSet::new();
        for layout in discovered.layouts.values() {
            for &au in &layout.allocation_unit_ids {
                relevant_aus.insert(au);
            }
            for &au in &layout.lob_allocation_unit_ids {
                relevant_aus.insert(au);
            }
        }

        self.data_page_offsets_by_au
            .retain(|au, _| relevant_aus.contains(au));
        for entry in self.data_page_offsets_by_au.values_mut() {
            entry.offsets.shrink_to_fit();
        }
        self.data_page_offsets_by_au.shrink_to_fit();

        self.lob_page_locations
            .retain(|(_, loc)| relevant_aus.contains(&loc.au_id));
        sort_and_dedup_lob_locations_last_writer_wins(&mut self.lob_page_locations);
        self.lob_page_locations.shrink_to_fit();

        alloc_index.retain_page_offsets_for_aus(&relevant_aus);

        let (v2_max_comp_payload, v2_max_chunk_uncomp, v2_total_compressed_bytes) =
            match container.format {
                ContainerFormat::MssqlBakV2 { .. } => {
                    let mut max_comp = 0usize;
                    let mut max_uncomp = 0usize;
                    let mut total_comp = 0u64;
                    for chunk in &container.chunks {
                        if chunk.kind == ChunkKind::Compressed {
                            max_comp = max_comp.max(chunk.payload_len);
                        }
                        if chunk.kind != ChunkKind::Sfmb {
                            total_comp = total_comp
                                .saturating_add(u64::try_from(chunk.payload_len).unwrap_or(0));
                        }
                        max_uncomp = max_uncomp.max(chunk.uncompressed_len);
                    }
                    (max_comp, max_uncomp, total_comp)
                }
                ContainerFormat::MtfUncompressed => (0, 0, 0),
            };

        Ok(CachedBackupMetadata {
            container,
            discovered,
            alloc_index,
            mqda_spans: self.mqda_spans,
            data_page_offsets_by_au: self.data_page_offsets_by_au,
            lob_page_locations: self.lob_page_locations,
            v2_max_comp_payload,
            v2_max_chunk_uncomp,
            v2_total_compressed_bytes,
            fuzzy_report,
        })
    }
}

/// The `CD` and `CI` decoders have only been tested with hand-built pages, whose layout differs from
/// what SQL Server writes, so real compressed rows could decode to wrong values.
fn compressed_table_error() -> CoreError {
    CoreError::from(BakError::UnsupportedFeature {
        detail: "tables with ROW, PAGE or columnstore compression cannot be decoded yet",
    })
}

/// Warn once per `(reason, SQL type)` about columns left out of the catalog.
fn log_skipped_columns(skipped: &[SkippedColumn]) {
    let mut counts: BTreeMap<(SkippedColumnReason, &'static str), usize> = BTreeMap::new();
    for column in skipped {
        *counts.entry((column.reason, column.sql_type)).or_default() += 1;
    }
    for ((reason, sql_type), columns) in counts {
        tracing::warn!(
            reason = reason.as_str(),
            sql_type,
            columns,
            "left columns out of the discovered catalog because they cannot be decoded"
        );
    }
}

struct MetadataScanState {
    mtf_parser: MtfStreamParser,
    acc: MetadataScanAccumulator,
    xpress_decoder: XpressHuffmanDecoder,
    zstd_decoder: Option<ZstdChunkDecoder>,
}

impl MetadataScanState {
    fn new(budget: Arc<ByteBudget>) -> Self {
        Self {
            mtf_parser: MtfStreamParser::new(),
            acc: MetadataScanAccumulator::new(budget),
            xpress_decoder: XpressHuffmanDecoder::new(),
            zstd_decoder: None,
        }
    }
}

/// Runtime handles shared across Phase 2 metadata scan windows inside the single blocking task.
struct MetadataScanRuntime<'a> {
    budget: &'a ByteBudget,
    rt_handle: &'a tokio::runtime::Handle,
    cancel: &'a CancellationToken,
}

fn ensure_capacity_exact(buf: &mut Vec<u8>, target: usize) {
    buf.clear();
    if buf.capacity() < target {
        buf.reserve_exact(target);
    }
}

/// Attempt to adjust an active `BudgetPermit` to cover `retained_bytes` without blocking.
///
/// Returns `Ok(true)` if the existing permit now covers `retained_bytes` (via `release` if
/// shrinking or non-blocking `try_acquire` + `merge` if growing), or `Ok(false)` if no permit
/// is held, `retained_bytes` exceeds `budget.capacity()`, or `try_acquire` encountered contention
/// (requiring the caller to drop all buffers and the permit before blocking on
/// `acquire_cancellable`).
fn try_adjust_retained_permit(
    permit: &mut Option<BudgetPermit>,
    retained_bytes: Option<usize>,
    budget: &ByteBudget,
) -> BakResult<bool> {
    let Some(target_bytes) = retained_bytes else {
        return Ok(false);
    };
    let Some(active) = permit.as_mut() else {
        return Ok(false);
    };
    if target_bytes > budget.capacity() {
        return Ok(false);
    }
    let held = active.bytes();
    if held >= target_bytes {
        let excess = held - target_bytes;
        if excess > 0 {
            active.release(excess).map_err(BakError::Core)?;
        }
        return Ok(true);
    }
    let delta = target_bytes - held;
    match budget.try_acquire(delta).map_err(BakError::Core)? {
        Some(extra) => {
            active.merge(extra).map_err(BakError::Core)?;
            Ok(true)
        }
        None => Ok(false),
    }
}

#[derive(Clone, Copy)]
struct WindowPermitRequest {
    retained_permit_bytes: Option<usize>,
    fresh_permit_bytes: usize,
    index_budget_bytes: usize,
    acc_held_bytes: usize,
    overflow_context: &'static str,
}

enum WindowPermitOutcome {
    Reused(Option<BudgetPermit>),
    Acquired(Option<BudgetPermit>),
}

/// Prepare a window's `ByteBudget` permit, reusing the retained permit when possible or releasing
/// all buffers before awaiting a fresh permit under contention.
fn prepare_window_permit(
    permit: &mut Option<BudgetPermit>,
    req: WindowPermitRequest,
    rt: &MetadataScanRuntime<'_>,
    release_buffers: impl FnOnce(),
) -> BakResult<WindowPermitOutcome> {
    if try_adjust_retained_permit(permit, req.retained_permit_bytes, rt.budget)? {
        let index_permit = if req.index_budget_bytes > 0 {
            let active = permit
                .as_mut()
                .ok_or_else(|| BakError::Core(CoreError::bug("missing retained permit")))?;
            Some(
                active
                    .split(req.index_budget_bytes)
                    .map_err(BakError::Core)?,
            )
        } else {
            None
        };
        return Ok(WindowPermitOutcome::Reused(index_permit));
    }

    // Release all retained buffers before releasing the permit and awaiting `ByteBudget` to
    // prevent hold-and-wait deadlock under contention.
    release_buffers();
    *permit = None;

    let total_permit_bytes = req
        .fresh_permit_bytes
        .checked_add(req.index_budget_bytes)
        .ok_or(BakError::Overflow {
            context: req.overflow_context,
        })?;
    let combined_bytes = req.acc_held_bytes.saturating_add(total_permit_bytes);
    if combined_bytes > rt.budget.capacity() {
        return Err(BakError::Core(CoreError::BudgetExceeded {
            requested: combined_bytes,
            capacity: rt.budget.capacity(),
        }));
    }
    let mut new_permit = rt
        .rt_handle
        .block_on(rt.budget.acquire_cancellable(total_permit_bytes, rt.cancel))
        .map_err(BakError::Core)?;
    let index_permit = if req.index_budget_bytes > 0 {
        Some(
            new_permit
                .split(req.index_budget_bytes)
                .map_err(BakError::Core)?,
        )
    } else {
        None
    };
    *permit = Some(new_permit);
    Ok(WindowPermitOutcome::Acquired(index_permit))
}

/// Reused scratch and output buffers for `MSSQLBAK` v2 metadata window scanning.
///
/// Fields are ordered so all buffers drop before `permit` is released back to `ByteBudget`.
struct MetadataV2ScratchBuffers {
    comp_scratch: Vec<u8>,
    window_buf: Vec<u8>,
    permit: Option<BudgetPermit>,
}

impl MetadataV2ScratchBuffers {
    fn new() -> Self {
        Self {
            comp_scratch: Vec::new(),
            window_buf: Vec::new(),
            permit: None,
        }
    }

    fn prepare_window(
        &mut self,
        plan: &MetadataV2WindowPlan,
        index_budget_bytes: usize,
        acc_held_bytes: usize,
        rt: &MetadataScanRuntime<'_>,
    ) -> BakResult<Option<BudgetPermit>> {
        let retained_comp = self.comp_scratch.capacity().max(plan.comp_scratch_bytes);
        let retained_window = self.window_buf.capacity().max(plan.window_uncomp);
        let retained_permit_bytes = retained_comp
            .checked_add(retained_window)
            .and_then(|v| v.checked_add(MTF_CARRY_BUFFER_BYTES))
            .and_then(|v| v.checked_add(index_budget_bytes));

        let outcome = prepare_window_permit(
            &mut self.permit,
            WindowPermitRequest {
                retained_permit_bytes,
                fresh_permit_bytes: plan.permit_bytes,
                index_budget_bytes,
                acc_held_bytes,
                overflow_context: "v2_metadata_window_index_permit",
            },
            rt,
            || {
                self.comp_scratch = Vec::new();
                self.window_buf = Vec::new();
            },
        )?;

        match outcome {
            WindowPermitOutcome::Reused(index_permit) => {
                ensure_capacity_exact(&mut self.comp_scratch, retained_comp);
                ensure_capacity_exact(&mut self.window_buf, retained_window);
                Ok(index_permit)
            }
            WindowPermitOutcome::Acquired(index_permit) => {
                self.comp_scratch = Vec::with_capacity(plan.comp_scratch_bytes);
                self.window_buf = Vec::with_capacity(plan.window_uncomp);
                Ok(index_permit)
            }
        }
    }
}

/// Reused window buffer for uncompressed `TAPE` MTF metadata scanning.
///
/// Fields are ordered so `window_buf` drops before `permit` is released back to `ByteBudget`.
struct MetadataUncompressedBuffer {
    window_buf: Vec<u8>,
    permit: Option<BudgetPermit>,
}

impl MetadataUncompressedBuffer {
    fn new() -> Self {
        Self {
            window_buf: Vec::new(),
            permit: None,
        }
    }

    fn prepare_window(
        &mut self,
        read_len: usize,
        permit_bytes: usize,
        index_budget_bytes: usize,
        acc_held_bytes: usize,
        rt: &MetadataScanRuntime<'_>,
    ) -> BakResult<Option<BudgetPermit>> {
        let retained_window = self.window_buf.capacity().max(read_len);
        let retained_permit_bytes = retained_window
            .checked_add(MTF_CARRY_BUFFER_BYTES)
            .and_then(|v| v.checked_add(index_budget_bytes));

        let outcome = prepare_window_permit(
            &mut self.permit,
            WindowPermitRequest {
                retained_permit_bytes,
                fresh_permit_bytes: permit_bytes,
                index_budget_bytes,
                acc_held_bytes,
                overflow_context: "mtf_metadata_window_index_permit",
            },
            rt,
            || {
                self.window_buf = Vec::new();
            },
        )?;

        match outcome {
            WindowPermitOutcome::Reused(index_permit) => {
                if self.window_buf.capacity() < retained_window {
                    self.window_buf.clear();
                    self.window_buf.reserve_exact(retained_window);
                }
                if read_len <= self.window_buf.len() {
                    self.window_buf.truncate(read_len);
                } else {
                    self.window_buf.resize(read_len, 0);
                }
                Ok(index_permit)
            }
            WindowPermitOutcome::Acquired(index_permit) => {
                self.window_buf = vec![0u8; read_len];
                Ok(index_permit)
            }
        }
    }
}

fn scan_metadata_v2_windows(
    reader: &BakReader,
    container: &BakContainer,
    max_chunk_cap: usize,
    max_uncompressed_bytes: usize,
    rt: &MetadataScanRuntime<'_>,
    state: &mut MetadataScanState,
) -> BakResult<()> {
    let window_uncomp_cap = DEFAULT_STREAMING_WINDOW_BYTES.min(max_uncompressed_bytes);
    let budget_cap = rt.budget.capacity();
    let mut buffers = MetadataV2ScratchBuffers::new();
    let mut w_start = 0usize;

    while w_start < container.chunks.len() {
        if rt.cancel.is_cancelled() {
            return Err(BakError::Core(CoreError::Cancelled));
        }

        let acc_held = state.acc.permit_bytes();
        let remaining_budget_cap = budget_cap.saturating_sub(acc_held);
        let plan = plan_metadata_v2_window(
            container,
            w_start,
            max_chunk_cap,
            max_uncompressed_bytes,
            window_uncomp_cap,
            remaining_budget_cap,
        )?;

        let max_pages_in_window =
            plan.window_uncomp.saturating_add(MTF_CARRY_BUFFER_BYTES) / PAGE_SIZE;
        let max_index_bytes = remaining_budget_cap.saturating_sub(plan.permit_bytes);
        let index_budget_bytes = state
            .acc
            .additional_budget_bytes_for_pages(max_pages_in_window, Some(max_index_bytes));
        if let Some(index_permit) =
            buffers.prepare_window(&plan, index_budget_bytes, acc_held, rt)?
        {
            state.acc.reserve_with_permit(
                max_pages_in_window,
                Some(max_index_bytes),
                index_permit,
            )?;
        }

        if rt.cancel.is_cancelled() {
            return Err(BakError::Core(CoreError::Cancelled));
        }

        container.decompress_chunk_range_from_reader_with_cap(
            reader,
            plan.w_start,
            plan.w_end,
            plan.window_uncomp,
            plan.comp_scratch_bytes,
            &mut state.xpress_decoder,
            &mut state.zstd_decoder,
            &mut buffers.comp_scratch,
            &mut buffers.window_buf,
            Some(rt.cancel),
        )?;

        if rt.cancel.is_cancelled() {
            return Err(BakError::Core(CoreError::Cancelled));
        }

        let _ = state
            .mtf_parser
            .push(buffers.window_buf.as_slice(), &mut |off, raw_page| {
                state.acc.observe_page(off, raw_page)
            })?;

        w_start = plan.w_end;
    }

    Ok(())
}

fn scan_metadata_uncompressed_windows(
    reader: &BakReader,
    rt: &MetadataScanRuntime<'_>,
    state: &mut MetadataScanState,
) -> BakResult<()> {
    let total_len = reader.len();
    let budget_cap = rt.budget.capacity();

    let mut buffer = MetadataUncompressedBuffer::new();
    let mut off = 0u64;

    while off < total_len {
        if rt.cancel.is_cancelled() {
            return Err(BakError::Core(CoreError::Cancelled));
        }

        let acc_held = state.acc.permit_bytes();
        let max_budget_window = budget_cap
            .saturating_sub(acc_held)
            .saturating_sub(MTF_CARRY_BUFFER_BYTES);
        let aligned_window =
            (DEFAULT_UNCOMPRESSED_READ_WINDOW_BYTES.min(max_budget_window) / PAGE_SIZE) * PAGE_SIZE;
        let window_read_bytes = aligned_window.max(PAGE_SIZE);
        let window_read_u64 = u64::try_from(window_read_bytes).map_err(|_| {
            BakError::Core(CoreError::data(
                "source_mssql_bak",
                "window read size exceeds u64",
            ))
        })?;

        let remaining = total_len.saturating_sub(off);
        let read_len = usize::try_from(remaining.min(window_read_u64)).map_err(|_| {
            BakError::Core(CoreError::data(
                "source_mssql_bak",
                "window length exceeds usize",
            ))
        })?;
        let permit_bytes =
            read_len
                .checked_add(MTF_CARRY_BUFFER_BYTES)
                .ok_or(BakError::Overflow {
                    context: "mtf_metadata_window_permit",
                })?;

        let max_pages_in_window = read_len.saturating_add(MTF_CARRY_BUFFER_BYTES) / PAGE_SIZE;
        let max_index_bytes = budget_cap
            .saturating_sub(acc_held)
            .saturating_sub(permit_bytes);
        let index_budget_bytes = state
            .acc
            .additional_budget_bytes_for_pages(max_pages_in_window, Some(max_index_bytes));
        if let Some(index_permit) =
            buffer.prepare_window(read_len, permit_bytes, index_budget_bytes, acc_held, rt)?
        {
            state.acc.reserve_with_permit(
                max_pages_in_window,
                Some(max_index_bytes),
                index_permit,
            )?;
        }

        if rt.cancel.is_cancelled() {
            return Err(BakError::Core(CoreError::Cancelled));
        }

        reader.read_range_checked(off, buffer.window_buf.as_mut_slice(), "mtf_metadata_window")?;

        if rt.cancel.is_cancelled() {
            return Err(BakError::Core(CoreError::Cancelled));
        }

        let _ = state
            .mtf_parser
            .push(buffer.window_buf.as_slice(), &mut |page_off, raw_page| {
                state.acc.observe_page(page_off, raw_page)
            })?;

        let read_u64 = u64::try_from(read_len).map_err(|_| BakError::Overflow {
            context: "mtf_metadata_window_advance",
        })?;
        off = off.checked_add(read_u64).ok_or(BakError::Overflow {
            context: "mtf_metadata_window_off",
        })?;
    }

    Ok(())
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
            columnstore: false,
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

    #[expect(clippy::too_many_lines, clippy::cast_precision_loss)]
    async fn plan(&self, ctx: &Ctx, sel: &Selection) -> CoreResult<ReadPlan> {
        if ctx.is_cancelled() {
            return Err(CoreError::Cancelled);
        }
        let meta = self.ensure_metadata(ctx).await?;
        let sel_owned = sel.clone();
        let config = self.config;
        let source_kind = self.kind();
        let cancel = ctx.cancel().clone();

        tokio::task::spawn_blocking(move || -> CoreResult<ReadPlan> {
            if cancel.is_cancelled() {
                return Err(CoreError::Cancelled);
            }

            let table_meta = meta
                .discovered
                .catalog
                .table(&sel_owned.table)
                .ok_or_else(|| {
                    CoreError::from(BakError::UnknownTable {
                        table: sel_owned.table.to_string(),
                    })
                })?;
            let layout = meta
                .discovered
                .layouts
                .get(&sel_owned.table)
                .ok_or_else(|| {
                    CoreError::from(BakError::UnknownTable {
                        table: sel_owned.table.to_string(),
                    })
                })?;

            // Validate projection against discovered schema (deny-by-default, ADR 0006).
            let resolved_projection = sel_owned.projection.resolve(table_meta)?;
            if layout.data_compressed {
                return Err(compressed_table_error());
            }
            let resolved_sel = Selection {
                table: sel_owned.table.clone(),
                projection: resolved_projection,
                row_predicate: sel_owned.row_predicate,
            };

            let mut warnings = Vec::new();
            if resolved_sel.row_predicate.is_some() {
                warnings.push(
                    "row_predicate is not pushed down by mssql-bak; caller must evaluate predicate on output batches"
                        .to_owned(),
                );
            }
            if meta.fuzzy_report.affected_tables.contains(&sel_owned.table) {
                warnings.push(format!(
                    "fuzzy backup detected: {} pages modified after checkpoint LSN during backup",
                    meta.fuzzy_report.pages_modified_during_backup
                ));
            }

            // Evaluate IAM + PFS selective extent plan in a single pass when selective mode is
            // requested or eligible for automatic selection.
            let maybe_selective = matches!(config.read_mode, None | Some(ReadMode::Selective));
            if maybe_selective {
                if cancel.is_cancelled() {
                    return Err(CoreError::Cancelled);
                }
                let target_aus: HashSet<u64> =
                    layout.allocation_unit_ids.iter().copied().collect();
                let (extent_ranges, uncompressed_allocated_pages) = match meta.container.format {
                    ContainerFormat::MtfUncompressed
                        if matches!(config.read_mode, Some(ReadMode::Selective)) =>
                    {
                        meta.alloc_index.extent_ranges_and_page_count_for_aus(
                            &target_aus,
                            config.extents_per_selective_partition,
                        )
                    }
                    ContainerFormat::MtfUncompressed => (Vec::new(), 0),
                    ContainerFormat::MssqlBakV2 { .. } => (
                        meta.alloc_index.extent_ranges_for_aus(
                            &target_aus,
                            config.extents_per_selective_partition,
                        ),
                        0,
                    ),
                };

                let collect_v2_range_chunks =
                    || -> CoreResult<(Vec<Vec<usize>>, usize, u64)> {
                        let mut per_range = Vec::with_capacity(extent_ranges.len());
                        let mut seen_chunks = vec![false; meta.container.chunks.len()];
                        let mut unique_chunk_count = 0usize;
                        let mut unique_compressed_bytes = 0u64;
                        for &range in &extent_ranges {
                            let chunks = meta.alloc_index.chunks_for_extent_range_cancellable(
                                &meta.container,
                                range,
                                Some(&cancel),
                            )?;
                            for &c_idx in &chunks {
                                if let Some(seen) = seen_chunks.get_mut(c_idx)
                                    && !*seen
                                {
                                    *seen = true;
                                    unique_chunk_count += 1;
                                    if let Some(chunk) = meta.container.chunks.get(c_idx) {
                                        unique_compressed_bytes = unique_compressed_bytes
                                            .saturating_add(
                                                u64::try_from(chunk.payload_len).unwrap_or(0),
                                            );
                                    }
                                }
                            }
                            per_range.push(chunks);
                        }
                        Ok((per_range, unique_chunk_count, unique_compressed_bytes))
                    };

                let (use_selective, per_range_chunks, unique_compressed_bytes) =
                    match config.read_mode {
                        Some(ReadMode::Selective) => {
                            if extent_ranges.is_empty() {
                                (false, Vec::new(), 0)
                            } else if matches!(
                                meta.container.format,
                                ContainerFormat::MssqlBakV2 { .. }
                            ) {
                                let (per_range, _, unique_bytes) = collect_v2_range_chunks()?;
                                (true, per_range, unique_bytes)
                            } else {
                                (true, Vec::new(), 0)
                            }
                        }
                        None => {
                            if matches!(meta.container.format, ContainerFormat::MssqlBakV2 { .. })
                                && !extent_ranges.is_empty()
                                && !meta.container.chunks.is_empty()
                                && config.chunks_per_partition == DEFAULT_CHUNKS_PER_PARTITION
                            {
                                let (per_range, unique_count, unique_bytes) =
                                    collect_v2_range_chunks()?;
                                let frac = unique_count as f64
                                    / meta.container.chunks.len() as f64;
                                let eligible = unique_count > 0
                                    && frac <= config.selective_max_chunk_fraction;
                                (eligible, per_range, unique_bytes)
                            } else {
                                (false, Vec::new(), 0)
                            }
                        }
                        Some(ReadMode::Streaming | ReadMode::Columnstore) => {
                            (false, Vec::new(), 0)
                        }
                    };

                if use_selective {
                    let mut partitions = Vec::with_capacity(extent_ranges.len());
                    match meta.container.format {
                        ContainerFormat::MssqlBakV2 { .. } => {
                            for (range, chunks) in extent_ranges.into_iter().zip(per_range_chunks) {
                                if cancel.is_cancelled() {
                                    return Err(CoreError::Cancelled);
                                }
                                let spec = PartitionSpec::Selective {
                                    file_id: range.file_id,
                                    start_extent: range.start_extent,
                                    end_extent: range.end_extent,
                                };
                                let est_bytes = chunks
                                    .into_iter()
                                    .filter_map(|c_idx| meta.container.chunks.get(c_idx))
                                    .map(|c| u64::try_from(c.payload_len).unwrap_or(0))
                                    .fold(0u64, u64::saturating_add);
                                partitions.push(Partition::new(
                                    source_kind,
                                    resolved_sel.clone(),
                                    spec,
                                    Some(est_bytes),
                                ));
                            }
                        }
                        ContainerFormat::MtfUncompressed => {
                            for range in extent_ranges {
                                if cancel.is_cancelled() {
                                    return Err(CoreError::Cancelled);
                                }
                                let spec = PartitionSpec::Selective {
                                    file_id: range.file_id,
                                    start_extent: range.start_extent,
                                    end_extent: range.end_extent,
                                };
                                let est_bytes = range
                                    .end_extent
                                    .saturating_sub(range.start_extent)
                                    .saturating_mul(8)
                                    .saturating_mul(PAGE_SIZE as u64);
                                partitions.push(Partition::new(
                                    source_kind,
                                    resolved_sel.clone(),
                                    spec,
                                    Some(est_bytes),
                                ));
                            }
                        }
                    }

                    let estimated_bytes = match meta.container.format {
                        ContainerFormat::MssqlBakV2 { .. } => unique_compressed_bytes,
                        ContainerFormat::MtfUncompressed => {
                            u64::try_from(uncompressed_allocated_pages)
                                .unwrap_or(0)
                                .saturating_mul(PAGE_SIZE as u64)
                        }
                    };

                    return Ok(ReadPlan {
                        mode: ReadMode::Selective,
                        partitions,
                        estimated_bytes: Some(estimated_bytes),
                        estimated_rows: table_meta.estimated_rows,
                        warnings,
                    });
                }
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
                        source_kind,
                        resolved_sel,
                        spec,
                        Some(meta.container.total_uncompressed_bytes),
                    )]
                }
                ContainerFormat::MssqlBakV2 { .. } => {
                    let total_chunks = meta.container.chunks.len();
                    let step = config.chunks_per_partition.max(1);
                    let mut parts = Vec::new();
                    let mut start = 0usize;
                    while start < total_chunks {
                        if cancel.is_cancelled() {
                            return Err(CoreError::Cancelled);
                        }
                        let end = start.saturating_add(step).min(total_chunks);
                        let est_bytes: u64 = meta
                            .container
                            .chunks
                            .get(start..end)
                            .unwrap_or(&[])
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
                            source_kind,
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
        })
        .await
        .map_err(|_| CoreError::transient("source_mssql_bak", "plan task aborted"))?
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

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;
    use std::time::Duration;

    use tokio_util::sync::CancellationToken;
    use unbak_core::RunId;

    use super::*;
    use crate::container::{CHUNK_HEADER_SIZE, MSSQLBAK_HEADER_SIZE};
    use crate::selective::chunks_overlapping_page;

    /// Build a synthetic `MSSQLBAK` v2 container containing one uncompressed chunk of
    /// `uncomp_sectors * 512` bytes, padded to a 4 KiB boundary.
    fn build_synthetic_v2_uncompressed_container(uncomp_sectors: u32) -> Vec<u8> {
        let mut buf = vec![0u8; MSSQLBAK_HEADER_SIZE];
        buf[0..8].copy_from_slice(b"MSSQLBAK");
        buf[8..12].copy_from_slice(&2u32.to_le_bytes());
        buf[12..16].copy_from_slice(&3u32.to_le_bytes()); // XPRESS

        // Uncompressed chunk: flags = 0x20, sectors = uncomp_sectors.
        let w0: u32 = 0x20u32 | (uncomp_sectors << 8);
        buf.extend_from_slice(&w0.to_le_bytes());
        buf.extend_from_slice(&[0u8; CHUNK_HEADER_SIZE - 4]);

        let payload_len = usize::try_from(uncomp_sectors)
            .expect("sectors fits usize")
            .checked_mul(512)
            .expect("payload_len overflow");
        let mut payload = vec![0u8; payload_len];
        if payload.len() >= 84 {
            payload[0..4].copy_from_slice(b"TAPE");
            payload[8..10].copy_from_slice(&60u16.to_le_bytes());
            payload[60..64].copy_from_slice(b"SPAD");
            let spad_len = u64::try_from(payload.len() - 82).expect("spad_len");
            payload[68..76].copy_from_slice(&spad_len.to_le_bytes());
        }
        buf.extend_from_slice(&payload);

        // Segment end marker (0x24) padded to next 4 KiB boundary.
        buf.extend_from_slice(&0x24u32.to_le_bytes());
        let aligned = buf.len().next_multiple_of(4096);
        buf.resize(aligned, 0);
        buf
    }

    struct TempFileGuard(PathBuf);

    impl Drop for TempFileGuard {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.0);
        }
    }

    async fn with_timeout<F: std::future::Future>(
        dur: Duration,
        fut: F,
    ) -> Result<F::Output, &'static str> {
        let (tx, rx) = tokio::sync::oneshot::channel::<()>();
        std::thread::spawn(move || {
            std::thread::sleep(dur);
            let _ = tx.send(());
        });
        tokio::select! {
            out = fut => Ok(out),
            _ = rx => Err("timed out"),
        }
    }

    #[tokio::test]
    async fn mssqlbak_v2_discover_fails_fast_when_combined_exceeds_budget() {
        // 128 sectors = 64 KiB uncompressed, raw file = 68 KiB (<= 96 KiB capacity),
        // total_with_scratch = 64 KiB (<= 96 KiB capacity), combined = 132 KiB (> 96 KiB).
        let container_bytes = build_synthetic_v2_uncompressed_container(128);
        let capacity = 96 * 1024;
        assert!(container_bytes.len() <= capacity);
        assert!(64 * 1024 <= capacity);
        assert!(container_bytes.len() + 64 * 1024 > capacity);

        let fixture_path = std::env::temp_dir().join(format!(
            "unbak_v2_combined_budget_{}_{}.bak",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("system time")
                .as_nanos()
        ));
        std::fs::write(&fixture_path, &container_bytes).expect("write synthetic fixture");
        let _guard = TempFileGuard(fixture_path.clone());

        let budget = Arc::new(ByteBudget::new(capacity).expect("create ByteBudget"));
        let cancel = CancellationToken::new();
        let ctx = Ctx::new(
            RunId::new("verify-deadlock"),
            Arc::clone(&budget),
            cancel.clone(),
        );
        let source = MssqlBakSource::from_path(&fixture_path);

        let res = with_timeout(Duration::from_secs(2), source.discover(&ctx)).await;
        assert!(
            matches!(res, Ok(Err(CoreError::BudgetExceeded { .. }))),
            "expected fast BudgetExceeded error, got {res:?}"
        );
        assert_eq!(
            budget.stats().in_use,
            0,
            "all ByteBudget permits must be released on BudgetExceeded"
        );
    }

    #[tokio::test]
    async fn mssqlbak_v2_ensure_metadata_waits_cleanly_under_contention() {
        // 16 sectors = 8 KiB uncompressed; single window needs 8 KiB + 8 KiB + 8 KiB carry = 24 KiB.
        let container_bytes = build_synthetic_v2_uncompressed_container(16);
        let capacity = 32 * 1024;

        let budget = Arc::new(ByteBudget::new(capacity).expect("create ByteBudget"));
        // Hold 20 KiB so container header read (4 KiB) succeeds, then the window acquisition
        // (24 KiB) must wait cooperatively without holding the header permit.
        let contender_permit = budget
            .acquire(20 * 1024)
            .await
            .expect("acquire contender permit");

        let cancel = CancellationToken::new();
        let ctx = Ctx::new(
            RunId::new("verify-contention"),
            Arc::clone(&budget),
            cancel.clone(),
        );
        let source = MssqlBakSource::from_bytes(container_bytes);

        let release_handle = tokio::spawn(async move {
            // Yield so the metadata scan enters the ByteBudget wait queue, then release.
            tokio::task::yield_now().await;
            tokio::task::yield_now().await;
            drop(contender_permit);
        });

        let meta = with_timeout(Duration::from_secs(2), source.ensure_metadata(&ctx))
            .await
            .expect("ensure_metadata must not deadlock under contention")
            .expect("ensure_metadata should succeed once contender releases");
        release_handle.await.expect("contender task finished");

        assert_eq!(meta.container.chunks.len(), 1);
        assert_eq!(budget.stats().in_use, 0);
    }

    #[tokio::test]
    async fn mssqlbak_v2_path_ensure_metadata_under_contention_releases_permits() {
        let container_bytes = build_synthetic_v2_uncompressed_container(16);
        let capacity = 32 * 1024;

        let fixture_path = std::env::temp_dir().join(format!(
            "unbak_v2_path_contention_{}_{}.bak",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("system time")
                .as_nanos()
        ));
        std::fs::write(&fixture_path, &container_bytes).expect("write synthetic fixture");
        let _guard = TempFileGuard(fixture_path.clone());

        let budget = Arc::new(ByteBudget::new(capacity).expect("create ByteBudget"));
        let contender_permit = budget
            .acquire(20 * 1024)
            .await
            .expect("acquire contender permit");

        let cancel = CancellationToken::new();
        let ctx = Ctx::new(
            RunId::new("verify-path-contention"),
            Arc::clone(&budget),
            cancel,
        );
        let source = MssqlBakSource::from_path(&fixture_path);

        let release_handle = tokio::spawn(async move {
            tokio::task::yield_now().await;
            drop(contender_permit);
        });

        let meta = with_timeout(Duration::from_secs(2), source.ensure_metadata(&ctx))
            .await
            .expect("path ensure_metadata must not deadlock under contention")
            .expect("path ensure_metadata should succeed once contender releases");
        release_handle.await.expect("contender task finished");

        assert_eq!(meta.container.chunks.len(), 1);
        assert_eq!(budget.stats().in_use, 0);
    }

    #[derive(Debug)]
    struct GatedBakReader {
        data: Arc<[u8]>,
        entered: Arc<tokio::sync::Notify>,
        gate: Arc<(std::sync::Mutex<bool>, std::sync::Condvar)>,
        gated_once: std::sync::atomic::AtomicBool,
    }

    impl BakReadAt for GatedBakReader {
        fn len(&self) -> u64 {
            u64::try_from(self.data.len()).expect("len fits u64")
        }

        fn read_exact_at(&self, offset: u64, buf: &mut [u8]) -> std::io::Result<()> {
            if !self
                .gated_once
                .swap(true, std::sync::atomic::Ordering::SeqCst)
            {
                self.entered.notify_one();
                let (lock, cvar) = &*self.gate;
                let mut released = lock.lock().expect("gate lock");
                while !*released {
                    released = cvar.wait(released).expect("gate wait");
                }
            }
            let start = usize::try_from(offset).expect("offset fits usize");
            let end = start.checked_add(buf.len()).expect("end overflow");
            if end > self.data.len() {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::UnexpectedEof,
                    "gated test reader eof",
                ));
            }
            buf.copy_from_slice(&self.data[start..end]);
            Ok(())
        }
    }

    #[tokio::test(flavor = "current_thread")]
    async fn ensure_metadata_offloads_xpress_and_zstd_and_cancels_cleanly() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

        let fixture = build_four_mode_lob_fixture();
        // Build ZSTD-compressed variant of the same valid MTF stream.
        let zstd_bak = {
            use ruzstd::encoding::{CompressionLevel, compress_to_vec};
            let mut buf = vec![0u8; MSSQLBAK_HEADER_SIZE];
            buf[0..8].copy_from_slice(b"MSSQLBAK");
            buf[8..12].copy_from_slice(&2u32.to_le_bytes());
            buf[12..16].copy_from_slice(&4u32.to_le_bytes()); // ZSTD
            for chunk in fixture.mtf.chunks(16 * 1024) {
                let mut padded = chunk.to_vec();
                let rem = padded.len() % 512;
                if rem != 0 {
                    padded.resize(padded.len() + (512 - rem), 0);
                }
                let sectors = u32::try_from(padded.len() / 512).expect("sectors");
                let comp = compress_to_vec(padded.as_slice(), CompressionLevel::Fastest);
                let comp_len = u32::try_from(comp.len()).expect("comp len fits u16");
                let w0: u32 = 0x21u32 | (sectors << 8) | (comp_len << 16);
                buf.extend_from_slice(&w0.to_le_bytes());
                buf.extend_from_slice(&[0u8; CHUNK_HEADER_SIZE - 4]);
                buf.extend_from_slice(&comp);
            }
            buf.extend_from_slice(&0x24u32.to_le_bytes());
            let rem = buf.len() % 4096;
            if rem != 0 {
                buf.resize(buf.len() + (4096 - rem), 0);
            }
            buf
        };

        for bak in [fixture.v2.clone(), zstd_bak] {
            let budget = Arc::new(ByteBudget::new(8 * 1024 * 1024).expect("budget"));
            let cancel = CancellationToken::new();
            let ctx = Ctx::new(RunId::new("test-offload"), Arc::clone(&budget), cancel);

            // Deterministically prove `ensure_metadata` offloads to `spawn_blocking`: pause the
            // blocking read until a concurrent async heartbeat task ticks on the single-threaded
            // Tokio runtime and releases the gate.
            let entered = Arc::new(tokio::sync::Notify::new());
            let gate = Arc::new((std::sync::Mutex::new(false), std::sync::Condvar::new()));
            let gated_reader: Arc<dyn BakReadAt> = Arc::new(GatedBakReader {
                data: Arc::from(bak.as_slice()),
                entered: Arc::clone(&entered),
                gate: Arc::clone(&gate),
                gated_once: AtomicBool::new(false),
            });
            let source = MssqlBakSource::from_reader(gated_reader);

            let ticks = Arc::new(AtomicUsize::new(0));
            let ticks_hb = Arc::clone(&ticks);
            let entered_hb = Arc::clone(&entered);
            let gate_hb = Arc::clone(&gate);
            let hb = tokio::spawn(async move {
                entered_hb.notified().await;
                ticks_hb.fetch_add(1, Ordering::SeqCst);
                let (lock, cvar) = &*gate_hb;
                *lock.lock().expect("gate lock") = true;
                cvar.notify_all();
            });

            let meta = source.ensure_metadata(&ctx).await.expect("ensure_metadata");
            hb.await.expect("heartbeat task");

            assert!(
                ticks.load(Ordering::SeqCst) > 0,
                "heartbeat task must tick while ensure_metadata indexes and scans"
            );
            assert_ne!(meta.container.chunks.len(), 0);
            assert_eq!(meta.discovered.catalog.tables.len(), 1);
            assert_eq!(budget.stats().in_use, 0);

            // Also verify `from_bytes` path completes cleanly and cancelled context stops with
            // zero leaked budget.
            let bytes_source = MssqlBakSource::from_bytes(bak.clone());
            let bytes_meta = bytes_source
                .ensure_metadata(&ctx)
                .await
                .expect("from_bytes ensure_metadata");
            assert_eq!(bytes_meta.discovered.catalog.tables.len(), 1);
            assert_eq!(budget.stats().in_use, 0);

            let cancelled = CancellationToken::new();
            cancelled.cancel();
            let cancelled_ctx = Ctx::new(
                RunId::new("test-offload-cancel"),
                Arc::clone(&budget),
                cancelled,
            );
            let fresh_source = MssqlBakSource::from_bytes(bak);
            let err = fresh_source.ensure_metadata(&cancelled_ctx).await;
            assert!(matches!(err, Err(CoreError::Cancelled)));
            assert_eq!(budget.stats().in_use, 0);
        }
    }

    fn test_encode_utf16le(s: &str) -> Vec<u8> {
        s.encode_utf16().flat_map(u16::to_le_bytes).collect()
    }

    fn test_make_sys_record(fixed_payload: &[u8], var_name_utf16: Option<&str>) -> Vec<u8> {
        let mut rec = Vec::new();
        rec.push(if var_name_utf16.is_some() { 0x30 } else { 0x10 });
        rec.push(0x00);
        let fixed_len = u16::try_from(4 + fixed_payload.len()).expect("fixed_len");
        rec.extend_from_slice(&fixed_len.to_le_bytes());
        rec.extend_from_slice(fixed_payload);
        rec.extend_from_slice(&1u16.to_le_bytes());
        rec.push(0x00);
        if let Some(name) = var_name_utf16 {
            let name_bytes = test_encode_utf16le(name);
            rec.extend_from_slice(&1u16.to_le_bytes());
            let end = u16::try_from(rec.len() + 2 + name_bytes.len()).expect("var end");
            rec.extend_from_slice(&end.to_le_bytes());
            rec.extend_from_slice(&name_bytes);
        }
        rec
    }

    fn test_build_data_page(
        obj_id: i32,
        index_id: u16,
        page_id: i32,
        slots: &[Vec<u8>],
    ) -> [u8; PAGE_SIZE] {
        let mut page = [0u8; PAGE_SIZE];
        page[0] = 1;
        page[1] = 1; // Data
        page[6..8].copy_from_slice(&index_id.to_le_bytes());
        page[22..24].copy_from_slice(&u16::try_from(slots.len()).expect("u16").to_le_bytes());
        page[24..28].copy_from_slice(&obj_id.to_le_bytes());
        page[32..36].copy_from_slice(&page_id.to_le_bytes());
        page[36..38].copy_from_slice(&1i16.to_le_bytes());
        page[40..44].copy_from_slice(&1u32.to_le_bytes());
        let mut cursor = 96usize;
        for (idx, rec) in slots.iter().enumerate() {
            let slot_pos = PAGE_SIZE - 2 * (idx + 1);
            page[cursor..cursor + rec.len()].copy_from_slice(rec);
            page[slot_pos..slot_pos + 2]
                .copy_from_slice(&u16::try_from(cursor).expect("u16").to_le_bytes());
            cursor += rec.len();
        }
        page
    }

    fn test_wrap_pages_in_mtf_and_v2(pages: &[[u8; PAGE_SIZE]]) -> (Vec<u8>, Vec<u8>) {
        let mut mtf = Vec::new();
        let mut tape = vec![0u8; 60];
        tape[0..4].copy_from_slice(b"TAPE");
        tape[8..10].copy_from_slice(&60u16.to_le_bytes());
        mtf.extend_from_slice(&tape);
        let mut spad = [0u8; 22];
        spad[0..4].copy_from_slice(b"SPAD");
        mtf.extend_from_slice(&spad);
        mtf.extend_from_slice(&[0u8; 2]);
        let mut dblk = vec![0u8; 60];
        dblk[0..4].copy_from_slice(b"MSDA");
        dblk[8..10].copy_from_slice(&60u16.to_le_bytes());
        mtf.extend_from_slice(&dblk);
        let mqda_len = u64::try_from(pages.len() * PAGE_SIZE + 2).expect("u64");
        let mut mqda = [0u8; 22];
        mqda[0..4].copy_from_slice(b"MQDA");
        mqda[8..16].copy_from_slice(&mqda_len.to_le_bytes());
        mtf.extend_from_slice(&mqda);
        mtf.extend_from_slice(&[0u8; 2]);
        for p in pages {
            mtf.extend_from_slice(p);
        }
        let after_spad = mtf.len() + 22;
        let target = after_spad.next_multiple_of(65536);
        let spad_len = u64::try_from(target - after_spad).expect("u64");
        let mut spad2 = [0u8; 22];
        spad2[0..4].copy_from_slice(b"SPAD");
        spad2[8..16].copy_from_slice(&spad_len.to_le_bytes());
        mtf.extend_from_slice(&spad2);
        mtf.resize(target, 0);

        let mut v2 = vec![0u8; MSSQLBAK_HEADER_SIZE];
        v2[0..8].copy_from_slice(b"MSSQLBAK");
        v2[8..12].copy_from_slice(&2u32.to_le_bytes());
        v2[12..16].copy_from_slice(&3u32.to_le_bytes());
        let chunk_size = 64 * 1024;
        for chunk in mtf.chunks(chunk_size) {
            let mut padded = chunk.to_vec();
            padded.resize(padded.len().next_multiple_of(512), 0);
            let sectors = u32::try_from(padded.len() / 512).expect("u32");
            let w0 = 0x20u32 | (sectors << 8);
            v2.extend_from_slice(&w0.to_le_bytes());
            v2.extend_from_slice(&[0u8; CHUNK_HEADER_SIZE - 4]);
            v2.extend_from_slice(&padded);
        }
        v2.extend_from_slice(&0x24u32.to_le_bytes());
        let rem = v2.len() % 4096;
        if rem != 0 {
            v2.resize(v2.len() + (4096 - rem), 0);
        }
        (mtf, v2)
    }

    struct FourModeFixture {
        mtf: Vec<u8>,
        v2: Vec<u8>,
        table_id: unbak_core::TableId,
        expected: Vec<(i32, String)>,
    }

    fn build_four_mode_catalog_pages(
        obj_id: i32,
        hobt_id: u64,
        inrow_auid: u64,
        lob_auid: u64,
    ) -> Vec<[u8; PAGE_SIZE]> {
        let mut boot = [0u8; PAGE_SIZE];
        boot[0] = 1;
        boot[1] = 13;
        boot[22..24].copy_from_slice(&1u16.to_le_bytes());
        boot[32..36].copy_from_slice(&9i32.to_le_bytes());
        boot[36..38].copy_from_slice(&1i16.to_le_bytes());
        boot[PAGE_SIZE - 2..PAGE_SIZE].copy_from_slice(&96u16.to_le_bytes());
        let db_name = test_encode_utf16le("four_mode_db");
        boot[96 + 52..96 + 52 + db_name.len()].copy_from_slice(&db_name);

        let p_owners = test_build_data_page(
            27,
            1,
            20,
            &[test_make_sys_record(&1i32.to_le_bytes(), Some("dbo"))],
        );
        let mut obj = vec![0u8; 15];
        obj[0..4].copy_from_slice(&obj_id.to_le_bytes());
        obj[4..8].copy_from_slice(&1i32.to_le_bytes());
        obj[13..15].copy_from_slice(b"U ");
        let p_objs = test_build_data_page(34, 1, 21, &[test_make_sys_record(&obj, Some("items"))]);

        let mut rs = vec![0u8; 35];
        rs[0..8].copy_from_slice(&hobt_id.to_le_bytes());
        rs[9..13].copy_from_slice(&obj_id.to_le_bytes());
        rs[13..17].copy_from_slice(&1i32.to_le_bytes());
        rs[27..35].copy_from_slice(&4i64.to_le_bytes());
        let p_rs = test_build_data_page(5, 0, 22, &[test_make_sys_record(&rs, None)]);

        let make_au = |auid: u64, ty: u8| {
            let mut au = vec![0u8; 57];
            au[0..8].copy_from_slice(&auid.to_le_bytes());
            au[8] = ty;
            au[9..17].copy_from_slice(&hobt_id.to_le_bytes());
            au[49..57].copy_from_slice(&3i64.to_le_bytes());
            test_make_sys_record(&au, None)
        };
        let p_au = test_build_data_page(7, 0, 23, &[make_au(inrow_auid, 1), make_au(lob_auid, 3)]);

        let make_col = |colid: i32, xtype: u8, max_len: i16, name: &str| {
            let mut c = vec![0u8; 27];
            c[0..4].copy_from_slice(&obj_id.to_le_bytes());
            c[6..10].copy_from_slice(&colid.to_le_bytes());
            c[10] = xtype;
            c[15..17].copy_from_slice(&max_len.to_le_bytes());
            test_make_sys_record(&c, Some(name))
        };
        let p_cols = test_build_data_page(
            41,
            1,
            24,
            &[make_col(1, 56, 4, "id"), make_col(2, 167, 100, "note")],
        );

        let make_rc = |colid: i32, leaf_off: i16, null_bit: u16| {
            let mut rc = vec![0u8; 50];
            rc[0..8].copy_from_slice(&hobt_id.to_le_bytes());
            rc[8..12].copy_from_slice(&colid.to_le_bytes()); // rscolid
            rc[12..16].copy_from_slice(&colid.to_le_bytes()); // hbcolid
            rc[40..42].copy_from_slice(&leaf_off.to_le_bytes());
            rc[44..46].copy_from_slice(&null_bit.to_le_bytes());
            test_make_sys_record(&rc, None)
        };
        let p_rscols = test_build_data_page(3, 0, 25, &[make_rc(1, 4, 1), make_rc(2, -1, 2)]);

        vec![boot, p_owners, p_objs, p_rs, p_au, p_cols, p_rscols]
    }

    fn build_four_mode_lob_fixture() -> FourModeFixture {
        use crate::lob::{
            BLOB_FRAGMENT_HEADER_SIZE, COMPLEX_PTR_ROW_OVERFLOW, ROW_OVERFLOW_POINTER_SIZE,
        };
        use crate::selective::PFS_FLAG_ALLOCATED;

        let obj_id = 7001i32;
        let hobt_id = 72_057_594_055_000_001u64;
        let inrow_au_obj = 710i32;
        let lob_au_obj = 711i32;
        let inrow_auid = u64::from(u32::from_ne_bytes(inrow_au_obj.to_ne_bytes())) << 16;
        let lob_auid = u64::from(u32::from_ne_bytes(lob_au_obj.to_ne_bytes())) << 16;
        let lob_payload = "lob-payload-for-unified-decode-loop-verification";
        let lob_page_id = 200i32; // extent 25

        let make_row = |id: i32| {
            let mut ptr = [0u8; ROW_OVERFLOW_POINTER_SIZE];
            ptr[0] = COMPLEX_PTR_ROW_OVERFLOW;
            ptr[12..16]
                .copy_from_slice(&u32::try_from(lob_payload.len()).expect("u32").to_le_bytes());
            ptr[16..20].copy_from_slice(&lob_page_id.to_le_bytes());
            ptr[20..22].copy_from_slice(&1i16.to_le_bytes());
            let mut rec = vec![0x30, 0x00, 0x08, 0x00];
            rec.extend_from_slice(&id.to_le_bytes());
            rec.extend_from_slice(&2u16.to_le_bytes());
            rec.push(0x00);
            rec.extend_from_slice(&1u16.to_le_bytes());
            let v_end = u16::try_from(rec.len() + 2 + ptr.len()).expect("u16") | 0x8000;
            rec.extend_from_slice(&v_end.to_le_bytes());
            rec.extend_from_slice(&ptr);
            rec
        };

        // 2 data pages (page IDs 48 and 49 in extent 6), 6 rows each = 12 rows total.
        let mut expected = Vec::new();
        let mut data_pages = Vec::new();
        let mut next_id = 1i32;
        for pid in [48i32, 49i32] {
            let mut slots = Vec::with_capacity(6);
            for _ in 0..6 {
                slots.push(make_row(next_id));
                expected.push((next_id, lob_payload.to_owned()));
                next_id += 1;
            }
            data_pages.push(test_build_data_page(inrow_au_obj, 0, pid, &slots));
        }

        let make_iam = |page_id: i32, obj_id: i32, ext: usize| {
            let mut p = [0u8; PAGE_SIZE];
            p[0] = 1;
            p[1] = 10;
            p[22..24].copy_from_slice(&2u16.to_le_bytes());
            p[24..28].copy_from_slice(&obj_id.to_le_bytes());
            p[32..36].copy_from_slice(&page_id.to_le_bytes());
            p[36..38].copy_from_slice(&1i16.to_le_bytes());
            p[PAGE_SIZE - 2..PAGE_SIZE].copy_from_slice(&96u16.to_le_bytes());
            p[PAGE_SIZE - 4..PAGE_SIZE - 2].copy_from_slice(&190u16.to_le_bytes());
            p[98..100].copy_from_slice(&94u16.to_le_bytes());
            p[96 + 44..96 + 46].copy_from_slice(&1i16.to_le_bytes());
            p[192..194].copy_from_slice(&7992u16.to_le_bytes());
            p[194 + ext / 8] |= 1u8 << (ext % 8);
            p
        };

        let mut p_pfs = [0u8; PAGE_SIZE];
        p_pfs[0] = 1;
        p_pfs[1] = 11;
        p_pfs[22..24].copy_from_slice(&1u16.to_le_bytes());
        p_pfs[32..36].copy_from_slice(&1i32.to_le_bytes());
        p_pfs[36..38].copy_from_slice(&1i16.to_le_bytes());
        p_pfs[PAGE_SIZE - 2..PAGE_SIZE].copy_from_slice(&96u16.to_le_bytes());
        p_pfs[98..100].copy_from_slice(&8092u16.to_le_bytes());
        // Pages below 48 hold system tables and `IAM` chains, which are always allocated.
        p_pfs[100..148].fill(PFS_FLAG_ALLOCATED);
        for p in [48usize, 49usize, 200usize] {
            p_pfs[100 + p] = PFS_FLAG_ALLOCATED;
        }

        let mut p_lob = [0u8; PAGE_SIZE];
        p_lob[0] = 1;
        p_lob[1] = 3; // TextMix
        p_lob[22..24].copy_from_slice(&1u16.to_le_bytes());
        p_lob[24..28].copy_from_slice(&lob_au_obj.to_le_bytes());
        p_lob[32..36].copy_from_slice(&lob_page_id.to_le_bytes());
        p_lob[36..38].copy_from_slice(&1i16.to_le_bytes());
        p_lob[PAGE_SIZE - 2..PAGE_SIZE].copy_from_slice(&96u16.to_le_bytes());
        let frag_len = u16::try_from(BLOB_FRAGMENT_HEADER_SIZE + lob_payload.len()).expect("u16");
        p_lob[96] = 0x08;
        p_lob[98..100].copy_from_slice(&frag_len.to_le_bytes());
        p_lob[108..110].copy_from_slice(&3u16.to_le_bytes());
        p_lob[110..110 + lob_payload.len()].copy_from_slice(lob_payload.as_bytes());

        let mut pages = build_four_mode_catalog_pages(obj_id, hobt_id, inrow_auid, lob_auid);
        pages.push(p_pfs);
        pages.push(make_iam(30, inrow_au_obj, 6));
        pages.push(make_iam(31, lob_au_obj, 25));
        pages.extend(data_pages);
        pages.push(p_lob);

        let (mtf, v2) = test_wrap_pages_in_mtf_and_v2(&pages);
        FourModeFixture {
            mtf,
            v2,
            table_id: unbak_core::TableId::new("dbo", "items"),
            expected,
        }
    }

    fn collect_id_note_rows(batches: &[RecordBatch]) -> Vec<(i32, String)> {
        use arrow_array::cast::AsArray as _;
        use arrow_array::types::Int32Type;

        let mut out = Vec::new();
        for batch in batches {
            let ids = batch.column(0).as_primitive::<Int32Type>();
            let notes = batch.column(1).as_string::<i32>();
            for i in 0..batch.num_rows() {
                out.push((ids.value(i), notes.value(i).to_owned()));
            }
        }
        out
    }

    #[tokio::test]
    async fn all_four_modes_resume_mid_page_under_budget_contention_with_lob_resolution() {
        use futures::TryStreamExt as _;

        let fixture = build_four_mode_lob_fixture();
        let sel = Selection::new(
            fixture.table_id.clone(),
            Projection::for_table(&fixture.table_id, vec!["id".to_owned(), "note".to_owned()])
                .expect("projection"),
        );

        let modes = [
            (
                "selective_v2",
                fixture.v2.clone(),
                ReadMode::Selective,
                160 * 1024,
            ),
            (
                "selective_uncompressed",
                fixture.mtf.clone(),
                ReadMode::Selective,
                24 * 1024 + 32,
            ),
            (
                "streaming_v2",
                fixture.v2.clone(),
                ReadMode::Streaming,
                256 * 1024 + 32,
            ),
            (
                "streaming_uncompressed",
                fixture.mtf.clone(),
                ReadMode::Streaming,
                24 * 1024 + 32,
            ),
        ];

        for (label, raw, read_mode, tight_capacity) in modes {
            // Prime metadata cache under a generous budget, then execute partition reads under a
            // tight budget so `try_acquire(batch_bytes)` returns `None` mid-page, exercising
            // `NeedBlockingSend`, working + persistent permit release, and exact slot resume.
            let source = MssqlBakSource::from_bytes(raw).with_config(MssqlBakConfig {
                read_mode: Some(read_mode),
                target_batch_bytes: 1,
                channel_capacity: 1,
                ..MssqlBakConfig::default()
            });
            let plan_ctx = Ctx::new(
                RunId::new("four-mode-plan"),
                Arc::new(ByteBudget::new(8 * 1024 * 1024).expect("budget")),
                CancellationToken::new(),
            );
            let plan = source.plan(&plan_ctx, &sel).await.expect("plan");
            assert_eq!(plan.mode, read_mode, "unexpected plan mode for {label}");

            let tight_budget = Arc::new(ByteBudget::new(tight_capacity).expect("tight budget"));
            let read_ctx = Ctx::new(
                RunId::new("four-mode-resume"),
                Arc::clone(&tight_budget),
                CancellationToken::new(),
            );

            let mut all_batches = Vec::new();
            for part in &plan.partitions {
                let contender = if tight_capacity > 64 * 1024 {
                    Some(
                        tight_budget
                            .acquire(tight_capacity - 136 * 1024)
                            .await
                            .expect("contender permit"),
                    )
                } else {
                    None
                };
                let rel = tokio::task::spawn_blocking(move || {
                    if let Some(permit) = contender {
                        std::thread::sleep(Duration::from_millis(20));
                        drop(permit);
                    }
                });
                let stream = source.read(&read_ctx, part).await.expect("read stream");
                let batches = with_timeout(
                    Duration::from_secs(5),
                    stream.try_collect::<Vec<RecordBatch>>(),
                )
                .await
                .unwrap_or_else(|_| panic!("{label} deadlocked under ByteBudget contention"))
                .unwrap_or_else(|e| panic!("{label} failed: {e:?}"));
                rel.await.expect("contender released");
                all_batches.extend(batches);
            }

            assert!(
                all_batches.len() >= fixture.expected.len(),
                "{label} should flush multiple batches across mid-page resumes, got {}",
                all_batches.len()
            );
            assert_eq!(
                collect_id_note_rows(&all_batches),
                fixture.expected,
                "{label} must decode exact rows and LOB payloads without loss or duplication"
            );
            assert_eq!(
                tight_budget.stats().in_use,
                0,
                "{label} must release all ByteBudget permits"
            );
        }
    }

    #[tokio::test]
    async fn all_four_modes_enforce_max_rows_cutoff_with_lob_resolution() {
        use futures::TryStreamExt as _;

        let fixture = build_four_mode_lob_fixture();
        let sel = Selection::new(
            fixture.table_id.clone(),
            Projection::for_table(&fixture.table_id, vec!["id".to_owned(), "note".to_owned()])
                .expect("projection"),
        );
        let limit = 5usize; // Cuts off mid-page (6 rows per page).

        let modes = [
            ("selective_v2", fixture.v2.clone(), ReadMode::Selective),
            (
                "selective_uncompressed",
                fixture.mtf.clone(),
                ReadMode::Selective,
            ),
            ("streaming_v2", fixture.v2.clone(), ReadMode::Streaming),
            (
                "streaming_uncompressed",
                fixture.mtf.clone(),
                ReadMode::Streaming,
            ),
        ];

        for (label, raw, read_mode) in modes {
            let source = MssqlBakSource::from_bytes(raw).with_config(MssqlBakConfig {
                read_mode: Some(read_mode),
                target_batch_bytes: 1,
                channel_capacity: 2,
                ..MssqlBakConfig::default()
            });
            let budget = Arc::new(ByteBudget::new(8 * 1024 * 1024).expect("budget"));
            let ctx = Ctx::new(
                RunId::new("four-mode-max-rows"),
                Arc::clone(&budget),
                CancellationToken::new(),
            );
            let plan = source.plan(&ctx, &sel).await.expect("plan");
            let first_part = plan.partitions.first().expect("at least one partition");

            let batches = source
                .stream_table_batches(&ctx, &sel, Some(&first_part.spec), Some(limit))
                .await
                .expect("stream_table_batches")
                .try_collect::<Vec<RecordBatch>>()
                .await
                .unwrap_or_else(|e| panic!("{label} failed: {e:?}"));

            let rows = collect_id_note_rows(&batches);
            assert_eq!(
                rows,
                fixture.expected[..limit],
                "{label} must stop at exact max_rows={limit} with resolved LOBs"
            );
            assert_eq!(budget.stats().in_use, 0, "{label} leaked budget");
        }
    }

    #[tokio::test]
    async fn all_four_modes_cancel_cleanly_without_budget_leak() {
        use futures::StreamExt as _;

        let fixture = build_four_mode_lob_fixture();
        let sel = Selection::new(
            fixture.table_id.clone(),
            Projection::for_table(&fixture.table_id, vec!["id".to_owned(), "note".to_owned()])
                .expect("projection"),
        );

        let modes = [
            ("selective_v2", fixture.v2.clone(), ReadMode::Selective),
            (
                "selective_uncompressed",
                fixture.mtf.clone(),
                ReadMode::Selective,
            ),
            ("streaming_v2", fixture.v2.clone(), ReadMode::Streaming),
            (
                "streaming_uncompressed",
                fixture.mtf.clone(),
                ReadMode::Streaming,
            ),
        ];

        for (label, raw, read_mode) in modes {
            let source = MssqlBakSource::from_bytes(raw).with_config(MssqlBakConfig {
                read_mode: Some(read_mode),
                target_batch_bytes: 1,
                channel_capacity: 1,
                ..MssqlBakConfig::default()
            });
            let budget = Arc::new(ByteBudget::new(8 * 1024 * 1024).expect("budget"));
            let plan_ctx = Ctx::new(
                RunId::new("four-mode-cancel-plan"),
                Arc::clone(&budget),
                CancellationToken::new(),
            );
            let plan = source.plan(&plan_ctx, &sel).await.expect("plan");
            let first_part = plan.partitions.first().expect("at least one partition");

            // Start streaming with channel_capacity=1, receive 1 batch, then cancel mid-stream.
            let cancel = CancellationToken::new();
            let read_ctx = Ctx::new(
                RunId::new("four-mode-cancel"),
                Arc::clone(&budget),
                cancel.clone(),
            );
            let mut stream = source.read(&read_ctx, first_part).await.expect("read");
            let first = stream.next().await.expect("first batch").expect("first ok");
            assert!(first.num_rows() > 0);
            cancel.cancel();

            // Drain remaining items until stream ends; must not hang and must release all budget.
            let mut saw_cancelled = false;
            while let Some(item) = with_timeout(Duration::from_secs(2), stream.next())
                .await
                .unwrap_or_else(|_| panic!("{label} hung after cancellation"))
            {
                if let Err(CoreError::Cancelled) = item {
                    saw_cancelled = true;
                    break;
                }
            }
            drop(stream);
            // Allow background blocking task to exit cleanly if it was parked on send.
            tokio::task::yield_now().await;
            assert!(
                saw_cancelled || budget.stats().in_use == 0,
                "{label} must observe cancellation cleanly"
            );
            assert_eq!(budget.stats().in_use, 0, "{label} leaked budget on cancel");
        }
    }

    #[derive(Debug)]
    struct CountingBakReader {
        data: Vec<u8>,
        reads: std::sync::Mutex<Vec<(u64, usize)>>,
    }

    impl CountingBakReader {
        fn new(data: Vec<u8>) -> Self {
            Self {
                data,
                reads: std::sync::Mutex::new(Vec::new()),
            }
        }

        fn reset_reads(&self) {
            self.reads.lock().expect("reads lock").clear();
        }

        fn read_ranges(&self) -> Vec<(u64, usize)> {
            self.reads.lock().expect("reads lock").clone()
        }

        fn count_reads_overlapping(&self, start: u64, end: u64) -> usize {
            self.reads
                .lock()
                .expect("reads lock")
                .iter()
                .filter(|&&(off, len)| {
                    let r_end = off.saturating_add(u64::try_from(len).unwrap_or(0));
                    off < end && r_end > start
                })
                .count()
        }
    }

    impl BakReadAt for CountingBakReader {
        fn len(&self) -> u64 {
            u64::try_from(self.data.len()).unwrap_or(u64::MAX)
        }

        fn read_exact_at(&self, offset: u64, buf: &mut [u8]) -> std::io::Result<()> {
            if buf.is_empty() {
                return Ok(());
            }
            self.reads
                .lock()
                .expect("reads lock")
                .push((offset, buf.len()));
            let start = usize::try_from(offset).map_err(|_| {
                std::io::Error::new(std::io::ErrorKind::UnexpectedEof, "offset overflow")
            })?;
            let end = start.checked_add(buf.len()).ok_or_else(|| {
                std::io::Error::new(std::io::ErrorKind::UnexpectedEof, "range overflow")
            })?;
            let slice = self.data.get(start..end).ok_or_else(|| {
                std::io::Error::new(std::io::ErrorKind::UnexpectedEof, "out of bounds")
            })?;
            buf.copy_from_slice(slice);
            Ok(())
        }
    }

    /// Build a fixture with `data_page_count` data pages (in extent 6), `rows_per_page` rows
    /// each referencing a single LOB page (in extent 25), with `pad_pages_between` zeroed pages
    /// between each data page so each data page can sit in its own 64 KiB `MSSQLBAK` v2 chunk.
    fn make_test_iam_page_extents(
        page_id: i32,
        iam_obj: i32,
        extents: &[usize],
    ) -> [u8; PAGE_SIZE] {
        let mut p = [0u8; PAGE_SIZE];
        p[0] = 1;
        p[1] = 10;
        p[22..24].copy_from_slice(&2u16.to_le_bytes());
        p[24..28].copy_from_slice(&iam_obj.to_le_bytes());
        p[32..36].copy_from_slice(&page_id.to_le_bytes());
        p[36..38].copy_from_slice(&1i16.to_le_bytes());
        p[PAGE_SIZE - 2..PAGE_SIZE].copy_from_slice(&96u16.to_le_bytes());
        p[PAGE_SIZE - 4..PAGE_SIZE - 2].copy_from_slice(&190u16.to_le_bytes());
        p[98..100].copy_from_slice(&94u16.to_le_bytes());
        p[96 + 44..96 + 46].copy_from_slice(&1i16.to_le_bytes());
        p[192..194].copy_from_slice(&7992u16.to_le_bytes());
        for &ext in extents {
            p[194 + ext / 8] |= 1u8 << (ext % 8);
        }
        p
    }

    fn make_test_iam_page(page_id: i32, iam_obj: i32, ext: usize) -> [u8; PAGE_SIZE] {
        make_test_iam_page_extents(page_id, iam_obj, &[ext])
    }

    fn build_spaced_lob_fixture(
        data_page_count: usize,
        rows_per_page: usize,
        pad_pages_between: usize,
        lob_payload_len: usize,
    ) -> FourModeFixture {
        use crate::lob::{
            BLOB_FRAGMENT_HEADER_SIZE, COMPLEX_PTR_ROW_OVERFLOW, ROW_OVERFLOW_POINTER_SIZE,
        };
        use crate::selective::PFS_FLAG_ALLOCATED;

        let obj_id = 7001i32;
        let hobt_id = 72_057_594_055_000_001u64;
        let inrow_au_obj = 710i32;
        let lob_au_obj = 711i32;
        let inrow_auid = u64::from(u32::from_ne_bytes(inrow_au_obj.to_ne_bytes())) << 16;
        let lob_auid = u64::from(u32::from_ne_bytes(lob_au_obj.to_ne_bytes())) << 16;
        let lob_payload = "L".repeat(lob_payload_len);
        let lob_page_id = 200i32;

        let make_row = |id: i32| {
            let mut ptr = [0u8; ROW_OVERFLOW_POINTER_SIZE];
            ptr[0] = COMPLEX_PTR_ROW_OVERFLOW;
            ptr[12..16]
                .copy_from_slice(&u32::try_from(lob_payload.len()).expect("u32").to_le_bytes());
            ptr[16..20].copy_from_slice(&lob_page_id.to_le_bytes());
            ptr[20..22].copy_from_slice(&1i16.to_le_bytes());
            let mut rec = vec![0x30, 0x00, 0x08, 0x00];
            rec.extend_from_slice(&id.to_le_bytes());
            rec.extend_from_slice(&2u16.to_le_bytes());
            rec.push(0x00);
            rec.extend_from_slice(&1u16.to_le_bytes());
            let v_end = u16::try_from(rec.len() + 2 + ptr.len()).expect("u16") | 0x8000;
            rec.extend_from_slice(&v_end.to_le_bytes());
            rec.extend_from_slice(&ptr);
            rec
        };

        let mut expected = Vec::new();
        let mut data_pages = Vec::new();
        let mut next_id = 1i32;
        for idx in 0..data_page_count {
            let pid = 48i32 + i32::try_from(idx).expect("i32");
            let mut slots = Vec::with_capacity(rows_per_page);
            for _ in 0..rows_per_page {
                slots.push(make_row(next_id));
                expected.push((next_id, lob_payload.clone()));
                next_id += 1;
            }
            data_pages.push(test_build_data_page(inrow_au_obj, 0, pid, &slots));
        }

        let mut p_pfs = [0u8; PAGE_SIZE];
        p_pfs[0] = 1;
        p_pfs[1] = 11;
        p_pfs[22..24].copy_from_slice(&1u16.to_le_bytes());
        p_pfs[32..36].copy_from_slice(&1i32.to_le_bytes());
        p_pfs[36..38].copy_from_slice(&1i16.to_le_bytes());
        p_pfs[PAGE_SIZE - 2..PAGE_SIZE].copy_from_slice(&96u16.to_le_bytes());
        p_pfs[98..100].copy_from_slice(&8092u16.to_le_bytes());
        // Pages below 48 hold system tables and `IAM` chains, which are always allocated.
        p_pfs[100..148].fill(PFS_FLAG_ALLOCATED);
        for idx in 0..data_page_count {
            p_pfs[100 + 48 + idx] = PFS_FLAG_ALLOCATED;
        }
        p_pfs[100 + 200] = PFS_FLAG_ALLOCATED;

        let mut p_lob = [0u8; PAGE_SIZE];
        p_lob[0] = 1;
        p_lob[1] = 3;
        p_lob[22..24].copy_from_slice(&1u16.to_le_bytes());
        p_lob[24..28].copy_from_slice(&lob_au_obj.to_le_bytes());
        p_lob[32..36].copy_from_slice(&lob_page_id.to_le_bytes());
        p_lob[36..38].copy_from_slice(&1i16.to_le_bytes());
        p_lob[PAGE_SIZE - 2..PAGE_SIZE].copy_from_slice(&96u16.to_le_bytes());
        let frag_len = u16::try_from(BLOB_FRAGMENT_HEADER_SIZE + lob_payload.len()).expect("u16");
        p_lob[96] = 0x08;
        p_lob[98..100].copy_from_slice(&frag_len.to_le_bytes());
        p_lob[108..110].copy_from_slice(&3u16.to_le_bytes());
        p_lob[110..110 + lob_payload.len()].copy_from_slice(lob_payload.as_bytes());

        let mut pages = build_four_mode_catalog_pages(obj_id, hobt_id, inrow_auid, lob_auid);
        pages.push(p_pfs);
        let inrow_extents: Vec<usize> = (6..6 + data_page_count.div_ceil(8).max(1)).collect();
        pages.push(make_test_iam_page_extents(30, inrow_au_obj, &inrow_extents));
        pages.push(make_test_iam_page(31, lob_au_obj, 25));
        for page in data_pages {
            for _ in 0..pad_pages_between {
                pages.push([0u8; PAGE_SIZE]);
            }
            pages.push(page);
        }
        for _ in 0..pad_pages_between {
            pages.push([0u8; PAGE_SIZE]);
        }
        pages.push(p_lob);

        let (mtf, v2) = test_wrap_pages_in_mtf_and_v2(&pages);
        FourModeFixture {
            mtf,
            v2,
            table_id: unbak_core::TableId::new("dbo", "items"),
            expected,
        }
    }

    #[tokio::test]
    async fn all_four_modes_zero_redundant_reads_under_steady_state_backpressure() {
        use futures::StreamExt as _;

        let fixture = build_four_mode_lob_fixture();
        let sel = Selection::new(
            fixture.table_id.clone(),
            Projection::for_table(&fixture.table_id, vec!["id".to_owned(), "note".to_owned()])
                .expect("projection"),
        );

        let modes = [
            ("selective_v2", fixture.v2.clone(), ReadMode::Selective),
            (
                "selective_uncompressed",
                fixture.mtf.clone(),
                ReadMode::Selective,
            ),
            ("streaming_v2", fixture.v2.clone(), ReadMode::Streaming),
            (
                "streaming_uncompressed",
                fixture.mtf.clone(),
                ReadMode::Streaming,
            ),
        ];

        for (label, raw, read_mode) in modes {
            let reader = Arc::new(CountingBakReader::new(raw));
            let reader_dyn: Arc<dyn BakReadAt> = Arc::clone(&reader) as Arc<dyn BakReadAt>;
            let source = MssqlBakSource::from_reader(reader_dyn).with_config(MssqlBakConfig {
                read_mode: Some(read_mode),
                target_batch_bytes: 1,
                channel_capacity: 1,
                ..MssqlBakConfig::default()
            });

            let plan_ctx = Ctx::new(
                RunId::new("bp-plan"),
                Arc::new(ByteBudget::new(8 * 1024 * 1024).expect("budget")),
                CancellationToken::new(),
            );
            let plan = source.plan(&plan_ctx, &sel).await.expect("plan");
            assert_eq!(plan.mode, read_mode, "{label} mode mismatch");
            assert_eq!(plan.partitions.len(), 1, "{label} expected 1 partition");

            // Reset read counters after metadata discovery so only decode reads are counted.
            reader.reset_reads();

            let budget = Arc::new(ByteBudget::new(512 * 1024).expect("budget"));
            let read_ctx = Ctx::new(
                RunId::new("bp-read"),
                Arc::clone(&budget),
                CancellationToken::new(),
            );
            let mut stream = source
                .read(&read_ctx, &plan.partitions[0])
                .await
                .expect("read");

            // Pull the first batch (decoder is now inside the active window), then deterministically
            // drain free ByteBudget bytes and enqueue a FIFO waiter so every subsequent
            // `try_acquire` returns `None` and must be served from `batch_reserve`.
            let mut batches = Vec::new();
            let mut holds = Vec::new();
            let waiter_cancel = CancellationToken::new();
            let mut waiter_handle = None;
            while let Some(item) = stream.next().await {
                batches.push(item.expect("batch ok"));
                let avail = budget.available();
                if avail > 0
                    && let Ok(Some(p)) = budget.try_acquire(avail)
                {
                    holds.push(p);
                }
                if waiter_handle.is_none() {
                    let wb = Arc::clone(&budget);
                    let wc = waiter_cancel.clone();
                    waiter_handle = Some(tokio::spawn(async move {
                        let _ = wb.acquire_cancellable(wb.capacity(), &wc).await;
                    }));
                    tokio::task::yield_now().await;
                }
            }
            waiter_cancel.cancel();
            if let Some(h) = waiter_handle {
                let _ = h.await;
            }
            drop(holds);

            assert_eq!(collect_id_note_rows(&batches), fixture.expected, "{label}");
            assert!(
                budget.stats().rejections > 0,
                "{label} must exercise try_acquire contention served from batch_reserve"
            );
            assert!(budget.stats().peak_in_use <= budget.capacity(), "{label}");
            assert_eq!(budget.stats().in_use, 0, "{label} leaked budget");

            // Verify zero redundant reads: every planned chunk/window/LOB read happens once.
            let reads = reader.read_ranges();
            let expected_reads = match label {
                // SelectiveV2 deduplicates data + LOB chunks into one run plan (1 unique chunk).
                "selective_v2" => {
                    let unique: HashSet<(u64, usize)> = reads.iter().copied().collect();
                    unique.len()
                }
                // SelectiveUncompressed coalesces the 2 contiguous data pages into 1 span read
                // plus 1 lazy LOB page read = 2 reads; StreamingUncompressed reads 1 LOB page
                // + 1 data window = 2 reads.
                "selective_uncompressed" | "streaming_uncompressed" => 2,
                // StreamingV2 coalesces the 2 contiguous partition window chunks into 1 span read
                // (co-located LOB page is served from the active decompressed window).
                "streaming_v2" => 1,
                _ => unreachable!(),
            };
            assert_eq!(
                reads.len(),
                expected_reads,
                "{label} performed redundant disk reads under backpressure: {reads:?}"
            );
        }
    }

    #[tokio::test]
    async fn minimal_budget_suffix_only_resume_skips_completed_chunks_v2() {
        use futures::TryStreamExt as _;

        // 3 data pages spaced 8 pages apart so each data page is in its own distinct 64 KiB chunk.
        // 12 rows/page * 4 KiB LOB payload = 48 KiB Arrow expansion per page, exceeding the 28 KiB
        // batch_reserve under a minimal peak-sized ByteBudget and forcing `NeedBlockingSend`.
        let fixture = build_spaced_lob_fixture(3, 12, 8, 4096);
        let sel = Selection::new(
            fixture.table_id.clone(),
            Projection::for_table(&fixture.table_id, vec!["id".to_owned(), "note".to_owned()])
                .expect("projection"),
        );

        let container = BakContainer::parse(&fixture.v2).expect("parse v2 container");
        assert!(container.chunks.len() >= 5);

        for (label, read_mode) in [
            ("selective_v2", ReadMode::Selective),
            ("streaming_v2", ReadMode::Streaming),
        ] {
            let reader = Arc::new(CountingBakReader::new(fixture.v2.clone()));
            let reader_dyn: Arc<dyn BakReadAt> = Arc::clone(&reader) as Arc<dyn BakReadAt>;
            let source = MssqlBakSource::from_reader(reader_dyn).with_config(MssqlBakConfig {
                read_mode: Some(read_mode),
                target_batch_bytes: 1,
                channel_capacity: 1,
                ..MssqlBakConfig::default()
            });

            let plan_ctx = Ctx::new(
                RunId::new("suffix-plan"),
                Arc::new(ByteBudget::new(8 * 1024 * 1024).expect("budget")),
                CancellationToken::new(),
            );
            let plan = source.plan(&plan_ctx, &sel).await.expect("plan");
            let meta = source.ensure_metadata(&plan_ctx).await.expect("meta");

            // Minimal capacity that fits peak decompression (`total_uncomp + 64 KiB scratch`) so
            // `batch_reserve` (~28 KiB) is exhausted mid-window by the 48 KiB/page LOB batches.
            let minimal_cap = if read_mode == ReadMode::Selective {
                // 3 data chunks + 1 LOB chunk = 256 KiB + 64 KiB scratch = 320 KiB.
                320 * 1024
            } else {
                // LOB chunk (64 KiB) + full window + 64 KiB scratch.
                let total_uncomp =
                    usize::try_from(container.total_uncompressed_bytes).expect("usize");
                total_uncomp + 128 * 1024
            };

            reader.reset_reads();
            let tight_budget = Arc::new(ByteBudget::new(minimal_cap).expect("tight budget"));
            let read_ctx = Ctx::new(
                RunId::new("suffix-read"),
                Arc::clone(&tight_budget),
                CancellationToken::new(),
            );

            let mut all_batches = Vec::new();
            for part in &plan.partitions {
                let batches = source
                    .read(&read_ctx, part)
                    .await
                    .expect("read")
                    .try_collect::<Vec<RecordBatch>>()
                    .await
                    .expect("collect");
                all_batches.extend(batches);
            }

            assert_eq!(
                collect_id_note_rows(&all_batches),
                fixture.expected,
                "{label}"
            );
            assert_eq!(tight_budget.stats().in_use, 0, "{label}");
            assert!(tight_budget.stats().peak_in_use <= tight_budget.capacity());

            // Locate chunks for data page 0 (pid 48) and data page 2 (pid 50).
            // After page 0 finishes, suffix-only resume skips chunk(pid 48) on all later resumes.
            let p0_off = meta
                .alloc_index
                .page_mtf_offset(PageId::new(1, 48))
                .expect("page 48 offset");
            let p2_off = meta
                .alloc_index
                .page_mtf_offset(PageId::new(1, 50))
                .expect("page 50 offset");
            let c0_idx = chunks_overlapping_page(&meta.container, p0_off)[0];
            let c2_idx = chunks_overlapping_page(&meta.container, p2_off)[0];
            assert_ne!(c0_idx, c2_idx);

            let c0 = &meta.container.chunks[c0_idx];
            let c2 = &meta.container.chunks[c2_idx];
            let c0_start = u64::try_from(c0.payload_offset).expect("u64");
            let c0_end = c0_start + u64::try_from(c0.payload_len).expect("u64");
            let c2_start = u64::try_from(c2.payload_offset).expect("u64");
            let c2_end = c2_start + u64::try_from(c2.payload_len).expect("u64");
            let c0_reads = reader.count_reads_overlapping(c0_start, c0_end);
            let c2_reads = reader.count_reads_overlapping(c2_start, c2_end);
            assert!(
                c0_reads <= c2_reads,
                "{label} prefix chunk {c0_idx} reads ({c0_reads}) must not exceed suffix chunk {c2_idx} reads ({c2_reads})"
            );
            assert!(c2_reads >= 1);
        }
    }

    #[tokio::test]
    async fn minimal_budget_fallback_concurrent_workers_zero_fifo_deadlocks() {
        use futures::TryStreamExt as _;
        use tokio::sync::Barrier;

        let fixture = build_four_mode_lob_fixture();
        let sel = Selection::new(
            fixture.table_id.clone(),
            Projection::for_table(&fixture.table_id, vec!["id".to_owned(), "note".to_owned()])
                .expect("projection"),
        );

        // Minimal budget for SelectiveUncompressed (24 KiB working + 32 B headroom -> forces
        // `NeedBlockingSend` on every batch) shared by 3 concurrent workers synchronized via Barrier.
        let source = Arc::new(MssqlBakSource::from_bytes(fixture.mtf.clone()).with_config(
            MssqlBakConfig {
                read_mode: Some(ReadMode::Selective),
                target_batch_bytes: 1,
                channel_capacity: 1,
                ..MssqlBakConfig::default()
            },
        ));
        let plan_ctx = Ctx::new(
            RunId::new("concurrent-plan"),
            Arc::new(ByteBudget::new(8 * 1024 * 1024).expect("budget")),
            CancellationToken::new(),
        );
        let plan = source.plan(&plan_ctx, &sel).await.expect("plan");
        let part = plan.partitions[0].clone();

        let shared_budget = Arc::new(ByteBudget::new(24 * 1024 + 32).expect("minimal budget"));
        let workers = 3usize;
        let barrier = Arc::new(Barrier::new(workers));
        let mut handles = Vec::with_capacity(workers);

        for worker_i in 0..workers {
            let src = Arc::clone(&source);
            let budget = Arc::clone(&shared_budget);
            let bar = Arc::clone(&barrier);
            let p = part.clone();
            let expected = fixture.expected.clone();
            handles.push(tokio::spawn(async move {
                let ctx = Ctx::new(
                    RunId::new(format!("worker-{worker_i}")),
                    budget,
                    CancellationToken::new(),
                );
                bar.wait().await;
                let batches = src
                    .read(&ctx, &p)
                    .await
                    .expect("read")
                    .try_collect::<Vec<RecordBatch>>()
                    .await
                    .expect("collect");
                assert_eq!(collect_id_note_rows(&batches), expected);
            }));
        }

        for h in handles {
            h.await.expect("worker task succeeded without deadlock");
        }
        assert!(shared_budget.stats().peak_in_use <= shared_budget.capacity());
        assert_eq!(shared_budget.stats().in_use, 0);
        assert!(
            shared_budget.stats().waits > 0,
            "shared minimal budget should exercise cooperative FIFO waits"
        );
    }

    fn drive_test_windows(src: &mut impl PageWindowSource, ctx: &mut DecodeContext) -> usize {
        let mut windows = 0usize;
        while src.has_more() {
            windows += 1;
            if let WindowOutcome::NeedBlockingSend(batch) =
                src.decode_next_window(ctx).expect("window")
            {
                src.release_persistent_permits();
                ctx.send_batch_blocking(batch).expect("send batch");
            }
        }
        src.release_persistent_permits();
        ctx.flush_final_batch().expect("flush");
        windows
    }

    #[tokio::test]
    async fn multi_window_streaming_v2_caches_lob_pages_across_windows_and_skips_unprojected() {
        let fixture = build_spaced_lob_fixture(4, 2, 8, 48);
        let projected_lob_sel = Selection::new(
            fixture.table_id.clone(),
            Projection::for_table(&fixture.table_id, vec!["id".to_owned(), "note".to_owned()])
                .expect("projection"),
        );
        let unprojected_lob_sel = Selection::new(
            fixture.table_id.clone(),
            Projection::for_table(&fixture.table_id, vec!["id".to_owned()]).expect("projection"),
        );

        let v2_source = MssqlBakSource::from_bytes(fixture.v2.clone());
        let plan_ctx = Ctx::new(
            RunId::new("lob-idx-v2"),
            Arc::new(ByteBudget::new(8 * 1024 * 1024).expect("budget")),
            CancellationToken::new(),
        );
        let v2_meta = v2_source.ensure_metadata(&plan_ctx).await.expect("v2 meta");
        let v2_layout = &v2_meta.discovered.layouts[&fixture.table_id];
        let v2_table = v2_meta
            .discovered
            .catalog
            .table(&fixture.table_id)
            .expect("table");
        let v2_cols =
            resolve_projected_columns(v2_layout, &projected_lob_sel.projection).expect("cols");
        let v2_allowed_lob_aus = Arc::new(
            v2_layout
                .lob_allocation_unit_ids
                .iter()
                .copied()
                .collect::<HashSet<u64>>(),
        );
        let v2_schema = v2_table
            .projected_arrow_schema(&projected_lob_sel.projection)
            .expect("schema");

        // Budget = 384 KiB => multiple windows with warm persistent LRU cache.
        let v2_budget = Arc::new(ByteBudget::new(384 * 1024).expect("budget"));
        let (tx, mut rx) = mpsc::channel(64);
        let rt_handle = tokio::runtime::Handle::current();
        let meta_for_task = Arc::clone(&v2_meta);
        let budget_for_task = Arc::clone(&v2_budget);
        let table_id = fixture.table_id.clone();
        let v2_bytes: Arc<[u8]> = Arc::from(fixture.v2.clone());
        let target_aus: HashSet<u64> = v2_layout.allocation_unit_ids.iter().copied().collect();
        let cd_bit_mask = v2_layout.cd_bit_column_mask();

        let v2_task = tokio::task::spawn_blocking(move || {
            let mut ctx = DecodeContext {
                meta: None,
                target_aus,
                cd_bit_mask,
                max_lob_bytes: DEFAULT_MAX_LOB_BYTES,
                lob_cache_bytes: DEFAULT_LOB_CACHE_BYTES,
                target_batch_bytes: DEFAULT_TARGET_BATCH_BYTES,
                channel_cap: 64,
                max_rows: None,
                table_id,
                budget: budget_for_task,
                cancel: CancellationToken::new(),
                rt_handle,
                tx,
                builder: ProjectedBatchBuilder::new(v2_schema, &v2_cols).expect("builder"),
                cd_row_scratch: CdRecordScratch::new(),
                cd_anchor_scratch: CdRecordScratch::new(),
                emitted_rows: 0,
                batches_sent: 0,
                receiver_closed: false,
            };
            let v2_reader = BakReader::from_bytes(v2_bytes);
            let bounds = resolve_streaming_v2_bounds(&meta_for_task.container, None).expect("b");
            let mut s_v2 = StreamingV2Source::new(
                &v2_reader,
                &meta_for_task,
                bounds,
                v2_allowed_lob_aus,
                MAX_TOTAL_UNCOMPRESSED_BYTES,
                &ctx,
            )
            .expect("StreamingV2Source");
            let windows = drive_test_windows(&mut s_v2, &mut ctx);
            (windows, s_v2.lob_stats)
        });

        let mut v2_batches = Vec::new();
        while let Some(item) = rx.recv().await {
            v2_batches.push(item.expect("batch").0);
        }
        let (v2_windows, lob_stats) = v2_task.await.expect("v2 task");

        assert!(v2_windows >= 3, "expected >=3 V2 windows, got {v2_windows}");
        assert_eq!(lob_stats.pages_read, 1, "LOB page must be fetched once");
        assert!(
            lob_stats.cache_hits >= 1,
            "subsequent rows must hit the persistent LRU cache"
        );
        assert_eq!(collect_id_note_rows(&v2_batches), fixture.expected);
        assert_eq!(v2_budget.stats().in_use, 0);

        // Unselected LOB column projection disables lazy LOB resolution (ADR 0006).
        let id_only_cols =
            resolve_projected_columns(v2_layout, &unprojected_lob_sel.projection).expect("cols");
        assert!(!has_projected_var_column(&id_only_cols));
    }

    #[tokio::test]
    async fn multi_window_streaming_uncompressed_caches_lob_pages_across_windows() {
        let fixture = build_spaced_lob_fixture(4, 2, 8, 48);
        let projected_lob_sel = Selection::new(
            fixture.table_id.clone(),
            Projection::for_table(&fixture.table_id, vec!["id".to_owned(), "note".to_owned()])
                .expect("projection"),
        );

        let mtf_source = MssqlBakSource::from_bytes(fixture.mtf.clone());
        let plan_ctx = Ctx::new(
            RunId::new("lob-idx-mtf"),
            Arc::new(ByteBudget::new(8 * 1024 * 1024).expect("budget")),
            CancellationToken::new(),
        );
        let mtf_meta = mtf_source
            .ensure_metadata(&plan_ctx)
            .await
            .expect("mtf meta");
        let mtf_layout = &mtf_meta.discovered.layouts[&fixture.table_id];
        let mtf_table = mtf_meta
            .discovered
            .catalog
            .table(&fixture.table_id)
            .expect("table");
        let mtf_cols =
            resolve_projected_columns(mtf_layout, &projected_lob_sel.projection).expect("cols");
        let mtf_allowed_lob_aus = Arc::new(
            mtf_layout
                .lob_allocation_unit_ids
                .iter()
                .copied()
                .collect::<HashSet<u64>>(),
        );
        let mtf_schema = mtf_table
            .projected_arrow_schema(&projected_lob_sel.projection)
            .expect("schema");

        // Budget = 64 KiB => multiple windows with warm persistent LRU cache.
        let mtf_budget = Arc::new(ByteBudget::new(64 * 1024).expect("budget"));
        let (tx, mut rx) = mpsc::channel(64);
        let rt_handle = tokio::runtime::Handle::current();
        let meta_for_task = Arc::clone(&mtf_meta);
        let budget_for_task = Arc::clone(&mtf_budget);
        let table_id = fixture.table_id.clone();
        let mtf_bytes: Arc<[u8]> = Arc::from(fixture.mtf.clone());
        let target_aus: HashSet<u64> = mtf_layout.allocation_unit_ids.iter().copied().collect();
        let cd_bit_mask = mtf_layout.cd_bit_column_mask();

        let mtf_task = tokio::task::spawn_blocking(move || {
            let mut ctx = DecodeContext {
                meta: None,
                target_aus,
                cd_bit_mask,
                max_lob_bytes: DEFAULT_MAX_LOB_BYTES,
                lob_cache_bytes: DEFAULT_LOB_CACHE_BYTES,
                target_batch_bytes: DEFAULT_TARGET_BATCH_BYTES,
                channel_cap: 64,
                max_rows: None,
                table_id,
                budget: budget_for_task,
                cancel: CancellationToken::new(),
                rt_handle,
                tx,
                builder: ProjectedBatchBuilder::new(mtf_schema, &mtf_cols).expect("builder"),
                cd_row_scratch: CdRecordScratch::new(),
                cd_anchor_scratch: CdRecordScratch::new(),
                emitted_rows: 0,
                batches_sent: 0,
                receiver_closed: false,
            };
            let mtf_reader = BakReader::from_bytes(mtf_bytes);
            let mut s_mtf = StreamingUncompressedSource::new(
                &mtf_reader,
                &meta_for_task,
                0,
                meta_for_task.container.total_uncompressed_bytes,
                mtf_allowed_lob_aus,
                &ctx,
            )
            .expect("StreamingUncompressedSource");
            let windows = drive_test_windows(&mut s_mtf, &mut ctx);
            (windows, s_mtf.lob_stats)
        });

        let mut mtf_batches = Vec::new();
        while let Some(item) = rx.recv().await {
            mtf_batches.push(item.expect("batch").0);
        }
        let (mtf_windows, lob_stats) = mtf_task.await.expect("mtf task");

        assert!(
            mtf_windows >= 3,
            "expected >=3 MTF windows, got {mtf_windows}"
        );
        assert_eq!(lob_stats.pages_read, 1, "LOB page must be fetched once");
        assert!(
            lob_stats.cache_hits >= 1,
            "subsequent rows must hit the persistent LRU cache"
        );
        assert_eq!(collect_id_note_rows(&mtf_batches), fixture.expected);
        assert_eq!(mtf_budget.stats().in_use, 0);
    }

    #[tokio::test]
    async fn plan_none_and_explicit_selective_produce_identical_read_plan() {
        let fixture = build_four_mode_lob_fixture();
        let sel = Selection::new(
            fixture.table_id.clone(),
            Projection::for_table(&fixture.table_id, vec!["id".to_owned(), "note".to_owned()])
                .expect("projection"),
        );

        let ctx = Ctx::new(
            RunId::new("plan-parity-test"),
            Arc::new(ByteBudget::new(8 * 1024 * 1024).expect("budget")),
            CancellationToken::new(),
        );

        let auto_source =
            MssqlBakSource::from_bytes(fixture.v2.clone()).with_config(MssqlBakConfig {
                read_mode: None,
                selective_max_chunk_fraction: 1.0,
                ..MssqlBakConfig::default()
            });
        let explicit_source =
            MssqlBakSource::from_bytes(fixture.v2.clone()).with_config(MssqlBakConfig {
                read_mode: Some(ReadMode::Selective),
                selective_max_chunk_fraction: 1.0,
                ..MssqlBakConfig::default()
            });

        let auto_plan = auto_source.plan(&ctx, &sel).await.expect("auto plan");
        let explicit_plan = explicit_source
            .plan(&ctx, &sel)
            .await
            .expect("explicit plan");

        assert_eq!(auto_plan.mode, ReadMode::Selective);
        assert_eq!(explicit_plan.mode, ReadMode::Selective);
        assert_eq!(auto_plan.estimated_bytes, explicit_plan.estimated_bytes);
        assert_eq!(auto_plan.estimated_rows, explicit_plan.estimated_rows);
        assert_eq!(auto_plan.warnings, explicit_plan.warnings);
        assert_eq!(auto_plan.partitions.len(), explicit_plan.partitions.len());
        assert_ne!(auto_plan.partitions.len(), 0);

        for (lhs, rhs) in auto_plan
            .partitions
            .iter()
            .zip(explicit_plan.partitions.iter())
        {
            assert_eq!(lhs.id, rhs.id);
            assert_eq!(lhs.spec, rhs.spec);
            assert_eq!(lhs.estimated_bytes, rhs.estimated_bytes);
        }
    }

    #[tokio::test]
    async fn blocking_plan_stats_and_dispatch_honor_cancellation_and_errors() {
        let fixture = build_four_mode_lob_fixture();
        let sel = Selection::new(
            fixture.table_id.clone(),
            Projection::for_table(&fixture.table_id, vec!["id".to_owned(), "note".to_owned()])
                .expect("projection"),
        );

        let source = MssqlBakSource::from_bytes(fixture.v2.clone()).with_config(MssqlBakConfig {
            read_mode: Some(ReadMode::Selective),
            ..MssqlBakConfig::default()
        });

        let ok_ctx = Ctx::new(
            RunId::new("blocking-ok"),
            Arc::new(ByteBudget::new(8 * 1024 * 1024).expect("budget")),
            CancellationToken::new(),
        );
        let plan = source.plan(&ok_ctx, &sel).await.expect("plan");
        let part = plan.partitions.first().expect("partition");

        // Pre-cancelled context must fail with CoreError::Cancelled across plan, stats, and read.
        let cancelled = CancellationToken::new();
        cancelled.cancel();
        let cancel_ctx = Ctx::new(
            RunId::new("blocking-cancel"),
            Arc::new(ByteBudget::new(8 * 1024 * 1024).expect("budget")),
            cancelled,
        );
        assert!(matches!(
            source.plan(&cancel_ctx, &sel).await,
            Err(CoreError::Cancelled)
        ));
        assert!(matches!(
            source.selective_read_stats(&cancel_ctx, part).await,
            Err(CoreError::Cancelled)
        ));
        assert!(matches!(
            source.read(&cancel_ctx, part).await,
            Err(CoreError::Cancelled)
        ));

        // Validation errors inside spawn_blocking must propagate identically.
        let missing_table = unbak_core::TableId::new("dbo", "does_not_exist");
        let bad_sel = Selection::new(
            missing_table.clone(),
            Projection::for_table(&missing_table, vec!["id".to_owned()]).expect("proj"),
        );
        let plan_err = source
            .plan(&ok_ctx, &bad_sel)
            .await
            .expect_err("unknown table must fail");
        assert_eq!(plan_err.kind(), unbak_core::ErrorKind::Data);

        let bad_part = Partition::new(
            source.kind(),
            sel.clone(),
            PartitionSpec::Selective {
                file_id: 1,
                start_extent: 10,
                end_extent: 10,
            },
            None,
        );
        let Err(read_err) = source.read(&ok_ctx, &bad_part).await else {
            panic!("inverted selective partition must fail");
        };
        assert_eq!(read_err.kind(), unbak_core::ErrorKind::Data);
    }

    #[tokio::test]
    async fn streaming_uncompressed_mid_window_cancel_and_max_rows() {
        let fixture = build_spaced_lob_fixture(4, 2, 8, 48);
        let sel = Selection::new(
            fixture.table_id.clone(),
            Projection::for_table(&fixture.table_id, vec!["id".to_owned(), "note".to_owned()])
                .expect("projection"),
        );

        let mtf_source = MssqlBakSource::from_bytes(fixture.mtf.clone());
        let plan_ctx = Ctx::new(
            RunId::new("stream-uncomp-mid-win"),
            Arc::new(ByteBudget::new(8 * 1024 * 1024).expect("budget")),
            CancellationToken::new(),
        );
        let mtf_meta = mtf_source
            .ensure_metadata(&plan_ctx)
            .await
            .expect("mtf meta");
        let mtf_layout = &mtf_meta.discovered.layouts[&fixture.table_id];
        let mtf_table = mtf_meta
            .discovered
            .catalog
            .table(&fixture.table_id)
            .expect("table");
        let mtf_cols = resolve_projected_columns(mtf_layout, &sel.projection).expect("cols");
        let mtf_allowed_lob_aus: Arc<HashSet<u64>> =
            Arc::new(mtf_layout.lob_allocation_unit_ids.iter().copied().collect());
        let mtf_schema = mtf_table
            .projected_arrow_schema(&sel.projection)
            .expect("schema");

        // Budget = 256 KiB so each window spans multiple pages; max_rows = 1 stops mid-window.
        let budget = Arc::new(ByteBudget::new(256 * 1024).expect("budget"));
        let (tx, _rx) = mpsc::channel(16);
        let rt_handle = tokio::runtime::Handle::current();
        let meta_for_task = Arc::clone(&mtf_meta);
        let budget_for_task = Arc::clone(&budget);
        let table_id = fixture.table_id.clone();
        let mtf_bytes: Arc<[u8]> = Arc::from(fixture.mtf.clone());
        let target_aus: HashSet<u64> = mtf_layout.allocation_unit_ids.iter().copied().collect();
        let cd_bit_mask = mtf_layout.cd_bit_column_mask();

        tokio::task::spawn_blocking(move || {
            let cancel = CancellationToken::new();
            let mut ctx = DecodeContext {
                meta: None,
                target_aus,
                cd_bit_mask,
                max_lob_bytes: DEFAULT_MAX_LOB_BYTES,
                lob_cache_bytes: DEFAULT_LOB_CACHE_BYTES,
                target_batch_bytes: DEFAULT_TARGET_BATCH_BYTES,
                channel_cap: 16,
                max_rows: Some(1),
                table_id,
                budget: budget_for_task,
                cancel: cancel.clone(),
                rt_handle,
                tx,
                builder: ProjectedBatchBuilder::new(mtf_schema, &mtf_cols).expect("builder"),
                cd_row_scratch: CdRecordScratch::new(),
                cd_anchor_scratch: CdRecordScratch::new(),
                emitted_rows: 0,
                batches_sent: 0,
                receiver_closed: false,
            };
            let reader = BakReader::from_bytes(mtf_bytes);
            let mut source = StreamingUncompressedSource::new(
                &reader,
                &meta_for_task,
                0,
                meta_for_task.container.total_uncompressed_bytes,
                mtf_allowed_lob_aus,
                &ctx,
            )
            .expect("StreamingUncompressedSource");

            // 1) Advance until the window containing the table's data pages triggers max_rows = 1
            //    mid-window, and verify active_span is preserved without advancing.
            let mut span_before = None;
            while source.has_more() && ctx.emitted_rows == 0 {
                span_before = source.active_span;
                let outcome = source
                    .decode_next_window(&mut ctx)
                    .expect("max_rows window");
                assert!(matches!(outcome, WindowOutcome::Continue));
            }
            assert!(span_before.is_some());
            assert_eq!(ctx.emitted_rows, 1);
            assert_eq!(
                source.active_span, span_before,
                "active_span must be preserved when max_rows triggers mid-window"
            );

            // 2) When cancelled (even with max_rows already reached), decode_next_window stops
            //    immediately with CoreError::Cancelled instead of returning Continue.
            cancel.cancel();
            let err = source
                .decode_next_window(&mut ctx)
                .err()
                .expect("cancelled window must fail");
            assert!(matches!(err, BakError::Core(CoreError::Cancelled)));

            source.release_persistent_permits();
        })
        .await
        .expect("task");

        assert_eq!(budget.stats().in_use, 0, "no ByteBudget permits leaked");
    }

    #[tokio::test]
    async fn uncompressed_selective_and_sample_coalesce_contiguous_pages() {
        use futures::TryStreamExt as _;

        // 6 contiguous data pages (0 pad pages between them), 2 rows/page = 12 rows.
        let fixture = build_spaced_lob_fixture(6, 2, 0, 128);
        let sel = Selection::new(
            fixture.table_id.clone(),
            Projection::for_table(&fixture.table_id, vec!["id".to_owned()]).expect("projection"),
        );

        let reader = Arc::new(CountingBakReader::new(fixture.mtf.clone()));
        let reader_dyn: Arc<dyn BakReadAt> = Arc::clone(&reader) as Arc<dyn BakReadAt>;
        let source = MssqlBakSource::from_reader(reader_dyn).with_config(MssqlBakConfig {
            read_mode: Some(ReadMode::Selective),
            ..MssqlBakConfig::default()
        });

        let ctx = Ctx::new(
            RunId::new("coalesce-uncomp"),
            Arc::new(ByteBudget::new(4 * 1024 * 1024).expect("budget")),
            CancellationToken::new(),
        );
        let plan = source.plan(&ctx, &sel).await.expect("plan");
        assert_eq!(plan.mode, ReadMode::Selective);
        assert_eq!(plan.partitions.len(), 1);

        // 1. SelectiveUncompressedSource coalesces 6 contiguous 8 KiB pages into 1 read.
        reader.reset_reads();
        let batches: Vec<RecordBatch> = source
            .read(&ctx, &plan.partitions[0])
            .await
            .expect("selective read")
            .try_collect()
            .await
            .expect("collect selective");
        let got_rows: usize = batches.iter().map(RecordBatch::num_rows).sum();
        assert_eq!(got_rows, fixture.expected.len());
        let selective_reads = reader.read_ranges();
        assert_eq!(
            selective_reads.len(),
            1,
            "expected 6 contiguous pages to coalesce into 1 read, got {selective_reads:?}"
        );
        assert_eq!(selective_reads[0].1, 6 * PAGE_SIZE);

        // 2. SampleIndexedUncompressedSource coalesces 6 contiguous 8 KiB pages into 1 read.
        reader.reset_reads();
        let sample_req = SampleRequest {
            table: fixture.table_id.clone(),
            projection: Projection::for_table(&fixture.table_id, vec!["id".to_owned()])
                .expect("projection"),
            max_rows: fixture.expected.len(),
        };
        let sample_batches: Vec<RecordBatch> = source
            .sample(&ctx, sample_req)
            .await
            .expect("sample read")
            .try_collect()
            .await
            .expect("collect sample");
        let sample_rows: usize = sample_batches.iter().map(RecordBatch::num_rows).sum();
        assert_eq!(sample_rows, fixture.expected.len());
        let sample_reads = reader.read_ranges();
        assert_eq!(
            sample_reads.len(),
            1,
            "expected 6 contiguous sampled pages to coalesce into 1 read, got {sample_reads:?}"
        );
        assert_eq!(sample_reads[0].1, 6 * PAGE_SIZE);
        assert_eq!(ctx.budget().stats().in_use, 0);
    }

    #[test]
    #[expect(clippy::too_many_lines)]
    fn selective_uncompressed_persists_caches_across_continue_and_releases_permits() {
        let fixture = build_spaced_lob_fixture(6, 2, 0, 128);
        let reader_inner = Arc::new(CountingBakReader::new(fixture.mtf.clone()));
        let reader_dyn: Arc<dyn BakReadAt> = Arc::clone(&reader_inner) as Arc<dyn BakReadAt>;
        let bak_source = MssqlBakSource::from_reader(Arc::clone(&reader_dyn));
        let bak_reader = BakReader::from_custom(reader_dyn);

        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("tokio runtime");
        let budget = Arc::new(ByteBudget::new(4 * 1024 * 1024).expect("budget"));
        let cancel = CancellationToken::new();
        let core_ctx = Ctx::new(
            RunId::new("selective-uncomp-persist-unit"),
            Arc::clone(&budget),
            cancel.clone(),
        );
        let meta = rt
            .block_on(bak_source.ensure_metadata(&core_ctx))
            .expect("ensure metadata");
        let table_meta = meta
            .discovered
            .catalog
            .table(&fixture.table_id)
            .expect("table in catalog");
        let layout = meta
            .discovered
            .layouts
            .get(&fixture.table_id)
            .expect("table layout");
        let proj =
            Projection::for_table(&fixture.table_id, vec!["id".to_owned(), "note".to_owned()])
                .expect("projection");
        let projected_schema = table_meta
            .projected_arrow_schema(&proj)
            .expect("projected schema");
        let projected_cols = resolve_projected_columns(layout, &proj).expect("projected cols");
        let allowed_lob_aus: Arc<HashSet<u64>> =
            Arc::new(layout.lob_allocation_unit_ids.iter().copied().collect());
        let (tx, mut rx) = tokio::sync::mpsc::channel(4);

        // Cap first window at 2 rows (1 page of 6 contiguous pages in the coalesced span) so
        // `decode_next_window` returns `Continue` while 5 prefetched pages remain in `span_buf`.
        let mut ctx = DecodeContext {
            meta: None,
            target_aus: layout.allocation_unit_ids.iter().copied().collect(),
            cd_bit_mask: layout.cd_bit_column_mask(),
            max_lob_bytes: 1024 * 1024,
            lob_cache_bytes: DEFAULT_LOB_CACHE_BYTES,
            target_batch_bytes: 1024 * 1024,
            channel_cap: 4,
            max_rows: Some(2),
            table_id: fixture.table_id.clone(),
            budget: Arc::clone(&budget),
            cancel,
            rt_handle: rt.handle().clone(),
            tx,
            builder: ProjectedBatchBuilder::with_capacity_hint(
                projected_schema,
                &projected_cols,
                1024 * 1024,
                Some(2),
            )
            .expect("builder"),
            cd_row_scratch: CdRecordScratch::new(),
            cd_anchor_scratch: CdRecordScratch::new(),
            emitted_rows: 0,
            batches_sent: 0,
            receiver_closed: false,
        };
        let range = ExtentRange {
            file_id: 1,
            start_extent: 0,
            end_extent: u64::MAX,
        };
        let mut source =
            SelectiveUncompressedSource::new(&bak_reader, &meta, range, allowed_lob_aus, &ctx)
                .expect("selective uncompressed source");
        assert!(source.lob_resolver.is_none() && source.span_buf_permit.is_none());
        assert_eq!(budget.stats().in_use, 0);

        reader_inner.reset_reads();
        assert!(matches!(
            source.decode_next_window(&mut ctx).expect("first window"),
            WindowOutcome::Continue
        ));
        assert_eq!(ctx.emitted_rows, 2);
        assert!(source.has_more());
        assert!(source.lob_resolver.is_some() && source.span_buf_permit.is_some());
        assert!(budget.stats().in_use > 0);
        let reads_after_first = reader_inner.read_ranges();
        assert_eq!(reads_after_first.len(), 2, "got {reads_after_first:?}");

        // Second window reuses prefetched `span_buf` and warm `lob_resolver` with 0 extra reads.
        ctx.max_rows = None;
        assert!(matches!(
            source.decode_next_window(&mut ctx).expect("second window"),
            WindowOutcome::Continue
        ));
        assert_eq!(ctx.emitted_rows, fixture.expected.len());
        assert!(!source.has_more());
        assert_eq!(reader_inner.read_ranges().len(), reads_after_first.len());

        source.release_persistent_permits();
        assert!(source.lob_resolver.is_none() && source.span_buf_permit.is_none());
        assert_eq!(source.span_buf.buf.capacity(), 0);
        assert_eq!(budget.stats().in_use, 0);
        assert!(source.lob_stats.cache_hits > 0);
        while rx.try_recv().is_ok() {}
    }

    #[test]
    fn read_uncompressed_lob_pages_coalesces_contiguous_spans_and_honors_cancel() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        #[derive(Debug)]
        struct CancelAfterFirstRead {
            data: Vec<u8>,
            cancel: CancellationToken,
            reads: AtomicUsize,
        }
        impl BakReadAt for CancelAfterFirstRead {
            fn len(&self) -> u64 {
                u64::try_from(self.data.len()).unwrap_or(u64::MAX)
            }
            fn read_exact_at(&self, offset: u64, buf: &mut [u8]) -> std::io::Result<()> {
                let n = self.reads.fetch_add(1, Ordering::SeqCst) + 1;
                if n == 1 {
                    self.cancel.cancel();
                }
                let start = usize::try_from(offset).expect("usize");
                buf.copy_from_slice(&self.data[start..start + buf.len()]);
                Ok(())
            }
        }

        // 12 synthetic 8 KiB pages, each filled with its page index byte.
        let mut backing = vec![0u8; 12 * PAGE_SIZE];
        for (i, chunk) in backing
            .as_chunks_mut::<PAGE_SIZE>()
            .0
            .iter_mut()
            .enumerate()
        {
            chunk.fill(u8::try_from(i + 1).expect("u8"));
        }

        // Request pages 0..10 (contiguous, 80 KiB -> splits at 64 KiB cap into 8 + 2 pages)
        // plus page 11 (gap of 1 page at index 10 -> 3rd span of 1 page).
        let mut offsets: Vec<u64> = (0u64..10)
            .map(|p| p * u64::try_from(PAGE_SIZE).expect("u64"))
            .collect();
        offsets.push(11 * u64::try_from(PAGE_SIZE).expect("u64"));
        let total_bytes = offsets.len() * PAGE_SIZE;

        let counting = Arc::new(CountingBakReader::new(backing.clone()));
        let reader = BakReader::from_custom(Arc::clone(&counting) as Arc<dyn BakReadAt>);
        let cancel = CancellationToken::new();
        let out = read_uncompressed_lob_pages_into(&reader, &offsets, total_bytes, &cancel)
            .expect("coalesced lob read");

        assert_eq!(out.len(), total_bytes);
        for (slot_idx, page) in out.as_chunks::<PAGE_SIZE>().0.iter().enumerate() {
            let expected_fill = if slot_idx < 10 {
                u8::try_from(slot_idx + 1).expect("u8")
            } else {
                12u8
            };
            assert!(page.iter().all(|&b| b == expected_fill));
        }
        let reads = counting.read_ranges();
        assert_eq!(
            reads,
            vec![
                (0, 8 * PAGE_SIZE),
                (8 * u64::try_from(PAGE_SIZE).expect("u64"), 2 * PAGE_SIZE),
                (11 * u64::try_from(PAGE_SIZE).expect("u64"), PAGE_SIZE),
            ]
        );

        // Cancellation triggered during the first span stops before issuing additional span reads.
        let cancel_mid = CancellationToken::new();
        let cancel_reader = Arc::new(CancelAfterFirstRead {
            data: backing,
            cancel: cancel_mid.clone(),
            reads: AtomicUsize::new(0),
        });
        let bak_reader = BakReader::from_custom(Arc::clone(&cancel_reader) as Arc<dyn BakReadAt>);
        let err = read_uncompressed_lob_pages_into(&bak_reader, &offsets, total_bytes, &cancel_mid)
            .expect_err("must cancel after first span");
        assert!(matches!(err, BakError::Core(CoreError::Cancelled)));
        assert_eq!(cancel_reader.reads.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn streaming_v2_slice_budget_mixed_chunks_excludes_uncomp_scratch() {
        let gap = 28usize;

        // Mixed slice: Uncompressed + Compressed + Sfmb. Direct in-place decoding reserves
        // only `decomp_uncomp + comp_scratch_bytes` (no per-chunk `uncomp_scratch`).
        let mixed = [
            CompressedChunkDesc {
                index: 0,
                kind: ChunkKind::Uncompressed,
                payload_offset: 0,
                payload_len: 16 * 1024,
                uncompressed_offset: 0,
                uncompressed_len: 64 * 1024,
            },
            CompressedChunkDesc {
                index: 1,
                kind: ChunkKind::Compressed,
                payload_offset: 16 * 1024 + gap,
                payload_len: 12 * 1024,
                uncompressed_offset: 64 * 1024,
                uncompressed_len: 32 * 1024,
            },
            CompressedChunkDesc {
                index: 2,
                kind: ChunkKind::Sfmb,
                payload_offset: 28 * 1024 + 2 * gap,
                payload_len: 4 * 1024,
                uncompressed_offset: 96 * 1024,
                uncompressed_len: 4 * 1024,
            },
        ];
        let expected_decomp_uncomp = 100 * 1024;
        let coalesced_all = 32 * 1024 + 2 * gap;

        let generous = compute_streaming_v2_slice_budget(
            &mixed,
            expected_decomp_uncomp + coalesced_all,
            "streaming_decomp_uncomp",
            "streaming_window_plus_scratch",
        )
        .expect("generous mixed budget");
        assert_eq!(
            generous,
            StreamingV2SliceBudget {
                decomp_uncomp: expected_decomp_uncomp,
                comp_scratch_bytes: coalesced_all,
                total_window_and_scratch: expected_decomp_uncomp + coalesced_all,
            }
        );

        let uncomp_only = [mixed[0], mixed[2]];
        let uncomp_budget = compute_streaming_v2_slice_budget(
            &uncomp_only,
            1024 * 1024,
            "streaming_decomp_uncomp",
            "streaming_window_plus_scratch",
        )
        .expect("uncompressed-only budget");
        assert_eq!(uncomp_budget.decomp_uncomp, 68 * 1024);
        assert_eq!(
            uncomp_budget.total_window_and_scratch,
            68 * 1024 + uncomp_budget.comp_scratch_bytes
        );
    }

    #[test]
    fn streaming_v2_slice_budget_clamps_span_cap_at_bounds() {
        let gap = 28usize;

        // When `avail_for_windows` is smaller than `decomp_uncomp`, `saturating_sub` clamps
        // `span_cap` to 0 so no chunks coalesce and `comp_scratch_bytes` falls back to the
        // largest single chunk payload length.
        let small_adjacent = [
            CompressedChunkDesc {
                index: 0,
                kind: ChunkKind::Uncompressed,
                payload_offset: 0,
                payload_len: 16 * 1024,
                uncompressed_offset: 0,
                uncompressed_len: 64 * 1024,
            },
            CompressedChunkDesc {
                index: 1,
                kind: ChunkKind::Compressed,
                payload_offset: 16 * 1024 + gap,
                payload_len: 12 * 1024,
                uncompressed_offset: 64 * 1024,
                uncompressed_len: 32 * 1024,
            },
        ];
        let tight = compute_streaming_v2_slice_budget(
            &small_adjacent,
            48 * 1024,
            "streaming_resume_decomp_uncomp",
            "streaming_resume_window_plus_scratch",
        )
        .expect("tight budget");
        assert_eq!(
            tight,
            StreamingV2SliceBudget {
                decomp_uncomp: 96 * 1024,
                comp_scratch_bytes: 16 * 1024,
                total_window_and_scratch: 96 * 1024 + 16 * 1024,
            }
        );

        // Very large `avail_for_windows` is still clamped to `DEFAULT_COALESCED_CHUNK_SPAN_BYTES`:
        // two adjacent 200 KiB chunks exceed 256 KiB combined, so they must not coalesce.
        let chunk_payload = 200 * 1024;
        let large_adjacent = [
            CompressedChunkDesc {
                index: 0,
                kind: ChunkKind::Compressed,
                payload_offset: 0,
                payload_len: chunk_payload,
                uncompressed_offset: 0,
                uncompressed_len: 256 * 1024,
            },
            CompressedChunkDesc {
                index: 1,
                kind: ChunkKind::Compressed,
                payload_offset: chunk_payload + gap,
                payload_len: chunk_payload,
                uncompressed_offset: 256 * 1024,
                uncompressed_len: 256 * 1024,
            },
        ];
        assert!(chunk_payload * 2 + gap > DEFAULT_COALESCED_CHUNK_SPAN_BYTES);
        let clamped = compute_streaming_v2_slice_budget(
            &large_adjacent,
            16 * 1024 * 1024,
            "streaming_decomp_uncomp",
            "streaming_window_plus_scratch",
        )
        .expect("clamped span_cap budget");
        assert_eq!(clamped.comp_scratch_bytes, chunk_payload);
        assert_eq!(clamped.decomp_uncomp, 512 * 1024);
        assert_eq!(clamped.total_window_and_scratch, 512 * 1024 + chunk_payload);
    }

    #[test]
    fn streaming_v2_slice_budget_overflow_contexts_for_both_label_sets() {
        let label_sets = [
            ("streaming_decomp_uncomp", "streaming_window_plus_scratch"),
            (
                "streaming_resume_decomp_uncomp",
                "streaming_resume_window_plus_scratch",
            ),
        ];

        let decomp_overflow_slice = [
            CompressedChunkDesc {
                index: 0,
                kind: ChunkKind::Uncompressed,
                payload_offset: 0,
                payload_len: 1,
                uncompressed_offset: 0,
                uncompressed_len: usize::MAX,
            },
            CompressedChunkDesc {
                index: 1,
                kind: ChunkKind::Uncompressed,
                payload_offset: 1,
                payload_len: 1,
                uncompressed_offset: u64::try_from(usize::MAX).unwrap_or(u64::MAX),
                uncompressed_len: 1,
            },
        ];

        let window_plus_scratch_overflow_slice = [CompressedChunkDesc {
            index: 0,
            kind: ChunkKind::Compressed,
            payload_offset: 0,
            payload_len: 1,
            uncompressed_offset: 0,
            uncompressed_len: usize::MAX,
        }];

        for (decomp_ctx, total_ctx) in label_sets {
            let err =
                compute_streaming_v2_slice_budget(&decomp_overflow_slice, 0, decomp_ctx, total_ctx)
                    .expect_err("decomp_uncomp overflow must fail");
            assert!(
                matches!(err, BakError::Overflow { context } if context == decomp_ctx),
                "expected Overflow({decomp_ctx}), got {err:?}"
            );

            let err = compute_streaming_v2_slice_budget(
                &window_plus_scratch_overflow_slice,
                0,
                decomp_ctx,
                total_ctx,
            )
            .expect_err("window_plus_scratch overflow must fail");
            assert!(
                matches!(err, BakError::Overflow { context } if context == total_ctx),
                "expected Overflow({total_ctx}), got {err:?}"
            );
        }
    }

    #[tokio::test]
    async fn try_adjust_retained_permit_handles_grow_shrink_contention_and_over_capacity() {
        let budget = ByteBudget::new(1_024).expect("budget");
        let mut permit = Some(budget.acquire(400).await.expect("initial permit"));
        assert_eq!(budget.stats().in_use, 400);

        // Growing via non-blocking try_acquire + merge.
        let ok = try_adjust_retained_permit(&mut permit, Some(700), &budget).expect("grow");
        assert!(ok);
        assert_eq!(permit.as_ref().map(BudgetPermit::bytes), Some(700));
        assert_eq!(budget.stats().in_use, 700);

        // Shrinking via BudgetPermit::release.
        let ok = try_adjust_retained_permit(&mut permit, Some(500), &budget).expect("shrink");
        assert!(ok);
        assert_eq!(permit.as_ref().map(BudgetPermit::bytes), Some(500));
        assert_eq!(budget.stats().in_use, 500);

        // Contention on growth returns Ok(false) without blocking or mutating the active permit.
        let blocker = budget.acquire(400).await.expect("blocker");
        assert_eq!(budget.stats().in_use, 900);
        let ok = try_adjust_retained_permit(&mut permit, Some(700), &budget).expect("contended");
        assert!(!ok);
        assert_eq!(permit.as_ref().map(BudgetPermit::bytes), Some(500));
        drop(blocker);

        // Request exceeding budget capacity returns Ok(false) so caller drops buffers and re-plans.
        let ok =
            try_adjust_retained_permit(&mut permit, Some(2_048), &budget).expect("over capacity");
        assert!(!ok);
        assert_eq!(permit.as_ref().map(BudgetPermit::bytes), Some(500));

        drop(permit);
        assert_eq!(budget.stats().in_use, 0);
    }

    #[tokio::test]
    async fn metadata_v2_scratch_buffers_reuse_allocations_across_windows() {
        let budget = Arc::new(ByteBudget::new(1024 * 1024).expect("1 MiB budget"));
        let cancel = CancellationToken::new();
        let rt_handle = tokio::runtime::Handle::current();

        let (reused_ptrs_same, final_in_use) = tokio::task::spawn_blocking(move || {
            let rt = MetadataScanRuntime {
                budget: budget.as_ref(),
                rt_handle: &rt_handle,
                cancel: &cancel,
            };
            let mut buffers = MetadataV2ScratchBuffers::new();
            let plan1 = MetadataV2WindowPlan {
                w_start: 0,
                w_end: 4,
                window_uncomp: 256 * 1024,
                comp_scratch_bytes: 64 * 1024,
                permit_bytes: 256 * 1024 + 64 * 1024 + MTF_CARRY_BUFFER_BYTES,
            };
            buffers.prepare_window(&plan1, 0, 0, &rt).expect("window 1");
            let comp_ptr = buffers.comp_scratch.as_ptr();
            let win_ptr = buffers.window_buf.as_ptr();

            // Second window of equal or smaller size must reuse both allocations in place.
            let plan2 = MetadataV2WindowPlan {
                w_start: 4,
                w_end: 6,
                window_uncomp: 128 * 1024,
                comp_scratch_bytes: 32 * 1024,
                permit_bytes: 128 * 1024 + 32 * 1024 + MTF_CARRY_BUFFER_BYTES,
            };
            buffers.prepare_window(&plan2, 0, 0, &rt).expect("window 2");
            let same =
                buffers.comp_scratch.as_ptr() == comp_ptr && buffers.window_buf.as_ptr() == win_ptr;
            drop(buffers);
            (same, budget.stats().in_use)
        })
        .await
        .expect("blocking task");

        assert!(reused_ptrs_same, "both v2 buffers should be reused");
        assert_eq!(final_in_use, 0, "permit released on drop");
    }

    #[tokio::test]
    async fn metadata_uncompressed_buffer_reuses_splits_rejects_and_releases_on_drop() {
        let budget_cap = 512 * 1024;
        let budget = Arc::new(ByteBudget::new(budget_cap).expect("512 KiB budget"));
        let cancel = CancellationToken::new();
        let rt_handle = tokio::runtime::Handle::current();

        tokio::task::spawn_blocking(move || {
            let rt = MetadataScanRuntime {
                budget: budget.as_ref(),
                rt_handle: &rt_handle,
                cancel: &cancel,
            };
            let mut buffer = MetadataUncompressedBuffer::new();

            // Window 1: fresh acquisition with index permit splitting.
            let read_len_1 = 128 * 1024;
            let permit_bytes_1 = read_len_1 + MTF_CARRY_BUFFER_BYTES;
            let index_budget_1 = 16 * 1024;
            let idx_permit_1 = buffer
                .prepare_window(read_len_1, permit_bytes_1, index_budget_1, 0, &rt)
                .expect("window 1")
                .expect("index permit 1");
            assert_eq!(buffer.window_buf.len(), read_len_1);
            assert_eq!(idx_permit_1.bytes(), index_budget_1);
            assert_eq!(budget.stats().in_use, permit_bytes_1 + index_budget_1);
            let win_ptr = buffer.window_buf.as_ptr();
            drop(idx_permit_1);
            assert_eq!(budget.stats().in_use, permit_bytes_1);

            // Window 2: smaller window reuses allocation in place, truncates length, and splits
            // index_budget_bytes from the retained permit.
            let read_len_2 = 64 * 1024;
            let permit_bytes_2 = read_len_2 + MTF_CARRY_BUFFER_BYTES;
            let index_budget_2 = 8 * 1024;
            let idx_permit_2 = buffer
                .prepare_window(read_len_2, permit_bytes_2, index_budget_2, 0, &rt)
                .expect("window 2")
                .expect("index permit 2");
            assert_eq!(
                buffer.window_buf.as_ptr(),
                win_ptr,
                "uncompressed window buffer should be reused on shrink"
            );
            assert_eq!(buffer.window_buf.len(), read_len_2);
            assert_eq!(idx_permit_2.bytes(), index_budget_2);
            drop(idx_permit_2);

            // Window 3: growing back within retained capacity keeps allocation and resizes length.
            let read_len_3 = 96 * 1024;
            let permit_bytes_3 = read_len_3 + MTF_CARRY_BUFFER_BYTES;
            let idx_permit_3 = buffer
                .prepare_window(read_len_3, permit_bytes_3, 0, 0, &rt)
                .expect("window 3");
            assert!(idx_permit_3.is_none());
            assert_eq!(
                buffer.window_buf.as_ptr(),
                win_ptr,
                "uncompressed window buffer should be reused on resize within capacity"
            );
            assert_eq!(buffer.window_buf.len(), read_len_3);

            // Window 4: exceeding budget capacity returns BudgetExceeded and releases retained
            // buffer and permit before failing.
            let err = buffer
                .prepare_window(budget_cap, budget_cap + MTF_CARRY_BUFFER_BYTES, 0, 0, &rt)
                .expect_err("over-capacity request must fail");
            assert!(
                matches!(
                    err,
                    BakError::Core(CoreError::BudgetExceeded { capacity, .. })
                        if capacity == budget_cap
                ),
                "expected BudgetExceeded, got {err:?}"
            );
            assert_eq!(buffer.window_buf.capacity(), 0);
            assert_eq!(budget.stats().in_use, 0);

            // Re-acquire after failure and verify drop releases the permit completely.
            let idx_permit_4 = buffer
                .prepare_window(read_len_2, permit_bytes_2, 0, 0, &rt)
                .expect("window 4 after rejection");
            assert!(idx_permit_4.is_none());
            assert_eq!(budget.stats().in_use, permit_bytes_2);
            drop(buffer);
            assert_eq!(budget.stats().in_use, 0, "permit released on drop");
        })
        .await
        .expect("blocking task");
    }

    #[tokio::test]
    async fn selective_v2_bounded_windows_prevent_quadratic_re_decompression_under_backpressure() {
        use futures::TryStreamExt as _;

        // 16 data pages separated by 8 pad pages (64 KiB) each -> 16 distinct 64 KiB data chunks
        // (~1 MiB total selective chunks) in a single selective partition, 4 rows/page = 64 rows,
        // each referencing an off-row LOB page.
        let fixture = build_spaced_lob_fixture(16, 4, 8, 128);
        let sel = Selection::new(
            fixture.table_id.clone(),
            Projection::for_table(&fixture.table_id, vec!["id".to_owned(), "note".to_owned()])
                .expect("projection"),
        );

        // Reference unconstrained read.
        let ref_source =
            MssqlBakSource::from_bytes(fixture.v2.clone()).with_config(MssqlBakConfig {
                read_mode: Some(ReadMode::Selective),
                extents_per_selective_partition: 64,
                ..MssqlBakConfig::default()
            });
        let ref_ctx = Ctx::new(
            RunId::new("selective-bounded-ref"),
            Arc::new(ByteBudget::new(16 * 1024 * 1024).expect("budget")),
            CancellationToken::new(),
        );
        let ref_plan = ref_source.plan(&ref_ctx, &sel).await.expect("ref plan");
        assert_eq!(ref_plan.mode, ReadMode::Selective);
        assert_eq!(ref_plan.partitions.len(), 1);
        let ref_batches: Vec<RecordBatch> = ref_source
            .read(&ref_ctx, &ref_plan.partitions[0])
            .await
            .expect("ref read")
            .try_collect()
            .await
            .expect("ref collect");
        let expected_rows = collect_id_note_rows(&ref_batches);
        assert_eq!(expected_rows, fixture.expected);

        // Constrained read with tight ByteBudget (384 KiB < 1 MiB partition), tiny batch target,
        // and channel_capacity=1 to trigger repeated NeedBlockingSend pauses across windows.
        let counting = Arc::new(CountingBakReader::new(fixture.v2.clone()));
        let reader_dyn: Arc<dyn BakReadAt> = Arc::clone(&counting) as Arc<dyn BakReadAt>;
        let tight_source = MssqlBakSource::from_reader(reader_dyn).with_config(MssqlBakConfig {
            read_mode: Some(ReadMode::Selective),
            extents_per_selective_partition: 64,
            target_batch_bytes: 1,
            channel_capacity: 1,
            ..MssqlBakConfig::default()
        });
        let plan_ctx = Ctx::new(
            RunId::new("selective-bounded-plan"),
            Arc::new(ByteBudget::new(16 * 1024 * 1024).expect("budget")),
            CancellationToken::new(),
        );
        let tight_plan = tight_source
            .plan(&plan_ctx, &sel)
            .await
            .expect("tight plan");
        assert_eq!(tight_plan.mode, ReadMode::Selective);
        assert_eq!(tight_plan.partitions.len(), 1);

        let tight_cap = 384 * 1024;
        let tight_budget = Arc::new(ByteBudget::new(tight_cap).expect("tight budget"));
        let read_ctx = Ctx::new(
            RunId::new("selective-bounded-read"),
            Arc::clone(&tight_budget),
            CancellationToken::new(),
        );
        counting.reset_reads();
        let stream = tight_source
            .read(&read_ctx, &tight_plan.partitions[0])
            .await
            .expect("tight read");
        let batches = with_timeout(
            Duration::from_secs(5),
            stream.try_collect::<Vec<RecordBatch>>(),
        )
        .await
        .expect("must not deadlock under tight budget")
        .expect("collect tight batches");

        assert!(
            batches.len() >= 16,
            "expected many batches under target_batch_bytes=1, got {}",
            batches.len()
        );
        assert_eq!(
            collect_id_note_rows(&batches),
            expected_rows,
            "bounded selective windows must match unconstrained read row-for-row"
        );
        let stats = tight_budget.stats();
        assert_eq!(stats.in_use, 0, "all ByteBudget permits must be released");
        assert!(
            stats.peak_in_use <= tight_cap,
            "peak budget ({}) must stay within tight window budget ({tight_cap})",
            stats.peak_in_use
        );

        let total_bytes_read: usize = counting.read_ranges().iter().map(|(_, len)| *len).sum();
        let single_pass_bytes = 17 * 65_536; // 16 data chunks + 1 LOB chunk
        // Quadratic full-partition replanning across 64 batches / 16 chunks would read > 20x.
        assert!(
            total_bytes_read <= single_pass_bytes * 6,
            "bytes read ({total_bytes_read}) must stay bounded near single-pass ({single_pass_bytes}) instead of scaling quadratically"
        );
    }

    fn build_test_selective_decode_ctx(
        meta: &CachedBackupMetadata,
        sel: &Selection,
        budget: Arc<ByteBudget>,
        cancel: CancellationToken,
        tx: mpsc::Sender<CoreResult<(RecordBatch, BudgetPermit)>>,
        target_batch_bytes: usize,
        channel_cap: usize,
    ) -> (DecodeContext, Arc<HashSet<u64>>) {
        let layout = meta.discovered.layouts.get(&sel.table).expect("layout");
        let table_meta = meta
            .discovered
            .catalog
            .table(&sel.table)
            .expect("table_meta");
        let projected_schema = table_meta
            .projected_arrow_schema(&sel.projection)
            .expect("schema");
        let projected_cols =
            resolve_projected_columns(layout, &sel.projection).expect("projected_cols");
        let target_aus: HashSet<u64> = layout.allocation_unit_ids.iter().copied().collect();
        let allowed_lob_aus: Arc<HashSet<u64>> =
            Arc::new(layout.lob_allocation_unit_ids.iter().copied().collect());
        let decode_ctx = DecodeContext {
            meta: None,
            target_aus,
            cd_bit_mask: layout.cd_bit_column_mask(),
            max_lob_bytes: DEFAULT_MAX_LOB_BYTES,
            lob_cache_bytes: DEFAULT_LOB_CACHE_BYTES,
            target_batch_bytes,
            channel_cap,
            max_rows: None,
            table_id: sel.table.clone(),
            budget,
            cancel,
            rt_handle: tokio::runtime::Handle::current(),
            tx,
            builder: ProjectedBatchBuilder::new(projected_schema, &projected_cols)
                .expect("builder"),
            cd_row_scratch: CdRecordScratch::new(),
            cd_anchor_scratch: CdRecordScratch::new(),
            emitted_rows: 0,
            batches_sent: 0,
            receiver_closed: false,
        };
        (decode_ctx, allowed_lob_aus)
    }

    fn run_selective_v2_cursor_loop(
        reader: &BakReader,
        meta: &CachedBackupMetadata,
        range: ExtentRange,
        allowed_lob_aus: Arc<HashSet<u64>>,
        decode_ctx: &mut DecodeContext,
    ) -> (usize, usize, usize, u64, usize) {
        let mut source = SelectiveV2Source::new(
            reader,
            meta,
            range,
            allowed_lob_aus,
            MAX_TOTAL_UNCOMPRESSED_BYTES,
            decode_ctx,
        )
        .expect("SelectiveV2Source::new");

        let mut windows_run = 0usize;
        let mut max_chunks_per_window = 0usize;
        while source.has_more() {
            let before_chunks = source.stats.chunks_decompressed;
            let outcome = source
                .decode_next_window(decode_ctx)
                .expect("decode_next_window");
            let delta = source.stats.chunks_decompressed - before_chunks;
            max_chunks_per_window = max_chunks_per_window.max(delta);
            windows_run += 1;
            match outcome {
                WindowOutcome::Continue => {
                    assert!(
                        source.core.lob_resolver.is_some(),
                        "LazyLobResolver should persist across uncontended windows"
                    );
                }
                WindowOutcome::NeedBlockingSend(batch) => {
                    source.release_persistent_permits();
                    assert!(source.core.lob_resolver.is_none());
                    assert_eq!(source.core.decomp_scratch.permit_bytes(), 0);
                    assert_eq!(source.core.decomp_scratch.comp_scratch_capacity(), 0);
                    assert!(decode_ctx.send_batch_blocking(batch).expect("send"));
                }
                WindowOutcome::ReceiverClosed => break,
            }
        }
        source.release_persistent_permits();
        assert_eq!(source.core.decomp_scratch.permit_bytes(), 0);
        assert_eq!(
            source.stats.total_compressed_bytes,
            meta.v2_total_compressed_bytes
        );
        decode_ctx.flush_final_batch().expect("flush");
        (
            windows_run,
            max_chunks_per_window,
            source.stats.chunks_decompressed,
            source.stats.compressed_bytes_read,
            source.core.lob_stats.cache_hits,
        )
    }

    #[tokio::test]
    async fn sample_indexed_v2_reuses_scratch_buffer_pointers_across_windows() {
        let fixture = build_spaced_lob_fixture(12, 2, 8, 128);
        let source_handle = MssqlBakSource::from_bytes(fixture.v2.clone());
        let meta_ctx = Ctx::new(
            RunId::new("sample-scratch-reuse"),
            Arc::new(ByteBudget::new(16 * 1024 * 1024).expect("budget")),
            CancellationToken::new(),
        );
        let meta = source_handle
            .ensure_metadata(&meta_ctx)
            .await
            .expect("ensure_metadata");
        let data_aus = meta.discovered.layouts[&fixture.table_id]
            .allocation_unit_ids
            .clone();
        let sel = Selection::new(
            fixture.table_id.clone(),
            Projection::for_table(&fixture.table_id, vec!["id".to_owned(), "note".to_owned()])
                .expect("projection"),
        );

        let budget = Arc::new(ByteBudget::new(4 * 1024 * 1024).expect("budget"));
        let (tx, mut rx) = mpsc::channel(32);
        let (mut decode_ctx, allowed_lob_aus) = build_test_selective_decode_ctx(
            &meta,
            &sel,
            Arc::clone(&budget),
            CancellationToken::new(),
            tx,
            DEFAULT_TARGET_BATCH_BYTES,
            32,
        );
        let reader_bytes: Arc<[u8]> = Arc::from(fixture.v2.clone());
        let meta_ref = Arc::clone(&meta);
        let (windows_run, pointer_reuses) = tokio::task::spawn_blocking(move || {
            let reader = BakReader::from_bytes(reader_bytes);
            let mut src = SampleIndexedV2Source::new(
                &reader,
                &meta_ref,
                &data_aus,
                allowed_lob_aus,
                MAX_TOTAL_UNCOMPRESSED_BYTES,
                &decode_ctx,
            )
            .expect("SampleIndexedV2Source::new");
            let mut windows = 0usize;
            let mut prev_comp: Option<*const u8> = None;
            let mut reuses = 0usize;
            while src.has_more() {
                let outcome = src.decode_next_window(&mut decode_ctx).expect("decode");
                assert!(matches!(outcome, WindowOutcome::Continue));
                windows += 1;
                assert!(src.core.decomp_scratch.permit_bytes() > 0);
                let cp = src.core.decomp_scratch.comp_scratch_ptr();
                if prev_comp == Some(cp) {
                    reuses += 1;
                }
                prev_comp = Some(cp);
            }
            src.release_persistent_permits();
            assert_eq!(src.core.decomp_scratch.permit_bytes(), 0);
            assert_eq!(src.core.decomp_scratch.comp_scratch_capacity(), 0);
            decode_ctx.flush_final_batch().expect("flush");
            (windows, reuses)
        })
        .await
        .expect("join sample uncontended");

        let mut batches = Vec::new();
        while let Ok(res) = rx.try_recv() {
            let (batch, _permit) = res.expect("batch");
            batches.push(batch);
        }
        assert!(windows_run >= 4, "expected >= 4 sample windows");
        assert!(
            pointer_reuses >= windows_run / 2,
            "expected comp_scratch pointer reuse across uncontended windows ({pointer_reuses}/{windows_run})"
        );
        assert_eq!(collect_id_note_rows(&batches), fixture.expected);
        assert_eq!(budget.stats().in_use, 0);
    }

    fn drive_tight_v2_source(
        src: &mut impl PageWindowSource,
        decode_ctx: &mut DecodeContext,
    ) -> usize {
        let mut sends = 0usize;
        while src.has_more() {
            match src.decode_next_window(decode_ctx).expect("decode") {
                WindowOutcome::Continue => {}
                WindowOutcome::NeedBlockingSend(batch) => {
                    src.release_persistent_permits();
                    sends += 1;
                    assert!(decode_ctx.send_batch_blocking(batch).expect("send"));
                }
                WindowOutcome::ReceiverClosed => break,
            }
        }
        src.release_persistent_permits();
        decode_ctx.flush_final_batch().expect("flush");
        sends
    }

    fn run_tight_v2_mode(
        is_sample: bool,
        reader_bytes: Arc<[u8]>,
        meta_ref: &CachedBackupMetadata,
        data_aus: &[u64],
        allowed_lob_aus: Arc<HashSet<u64>>,
        mut decode_ctx: DecodeContext,
        expected_total_comp: u64,
    ) -> usize {
        let reader = BakReader::from_bytes(reader_bytes);
        if is_sample {
            let mut src = SampleIndexedV2Source::new(
                &reader,
                meta_ref,
                data_aus,
                allowed_lob_aus,
                MAX_TOTAL_UNCOMPRESSED_BYTES,
                &decode_ctx,
            )
            .expect("SampleIndexedV2Source::new");
            let sends = drive_tight_v2_source(&mut src, &mut decode_ctx);
            assert_eq!(src.core.decomp_scratch.permit_bytes(), 0);
            assert_eq!(src.core.decomp_scratch.scratch_capacity_bytes(), 0);
            sends
        } else {
            let range = ExtentRange {
                file_id: 1,
                start_extent: 0,
                end_extent: 1024,
            };
            let mut src = SelectiveV2Source::new(
                &reader,
                meta_ref,
                range,
                allowed_lob_aus,
                MAX_TOTAL_UNCOMPRESSED_BYTES,
                &decode_ctx,
            )
            .expect("SelectiveV2Source::new");
            let sends = drive_tight_v2_source(&mut src, &mut decode_ctx);
            assert_eq!(src.core.decomp_scratch.permit_bytes(), 0);
            assert_eq!(src.core.decomp_scratch.scratch_capacity_bytes(), 0);
            assert_eq!(src.stats.total_compressed_bytes, expected_total_comp);
            sends
        }
    }

    #[tokio::test]
    async fn selective_and_sample_v2_release_scratch_on_blocking_send_and_leak_zero_budget() {
        let fixture = build_spaced_lob_fixture(12, 2, 8, 128);
        let source_handle = MssqlBakSource::from_bytes(fixture.v2.clone());
        let meta_ctx = Ctx::new(
            RunId::new("selective-scratch-tight"),
            Arc::new(ByteBudget::new(16 * 1024 * 1024).expect("budget")),
            CancellationToken::new(),
        );
        let meta = source_handle
            .ensure_metadata(&meta_ctx)
            .await
            .expect("ensure_metadata");
        let expected_total_comp: u64 = meta
            .container
            .chunks
            .iter()
            .filter(|c| c.kind != ChunkKind::Sfmb)
            .map(|c| u64::try_from(c.payload_len).unwrap_or(0))
            .fold(0u64, u64::saturating_add);
        assert_eq!(meta.v2_total_compressed_bytes, expected_total_comp);

        let data_au_ids = meta.discovered.layouts[&fixture.table_id]
            .allocation_unit_ids
            .clone();
        let v2_bytes: Arc<[u8]> = Arc::from(fixture.v2.clone());
        let sel = Selection::new(
            fixture.table_id.clone(),
            Projection::for_table(&fixture.table_id, vec!["id".to_owned(), "note".to_owned()])
                .expect("projection"),
        );

        let min_chunk_peak = meta
            .v2_max_chunk_uncomp
            .saturating_add(meta.v2_max_comp_payload)
            .saturating_add(meta.v2_max_chunk_uncomp);
        let tight_cap = min_chunk_peak.max(208 * 1024 + 512);
        for is_sample in [false, true] {
            let budget = Arc::new(ByteBudget::new(tight_cap).expect("tight budget"));
            let (tx, mut rx) = mpsc::channel(16);
            let (decode_ctx, allowed_lob_aus) = build_test_selective_decode_ctx(
                &meta,
                &sel,
                Arc::clone(&budget),
                CancellationToken::new(),
                tx,
                1,
                16,
            );
            let reader_bytes = Arc::clone(&v2_bytes);
            let meta_ref = Arc::clone(&meta);
            let data_aus = data_au_ids.clone();
            let drain_handle = tokio::spawn(async move {
                let mut batches = Vec::new();
                while let Some(res) = rx.recv().await {
                    let (b, permit) = res.expect("batch");
                    drop(permit);
                    batches.push(b);
                }
                batches
            });

            let blocking_sends = tokio::task::spawn_blocking(move || {
                run_tight_v2_mode(
                    is_sample,
                    reader_bytes,
                    &meta_ref,
                    &data_aus,
                    allowed_lob_aus,
                    decode_ctx,
                    expected_total_comp,
                )
            })
            .await
            .expect("join blocking");

            let batches = drain_handle.await.expect("join drain");
            assert!(
                blocking_sends > 0,
                "expected NeedBlockingSend (is_sample={is_sample})"
            );
            assert_eq!(collect_id_note_rows(&batches), fixture.expected);
            assert_eq!(budget.stats().in_use, 0);
            assert!(budget.stats().peak_in_use <= tight_cap);
        }
    }

    fn build_multi_lob_page_v2_fixture(
        lob_page_count: usize,
        pad_pages_between: usize,
        lob_payload_len: usize,
    ) -> FourModeFixture {
        use crate::lob::{
            BLOB_FRAGMENT_HEADER_SIZE, COMPLEX_PTR_ROW_OVERFLOW, ROW_OVERFLOW_POINTER_SIZE,
        };
        use crate::selective::PFS_FLAG_ALLOCATED;

        let obj_id = 7002i32;
        let hobt_id = 72_057_594_055_000_002u64;
        let inrow_au_obj = 720i32;
        let lob_au_obj = 721i32;
        let inrow_auid = u64::from(u32::from_ne_bytes(inrow_au_obj.to_ne_bytes())) << 16;
        let lob_auid = u64::from(u32::from_ne_bytes(lob_au_obj.to_ne_bytes())) << 16;
        let first_lob_pid = 240i32;
        let first_data_pid = 48i32;

        let mut expected = Vec::with_capacity(lob_page_count);
        let mut lob_pages = Vec::with_capacity(lob_page_count);
        let mut data_pages = Vec::with_capacity(lob_page_count);
        let mut alloc_pages = Vec::new();
        let mut data_extents = BTreeSet::new();
        let mut lob_extents = BTreeSet::new();

        for idx in 0..lob_page_count {
            let lob_pid = first_lob_pid + i32::try_from(idx).expect("i32");
            let data_pid = first_data_pid + i32::try_from(idx).expect("i32");
            let id = i32::try_from(idx + 1).expect("i32");
            let payload = format!("chunk-cached-lob-{idx:03}-{}", "Z".repeat(lob_payload_len));

            let mut lob_page = [0u8; PAGE_SIZE];
            lob_page[0] = 1;
            lob_page[1] = 3; // TextMix
            lob_page[22..24].copy_from_slice(&1u16.to_le_bytes());
            lob_page[24..28].copy_from_slice(&lob_au_obj.to_le_bytes());
            lob_page[32..36].copy_from_slice(&lob_pid.to_le_bytes());
            lob_page[36..38].copy_from_slice(&1i16.to_le_bytes());
            lob_page[PAGE_SIZE - 2..PAGE_SIZE].copy_from_slice(&96u16.to_le_bytes());
            let frag_len = u16::try_from(BLOB_FRAGMENT_HEADER_SIZE + payload.len()).expect("u16");
            lob_page[96] = 0x08;
            lob_page[98..100].copy_from_slice(&frag_len.to_le_bytes());
            lob_page[108..110].copy_from_slice(&3u16.to_le_bytes());
            lob_page[110..110 + payload.len()].copy_from_slice(payload.as_bytes());
            lob_pages.push(lob_page);

            let mut ptr = [0u8; ROW_OVERFLOW_POINTER_SIZE];
            ptr[0] = COMPLEX_PTR_ROW_OVERFLOW;
            ptr[12..16].copy_from_slice(&u32::try_from(payload.len()).expect("u32").to_le_bytes());
            ptr[16..20].copy_from_slice(&lob_pid.to_le_bytes());
            ptr[20..22].copy_from_slice(&1i16.to_le_bytes());
            let mut rec = vec![0x30, 0x00, 0x08, 0x00];
            rec.extend_from_slice(&id.to_le_bytes());
            rec.extend_from_slice(&2u16.to_le_bytes());
            rec.push(0x00);
            rec.extend_from_slice(&1u16.to_le_bytes());
            let v_end = u16::try_from(rec.len() + 2 + ptr.len()).expect("u16") | 0x8000;
            rec.extend_from_slice(&v_end.to_le_bytes());
            rec.extend_from_slice(&ptr);
            data_pages.push(test_build_data_page(inrow_au_obj, 0, data_pid, &[rec]));

            alloc_pages.push(usize::try_from(lob_pid).expect("usize"));
            alloc_pages.push(usize::try_from(data_pid).expect("usize"));
            lob_extents.insert(usize::try_from(lob_pid / 8).expect("usize"));
            data_extents.insert(usize::try_from(data_pid / 8).expect("usize"));
            expected.push((id, payload));
        }

        let mut p_pfs = [0u8; PAGE_SIZE];
        p_pfs[0] = 1;
        p_pfs[1] = 11;
        p_pfs[22..24].copy_from_slice(&1u16.to_le_bytes());
        p_pfs[32..36].copy_from_slice(&1i32.to_le_bytes());
        p_pfs[36..38].copy_from_slice(&1i16.to_le_bytes());
        p_pfs[PAGE_SIZE - 2..PAGE_SIZE].copy_from_slice(&96u16.to_le_bytes());
        p_pfs[98..100].copy_from_slice(&8092u16.to_le_bytes());
        // Pages below 48 hold system tables and `IAM` chains, which are always allocated.
        p_pfs[100..148].fill(PFS_FLAG_ALLOCATED);
        for pid in alloc_pages {
            p_pfs[100 + pid] = PFS_FLAG_ALLOCATED;
        }

        let mut pages = build_four_mode_catalog_pages(obj_id, hobt_id, inrow_auid, lob_auid);
        pages.push(p_pfs);
        let data_ext_vec: Vec<usize> = data_extents.into_iter().collect();
        let lob_ext_vec: Vec<usize> = lob_extents.into_iter().collect();
        pages.push(make_test_iam_page_extents(30, inrow_au_obj, &data_ext_vec));
        pages.push(make_test_iam_page_extents(31, lob_au_obj, &lob_ext_vec));
        // Pack all LOB pages contiguously into 1-2 compressed chunks, then space data pages far
        // apart so each window decodes only 1-2 data pages while hitting the same LOB chunk(s).
        pages.extend(lob_pages);
        for dp in data_pages {
            for _ in 0..pad_pages_between {
                pages.push([0u8; PAGE_SIZE]);
            }
            pages.push(dp);
        }

        let (mtf, v2) = test_wrap_pages_in_mtf_and_v2(&pages);
        FourModeFixture {
            mtf,
            v2,
            table_id: unbak_core::TableId::new("dbo", "items"),
            expected,
        }
    }

    #[tokio::test]
    #[expect(clippy::too_many_lines)]
    async fn v2_decoders_retain_lob_decomp_scratch_chunk_cache_across_windows() {
        // 8 distinct LOB pages packed into 1-2 compressed ZSTD chunks, referenced by 8 data pages
        // separated by 16 pad pages so Selective, SampleIndexed, and Streaming all span multiple
        // windows while missing the LOB LRU page cache on every page.
        let fixture = build_multi_lob_page_v2_fixture(8, 16, 256);
        let source_handle = MssqlBakSource::from_bytes(fixture.v2.clone());
        let meta_ctx = Ctx::new(
            RunId::new("lob-chunk-cache-reuse"),
            Arc::new(ByteBudget::new(16 * 1024 * 1024).expect("budget")),
            CancellationToken::new(),
        );
        let meta = source_handle
            .ensure_metadata(&meta_ctx)
            .await
            .expect("ensure_metadata");
        let data_aus = meta.discovered.layouts[&fixture.table_id]
            .allocation_unit_ids
            .clone();
        let sel = Selection::new(
            fixture.table_id.clone(),
            Projection::for_table(&fixture.table_id, vec!["id".to_owned(), "note".to_owned()])
                .expect("projection"),
        );
        let v2_bytes: Arc<[u8]> = Arc::from(fixture.v2.clone());

        // Mode 0: SelectiveV2Source, Mode 1: SampleIndexedV2Source, Mode 2: StreamingV2Source.
        for mode in 0..3 {
            let budget = Arc::new(ByteBudget::new(1024 * 1024).expect("budget"));
            let (tx, mut rx) = mpsc::channel(32);
            let (mut decode_ctx, allowed_lob_aus) = build_test_selective_decode_ctx(
                &meta,
                &sel,
                Arc::clone(&budget),
                CancellationToken::new(),
                tx,
                DEFAULT_TARGET_BATCH_BYTES,
                32,
            );
            let reader_bytes = Arc::clone(&v2_bytes);
            let meta_ref = Arc::clone(&meta);
            let aus = data_aus.clone();

            let (windows_run, retained_windows, lob_chunks_decompressed) =
                tokio::task::spawn_blocking(move || {
                    let reader = BakReader::from_bytes(reader_bytes);
                    let mut windows = 0usize;
                    let mut retained = 0usize;
                    let lob_chunks = match mode {
                        0 => {
                            let range = ExtentRange {
                                file_id: 1,
                                start_extent: 0,
                                end_extent: 1024,
                            };
                            let mut src = SelectiveV2Source::new(
                                &reader,
                                &meta_ref,
                                range,
                                allowed_lob_aus,
                                MAX_TOTAL_UNCOMPRESSED_BYTES,
                                &decode_ctx,
                            )
                            .expect("SelectiveV2Source::new");
                            while src.has_more() {
                                let outcome = src.decode_next_window(&mut decode_ctx).expect("dec");
                                assert!(matches!(outcome, WindowOutcome::Continue));
                                windows += 1;
                                if let Some(r) = src.core.lob_resolver.as_ref()
                                    && r.last_chunk_idx.is_some()
                                {
                                    assert_eq!(
                                        r.decomp_scratch_permit_bytes(),
                                        r.decomp_scratch_capacity_bytes()
                                    );
                                    assert!(r.decomp_scratch_permit_bytes() > 0);
                                    retained += 1;
                                }
                            }
                            src.release_persistent_permits();
                            assert!(src.core.lob_resolver.is_none());
                            src.core.lob_stats.chunks_decompressed
                        }
                        1 => {
                            let mut src = SampleIndexedV2Source::new(
                                &reader,
                                &meta_ref,
                                &aus,
                                allowed_lob_aus,
                                MAX_TOTAL_UNCOMPRESSED_BYTES,
                                &decode_ctx,
                            )
                            .expect("SampleIndexedV2Source::new");
                            while src.has_more() {
                                let outcome = src.decode_next_window(&mut decode_ctx).expect("dec");
                                assert!(matches!(outcome, WindowOutcome::Continue));
                                windows += 1;
                                if let Some(r) = src.core.lob_resolver.as_ref()
                                    && r.last_chunk_idx.is_some()
                                {
                                    assert_eq!(
                                        r.decomp_scratch_permit_bytes(),
                                        r.decomp_scratch_capacity_bytes()
                                    );
                                    assert!(r.decomp_scratch_permit_bytes() > 0);
                                    retained += 1;
                                }
                            }
                            src.release_persistent_permits();
                            assert!(src.core.lob_resolver.is_none());
                            src.core.lob_stats.chunks_decompressed
                        }
                        _ => {
                            let total_chunks = meta_ref.container.chunks.len();
                            let bounds = StreamingV2Bounds {
                                start_block: 0,
                                end_block: total_chunks,
                                start_off: 0,
                                end_off: meta_ref.container.total_uncompressed_bytes,
                            };
                            let mut src = StreamingV2Source::new(
                                &reader,
                                &meta_ref,
                                bounds,
                                allowed_lob_aus,
                                MAX_TOTAL_UNCOMPRESSED_BYTES,
                                &decode_ctx,
                            )
                            .expect("StreamingV2Source::new");
                            while src.has_more() {
                                let outcome = src.decode_next_window(&mut decode_ctx).expect("dec");
                                assert!(matches!(outcome, WindowOutcome::Continue));
                                windows += 1;
                                if let Some(r) = src.lob_resolver.as_ref()
                                    && r.last_chunk_idx.is_some()
                                {
                                    assert_eq!(
                                        r.decomp_scratch_permit_bytes(),
                                        r.decomp_scratch_capacity_bytes()
                                    );
                                    assert!(r.decomp_scratch_permit_bytes() > 0);
                                    retained += 1;
                                }
                            }
                            src.release_persistent_permits();
                            assert!(src.lob_resolver.is_none());
                            src.lob_stats.chunks_decompressed
                        }
                    };
                    decode_ctx.flush_final_batch().expect("flush");
                    (windows, retained, lob_chunks)
                })
                .await
                .expect("join mode");

            let mut batches = Vec::new();
            while let Ok(res) = rx.try_recv() {
                let (b, _permit) = res.expect("batch");
                batches.push(b);
            }
            assert!(
                windows_run >= 2,
                "mode={mode}: expected multiple windows, got {windows_run}"
            );
            assert!(
                retained_windows >= 2,
                "mode={mode}: expected retained decomp_scratch_permit across windows, got {retained_windows}"
            );
            assert!(
                lob_chunks_decompressed <= 2,
                "mode={mode}: expected <= 2 LOB chunk decompressions across {windows_run} windows, got {lob_chunks_decompressed}"
            );
            assert_eq!(collect_id_note_rows(&batches), fixture.expected);
            assert_eq!(budget.stats().in_use, 0);
        }
    }

    #[tokio::test]
    #[expect(clippy::too_many_lines)]
    async fn lob_decomp_scratch_evicts_on_over_cap_capacity_and_budget_contention() {
        let fixture = build_multi_lob_page_v2_fixture(2, 2, 128);
        let source_handle = MssqlBakSource::from_bytes(fixture.v2.clone());
        let meta_ctx = Ctx::new(
            RunId::new("lob-scratch-edge"),
            Arc::new(ByteBudget::new(16 * 1024 * 1024).expect("budget")),
            CancellationToken::new(),
        );
        let meta = source_handle
            .ensure_metadata(&meta_ctx)
            .await
            .expect("ensure_metadata");
        let sel = Selection::new(
            fixture.table_id.clone(),
            Projection::for_table(&fixture.table_id, vec!["id".to_owned(), "note".to_owned()])
                .expect("projection"),
        );

        let budget = Arc::new(ByteBudget::new(512 * 1024).expect("budget"));
        let (tx, _rx) = mpsc::channel(4);
        let (decode_ctx, allowed_lob_aus) = build_test_selective_decode_ctx(
            &meta,
            &sel,
            Arc::clone(&budget),
            CancellationToken::new(),
            tx,
            DEFAULT_TARGET_BATCH_BYTES,
            4,
        );
        let reader_bytes: Arc<[u8]> = Arc::from(fixture.v2.clone());
        let meta_ref = Arc::clone(&meta);

        tokio::task::spawn_blocking(move || {
            let reader = BakReader::from_bytes(reader_bytes);
            let lob_cache_bytes = 32 * 1024;
            let lob_permit = decode_ctx
                .budget
                .try_acquire(lob_cache_bytes)
                .expect("try_acquire")
                .expect("lob permit");
            let mut resolver = Some(LazyLobResolver::new(
                &reader,
                &meta_ref,
                Arc::clone(&allowed_lob_aus),
                CancellationToken::new(),
                lob_cache_bytes,
                MAX_TOTAL_UNCOMPRESSED_BYTES,
                lob_permit,
            ));

            // 1. Over-cap Vec capacity fallback: evicts both vectors and permit.
            {
                let r = resolver.as_mut().expect("resolver");
                r.comp_scratch = Vec::with_capacity(4096);
                r.uncomp_scratch = Vec::with_capacity(65_536);
                r.last_chunk_idx = Some(1);
            }
            let cap = resolver
                .as_ref()
                .expect("resolver")
                .decomp_scratch_capacity_bytes();
            let mut source_permit = decode_ctx
                .budget
                .try_acquire(cap)
                .expect("try_acquire")
                .expect("source permit");
            retain_or_release_lob_decomp_scratch_permit(
                &mut resolver,
                &mut source_permit,
                cap - 1,
                &decode_ctx,
            )
            .expect("over-cap evict");
            {
                let r = resolver.as_ref().expect("resolver");
                assert_eq!(r.decomp_scratch_capacity_bytes(), 0);
                assert_eq!(r.decomp_scratch_permit_bytes(), 0);
                assert!(r.last_chunk_idx.is_none());
            }
            drop(source_permit);

            // 2. Normal retention from source_permit, then fast-path acquire_streaming_window_permit
            //    contention retry: clears decomp_scratch and preserves the LRU LazyLobResolver.
            {
                let r = resolver.as_mut().expect("resolver");
                r.comp_scratch = Vec::with_capacity(4096);
                r.uncomp_scratch = Vec::with_capacity(65_536);
                r.last_chunk_idx = Some(2);
            }
            let cap = resolver
                .as_ref()
                .expect("resolver")
                .decomp_scratch_capacity_bytes();
            let mut source_permit = decode_ctx
                .budget
                .try_acquire(cap)
                .expect("try_acquire")
                .expect("source permit");
            retain_or_release_lob_decomp_scratch_permit(
                &mut resolver,
                &mut source_permit,
                cap,
                &decode_ctx,
            )
            .expect("retain");
            assert_eq!(source_permit.bytes(), 0);
            drop(source_permit);
            assert_eq!(
                resolver
                    .as_ref()
                    .expect("resolver")
                    .decomp_scratch_permit_bytes(),
                cap
            );

            // Occupy budget so `window_bytes` only fits after `clear_lob_decomp_scratch` frees `cap`.
            let window_bytes = 64 * 1024;
            let free_now = decode_ctx.budget.capacity() - decode_ctx.budget.stats().in_use;
            let blocker_bytes = free_now.saturating_sub(window_bytes - 4096);
            let blocker = decode_ctx
                .budget
                .try_acquire(blocker_bytes)
                .expect("try_acquire")
                .expect("blocker");

            let cfg = StreamingLobPermitConfig {
                reader: &reader,
                meta: &meta_ref,
                allowed_lob_aus: &allowed_lob_aus,
                lob_cache_bytes,
                max_lob_uncomp: MAX_TOTAL_UNCOMPRESSED_BYTES,
                overflow_ctx: "test_retry",
            };
            let mut stats = LazyLobStats::default();
            let win_permit = acquire_streaming_window_permit(
                &mut resolver,
                &mut stats,
                &cfg,
                window_bytes,
                &decode_ctx,
            )
            .expect("retry after clearing lob decomp scratch");
            assert_eq!(win_permit.bytes(), window_bytes);
            let r = resolver
                .as_ref()
                .expect("LazyLobResolver LRU cache should remain warm");
            assert_eq!(r.decomp_scratch_permit_bytes(), 0);
            assert_eq!(r.decomp_scratch_capacity_bytes(), 0);
            assert!(r.last_chunk_idx.is_none());

            drop(win_permit);
            drop(blocker);
            release_lob_resolver(&mut resolver, &mut stats);
            assert_eq!(decode_ctx.budget.stats().in_use, 0);
        })
        .await
        .expect("join edge test");
        assert_eq!(budget.stats().in_use, 0);
    }

    #[tokio::test]
    #[expect(clippy::too_many_lines)]
    async fn v2_decoders_release_lob_decomp_scratch_on_need_blocking_send() {
        let fixture = build_spaced_lob_fixture(12, 2, 8, 128);
        let source_handle = MssqlBakSource::from_bytes(fixture.v2.clone());
        let meta_ctx = Ctx::new(
            RunId::new("lob-blocking-send"),
            Arc::new(ByteBudget::new(16 * 1024 * 1024).expect("budget")),
            CancellationToken::new(),
        );
        let meta = source_handle
            .ensure_metadata(&meta_ctx)
            .await
            .expect("ensure_metadata");
        let data_aus = meta.discovered.layouts[&fixture.table_id]
            .allocation_unit_ids
            .clone();
        let sel = Selection::new(
            fixture.table_id.clone(),
            Projection::for_table(&fixture.table_id, vec!["id".to_owned(), "note".to_owned()])
                .expect("projection"),
        );
        let v2_bytes: Arc<[u8]> = Arc::from(fixture.v2.clone());

        let min_chunk_peak = meta
            .v2_max_chunk_uncomp
            .saturating_add(meta.v2_max_comp_payload)
            .saturating_add(meta.v2_max_chunk_uncomp);
        let tight_cap = min_chunk_peak.max(208 * 1024 + 512);

        for mode in 0..3 {
            let budget = Arc::new(ByteBudget::new(tight_cap).expect("budget"));
            let (tx, mut rx) = mpsc::channel(16);
            let (mut decode_ctx, allowed_lob_aus) = build_test_selective_decode_ctx(
                &meta,
                &sel,
                Arc::clone(&budget),
                CancellationToken::new(),
                tx,
                1,
                16,
            );
            let reader_bytes = Arc::clone(&v2_bytes);
            let meta_ref = Arc::clone(&meta);
            let aus = data_aus.clone();

            let drain_handle = tokio::spawn(async move {
                let mut batches = Vec::new();
                while let Some(res) = rx.recv().await {
                    let (b, permit) = res.expect("batch");
                    drop(permit);
                    batches.push(b);
                }
                batches
            });

            let blocking_sends = tokio::task::spawn_blocking(move || {
                let reader = BakReader::from_bytes(reader_bytes);
                let mut sends = 0usize;
                match mode {
                    0 => {
                        let range = ExtentRange {
                            file_id: 1,
                            start_extent: 0,
                            end_extent: 1024,
                        };
                        let mut src = SelectiveV2Source::new(
                            &reader,
                            &meta_ref,
                            range,
                            allowed_lob_aus,
                            MAX_TOTAL_UNCOMPRESSED_BYTES,
                            &decode_ctx,
                        )
                        .expect("SelectiveV2Source::new");
                        while src.has_more() {
                            match src.decode_next_window(&mut decode_ctx).expect("dec") {
                                WindowOutcome::Continue => {}
                                WindowOutcome::NeedBlockingSend(batch) => {
                                    if let Some(r) = src.core.lob_resolver.as_ref() {
                                        assert_eq!(r.decomp_scratch_permit_bytes(), 0);
                                        assert_eq!(r.decomp_scratch_capacity_bytes(), 0);
                                        assert!(r.last_chunk_idx.is_none());
                                    }
                                    src.release_persistent_permits();
                                    assert!(src.core.lob_resolver.is_none());
                                    sends += 1;
                                    assert!(decode_ctx.send_batch_blocking(batch).expect("send"));
                                }
                                WindowOutcome::ReceiverClosed => break,
                            }
                        }
                        src.release_persistent_permits();
                    }
                    1 => {
                        let mut src = SampleIndexedV2Source::new(
                            &reader,
                            &meta_ref,
                            &aus,
                            allowed_lob_aus,
                            MAX_TOTAL_UNCOMPRESSED_BYTES,
                            &decode_ctx,
                        )
                        .expect("SampleIndexedV2Source::new");
                        while src.has_more() {
                            match src.decode_next_window(&mut decode_ctx).expect("dec") {
                                WindowOutcome::Continue => {}
                                WindowOutcome::NeedBlockingSend(batch) => {
                                    if let Some(r) = src.core.lob_resolver.as_ref() {
                                        assert_eq!(r.decomp_scratch_permit_bytes(), 0);
                                        assert_eq!(r.decomp_scratch_capacity_bytes(), 0);
                                        assert!(r.last_chunk_idx.is_none());
                                    }
                                    src.release_persistent_permits();
                                    assert!(src.core.lob_resolver.is_none());
                                    sends += 1;
                                    assert!(decode_ctx.send_batch_blocking(batch).expect("send"));
                                }
                                WindowOutcome::ReceiverClosed => break,
                            }
                        }
                        src.release_persistent_permits();
                    }
                    _ => {
                        let total_chunks = meta_ref.container.chunks.len();
                        let bounds = StreamingV2Bounds {
                            start_block: 0,
                            end_block: total_chunks,
                            start_off: 0,
                            end_off: meta_ref.container.total_uncompressed_bytes,
                        };
                        let mut src = StreamingV2Source::new(
                            &reader,
                            &meta_ref,
                            bounds,
                            allowed_lob_aus,
                            MAX_TOTAL_UNCOMPRESSED_BYTES,
                            &decode_ctx,
                        )
                        .expect("StreamingV2Source::new");
                        while src.has_more() {
                            match src.decode_next_window(&mut decode_ctx).expect("dec") {
                                WindowOutcome::Continue => {}
                                WindowOutcome::NeedBlockingSend(batch) => {
                                    if let Some(r) = src.lob_resolver.as_ref() {
                                        assert_eq!(r.decomp_scratch_permit_bytes(), 0);
                                        assert_eq!(r.decomp_scratch_capacity_bytes(), 0);
                                        assert!(r.last_chunk_idx.is_none());
                                    }
                                    src.release_persistent_permits();
                                    assert!(src.lob_resolver.is_none());
                                    sends += 1;
                                    assert!(decode_ctx.send_batch_blocking(batch).expect("send"));
                                }
                                WindowOutcome::ReceiverClosed => break,
                            }
                        }
                        src.release_persistent_permits();
                    }
                }
                decode_ctx.flush_final_batch().expect("flush");
                sends
            })
            .await
            .expect("join blocking");

            let batches = drain_handle.await.expect("join drain");
            assert!(blocking_sends > 0, "mode={mode}: expected NeedBlockingSend");
            assert_eq!(collect_id_note_rows(&batches), fixture.expected);
            assert_eq!(budget.stats().in_use, 0);
        }
    }

    #[tokio::test]
    async fn selective_v2_window_cursor_bounds_chunks_per_window_and_reuses_lob_cache() {
        // 12 data pages separated by 8 pad pages -> 12 distinct 64 KiB data chunks in 1 partition.
        let fixture = build_spaced_lob_fixture(12, 2, 8, 128);
        let sel = Selection::new(
            fixture.table_id.clone(),
            Projection::for_table(&fixture.table_id, vec!["id".to_owned(), "note".to_owned()])
                .expect("projection"),
        );

        let bak_source =
            MssqlBakSource::from_bytes(fixture.v2.clone()).with_config(MssqlBakConfig {
                read_mode: Some(ReadMode::Selective),
                extents_per_selective_partition: 64,
                ..MssqlBakConfig::default()
            });
        let meta_ctx = Ctx::new(
            RunId::new("selective-cursor-meta"),
            Arc::new(ByteBudget::new(16 * 1024 * 1024).expect("budget")),
            CancellationToken::new(),
        );
        let meta = bak_source.ensure_metadata(&meta_ctx).await.expect("meta");
        let plan = bak_source.plan(&meta_ctx, &sel).await.expect("plan");
        let PartitionSpec::Selective {
            file_id,
            start_extent,
            end_extent,
        } = plan.partitions[0].spec
        else {
            panic!("expected Selective partition");
        };
        let range = ExtentRange {
            file_id,
            start_extent,
            end_extent,
        };
        let expected_unique_chunks = meta
            .alloc_index
            .chunks_for_extent_range_cancellable(&meta.container, range, None)
            .expect("chunks_for_extent_range_cancellable")
            .len();
        assert!(expected_unique_chunks >= 12);

        // Budget of 512 KiB -> window_target ~ 224 KiB -> at most 3 chunks per window (< 12 total).
        let budget = Arc::new(ByteBudget::new(512 * 1024).expect("budget"));
        let (tx, mut rx) = mpsc::channel::<CoreResult<(RecordBatch, BudgetPermit)>>(16);
        let (mut decode_ctx, allowed_lob_aus) = build_test_selective_decode_ctx(
            &meta,
            &sel,
            Arc::clone(&budget),
            CancellationToken::new(),
            tx,
            DEFAULT_TARGET_BATCH_BYTES,
            16,
        );
        let reader = BakReader::from_bytes(Arc::from(fixture.v2.as_slice()));

        let drain = tokio::spawn(async move {
            let mut batches = Vec::new();
            while let Some(item) = rx.recv().await {
                let (batch, permit) = item.expect("batch ok");
                drop(permit);
                batches.push(batch);
            }
            batches
        });

        let (windows_run, max_chunks_per_window, total_chunks_decomp, total_bytes, lob_hits) =
            tokio::task::spawn_blocking(move || {
                run_selective_v2_cursor_loop(
                    &reader,
                    &meta,
                    range,
                    allowed_lob_aus,
                    &mut decode_ctx,
                )
            })
            .await
            .expect("decode task");

        let batches = drain.await.expect("drain");
        assert_eq!(collect_id_note_rows(&batches), fixture.expected);
        assert!(windows_run >= 4, "expected >= 4 windows, got {windows_run}");
        assert!(
            max_chunks_per_window <= 4,
            "each decode_next_window must decompress at most one bounded window, got {max_chunks_per_window}"
        );
        assert_eq!(total_chunks_decomp, expected_unique_chunks);
        assert!(total_bytes > 0, "compressed_bytes_read must accumulate");
        assert!(lob_hits > 0, "persistent LazyLobResolver should hit cache");
        assert_eq!(budget.stats().in_use, 0);
    }

    #[test]
    fn table_data_page_cursor_multi_au_merges_and_dedups_in_mtf_order() {
        // Empty cases.
        let mut empty = TableDataPageCursor::from_slices(Vec::new());
        assert!(empty.is_empty());
        assert_eq!(empty.peek(), None);
        assert_eq!(empty.next(), None);

        let mut all_empty = TableDataPageCursor::from_slices(vec![&[], &[]]);
        assert!(all_empty.is_empty());
        assert_eq!(all_empty.next(), None);

        // Single-AU fast path (K == 1), including duplicate offsets.
        let single_slice = [100u64, 100, 200, 400, 400, 800];
        let mut single = TableDataPageCursor::from_slices(vec![&single_slice]);
        let mut single_out = Vec::new();
        while let Some(peeked) = single.peek() {
            assert!(!single.is_empty());
            assert_eq!(single.next(), Some(peeked));
            single_out.push(peeked);
        }
        assert!(single.is_empty());
        assert_eq!(single_out, vec![100, 200, 400, 800]);

        // Multi-AU k-way merge (K > 1) with interleaved offsets, cross-AU duplicates, intra-AU
        // duplicates, and empty slices mixed in.
        let au1 = [16_384u64, 49_152, 49_152, 114_688, 163_840];
        let au2 = [8_192u64, 49_152, 81_920, 163_840, 245_760];
        let au3: [u64; 0] = [];
        let au4 = [8_192u64, 24_576, 81_920, 98_304, 163_840, 327_680];

        let mut expected = Vec::new();
        for s in [&au1[..], &au2[..], &au3[..], &au4[..]] {
            expected.extend_from_slice(s);
        }
        expected.sort_unstable();
        expected.dedup();

        let mut cursor =
            TableDataPageCursor::from_slices(vec![&au1[..], &au2[..], &au3[..], &au4[..]]);
        let mut got = Vec::new();
        while let Some(peeked) = cursor.peek() {
            assert!(!cursor.is_empty());
            assert_eq!(cursor.next(), Some(peeked));
            got.push(peeked);
        }
        assert!(cursor.is_empty());
        assert_eq!(cursor.next(), None);
        assert_eq!(got, expected);
    }

    fn build_test_lob_page_raw(page_id: i32, au_obj: i32, payload: &str) -> [u8; PAGE_SIZE] {
        use crate::lob::BLOB_FRAGMENT_HEADER_SIZE;

        let mut p = [0u8; PAGE_SIZE];
        p[0] = 1;
        p[1] = 3; // TextMix
        p[22..24].copy_from_slice(&1u16.to_le_bytes());
        p[24..28].copy_from_slice(&au_obj.to_le_bytes());
        p[32..36].copy_from_slice(&page_id.to_le_bytes());
        p[36..38].copy_from_slice(&1i16.to_le_bytes());
        p[PAGE_SIZE - 2..PAGE_SIZE].copy_from_slice(&96u16.to_le_bytes());
        let frag_len = u16::try_from(BLOB_FRAGMENT_HEADER_SIZE + payload.len()).expect("u16");
        p[96] = 0x08;
        p[98..100].copy_from_slice(&frag_len.to_le_bytes());
        p[108..110].copy_from_slice(&3u16.to_le_bytes());
        p[110..110 + payload.len()].copy_from_slice(payload.as_bytes());
        p
    }

    fn build_test_data_page_with_lob_ptr(
        page_id: i32,
        inrow_au_obj: i32,
        row_id: i32,
        lob_page_id: i32,
        lob_len: usize,
    ) -> [u8; PAGE_SIZE] {
        use crate::lob::{COMPLEX_PTR_ROW_OVERFLOW, ROW_OVERFLOW_POINTER_SIZE};

        let mut p = [0u8; PAGE_SIZE];
        p[0] = 1;
        p[1] = 1; // Data
        p[22..24].copy_from_slice(&1u16.to_le_bytes());
        p[24..28].copy_from_slice(&inrow_au_obj.to_le_bytes());
        p[32..36].copy_from_slice(&page_id.to_le_bytes());
        p[36..38].copy_from_slice(&1i16.to_le_bytes());
        let mut ptr = [0u8; ROW_OVERFLOW_POINTER_SIZE];
        ptr[0] = COMPLEX_PTR_ROW_OVERFLOW;
        ptr[12..16].copy_from_slice(&u32::try_from(lob_len).expect("u32").to_le_bytes());
        ptr[16..20].copy_from_slice(&lob_page_id.to_le_bytes());
        ptr[20..22].copy_from_slice(&1i16.to_le_bytes());
        let mut rec = vec![0x30, 0x00, 0x08, 0x00];
        rec.extend_from_slice(&row_id.to_le_bytes());
        rec.extend_from_slice(&2u16.to_le_bytes());
        rec.push(0x00);
        rec.extend_from_slice(&1u16.to_le_bytes());
        let v_end = u16::try_from(rec.len() + 2 + ptr.len()).expect("u16") | 0x8000;
        rec.extend_from_slice(&v_end.to_le_bytes());
        rec.extend_from_slice(&ptr);
        p[96..96 + rec.len()].copy_from_slice(&rec);
        p[PAGE_SIZE - 2..PAGE_SIZE].copy_from_slice(&96u16.to_le_bytes());
        p
    }

    #[tokio::test]
    async fn sample_rejects_cross_table_lob_pointers_and_resolves_without_iam_pages() {
        use futures::TryStreamExt as _;

        // Synthetic backup with ZERO IAM pages (only boot + catalog + data + LOB pages).
        let obj_id = 700_i32;
        let hobt_id = 700_000_u64;
        let inrow_au_obj = 700_i32;
        let inrow_auid = u64::from(inrow_au_obj.cast_unsigned()) << 16;
        let own_lob_au_obj = 701_i32;
        let own_lob_auid = u64::from(own_lob_au_obj.cast_unsigned()) << 16;
        let foreign_lob_au_obj = 999_i32;

        let own_payload = "own-table-lob-payload-without-iam";
        let foreign_payload = "foreign-table-secret-lob-payload!";
        let own_lob_page = build_test_lob_page_raw(120, own_lob_au_obj, own_payload);
        let foreign_lob_page = build_test_lob_page_raw(121, foreign_lob_au_obj, foreign_payload);

        let mut valid_pages =
            build_four_mode_catalog_pages(obj_id, hobt_id, inrow_auid, own_lob_auid);
        valid_pages.push(build_test_data_page_with_lob_ptr(
            50,
            inrow_au_obj,
            1,
            120,
            own_payload.len(),
        ));
        valid_pages.push(own_lob_page);
        let (valid_mtf, valid_v2) = test_wrap_pages_in_mtf_and_v2(&valid_pages);

        let mut crafted_pages =
            build_four_mode_catalog_pages(obj_id, hobt_id, inrow_auid, own_lob_auid);
        crafted_pages.push(build_test_data_page_with_lob_ptr(
            50,
            inrow_au_obj,
            1,
            121,
            foreign_payload.len(),
        ));
        crafted_pages.push(own_lob_page);
        crafted_pages.push(foreign_lob_page);
        let (crafted_mtf, crafted_v2) = test_wrap_pages_in_mtf_and_v2(&crafted_pages);

        let table_id = unbak_core::TableId::new("dbo", "items");
        let projection = Projection::for_table(&table_id, vec!["id".to_owned(), "note".to_owned()])
            .expect("projection");

        for (label, raw) in [("uncompressed", valid_mtf), ("v2", valid_v2)] {
            let source = MssqlBakSource::from_bytes(raw);
            let budget = Arc::new(ByteBudget::new(8 * 1024 * 1024).expect("budget"));
            let ctx = Ctx::new(
                RunId::new("sample-no-iam"),
                Arc::clone(&budget),
                CancellationToken::new(),
            );
            let batches: Vec<RecordBatch> = source
                .sample(
                    &ctx,
                    SampleRequest {
                        table: table_id.clone(),
                        projection: projection.clone(),
                        max_rows: 10,
                    },
                )
                .await
                .expect("sample")
                .try_collect()
                .await
                .unwrap_or_else(|e| panic!("{label} no-IAM sample failed: {e:?}"));
            assert_eq!(
                collect_id_note_rows(&batches),
                vec![(1, own_payload.to_owned())],
                "{label} must resolve own LOB via meta.lob_page_locations without IAM pages"
            );
            assert_eq!(budget.stats().in_use, 0);
        }

        for (label, raw) in [("uncompressed", crafted_mtf), ("v2", crafted_v2)] {
            let source = MssqlBakSource::from_bytes(raw);
            let budget = Arc::new(ByteBudget::new(8 * 1024 * 1024).expect("budget"));
            let ctx = Ctx::new(
                RunId::new("sample-cross-table-lob"),
                Arc::clone(&budget),
                CancellationToken::new(),
            );
            let err = source
                .sample(
                    &ctx,
                    SampleRequest {
                        table: table_id.clone(),
                        projection: projection.clone(),
                        max_rows: 10,
                    },
                )
                .await
                .expect("sample stream")
                .try_collect::<Vec<RecordBatch>>()
                .await
                .expect_err("cross-table LOB pointer must be rejected");
            let msg = err.to_string();
            assert!(
                msg.contains("not found in store") || msg.contains("InvalidLob"),
                "{label} unexpected error for cross-table LOB pointer: {msg}"
            );
            assert_eq!(budget.stats().in_use, 0);
        }
    }

    async fn run_sample_v2_stats(
        fixture: &FourModeFixture,
        max_rows: usize,
    ) -> (Vec<(i32, String)>, usize, usize, usize) {
        let sel = Selection::new(
            fixture.table_id.clone(),
            Projection::for_table(&fixture.table_id, vec!["id".to_owned(), "note".to_owned()])
                .expect("projection"),
        );
        let bak_source = MssqlBakSource::from_bytes(fixture.v2.clone());
        let meta_ctx = Ctx::new(
            RunId::new("sample-v2-once-meta"),
            Arc::new(ByteBudget::new(16 * 1024 * 1024).expect("budget")),
            CancellationToken::new(),
        );
        let meta = bak_source.ensure_metadata(&meta_ctx).await.expect("meta");
        let data_au_ids = meta
            .discovered
            .layouts
            .get(&fixture.table_id)
            .expect("layout")
            .allocation_unit_ids
            .clone();

        let budget = Arc::new(ByteBudget::new(8 * 1024 * 1024).expect("budget"));
        let (tx, mut rx) = mpsc::channel::<CoreResult<(RecordBatch, BudgetPermit)>>(16);
        let (mut decode_ctx, allowed_lob_aus) = build_test_selective_decode_ctx(
            &meta,
            &sel,
            Arc::clone(&budget),
            CancellationToken::new(),
            tx,
            DEFAULT_TARGET_BATCH_BYTES,
            16,
        );
        decode_ctx.max_rows = Some(max_rows);
        let reader = BakReader::from_bytes(Arc::from(fixture.v2.as_slice()));

        let drain = tokio::spawn(async move {
            let mut batches = Vec::new();
            while let Some(item) = rx.recv().await {
                let (batch, permit) = item.expect("batch ok");
                drop(permit);
                batches.push(batch);
            }
            batches
        });

        let (data_chunks, lob_chunks, lob_hits) = tokio::task::spawn_blocking(move || {
            let mut source = SampleIndexedV2Source::new(
                &reader,
                &meta,
                &data_au_ids,
                allowed_lob_aus,
                MAX_TOTAL_UNCOMPRESSED_BYTES,
                &decode_ctx,
            )
            .expect("SampleIndexedV2Source::new");
            run_decode_loop(&mut source, &mut decode_ctx).expect("run_decode_loop");
            (
                source.chunks_decompressed,
                source.core.lob_stats.chunks_decompressed,
                source.core.lob_stats.cache_hits,
            )
        })
        .await
        .expect("decode task");

        let batches = drain.await.expect("drain");
        assert_eq!(budget.stats().in_use, 0);
        (
            collect_id_note_rows(&batches),
            data_chunks,
            lob_chunks,
            lob_hits,
        )
    }

    #[tokio::test]
    async fn sample_indexed_v2_decompresses_each_data_chunk_once_with_off_row_lob() {
        // 4 data pages separated by 8 pad pages -> 4 distinct 64 KiB data chunks + external LOB chunk.
        let fixture = build_spaced_lob_fixture(4, 2, 8, 128);
        let (rows, data_chunks, lob_chunks, lob_hits) = run_sample_v2_stats(&fixture, 4).await;
        assert_eq!(rows, fixture.expected[..4]);
        assert_eq!(
            data_chunks, 2,
            "each touched data chunk must be decompressed exactly once (never twice for LOB discovery)"
        );
        assert_eq!(
            lob_chunks, 1,
            "external LOB chunk must be decompressed once and cached"
        );
        assert!(
            lob_hits >= 3,
            "subsequent rows must hit LazyLobResolver cache, got {lob_hits}"
        );

        // In-window LOB reuse via `ActiveWindowSlice::Runs`: when data + LOB pages share the same
        // v2 chunk (0 pad pages), zero external LOB chunks are decompressed.
        let co_located = build_spaced_lob_fixture(1, 2, 0, 128);
        let (co_rows, co_data_chunks, co_lob_chunks, _) = run_sample_v2_stats(&co_located, 2).await;
        assert_eq!(co_rows, co_located.expected[..2]);
        assert_eq!(co_data_chunks, 1);
        assert_eq!(
            co_lob_chunks, 0,
            "co-located LOB page in active window runs must not trigger external LOB chunk decompression"
        );
    }

    fn inflate_metadata_with_100k_pages(
        base_meta: &CachedBackupMetadata,
        table_id: &unbak_core::TableId,
    ) -> Arc<CachedBackupMetadata> {
        let mut large_discovered = base_meta.discovered.clone();
        let mut large_data_offsets = base_meta.data_page_offsets_by_au.clone();
        let mut large_lob_locations = base_meta.lob_page_locations.clone();

        let layout_mut = large_discovered
            .layouts
            .get_mut(table_id)
            .expect("layout mut");
        let primary_au = layout_mut.allocation_unit_ids[0];
        let extra_aus = [900_001u64, 900_002, 900_003];
        layout_mut.allocation_unit_ids.extend_from_slice(&extra_aus);
        let primary_lob_au = layout_mut.lob_allocation_unit_ids[0];

        let max_real_off = large_data_offsets
            .get(&primary_au)
            .and_then(|entry| entry.offsets.last().copied())
            .unwrap_or(0);
        // Leave a 1-page gap after real pages so contiguous coalescing reads only real pages.
        let mut next_off = max_real_off + 2 * (PAGE_SIZE as u64);
        let primary_entry = large_data_offsets.entry(primary_au).or_default();
        for i in 0..25_000u64 {
            primary_entry
                .offsets
                .push(next_off + i * (PAGE_SIZE as u64));
        }
        next_off += 25_000 * (PAGE_SIZE as u64);
        for (au_idx, &extra_au) in extra_aus.iter().enumerate() {
            let mut vec = Vec::with_capacity(25_000);
            let base = next_off + (au_idx as u64) * 25_000 * (PAGE_SIZE as u64);
            for i in 0..25_000u64 {
                vec.push(base + i * (PAGE_SIZE as u64));
            }
            large_data_offsets.insert(
                extra_au,
                SampleAuOffsets {
                    offsets: vec,
                    truncated: false,
                },
            );
        }
        for i in 0..100_000i32 {
            large_lob_locations.push((
                PageId::new(2i16, 10_000 + i),
                LobPageLocation {
                    au_id: primary_lob_au,
                    mtf_offset: 1_000_000_000 + u64::try_from(i).expect("u64") * (PAGE_SIZE as u64),
                },
            ));
        }
        sort_and_dedup_lob_locations_last_writer_wins(&mut large_lob_locations);
        assert!(
            large_data_offsets
                .values()
                .map(|e| e.offsets.len())
                .sum::<usize>()
                >= 100_000
        );
        assert!(large_lob_locations.len() >= 100_000);

        Arc::new(CachedBackupMetadata {
            container: base_meta.container.clone(),
            discovered: large_discovered,
            alloc_index: base_meta.alloc_index.clone(),
            mqda_spans: base_meta.mqda_spans.clone(),
            data_page_offsets_by_au: large_data_offsets,
            lob_page_locations: large_lob_locations,
            v2_max_comp_payload: base_meta.v2_max_comp_payload,
            v2_max_chunk_uncomp: base_meta.v2_max_chunk_uncomp,
            v2_total_compressed_bytes: base_meta.v2_total_compressed_bytes,
            fuzzy_report: base_meta.fuzzy_report.clone(),
        })
    }

    #[tokio::test]
    async fn sample_setup_stays_o1_with_100k_data_and_100k_lob_pages() {
        use futures::TryStreamExt as _;

        let fixture = build_spaced_lob_fixture(2, 6, 0, 128);
        let projection =
            Projection::for_table(&fixture.table_id, vec!["id".to_owned(), "note".to_owned()])
                .expect("projection");

        for (label, raw) in [("uncompressed", fixture.mtf), ("v2", fixture.v2)] {
            let base_source = MssqlBakSource::from_bytes(raw.clone());
            let budget = Arc::new(ByteBudget::new(16 * 1024 * 1024).expect("budget"));
            let ctx = Ctx::new(
                RunId::new("sample-100k-o1"),
                Arc::clone(&budget),
                CancellationToken::new(),
            );
            let base_meta = base_source.ensure_metadata(&ctx).await.expect("base meta");
            let projected_cols = resolve_projected_columns(
                base_meta
                    .discovered
                    .layouts
                    .get(&fixture.table_id)
                    .expect("layout"),
                &projection,
            )
            .expect("projected cols");
            let large_meta = inflate_metadata_with_100k_pages(&base_meta, &fixture.table_id);

            // Structural regression check: `prepare_decode_dispatch` must stay O(K + A_lob) and
            // must NOT materialize full-table data or LOB offset vectors.
            let (_, dispatch) = prepare_decode_dispatch(
                Arc::clone(&large_meta),
                fixture.table_id.clone(),
                projected_cols,
                None,
                MAX_TOTAL_UNCOMPRESSED_BYTES,
                CancellationToken::new(),
            )
            .await
            .expect("prepare_decode_dispatch");

            match dispatch.expect("some dispatch") {
                DecodeDispatch::SampleIndexedV2 {
                    data_au_ids,
                    allowed_lob_aus,
                    ..
                }
                | DecodeDispatch::SampleIndexedUncompressed {
                    data_au_ids,
                    allowed_lob_aus,
                } => {
                    assert_eq!(
                        data_au_ids.len(),
                        4,
                        "{label} dispatch must store O(K) AU IDs"
                    );
                    assert_eq!(
                        allowed_lob_aus.len(),
                        1,
                        "{label} dispatch must store O(A_lob) LOB AU IDs"
                    );
                }
                _ => panic!("{label} expected SampleIndexed dispatch"),
            }

            let large_source = MssqlBakSource {
                input: BakInput::Bytes(Arc::from(raw.as_slice())),
                config: MssqlBakConfig::default(),
                metadata_cache: Arc::new(OnceCell::new_with(Some(Arc::clone(&large_meta)))),
            };
            let batches: Vec<RecordBatch> = large_source
                .sample(
                    &ctx,
                    SampleRequest {
                        table: fixture.table_id.clone(),
                        projection: projection.clone(),
                        max_rows: 10,
                    },
                )
                .await
                .expect("sample 100k")
                .try_collect()
                .await
                .expect("collect 100k");

            assert_eq!(
                collect_id_note_rows(&batches),
                fixture.expected[..10],
                "{label} must return exact 10 rows with resolved LOBs from 100k-page table"
            );
            assert_eq!(budget.stats().in_use, 0);
        }
    }

    fn wrap_mtf_as_v2_zstd(mtf: &[u8]) -> Vec<u8> {
        use ruzstd::encoding::{CompressionLevel, compress_to_vec};

        let mut v2_zstd = vec![0u8; MSSQLBAK_HEADER_SIZE];
        v2_zstd[0..8].copy_from_slice(b"MSSQLBAK");
        v2_zstd[8..12].copy_from_slice(&2u32.to_le_bytes());
        v2_zstd[12..16].copy_from_slice(&4u32.to_le_bytes()); // ZSTD
        for chunk in mtf.chunks(64 * 1024) {
            let mut padded = chunk.to_vec();
            padded.resize(padded.len().next_multiple_of(512), 0);
            let comp = compress_to_vec(padded.as_slice(), CompressionLevel::Fastest);
            let sectors = u32::try_from(padded.len() / 512).expect("sectors");
            let comp_len = u32::try_from(comp.len()).expect("comp_len");
            let w0 = 0x21u32 | (sectors << 8) | (comp_len << 16);
            v2_zstd.extend_from_slice(&w0.to_le_bytes());
            v2_zstd.extend_from_slice(&[0u8; CHUNK_HEADER_SIZE - 4]);
            v2_zstd.extend_from_slice(&comp);
        }
        v2_zstd.extend_from_slice(&0x24u32.to_le_bytes());
        let rem = v2_zstd.len() % 4096;
        if rem != 0 {
            v2_zstd.resize(v2_zstd.len() + (4096 - rem), 0);
        }
        v2_zstd
    }

    #[tokio::test]
    async fn streaming_v2_reuses_window_and_comp_scratch_buffers_across_windows() {
        let fixture = build_spaced_lob_fixture(12, 2, 8, 128);
        let v2_zstd = wrap_mtf_as_v2_zstd(&fixture.mtf);

        let source_handle = MssqlBakSource::from_bytes(v2_zstd.clone());
        let meta_ctx = Ctx::new(
            RunId::new("streaming-v2-buf-reuse"),
            Arc::new(ByteBudget::new(16 * 1024 * 1024).expect("budget")),
            CancellationToken::new(),
        );
        let meta = source_handle
            .ensure_metadata(&meta_ctx)
            .await
            .expect("ensure_metadata");
        let sel = Selection::new(
            fixture.table_id.clone(),
            Projection::for_table(&fixture.table_id, vec!["id".to_owned(), "note".to_owned()])
                .expect("projection"),
        );

        // Budget = 512 KiB yields multiple chunk windows with headroom to retain both
        // `window_buf` and `comp_scratch` across consecutive windows.
        let budget = Arc::new(ByteBudget::new(512 * 1024).expect("budget"));
        let (tx, mut rx) = mpsc::channel(64);
        let (mut decode_ctx, allowed_lob_aus) = build_test_selective_decode_ctx(
            &meta,
            &sel,
            Arc::clone(&budget),
            CancellationToken::new(),
            tx,
            DEFAULT_TARGET_BATCH_BYTES,
            64,
        );
        let reader_bytes: Arc<[u8]> = Arc::from(v2_zstd);
        let meta_ref = Arc::clone(&meta);

        let (windows_run, win_reuses, comp_reuses) = tokio::task::spawn_blocking(move || {
            let reader = BakReader::from_bytes(reader_bytes);
            let bounds = resolve_streaming_v2_bounds(&meta_ref.container, None).expect("bounds");
            let mut src = StreamingV2Source::new(
                &reader,
                &meta_ref,
                bounds,
                allowed_lob_aus,
                MAX_TOTAL_UNCOMPRESSED_BYTES,
                &decode_ctx,
            )
            .expect("StreamingV2Source::new");

            let mut windows = 0usize;
            let mut prev_win_ptr: Option<*const u8> = None;
            let mut prev_comp_ptr: Option<*const u8> = None;
            let mut win_ptr_reuses = 0usize;
            let mut comp_ptr_reuses = 0usize;

            while src.has_more() {
                let outcome = src.decode_next_window(&mut decode_ctx).expect("decode");
                assert!(matches!(outcome, WindowOutcome::Continue));
                if src.window_scratch.window_buf_capacity() == 0 {
                    continue;
                }
                windows += 1;
                let expected_permit = src
                    .window_scratch
                    .window_buf_capacity()
                    .saturating_add(src.window_scratch.comp_scratch_capacity());
                assert_eq!(src.window_scratch.permit_bytes(), expected_permit);

                let wp = src.window_scratch.window_buf_ptr();
                let cp = src.window_scratch.comp_scratch_ptr();
                assert!(src.window_scratch.comp_scratch_capacity() > 0);
                win_ptr_reuses += usize::from(prev_win_ptr == Some(wp));
                comp_ptr_reuses += usize::from(prev_comp_ptr == Some(cp));
                prev_win_ptr = Some(wp);
                prev_comp_ptr = Some(cp);
            }

            src.release_persistent_permits();
            assert_eq!(src.window_scratch.permit_bytes(), 0);
            assert_eq!(src.window_scratch.window_buf_capacity(), 0);
            assert_eq!(src.window_scratch.comp_scratch_capacity(), 0);
            decode_ctx.flush_final_batch().expect("flush");
            (windows, win_ptr_reuses, comp_ptr_reuses)
        })
        .await
        .expect("join v2 reuse task");

        let mut batches = Vec::new();
        while let Ok(res) = rx.try_recv() {
            batches.push(res.expect("batch").0);
        }
        assert!(
            windows_run >= 3,
            "expected >= 3 V2 windows, got {windows_run}"
        );
        assert!(
            win_reuses >= windows_run / 2,
            "expected stable window_buf pointer across V2 windows ({win_reuses}/{windows_run})"
        );
        assert!(
            comp_reuses >= 1,
            "expected comp_scratch pointer reuse across V2 windows ({comp_reuses}/{windows_run})"
        );
        assert_eq!(collect_id_note_rows(&batches), fixture.expected);
        assert_eq!(budget.stats().in_use, 0);
    }

    #[tokio::test]
    async fn streaming_uncompressed_reuses_window_buffer_across_windows() {
        let fixture = build_spaced_lob_fixture(6, 2, 8, 48);
        let source_handle = MssqlBakSource::from_bytes(fixture.mtf.clone());
        let meta_ctx = Ctx::new(
            RunId::new("streaming-mtf-buf-reuse"),
            Arc::new(ByteBudget::new(8 * 1024 * 1024).expect("budget")),
            CancellationToken::new(),
        );
        let meta = source_handle
            .ensure_metadata(&meta_ctx)
            .await
            .expect("ensure_metadata");
        let sel = Selection::new(
            fixture.table_id.clone(),
            Projection::for_table(&fixture.table_id, vec!["id".to_owned(), "note".to_owned()])
                .expect("projection"),
        );

        // Budget = 64 KiB forces multiple windows (including a shorter trailing window).
        let budget = Arc::new(ByteBudget::new(64 * 1024).expect("budget"));
        let (tx, mut rx) = mpsc::channel(64);
        let (mut decode_ctx, allowed_lob_aus) = build_test_selective_decode_ctx(
            &meta,
            &sel,
            Arc::clone(&budget),
            CancellationToken::new(),
            tx,
            DEFAULT_TARGET_BATCH_BYTES,
            64,
        );
        let reader_bytes: Arc<[u8]> = Arc::from(fixture.mtf.clone());
        let meta_ref = Arc::clone(&meta);

        let (windows_run, ptr_reuses) = tokio::task::spawn_blocking(move || {
            let reader = BakReader::from_bytes(reader_bytes);
            let mut src = StreamingUncompressedSource::new(
                &reader,
                &meta_ref,
                0,
                meta_ref.container.total_uncompressed_bytes,
                allowed_lob_aus,
                &decode_ctx,
            )
            .expect("StreamingUncompressedSource::new");

            let mut windows = 0usize;
            let mut prev_ptr: Option<*const u8> = None;
            let mut reuses = 0usize;

            while src.has_more() {
                let outcome = src.decode_next_window(&mut decode_ctx).expect("decode");
                assert!(matches!(outcome, WindowOutcome::Continue));
                windows += 1;
                assert!(src.window_buf.capacity() > 0);
                assert_eq!(src.window_buf.permit_bytes(), src.window_buf.capacity());

                let ptr = src.window_buf.buf_ptr();
                if prev_ptr == Some(ptr) {
                    reuses += 1;
                }
                prev_ptr = Some(ptr);
            }

            src.release_persistent_permits();
            assert_eq!(src.window_buf.permit_bytes(), 0);
            assert_eq!(src.window_buf.capacity(), 0);
            decode_ctx.flush_final_batch().expect("flush");
            (windows, reuses)
        })
        .await
        .expect("join mtf reuse task");

        let mut batches = Vec::new();
        while let Ok(res) = rx.try_recv() {
            batches.push(res.expect("batch").0);
        }
        assert!(
            windows_run >= 3,
            "expected >= 3 uncompressed windows, got {windows_run}"
        );
        assert_eq!(
            ptr_reuses,
            windows_run - 1,
            "expected identical window_buf pointer across all {windows_run} uncompressed windows"
        );
        assert_eq!(collect_id_note_rows(&batches), fixture.expected);
        assert_eq!(budget.stats().in_use, 0);
    }

    #[tokio::test]
    async fn streaming_v2_releases_window_buffers_on_need_blocking_send() {
        let fixture = build_spaced_lob_fixture(6, 4, 4, 64);
        let sel = Selection::new(
            fixture.table_id.clone(),
            Projection::for_table(&fixture.table_id, vec!["id".to_owned(), "note".to_owned()])
                .expect("projection"),
        );

        let source_handle = MssqlBakSource::from_bytes(fixture.v2.clone());
        let meta_ctx = Ctx::new(
            RunId::new("streaming-v2-blocking-send"),
            Arc::new(ByteBudget::new(16 * 1024 * 1024).expect("budget")),
            CancellationToken::new(),
        );
        let meta = source_handle
            .ensure_metadata(&meta_ctx)
            .await
            .expect("v2 meta");
        let min_chunk_peak = meta
            .v2_max_chunk_uncomp
            .saturating_add(meta.v2_max_comp_payload)
            .saturating_add(meta.v2_max_chunk_uncomp);
        let tight_cap = min_chunk_peak.max(208 * 1024 + 512);
        let budget = Arc::new(ByteBudget::new(tight_cap).expect("budget"));
        let (tx, mut rx) = mpsc::channel(16);
        let (mut decode_ctx, allowed_lob_aus) = build_test_selective_decode_ctx(
            &meta,
            &sel,
            Arc::clone(&budget),
            CancellationToken::new(),
            tx,
            1,
            16,
        );
        let reader_bytes: Arc<[u8]> = Arc::from(fixture.v2.clone());
        let meta_ref = Arc::clone(&meta);

        let drain_handle = tokio::spawn(async move {
            let mut batches = Vec::new();
            while let Some(item) = rx.recv().await {
                let (b, permit) = item.expect("batch");
                drop(permit);
                batches.push(b);
            }
            batches
        });

        let producer = tokio::task::spawn_blocking(move || {
            let reader = BakReader::from_bytes(reader_bytes);
            let bounds = resolve_streaming_v2_bounds(&meta_ref.container, None).expect("bounds");
            let mut src = StreamingV2Source::new(
                &reader,
                &meta_ref,
                bounds,
                allowed_lob_aus,
                MAX_TOTAL_UNCOMPRESSED_BYTES,
                &decode_ctx,
            )
            .expect("StreamingV2Source::new");

            let mut blocking_sends = 0usize;
            while src.has_more() {
                match src.decode_next_window(&mut decode_ctx).expect("decode") {
                    WindowOutcome::Continue => {}
                    WindowOutcome::ReceiverClosed => break,
                    WindowOutcome::NeedBlockingSend(batch) => {
                        blocking_sends += 1;
                        assert_eq!(src.window_scratch.permit_bytes(), 0);
                        assert_eq!(src.window_scratch.window_buf_capacity(), 0);
                        assert_eq!(src.window_scratch.comp_scratch_capacity(), 0);
                        src.release_persistent_permits();
                        assert!(src.lob_resolver.is_none());
                        assert!(decode_ctx.send_batch_blocking(batch).expect("send"));
                    }
                }
            }
            src.release_persistent_permits();
            assert_eq!(src.window_scratch.permit_bytes(), 0);
            decode_ctx.flush_final_batch().expect("flush");
            blocking_sends
        });

        let blocking_sends = producer.await.expect("join v2 producer");
        let batches = drain_handle.await.expect("join v2 drain");
        assert!(
            blocking_sends >= 1,
            "expected >= 1 NeedBlockingSend in StreamingV2Source"
        );
        assert_eq!(collect_id_note_rows(&batches), fixture.expected);
        assert_eq!(budget.stats().in_use, 0);
    }

    #[tokio::test]
    async fn streaming_uncompressed_releases_window_buffers_on_need_blocking_send() {
        let fixture = build_spaced_lob_fixture(6, 4, 4, 64);
        let sel = Selection::new(
            fixture.table_id.clone(),
            Projection::for_table(&fixture.table_id, vec!["id".to_owned(), "note".to_owned()])
                .expect("projection"),
        );

        let source_handle = MssqlBakSource::from_bytes(fixture.mtf.clone());
        let meta_ctx = Ctx::new(
            RunId::new("streaming-mtf-blocking-send"),
            Arc::new(ByteBudget::new(8 * 1024 * 1024).expect("budget")),
            CancellationToken::new(),
        );
        let meta = source_handle
            .ensure_metadata(&meta_ctx)
            .await
            .expect("mtf meta");
        let budget = Arc::new(ByteBudget::new(2 * PAGE_SIZE + 256).expect("budget"));
        let (tx, mut rx) = mpsc::channel(16);
        let (mut decode_ctx, allowed_lob_aus) = build_test_selective_decode_ctx(
            &meta,
            &sel,
            Arc::clone(&budget),
            CancellationToken::new(),
            tx,
            1,
            16,
        );
        let reader_bytes: Arc<[u8]> = Arc::from(fixture.mtf.clone());
        let meta_ref = Arc::clone(&meta);

        let drain_handle = tokio::spawn(async move {
            let mut batches = Vec::new();
            while let Some(item) = rx.recv().await {
                let (b, permit) = item.expect("batch");
                drop(permit);
                batches.push(b);
            }
            batches
        });

        let producer = tokio::task::spawn_blocking(move || {
            let reader = BakReader::from_bytes(reader_bytes);
            let mut src = StreamingUncompressedSource::new(
                &reader,
                &meta_ref,
                0,
                meta_ref.container.total_uncompressed_bytes,
                allowed_lob_aus,
                &decode_ctx,
            )
            .expect("StreamingUncompressedSource::new");

            let mut blocking_sends = 0usize;
            while src.has_more() {
                match src.decode_next_window(&mut decode_ctx).expect("decode") {
                    WindowOutcome::Continue => {}
                    WindowOutcome::ReceiverClosed => break,
                    WindowOutcome::NeedBlockingSend(batch) => {
                        blocking_sends += 1;
                        assert_eq!(src.window_buf.permit_bytes(), 0);
                        assert_eq!(src.window_buf.capacity(), 0);
                        src.release_persistent_permits();
                        assert!(src.lob_resolver.is_none());
                        assert!(decode_ctx.send_batch_blocking(batch).expect("send"));
                    }
                }
            }
            src.release_persistent_permits();
            assert_eq!(src.window_buf.permit_bytes(), 0);
            decode_ctx.flush_final_batch().expect("flush");
            blocking_sends
        });

        let blocking_sends = producer.await.expect("join mtf producer");
        let batches = drain_handle.await.expect("join mtf drain");
        assert!(
            blocking_sends >= 1,
            "expected >= 1 NeedBlockingSend in StreamingUncompressedSource"
        );
        assert_eq!(collect_id_note_rows(&batches), fixture.expected);
        assert_eq!(budget.stats().in_use, 0);
    }

    #[test]
    #[expect(clippy::too_many_lines)]
    fn metadata_scan_accumulator_caps_sample_prefix_filters_dedups_and_shrinks() {
        let obj_id = 810_i32;
        let hobt_id = 810_000_u64;
        let inrow_au_obj = 810_i32;
        let inrow_auid = u64::from(inrow_au_obj.cast_unsigned()) << 16;
        let own_lob_au_obj = 811_i32;
        let own_lob_auid = u64::from(own_lob_au_obj.cast_unsigned()) << 16;
        let foreign_data_au_obj = 950_i32;
        let foreign_lob_au_obj = 951_i32;

        let catalog_pages =
            build_four_mode_catalog_pages(obj_id, hobt_id, inrow_auid, own_lob_auid);
        let budget = Arc::new(ByteBudget::new(8 * 1024 * 1024).expect("budget"));
        let mut acc = MetadataScanAccumulator::new(Arc::clone(&budget));
        let mut off = 0u64;

        for p in &catalog_pages {
            let _ = acc.observe_page(off, p).expect("observe catalog");
            off += PAGE_SIZE as u64;
        }

        // Emit more leaf data pages than DEFAULT_SAMPLE_PREFIX_PAGES_PER_AU for the table AU,
        // plus foreign-AU data pages that must be filtered out in `finish()`.
        let total_table_pages = DEFAULT_SAMPLE_PREFIX_PAGES_PER_AU + 30;
        let mut expected_prefix = Vec::with_capacity(DEFAULT_SAMPLE_PREFIX_PAGES_PER_AU);
        for i in 0..total_table_pages {
            let page_id = 100 + i32::try_from(i).expect("i32");
            let page = build_test_data_page_with_lob_ptr(page_id, inrow_au_obj, page_id, 500, 10);
            if i < DEFAULT_SAMPLE_PREFIX_PAGES_PER_AU {
                expected_prefix.push(off);
            }
            let _ = acc.observe_page(off, &page).expect("observe table data");
            off += PAGE_SIZE as u64;
        }
        for i in 0..10 {
            let page_id = 1000 + i;
            let page =
                build_test_data_page_with_lob_ptr(page_id, foreign_data_au_obj, page_id, 500, 10);
            let _ = acc.observe_page(off, &page).expect("observe foreign data");
            off += PAGE_SIZE as u64;
        }

        // Emit duplicate own-AU LOB pages (last-writer-wins) and foreign-AU LOB pages.
        let lob_first = build_test_lob_page_raw(500, own_lob_au_obj, "first-version");
        let lob_second = build_test_lob_page_raw(500, own_lob_au_obj, "second-version");
        let lob_other = build_test_lob_page_raw(499, own_lob_au_obj, "earlier-pid");
        let lob_foreign = build_test_lob_page_raw(501, foreign_lob_au_obj, "foreign-lob");

        let _ = acc
            .observe_page(off, &lob_first)
            .expect("observe lob first");
        off += PAGE_SIZE as u64;
        let second_off = off;
        let _ = acc
            .observe_page(off, &lob_second)
            .expect("observe lob second");
        off += PAGE_SIZE as u64;
        let other_off = off;
        let _ = acc
            .observe_page(off, &lob_other)
            .expect("observe lob other");
        off += PAGE_SIZE as u64;
        let _ = acc
            .observe_page(off, &lob_foreign)
            .expect("observe lob foreign");

        assert!(
            acc.permit_bytes() > 0,
            "accumulator must hold ByteBudget permits during scan"
        );

        let container = BakContainer {
            format: ContainerFormat::MtfUncompressed,
            chunks: Vec::new(),
            seek_index: Vec::new(),
            total_uncompressed_bytes: off + PAGE_SIZE as u64,
        };
        let meta = acc.finish(container).expect("finish");
        assert_eq!(
            budget.stats().in_use,
            0,
            "all metadata scan permits must release after finish()"
        );

        // Verify per-AU cap, truncation flag, relevant_aus filtering, and shrink_to_fit.
        assert_eq!(meta.data_page_offsets_by_au.len(), 1);
        let entry = meta
            .data_page_offsets_by_au
            .get(&inrow_auid)
            .expect("table AU entry");
        assert_eq!(entry.offsets, expected_prefix);
        assert!(entry.truncated);
        assert_eq!(entry.offsets.capacity(), entry.offsets.len());

        // Verify compact sorted LOB index filtering, last-writer-wins dedup, and shrink_to_fit.
        assert_eq!(meta.lob_page_locations.len(), 2);
        assert_eq!(
            meta.lob_page_locations.capacity(),
            meta.lob_page_locations.len()
        );
        assert_eq!(
            meta.lob_page_locations[0],
            (
                PageId::new(1, 499),
                LobPageLocation {
                    au_id: own_lob_auid,
                    mtf_offset: other_off,
                }
            )
        );
        assert_eq!(
            meta.lob_page_locations[1],
            (
                PageId::new(1, 500),
                LobPageLocation {
                    au_id: own_lob_auid,
                    mtf_offset: second_off,
                }
            )
        );
        assert!(meta.lob_page_location(PageId::new(1, 501)).is_none());
    }

    #[tokio::test]
    #[expect(clippy::too_many_lines)]
    async fn sample_beyond_per_au_prefix_cap_returns_exact_rows_with_and_without_iam() {
        use futures::TryStreamExt as _;

        // Part A: Backup WITH IAM pages (exercises AllocationIndex selective continuation).
        let num_pages = DEFAULT_SAMPLE_PREFIX_PAGES_PER_AU + 16;
        let fixture = build_spaced_lob_fixture(num_pages, 2, 0, 128);
        let projection =
            Projection::for_table(&fixture.table_id, vec!["id".to_owned(), "note".to_owned()])
                .expect("projection");

        for (label, raw) in [("iam-uncompressed", fixture.mtf), ("iam-v2", fixture.v2)] {
            let source = MssqlBakSource::from_bytes(raw);
            let budget = Arc::new(ByteBudget::new(16 * 1024 * 1024).expect("budget"));
            let ctx = Ctx::new(
                RunId::new("sample-beyond-prefix-iam"),
                Arc::clone(&budget),
                CancellationToken::new(),
            );
            let meta = source.ensure_metadata(&ctx).await.expect("ensure_metadata");
            let primary_au = meta.discovered.layouts[&fixture.table_id].allocation_unit_ids[0];
            let entry = meta
                .data_page_offsets_by_au
                .get(&primary_au)
                .expect("primary AU");
            assert_eq!(entry.offsets.len(), DEFAULT_SAMPLE_PREFIX_PAGES_PER_AU);
            assert!(entry.truncated, "{label}: AU must be marked truncated");

            for max_rows in [150usize, num_pages * 2 + 10] {
                let batches: Vec<RecordBatch> = source
                    .sample(
                        &ctx,
                        SampleRequest {
                            table: fixture.table_id.clone(),
                            projection: projection.clone(),
                            max_rows,
                        },
                    )
                    .await
                    .expect("sample")
                    .try_collect()
                    .await
                    .unwrap_or_else(|e| panic!("{label} max_rows={max_rows} failed: {e:?}"));
                let expected_len = max_rows.min(fixture.expected.len());
                assert_eq!(
                    collect_id_note_rows(&batches),
                    fixture.expected[..expected_len],
                    "{label} max_rows={max_rows} must return exact rows beyond prefix cap"
                );
                assert_eq!(budget.stats().in_use, 0);
            }
        }

        // Part B: Backup WITHOUT IAM pages (exercises StreamingV2 / StreamingUncompressed fallback).
        let obj_id = 820_i32;
        let hobt_id = 820_000_u64;
        let inrow_au_obj = 820_i32;
        let inrow_auid = u64::from(inrow_au_obj.cast_unsigned()) << 16;
        let own_lob_au_obj = 821_i32;
        let own_lob_auid = u64::from(own_lob_au_obj.cast_unsigned()) << 16;
        let lob_payload = "no-iam-beyond-prefix-lob-payload";
        let lob_page = build_test_lob_page_raw(900, own_lob_au_obj, lob_payload);

        let no_iam_pages_count = DEFAULT_SAMPLE_PREFIX_PAGES_PER_AU + 12;
        let mut pages = build_four_mode_catalog_pages(obj_id, hobt_id, inrow_auid, own_lob_auid);
        let mut expected_rows = Vec::with_capacity(no_iam_pages_count);
        for i in 0..no_iam_pages_count {
            let row_id = i32::try_from(i + 1).expect("i32");
            let page_id = 50 + row_id;
            pages.push(build_test_data_page_with_lob_ptr(
                page_id,
                inrow_au_obj,
                row_id,
                900,
                lob_payload.len(),
            ));
            expected_rows.push((row_id, lob_payload.to_owned()));
        }
        pages.push(lob_page);
        let (no_iam_mtf, no_iam_v2) = test_wrap_pages_in_mtf_and_v2(&pages);

        let table_id = unbak_core::TableId::new("dbo", "items");
        let proj = Projection::for_table(&table_id, vec!["id".to_owned(), "note".to_owned()])
            .expect("projection");

        for (label, raw) in [
            ("no-iam-uncompressed", no_iam_mtf),
            ("no-iam-v2", no_iam_v2),
        ] {
            let source = MssqlBakSource::from_bytes(raw);
            let budget = Arc::new(ByteBudget::new(16 * 1024 * 1024).expect("budget"));
            let ctx = Ctx::new(
                RunId::new("sample-beyond-prefix-no-iam"),
                Arc::clone(&budget),
                CancellationToken::new(),
            );
            let meta = source.ensure_metadata(&ctx).await.expect("ensure_metadata");
            assert_eq!(meta.alloc_index.iam_pages().len(), 0);
            assert!(
                meta.data_page_offsets_by_au[&inrow_auid].truncated,
                "{label}: AU must be marked truncated"
            );

            let batches: Vec<RecordBatch> = source
                .sample(
                    &ctx,
                    SampleRequest {
                        table: table_id.clone(),
                        projection: proj.clone(),
                        max_rows: no_iam_pages_count,
                    },
                )
                .await
                .expect("sample")
                .try_collect()
                .await
                .unwrap_or_else(|e| panic!("{label} sample failed: {e:?}"));
            assert_eq!(
                collect_id_note_rows(&batches),
                expected_rows,
                "{label} must return all rows in MTF order via streaming fallback"
            );
            assert_eq!(budget.stats().in_use, 0);
        }
    }

    #[tokio::test]
    async fn metadata_scan_enforces_byte_budget_on_lob_heavy_and_data_heavy_backups() {
        let obj_id = 830_i32;
        let hobt_id = 830_000_u64;
        let inrow_au_obj = 830_i32;
        let inrow_auid = u64::from(inrow_au_obj.cast_unsigned()) << 16;
        let own_lob_au_obj = 831_i32;
        let own_lob_auid = u64::from(own_lob_au_obj.cast_unsigned()) << 16;

        // 1. LOB-heavy backup: 2,000 TextMix pages -> >96 KiB combined metadata index.
        let mut lob_heavy_pages =
            build_four_mode_catalog_pages(obj_id, hobt_id, inrow_auid, own_lob_auid);
        for i in 0..2_000i32 {
            lob_heavy_pages.push(build_test_lob_page_raw(1_000 + i, own_lob_au_obj, "lob"));
        }
        let (lob_mtf, lob_v2) = test_wrap_pages_in_mtf_and_v2(&lob_heavy_pages);

        // 2. Data-heavy (many-AU) backup: 1,500 distinct leaf Data AUs -> >192 KiB sample metadata.
        let mut data_heavy_pages =
            build_four_mode_catalog_pages(obj_id, hobt_id, inrow_auid, own_lob_auid);
        for i in 0..1_500i32 {
            let au_obj = 10_000 + i;
            data_heavy_pages.push(build_test_data_page_with_lob_ptr(
                2_000 + i,
                au_obj,
                i,
                999,
                3,
            ));
        }
        let (data_mtf, data_v2) = test_wrap_pages_in_mtf_and_v2(&data_heavy_pages);

        // Tight budgets: large enough for a single window, too small for accumulated metadata.
        let cases: [(&str, Vec<u8>, usize); 4] = [
            ("lob-heavy-mtf", lob_mtf, 96 * 1024),
            ("lob-heavy-v2", lob_v2, 160 * 1024),
            ("data-heavy-mtf", data_mtf, 128 * 1024),
            ("data-heavy-v2", data_v2, 224 * 1024),
        ];

        for (label, raw, tight_cap) in cases {
            let source = MssqlBakSource::from_bytes(raw);
            let budget = Arc::new(ByteBudget::new(tight_cap).expect("budget"));
            let ctx = Ctx::new(
                RunId::new(label),
                Arc::clone(&budget),
                CancellationToken::new(),
            );
            let err = source
                .discover(&ctx)
                .await
                .expect_err(&format!("{label} must fail with BudgetExceeded"));
            assert!(
                matches!(err, CoreError::BudgetExceeded { .. }),
                "{label}: expected CoreError::BudgetExceeded, got {err:?}"
            );
            assert_eq!(
                budget.stats().in_use,
                0,
                "{label}: budget must have zero leaked permits on BudgetExceeded"
            );
        }

        // 3. Direct observe_page enforcement without pre-reservation.
        for is_lob in [false, true] {
            let budget = Arc::new(ByteBudget::new(1024).expect("budget"));
            let mut acc = MetadataScanAccumulator::new(Arc::clone(&budget));
            let mut failed_with_budget = false;
            for i in 0..200i32 {
                let page = if is_lob {
                    build_test_lob_page_raw(10 + i, own_lob_au_obj, "x")
                } else {
                    build_test_data_page_with_lob_ptr(10 + i, 20_000 + i, i, 999, 1)
                };
                match acc.observe_page(u64::try_from(i).expect("u64") * (PAGE_SIZE as u64), &page) {
                    Ok(_) => {}
                    Err(BakError::Core(CoreError::BudgetExceeded { .. })) => {
                        failed_with_budget = true;
                        break;
                    }
                    Err(other) => panic!("unexpected error (is_lob={is_lob}): {other:?}"),
                }
            }
            assert!(
                failed_with_budget,
                "direct observe_page (is_lob={is_lob}) must fail with BudgetExceeded"
            );
            drop(acc);
            assert_eq!(budget.stats().in_use, 0);
        }
    }

    #[tokio::test]
    async fn lazy_lob_resolver_rejects_foreign_au_before_io_with_sorted_index() {
        let obj_id = 840_i32;
        let hobt_id = 840_000_u64;
        let inrow_au_obj = 840_i32;
        let inrow_auid = u64::from(inrow_au_obj.cast_unsigned()) << 16;
        let own_lob_au_obj = 841_i32;
        let own_lob_auid = u64::from(own_lob_au_obj.cast_unsigned()) << 16;
        let foreign_lob_au_obj = 842_i32;
        let foreign_lob_auid = u64::from(foreign_lob_au_obj.cast_unsigned()) << 16;

        let mut pages = build_four_mode_catalog_pages(obj_id, hobt_id, inrow_auid, own_lob_auid);
        pages.push(build_test_lob_page_raw(300, own_lob_au_obj, "own-lob"));
        pages.push(build_test_lob_page_raw(
            301,
            foreign_lob_au_obj,
            "foreign-lob",
        ));
        let (mtf, v2) = test_wrap_pages_in_mtf_and_v2(&pages);

        for (label, raw) in [("uncompressed", mtf), ("v2", v2)] {
            let source = MssqlBakSource::from_bytes(raw.clone());
            let budget = Arc::new(ByteBudget::new(8 * 1024 * 1024).expect("budget"));
            let ctx = Ctx::new(
                RunId::new("lob-pre-io-check"),
                Arc::clone(&budget),
                CancellationToken::new(),
            );
            let base_meta = source.ensure_metadata(&ctx).await.expect("meta");

            // Inject the foreign LOB entry into the sorted index to verify pre-I/O AU rejection
            // even when the foreign AU is present in `CachedBackupMetadata::lob_page_locations`
            // (e.g., owned by another user table in the same backup).
            let mut lob_locs = base_meta.lob_page_locations.clone();
            lob_locs.push((
                PageId::new(1, 301),
                LobPageLocation {
                    au_id: foreign_lob_auid,
                    mtf_offset: PAGE_SIZE as u64,
                },
            ));
            sort_and_dedup_lob_locations_last_writer_wins(&mut lob_locs);
            let meta = CachedBackupMetadata {
                container: base_meta.container.clone(),
                discovered: base_meta.discovered.clone(),
                alloc_index: base_meta.alloc_index.clone(),
                mqda_spans: base_meta.mqda_spans.clone(),
                data_page_offsets_by_au: base_meta.data_page_offsets_by_au.clone(),
                lob_page_locations: lob_locs,
                v2_max_comp_payload: base_meta.v2_max_comp_payload,
                v2_max_chunk_uncomp: base_meta.v2_max_chunk_uncomp,
                v2_total_compressed_bytes: base_meta.v2_total_compressed_bytes,
                fuzzy_report: base_meta.fuzzy_report.clone(),
            };

            let reader = BakReader::from_bytes(Arc::from(raw.as_slice()));
            let allowed: Arc<HashSet<u64>> = Arc::new(HashSet::from([own_lob_auid]));
            let lob_cache_bytes = PAGE_SIZE * 2;
            let permit_bytes = lob_cache_bytes.saturating_add(meta.v2_lob_decomp_scratch_bytes());
            let permit = budget.try_acquire(permit_bytes).expect("acq").expect("p");
            let mut resolver = LazyLobResolver::new(
                &reader,
                &meta,
                allowed,
                CancellationToken::new(),
                lob_cache_bytes,
                MAX_TOTAL_UNCOMPRESSED_BYTES,
                permit,
            );

            // Foreign AU must be rejected BEFORE any disk read or chunk decompression.
            let err = resolver
                .fetch_page_with_window(
                    LobAddress {
                        file_id: 1,
                        page_id: 301,
                        slot: 0,
                    },
                    None,
                )
                .expect_err("foreign AU LOB must be rejected");
            assert!(
                matches!(err, BakError::InvalidLob { .. }),
                "{label}: expected InvalidLob, got {err:?}"
            );
            assert_eq!(
                resolver.stats.bytes_read, 0,
                "{label}: zero I/O before AU check"
            );
            assert_eq!(resolver.stats.pages_read, 0, "{label}: zero pages read");
            assert_eq!(
                resolver.stats.chunks_decompressed, 0,
                "{label}: zero chunks decompressed"
            );

            // Own AU resolves cleanly from the sorted index.
            let page_bytes = resolver
                .fetch_page_with_window(
                    LobAddress {
                        file_id: 1,
                        page_id: 300,
                        slot: 0,
                    },
                    None,
                )
                .expect("own LOB resolves");
            assert_eq!(page_bytes.len(), PAGE_SIZE);
            assert_eq!(resolver.stats.pages_read, 1);

            drop(resolver);
            assert_eq!(budget.stats().in_use, 0);
        }
    }

    #[tokio::test]
    async fn lazy_lob_in_window_fetch_is_zero_copy_preserves_lru_and_skips_pages_read() {
        let (obj_id, hobt_id, inrow_au_obj, own_lob_au_obj) =
            (845_i32, 845_000_u64, 845_i32, 846_i32);
        let inrow_auid = u64::from(inrow_au_obj.cast_unsigned()) << 16;
        let own_lob_auid = u64::from(own_lob_au_obj.cast_unsigned()) << 16;

        let lob_page_300 = build_test_lob_page_raw(300, own_lob_au_obj, "out-of-window-lob");
        let lob_page_301 = build_test_lob_page_raw(301, own_lob_au_obj, "in-window-lob");
        let mut pages = build_four_mode_catalog_pages(obj_id, hobt_id, inrow_auid, own_lob_auid);
        pages.extend_from_slice(&[lob_page_300, lob_page_301]);
        let (mtf, v2) = test_wrap_pages_in_mtf_and_v2(&pages);
        let addr_300 = LobAddress {
            file_id: 1,
            page_id: 300,
            slot: 0,
        };
        let addr_301 = LobAddress {
            file_id: 1,
            page_id: 301,
            slot: 0,
        };

        for (label, raw) in [("uncompressed", mtf), ("v2", v2)] {
            let source = MssqlBakSource::from_bytes(raw.clone());
            let budget = Arc::new(ByteBudget::new(8 * 1024 * 1024).expect("budget"));
            let ctx = Ctx::new(
                RunId::new("lob-in-window-zero-copy"),
                Arc::clone(&budget),
                CancellationToken::new(),
            );
            let meta = source.ensure_metadata(&ctx).await.expect("meta");
            let loc_301 = meta
                .lob_page_location(PageId::new(1, 301))
                .expect("lob 301 indexed");

            let reader = BakReader::from_bytes(Arc::from(raw.as_slice()));
            let allowed = Arc::new(HashSet::from([own_lob_auid]));
            // 1-page LRU cache so any accidental insert of an in-window page evicts page 300.
            let permit_bytes = PAGE_SIZE.saturating_add(meta.v2_lob_decomp_scratch_bytes());
            let permit = budget.try_acquire(permit_bytes).expect("acq").expect("p");
            let mut resolver = LazyLobResolver::new(
                &reader,
                &meta,
                allowed,
                CancellationToken::new(),
                PAGE_SIZE,
                MAX_TOTAL_UNCOMPRESSED_BYTES,
                permit,
            );

            // 1. Fetch page 300 out-of-window so it populates the 1-page LRU cache.
            let fetched_300 = resolver
                .fetch_page_with_window(addr_300, None)
                .expect("fetch out-of-window lob 300");
            assert_eq!(fetched_300, lob_page_300.as_slice(), "{label}");
            assert_eq!(resolver.stats.pages_read, 1, "{label}");
            assert_eq!(resolver.stats.cache_hits, 0, "{label}");
            let bytes_read_after_300 = resolver.stats.bytes_read;
            assert!(resolver.cache.contains_key((1, 300)), "{label}");

            // 2. Fetch page 301 from active_window: zero-copy, no pages_read increment, no eviction.
            let window_buf = lob_page_301;
            let window = ActiveWindowSlice::Buffer {
                base_off: loc_301.mtf_offset,
                buf: &window_buf,
            };
            let fetched_301 = resolver
                .fetch_page_with_window(addr_301, Some(window))
                .expect("fetch in-window lob 301");
            assert_eq!(fetched_301, lob_page_301.as_slice(), "{label}");
            assert!(
                std::ptr::eq(fetched_301.as_ptr(), window_buf.as_ptr()),
                "{label}: in-window LOB page must be returned zero-copy from active_window"
            );
            assert_eq!(resolver.stats.pages_read, 1, "{label}");
            assert_eq!(resolver.stats.bytes_read, bytes_read_after_300, "{label}");
            assert_eq!(resolver.stats.cache_hits, 0, "{label}");
            assert!(resolver.cache.contains_key((1, 300)), "{label}");
            assert!(!resolver.cache.contains_key((1, 301)), "{label}");
            assert_eq!(resolver.cache.len(), 1, "{label}");

            // 3. Subsequent fetch of page 300 hits the LRU cache via single-probe lookup.
            let hit_300 = resolver
                .fetch_page_with_window(addr_300, Some(window))
                .expect("cache hit for lob 300");
            assert_eq!(hit_300, lob_page_300.as_slice(), "{label}");
            assert_eq!(resolver.stats.cache_hits, 1, "{label}");
            assert_eq!(resolver.stats.pages_read, 1, "{label}");

            drop(resolver);
            assert_eq!(budget.stats().in_use, 0);
        }
    }

    #[tokio::test]
    async fn lazy_lob_in_window_fetch_still_rejects_zeroed_and_foreign_au_pages() {
        let obj_id = 847_i32;
        let hobt_id = 847_000_u64;
        let inrow_au_obj = 847_i32;
        let inrow_auid = u64::from(inrow_au_obj.cast_unsigned()) << 16;
        let own_lob_au_obj = 848_i32;
        let own_lob_auid = u64::from(own_lob_au_obj.cast_unsigned()) << 16;
        let foreign_lob_au_obj = 849_i32;

        let lob_page_300 = build_test_lob_page_raw(300, own_lob_au_obj, "own-lob");
        let mut pages = build_four_mode_catalog_pages(obj_id, hobt_id, inrow_auid, own_lob_auid);
        pages.push(lob_page_300);
        let (mtf, _v2) = test_wrap_pages_in_mtf_and_v2(&pages);

        let source = MssqlBakSource::from_bytes(mtf.clone());
        let budget = Arc::new(ByteBudget::new(8 * 1024 * 1024).expect("budget"));
        let ctx = Ctx::new(
            RunId::new("lob-in-window-validation"),
            Arc::clone(&budget),
            CancellationToken::new(),
        );
        let meta = source.ensure_metadata(&ctx).await.expect("meta");
        let loc_300 = meta
            .lob_page_location(PageId::new(1, 300))
            .expect("lob 300 indexed");

        let reader = BakReader::from_bytes(Arc::from(mtf.as_slice()));
        let allowed: Arc<HashSet<u64>> = Arc::new(HashSet::from([own_lob_auid]));
        let lob_cache_bytes = PAGE_SIZE;
        let permit = budget
            .try_acquire(lob_cache_bytes)
            .expect("acq")
            .expect("p");
        let mut resolver = LazyLobResolver::new(
            &reader,
            &meta,
            allowed,
            CancellationToken::new(),
            lob_cache_bytes,
            MAX_TOTAL_UNCOMPRESSED_BYTES,
            permit,
        );
        let addr_300 = LobAddress {
            file_id: 1,
            page_id: 300,
            slot: 0,
        };

        // Zeroed in-window page must be rejected.
        let zeroed_page = [0u8; PAGE_SIZE];
        let err_zeroed = resolver
            .fetch_page_with_window(
                addr_300,
                Some(ActiveWindowSlice::Buffer {
                    base_off: loc_300.mtf_offset,
                    buf: &zeroed_page,
                }),
            )
            .expect_err("zeroed in-window page must fail");
        assert!(matches!(
            err_zeroed,
            BakError::InvalidLob {
                detail: "referenced LOB/TextMix/TextTree page is zeroed",
                ..
            }
        ));

        // Foreign-AU in-window page (even when metadata index offset matches) must be rejected.
        let foreign_au_page = build_test_lob_page_raw(300, foreign_lob_au_obj, "foreign-hdr");
        let err_foreign = resolver
            .fetch_page_with_window(
                addr_300,
                Some(ActiveWindowSlice::Buffer {
                    base_off: loc_300.mtf_offset,
                    buf: &foreign_au_page,
                }),
            )
            .expect_err("foreign-AU in-window page must fail");
        assert!(matches!(
            err_foreign,
            BakError::InvalidLob {
                detail: "referenced LOB/TextMix/TextTree page header mismatch",
                ..
            }
        ));

        // Wrong page_id in-window page must be rejected.
        let wrong_pid_page = build_test_lob_page_raw(999, own_lob_au_obj, "wrong-pid");
        let err_pid = resolver
            .fetch_page_with_window(
                addr_300,
                Some(ActiveWindowSlice::Buffer {
                    base_off: loc_300.mtf_offset,
                    buf: &wrong_pid_page,
                }),
            )
            .expect_err("wrong page_id in-window page must fail");
        assert!(matches!(
            err_pid,
            BakError::InvalidLob {
                detail: "referenced LOB/TextMix/TextTree page header mismatch",
                ..
            }
        ));

        assert_eq!(resolver.stats.pages_read, 0);
        assert_eq!(resolver.stats.bytes_read, 0);
        assert_eq!(resolver.cache.len(), 0);

        drop(resolver);
        assert_eq!(budget.stats().in_use, 0);
    }

    #[test]
    fn retained_metadata_memory_is_bounded_for_large_synthetic_backup() {
        let obj_id = 850_i32;
        let hobt_id = 850_000_u64;
        let inrow_au_obj = 850_i32;
        let inrow_auid = u64::from(inrow_au_obj.cast_unsigned()) << 16;
        let own_lob_au_obj = 851_i32;
        let own_lob_auid = u64::from(own_lob_au_obj.cast_unsigned()) << 16;

        let catalog_pages =
            build_four_mode_catalog_pages(obj_id, hobt_id, inrow_auid, own_lob_auid);
        let budget = Arc::new(ByteBudget::new(16 * 1024 * 1024).expect("budget"));
        let mut acc = MetadataScanAccumulator::new(Arc::clone(&budget));
        let mut off = 0u64;

        for p in &catalog_pages {
            let _ = acc.observe_page(off, p).expect("observe catalog");
            off += PAGE_SIZE as u64;
        }

        let data_pages = 20_000usize;
        let lob_pages = 20_000usize;

        let mut data_page = build_test_data_page_with_lob_ptr(100, inrow_au_obj, 1, 50_000, 4);
        for i in 0..data_pages {
            let pid = 100 + i32::try_from(i).expect("i32");
            data_page[32..36].copy_from_slice(&pid.to_le_bytes());
            let _ = acc.observe_page(off, &data_page).expect("observe data");
            off += PAGE_SIZE as u64;
        }

        let mut lob_page = build_test_lob_page_raw(50_000, own_lob_au_obj, "lob");
        for i in 0..lob_pages {
            let pid = 50_000 + i32::try_from(i).expect("i32");
            lob_page[32..36].copy_from_slice(&pid.to_le_bytes());
            let _ = acc.observe_page(off, &lob_page).expect("observe lob");
            off += PAGE_SIZE as u64;
        }

        let container = BakContainer {
            format: ContainerFormat::MtfUncompressed,
            chunks: Vec::new(),
            seek_index: Vec::new(),
            total_uncompressed_bytes: off,
        };
        let meta = acc.finish(container).expect("finish");
        assert_eq!(budget.stats().in_use, 0);

        // Compare retained capacity against the old unbudgeted HashMap + unbounded Vec layout.
        let retained_sample_bytes = meta.data_page_offsets_by_au[&inrow_auid].offsets.capacity()
            * std::mem::size_of::<u64>();
        let old_unbounded_sample_bytes =
            data_pages.next_power_of_two() * std::mem::size_of::<u64>();

        let retained_lob_bytes =
            meta.lob_page_locations.capacity() * std::mem::size_of::<(PageId, LobPageLocation)>();
        let mut baseline_lob_map: HashMap<(i16, i32), LobPageLocation> = HashMap::new();
        for &(pid, loc) in &meta.lob_page_locations {
            baseline_lob_map.insert((pid.file_id, pid.page_id), loc);
        }
        // HashMap reserves power-of-two buckets (~capacity / 0.875) with key+value+1 control byte.
        let old_lob_hashmap_bytes = baseline_lob_map.capacity()
            * (std::mem::size_of::<((i16, i32), LobPageLocation)>() + 1);

        assert_eq!(
            retained_sample_bytes,
            DEFAULT_SAMPLE_PREFIX_PAGES_PER_AU * std::mem::size_of::<u64>()
        );
        assert!(
            retained_sample_bytes * 100 < old_unbounded_sample_bytes,
            "sample prefix ({retained_sample_bytes} B) must be >100x smaller than unbounded ({old_unbounded_sample_bytes} B)"
        );
        assert_eq!(
            retained_lob_bytes,
            lob_pages * std::mem::size_of::<(PageId, LobPageLocation)>()
        );
        assert!(
            retained_lob_bytes < old_lob_hashmap_bytes,
            "compact sorted LOB vec ({retained_lob_bytes} B) must be smaller than HashMap ({old_lob_hashmap_bytes} B)"
        );
    }

    #[test]
    #[expect(clippy::too_many_lines)]
    fn selective_plan_scratch_matches_reference_for_unsorted_multichunk_shrink_and_yield() {
        use crate::container::{CompressedChunkDesc, CompressionAlgorithm, ContainerFormat};

        // 8 chunks of 4096 B each -> every 8 KiB page spans 2 or 3 chunks.
        let chunk_lens = [4096usize, 4096, 4096, 4096, 4096, 4096, 4096, 4096];
        let mut off = 0u64;
        let chunks: Vec<CompressedChunkDesc> = chunk_lens
            .iter()
            .enumerate()
            .map(|(i, &len)| {
                let desc = CompressedChunkDesc {
                    index: i,
                    kind: ChunkKind::Compressed,
                    payload_offset: i * 512,
                    payload_len: 512,
                    uncompressed_offset: off,
                    uncompressed_len: len,
                };
                off += u64::try_from(len).expect("u64");
                desc
            })
            .collect();
        let container = BakContainer {
            format: ContainerFormat::MssqlBakV2 {
                version: 2,
                algorithm: CompressionAlgorithm::Xpress,
            },
            chunks,
            seek_index: Vec::new(),
            total_uncompressed_bytes: off,
        };

        // Unsorted, overlapping, multi-chunk spanning, and out-of-bounds page offsets.
        let page_offsets = [
            20_480u64, // chunks 5..7
            1u64,      // chunks 0..3 (3-chunk span)
            24_576u64, // chunks 6..8 (overlaps 5..7)
            99_999u64, // empty (out-of-bounds)
            8_192u64,  // chunks 2..4 (overlaps 0..3)
            16_384u64, // chunks 4..6 (bridges 0..4 and 5..8 into 0..8)
            4_096u64,  // chunks 1..3 (already covered)
        ];

        let mut hint = None;
        let pages: Vec<SelectiveTargetPage> = page_offsets
            .iter()
            .map(|&mtf_off| {
                let chunk_range =
                    match chunk_range_overlapping_page_with_hint(&container, mtf_off, hint) {
                        Some(r) => {
                            hint = r.end.checked_sub(1);
                            r
                        }
                        None => 0..0,
                    };
                assert_eq!(
                    chunk_range.clone().collect::<Vec<_>>(),
                    chunks_overlapping_page(&container, mtf_off)
                );
                SelectiveTargetPage {
                    mtf_off,
                    chunk_range,
                }
            })
            .collect();

        // 1) Greedy window accumulation matches reference HashSet step-by-step.
        let mut scratch = SelectivePlanScratch::default();
        let mut ref_seen = HashSet::new();
        for page in &pages {
            let expected_added: usize = page
                .chunk_range
                .clone()
                .filter(|c| !ref_seen.contains(c))
                .map(|c| container.chunks[c].uncompressed_len)
                .sum();
            let actual_added = scratch
                .uncovered_uncomp_bytes(&container, page.chunk_range.clone())
                .expect("uncovered");
            assert_eq!(actual_added, expected_added);
            scratch.insert_range(page.chunk_range.clone());
            for c in page.chunk_range.clone() {
                ref_seen.insert(c);
            }
            let flat: Vec<usize> = scratch.seen_runs.iter().flat_map(|&(s, e)| s..e).collect();
            let mut expected_sorted: Vec<usize> = ref_seen.iter().copied().collect();
            expected_sorted.sort_unstable();
            assert_eq!(flat, expected_sorted);
        }

        // 2) Shrink prefixes and backpressure yield suffixes match reference BTreeSet.
        for end in 1..=pages.len() {
            let ref_set: BTreeSet<usize> = pages[..end]
                .iter()
                .flat_map(|p| p.chunk_range.clone())
                .collect();
            let unique = scratch.collect_runs_from_pages(&pages[..end]);
            let actual: Vec<usize> = scratch
                .range_scratch
                .iter()
                .flat_map(|&(s, e)| s..e)
                .collect();
            assert_eq!(unique, ref_set.len());
            assert_eq!(actual, ref_set.into_iter().collect::<Vec<_>>());
        }
        for start in 0..page_offsets.len() {
            let ref_set: BTreeSet<usize> = page_offsets[start..]
                .iter()
                .flat_map(|&o| chunks_overlapping_page(&container, o))
                .collect();
            let unique = scratch.collect_runs_from_offsets(&container, &page_offsets[start..]);
            let actual: Vec<usize> = scratch
                .range_scratch
                .iter()
                .flat_map(|&(s, e)| s..e)
                .collect();
            assert_eq!(unique, ref_set.len());
            assert_eq!(actual, ref_set.into_iter().collect::<Vec<_>>());
        }
    }

    #[tokio::test]
    #[expect(clippy::too_many_lines)]
    async fn selective_and_sample_v2_reuse_pooled_run_buffers_and_release_on_yield_and_error() {
        let fixture = build_spaced_lob_fixture(12, 2, 8, 128);
        let source_handle = MssqlBakSource::from_bytes(fixture.v2.clone());
        let meta_ctx = Ctx::new(
            RunId::new("v2-run-pool-reuse-release"),
            Arc::new(ByteBudget::new(16 * 1024 * 1024).expect("budget")),
            CancellationToken::new(),
        );
        let meta = source_handle
            .ensure_metadata(&meta_ctx)
            .await
            .expect("ensure_metadata");
        let data_aus = meta.discovered.layouts[&fixture.table_id]
            .allocation_unit_ids
            .clone();
        let sel = Selection::new(
            fixture.table_id.clone(),
            Projection::for_table(&fixture.table_id, vec!["id".to_owned(), "note".to_owned()])
                .expect("projection"),
        );
        let v2_bytes: Arc<[u8]> = Arc::from(fixture.v2.clone());

        // 1) Uncontended SelectiveV2Source and SampleIndexedV2Source retain pooled run buffers
        //    across Continue windows and release them completely on release_persistent_permits.
        for is_sample in [false, true] {
            let budget = Arc::new(ByteBudget::new(1024 * 1024).expect("budget"));
            let (tx, mut rx) = mpsc::channel(32);
            let (mut decode_ctx, allowed_lob_aus) = build_test_selective_decode_ctx(
                &meta,
                &sel,
                Arc::clone(&budget),
                CancellationToken::new(),
                tx,
                DEFAULT_TARGET_BATCH_BYTES,
                32,
            );
            let reader_bytes = Arc::clone(&v2_bytes);
            let meta_ref = Arc::clone(&meta);
            let aus = data_aus.clone();
            let drain_handle = tokio::spawn(async move {
                let mut batches = Vec::new();
                while let Some(res) = rx.recv().await {
                    let (b, permit) = res.expect("batch");
                    drop(permit);
                    batches.push(b);
                }
                batches
            });
            let pooled_windows = tokio::task::spawn_blocking(move || {
                let reader = BakReader::from_bytes(reader_bytes);
                let mut pooled = 0usize;
                if is_sample {
                    let mut src = SampleIndexedV2Source::new(
                        &reader,
                        &meta_ref,
                        &aus,
                        allowed_lob_aus,
                        MAX_TOTAL_UNCOMPRESSED_BYTES,
                        &decode_ctx,
                    )
                    .expect("SampleIndexedV2Source::new");
                    while src.has_more() {
                        assert!(matches!(
                            src.decode_next_window(&mut decode_ctx).expect("dec"),
                            WindowOutcome::Continue
                        ));
                        assert!(src.core.decomp_scratch.run_buf_pool_capacity() > 0);
                        assert_eq!(
                            src.core.decomp_scratch.permit_bytes(),
                            src.core.decomp_scratch.scratch_capacity_bytes()
                        );
                        pooled += 1;
                    }
                    src.release_persistent_permits();
                    assert_eq!(src.core.decomp_scratch.run_buf_pool_capacity(), 0);
                    assert_eq!(src.core.decomp_scratch.permit_bytes(), 0);
                } else {
                    let range = ExtentRange {
                        file_id: 1,
                        start_extent: 0,
                        end_extent: 1024,
                    };
                    let mut src = SelectiveV2Source::new(
                        &reader,
                        &meta_ref,
                        range,
                        allowed_lob_aus,
                        MAX_TOTAL_UNCOMPRESSED_BYTES,
                        &decode_ctx,
                    )
                    .expect("SelectiveV2Source::new");
                    while src.has_more() {
                        assert!(matches!(
                            src.decode_next_window(&mut decode_ctx).expect("dec"),
                            WindowOutcome::Continue
                        ));
                        assert!(src.core.decomp_scratch.run_buf_pool_capacity() > 0);
                        assert_eq!(
                            src.core.decomp_scratch.permit_bytes(),
                            src.core.decomp_scratch.scratch_capacity_bytes()
                        );
                        pooled += 1;
                    }
                    src.release_persistent_permits();
                    assert_eq!(src.core.decomp_scratch.run_buf_pool_capacity(), 0);
                    assert_eq!(src.core.decomp_scratch.permit_bytes(), 0);
                }
                decode_ctx.flush_final_batch().expect("flush");
                pooled
            })
            .await
            .expect("join");

            let batches = drain_handle.await.expect("join drain");
            assert!(pooled_windows >= 2, "expected >= 2 pooled windows");
            assert_eq!(collect_id_note_rows(&batches), fixture.expected);
            assert_eq!(budget.stats().in_use, 0);
        }

        // 2) NeedBlockingSend under tight ByteBudget releases pooled run buffers and permits
        //    immediately on return from decode_next_window (even before release_persistent_permits),
        //    and cancellation releases all pooled buffers and permits on error.
        let min_chunk_peak = meta
            .v2_max_chunk_uncomp
            .saturating_add(meta.v2_max_comp_payload)
            .saturating_add(meta.v2_max_chunk_uncomp);
        let tight_cap = min_chunk_peak.max(208 * 1024 + 512);
        let budget = Arc::new(ByteBudget::new(tight_cap).expect("tight budget"));
        let cancel = CancellationToken::new();
        let (tx, mut rx) = mpsc::channel(16);
        let (mut decode_ctx, allowed_lob_aus) = build_test_selective_decode_ctx(
            &meta,
            &sel,
            Arc::clone(&budget),
            cancel.clone(),
            tx,
            1,
            16,
        );
        let drain_handle = tokio::spawn(async move {
            while let Some(res) = rx.recv().await {
                let (_b, permit) = res.expect("batch");
                drop(permit);
            }
        });
        let reader_bytes = Arc::clone(&v2_bytes);
        let meta_ref = Arc::clone(&meta);
        tokio::task::spawn_blocking(move || {
            let reader = BakReader::from_bytes(reader_bytes);
            let range = ExtentRange {
                file_id: 1,
                start_extent: 0,
                end_extent: 1024,
            };
            let mut src = SelectiveV2Source::new(
                &reader,
                &meta_ref,
                range,
                allowed_lob_aus,
                MAX_TOTAL_UNCOMPRESSED_BYTES,
                &decode_ctx,
            )
            .expect("SelectiveV2Source::new");
            let mut saw_blocking_send = false;
            while src.has_more() {
                match src.decode_next_window(&mut decode_ctx).expect("dec") {
                    WindowOutcome::Continue => {}
                    WindowOutcome::NeedBlockingSend(_batch) => {
                        saw_blocking_send = true;
                        assert_eq!(src.core.decomp_scratch.run_buf_pool_capacity(), 0);
                        assert_eq!(src.core.decomp_scratch.permit_bytes(), 0);
                        break;
                    }
                    WindowOutcome::ReceiverClosed => break,
                }
            }
            assert!(saw_blocking_send, "expected NeedBlockingSend");
            cancel.cancel();
            let err = src.decode_next_window(&mut decode_ctx);
            assert!(matches!(err, Err(BakError::Core(CoreError::Cancelled))));
            assert_eq!(src.core.decomp_scratch.run_buf_pool_capacity(), 0);
            assert_eq!(src.core.decomp_scratch.permit_bytes(), 0);
            src.release_persistent_permits();
        })
        .await
        .expect("join yield/error");
        drain_handle.await.expect("join drain");
        assert_eq!(budget.stats().in_use, 0);
    }

    #[derive(Debug, PartialEq, Eq)]
    struct PlannedWindowSnapshot {
        w_start: usize,
        w_end: usize,
        decomp_end: usize,
        page_offsets: Vec<u64>,
        decomp_uncomp: usize,
        comp_scratch_bytes: usize,
        total_window_and_scratch: usize,
        buf_base_off: u64,
    }

    fn build_synthetic_v2_plan_meta(
        chunks: Vec<CompressedChunkDesc>,
        mqda_spans: Vec<(u64, u64)>,
    ) -> CachedBackupMetadata {
        let total_uncompressed_bytes = chunks
            .last()
            .map_or(0, |c| c.uncompressed_offset + c.uncompressed_len as u64);
        let v2_max_comp_payload = chunks.iter().map(|c| c.payload_len).max().unwrap_or(0);
        let v2_max_chunk_uncomp = chunks.iter().map(|c| c.uncompressed_len).max().unwrap_or(0);
        let v2_total_compressed_bytes: u64 = chunks.iter().map(|c| c.payload_len as u64).sum();
        CachedBackupMetadata {
            container: BakContainer {
                format: ContainerFormat::MssqlBakV2 {
                    version: 2,
                    algorithm: crate::CompressionAlgorithm::Xpress,
                },
                chunks,
                seek_index: Vec::new(),
                total_uncompressed_bytes,
            },
            discovered: DiscoveredBackup {
                skipped_columns: Vec::new(),
                catalog: unbak_core::Catalog {
                    source_kind: "mssql_bak".to_owned(),
                    database_name: Some("synthetic".to_owned()),
                    snapshot_id: None,
                    tables: Vec::new(),
                },
                layouts: std::collections::BTreeMap::new(),
                checkpoint_lsn: None,
            },
            alloc_index: AllocationIndex::default(),
            mqda_spans,
            data_page_offsets_by_au: HashMap::new(),
            lob_page_locations: Vec::new(),
            v2_max_comp_payload,
            v2_max_chunk_uncomp,
            v2_total_compressed_bytes,
            fuzzy_report: FuzzyBackupReport {
                total_pages: 0,
                pages_modified_during_backup: 0,
                checkpoint_lsn: None,
                min_lsn: None,
                max_lsn: None,
                affected_tables: Vec::new(),
            },
        }
    }

    fn build_synthetic_streaming_v2_source<'a>(
        reader: &'a BakReader,
        meta: &'a CachedBackupMetadata,
        bounds: StreamingV2Bounds,
        avail_for_windows: usize,
        window_target: usize,
        lob_decomp_scratch: usize,
    ) -> StreamingV2Source<'a> {
        let mqda_span_idx = meta
            .mqda_spans
            .partition_point(|&(_, span_end)| span_end <= bounds.start_off);
        StreamingV2Source {
            reader,
            meta,
            start_block: bounds.start_block,
            end_block: bounds.end_block,
            start_off: bounds.start_off,
            end_off: bounds.end_off,
            allowed_lob_aus: Arc::new(HashSet::new()),
            lob_cache_bytes: 0,
            lob_decomp_scratch,
            lob_resolver: None,
            lob_stats: LazyLobStats::default(),
            window_scratch: StreamingV2WindowScratch::new(),
            max_uncomp: MAX_TOTAL_UNCOMPRESSED_BYTES,
            avail_for_windows,
            window_target,
            xpress_decoder: XpressHuffmanDecoder::new(),
            zstd_decoder: None,
            next_w_start: bounds.start_block,
            mqda_span_idx,
            page_offsets_buf: Vec::new(),
            shrink_prefix: Vec::new(),
            active_window: None,
        }
    }

    fn reference_plan_all_windows(
        meta: &CachedBackupMetadata,
        bounds: StreamingV2Bounds,
        avail_for_windows: usize,
        window_target: usize,
        lob_decomp_scratch: usize,
    ) -> (Vec<PlannedWindowSnapshot>, usize) {
        let mut out = Vec::new();
        let mut plan_calls = 0usize;
        let mut next_w_start = bounds.start_block;
        while next_w_start < bounds.end_block {
            let w_start = next_w_start;
            let mut w_end = w_start;
            let mut greedy_uncomp = 0usize;
            while w_end < bounds.end_block {
                let chunk = &meta.container.chunks[w_end];
                let next_uncomp = greedy_uncomp + chunk.uncompressed_len;
                if w_end > w_start && next_uncomp > window_target {
                    break;
                }
                greedy_uncomp = next_uncomp;
                w_end += 1;
            }
            let mut win_plan = build_streaming_v2_window_plan(
                meta,
                w_start,
                w_end,
                bounds.start_off,
                bounds.end_off,
                avail_for_windows,
            )
            .expect("reference plan");
            plan_calls += 1;
            while w_end > w_start + 1
                && (win_plan.total_window_and_scratch > avail_for_windows
                    || win_plan.decomp_uncomp.saturating_add(lob_decomp_scratch)
                        > avail_for_windows)
            {
                w_end -= 1;
                win_plan = build_streaming_v2_window_plan(
                    meta,
                    w_start,
                    w_end,
                    bounds.start_off,
                    bounds.end_off,
                    avail_for_windows,
                )
                .expect("reference shrink plan");
                plan_calls += 1;
            }
            next_w_start = w_end;
            if !win_plan.page_offsets.is_empty() {
                out.push(PlannedWindowSnapshot {
                    w_start,
                    w_end,
                    decomp_end: win_plan.decomp_end,
                    page_offsets: win_plan.page_offsets,
                    decomp_uncomp: win_plan.decomp_uncomp,
                    comp_scratch_bytes: win_plan.comp_scratch_bytes,
                    total_window_and_scratch: win_plan.total_window_and_scratch,
                    buf_base_off: win_plan.buf_base_off,
                });
            }
        }
        (out, plan_calls)
    }

    fn incremental_plan_all_windows(src: &mut StreamingV2Source<'_>) -> Vec<PlannedWindowSnapshot> {
        let mut out = Vec::new();
        while src.has_more() {
            if src.prepare_next_window().expect("incremental plan") {
                let w_end = src.next_w_start;
                let active = src.active_window.as_ref().expect("active window");
                out.push(PlannedWindowSnapshot {
                    w_start: active.w_start,
                    w_end,
                    decomp_end: active.plan.decomp_end,
                    page_offsets: active.plan.page_offsets.clone(),
                    decomp_uncomp: active.plan.decomp_uncomp,
                    comp_scratch_bytes: active.plan.comp_scratch_bytes,
                    total_window_and_scratch: active.plan.total_window_and_scratch,
                    buf_base_off: active.plan.buf_base_off,
                });
                src.recycle_active_window();
            }
        }
        out
    }

    #[test]
    fn streaming_v2_incremental_planner_matches_reference_across_edge_cases() {
        let page_sz = PAGE_SIZE as u64;
        // 32 variable-size chunks (32 KiB / 64 KiB) with variable payload sizes to trigger
        // straddling pages, empty-page gaps, coalesced scratch changes, and multi-step shrinks.
        let mut chunks = Vec::new();
        let mut uncomp_off = 0u64;
        let mut payload_off = 0usize;
        for i in 0..32usize {
            let uncomp_len = if i.is_multiple_of(3) {
                32 * 1024
            } else {
                64 * 1024
            };
            let payload_len = 8 * 1024 + (i % 5) * 6 * 1024;
            chunks.push(CompressedChunkDesc {
                index: i,
                kind: ChunkKind::Compressed,
                payload_offset: payload_off,
                payload_len,
                uncompressed_offset: uncomp_off,
                uncompressed_len: uncomp_len,
            });
            uncomp_off += uncomp_len as u64;
            payload_off += payload_len + if i.is_multiple_of(4) { 16 * 1024 } else { 0 };
        }

        // Fragmented MQDA spans:
        // - Empty gap at start (first 2 chunks have no pages)
        // - Span starting at non-page-aligned offset (4096) so pages straddle chunk boundaries
        // - Middle empty gap spanning multiple chunks
        // - Small single-page spans and multi-chunk spans at the end
        let mqda_spans = vec![
            (128 * 1024 + 4096, 128 * 1024 + 4096 + 11 * page_sz),
            (256 * 1024 + 4096, 256 * 1024 + 4096 + 3 * page_sz),
            (512 * 1024, 512 * 1024 + 17 * page_sz),
            (768 * 1024 + 4096, 768 * 1024 + 4096 + 9 * page_sz),
            (1024 * 1024 + 4096, 1024 * 1024 + 4096 + 15 * page_sz),
            (1408 * 1024, 1408 * 1024 + 2 * page_sz),
        ];
        let meta = build_synthetic_v2_plan_meta(chunks, mqda_spans);
        let reader = BakReader::from_bytes(Arc::from(&[][..]));

        let scenarios = [
            // Full backup, tight budget forcing multi-step shrinks on straddling pages
            (
                StreamingV2Bounds {
                    start_block: 0,
                    end_block: meta.container.chunks.len(),
                    start_off: 0,
                    end_off: meta.container.total_uncompressed_bytes,
                },
                160 * 1024,
                512 * 1024,
                0,
            ),
            // Extremely tight budget forcing shrinks all the way to single-chunk windows
            (
                StreamingV2Bounds {
                    start_block: 0,
                    end_block: meta.container.chunks.len(),
                    start_off: 0,
                    end_off: meta.container.total_uncompressed_bytes,
                },
                96 * 1024,
                512 * 1024,
                0,
            ),
            // LOB decomp scratch pressure forcing additional shrinks
            (
                StreamingV2Bounds {
                    start_block: 0,
                    end_block: meta.container.chunks.len(),
                    start_off: 0,
                    end_off: meta.container.total_uncompressed_bytes,
                },
                220 * 1024,
                512 * 1024,
                96 * 1024,
            ),
            // Partition slice with non-zero start_off and mid-span end_off
            (
                StreamingV2Bounds {
                    start_block: 4,
                    end_block: 26,
                    start_off: 200 * 1024,
                    end_off: 1100 * 1024,
                },
                144 * 1024,
                512 * 1024,
                16 * 1024,
            ),
        ];

        for (idx, (bounds, avail, target, lob_scratch)) in scenarios.into_iter().enumerate() {
            let (expected, _) =
                reference_plan_all_windows(&meta, bounds, avail, target, lob_scratch);
            let mut src = build_synthetic_streaming_v2_source(
                &reader,
                &meta,
                bounds,
                avail,
                target,
                lob_scratch,
            );
            let actual = incremental_plan_all_windows(&mut src);
            assert_eq!(
                actual, expected,
                "scenario {idx}: incremental planner diverged from reference"
            );
        }
    }

    #[test]
    fn streaming_v2_span_cursor_monotonic_and_preserves_pages_on_span_boundary_shrink() {
        let page_sz = PAGE_SIZE as u64;
        let chunk_len = 64 * 1024usize;
        let num_chunks = 40usize;
        let chunks: Vec<CompressedChunkDesc> = (0..num_chunks)
            .map(|i| CompressedChunkDesc {
                index: i,
                kind: ChunkKind::Compressed,
                payload_offset: i * (20 * 1024),
                payload_len: 20 * 1024,
                uncompressed_offset: (i as u64) * (chunk_len as u64),
                uncompressed_len: chunk_len,
            })
            .collect();

        // Two distinct MQDA spans per chunk (80 spans total) so every greedy window covers
        // multiple spans and every shrink crosses multiple span boundaries.
        let mut mqda_spans = Vec::new();
        for i in 0..num_chunks {
            let base = (i as u64) * (chunk_len as u64);
            mqda_spans.push((base, base + 2 * page_sz));
            mqda_spans.push((base + 4 * page_sz, base + 6 * page_sz));
        }

        let meta = build_synthetic_v2_plan_meta(chunks, mqda_spans);
        let reader = BakReader::from_bytes(Arc::from(&[][..]));

        // Start mid-stream at chunk 10 so partition_point skips the first 20 spans.
        let bounds = StreamingV2Bounds {
            start_block: 10,
            end_block: 35,
            start_off: 10 * (chunk_len as u64),
            end_off: 35 * (chunk_len as u64),
        };
        let expected_initial_idx = meta
            .mqda_spans
            .partition_point(|&(_, span_end)| span_end <= bounds.start_off);
        assert_eq!(expected_initial_idx, 20);

        // Greedy target wants 8 chunks (512 KiB), but avail_for_windows only fits 2 chunks + scratch.
        let mut src =
            build_synthetic_streaming_v2_source(&reader, &meta, bounds, 160 * 1024, 512 * 1024, 0);
        assert_eq!(src.mqda_span_idx, expected_initial_idx);

        let mut prev_span_idx = src.mqda_span_idx;
        let mut visited_pages = Vec::new();
        while src.has_more() {
            if src.prepare_next_window().expect("plan") {
                assert!(
                    src.mqda_span_idx >= prev_span_idx,
                    "mqda_span_idx must advance monotonically"
                );
                prev_span_idx = src.mqda_span_idx;
                let active = src.active_window.as_ref().expect("active");
                visited_pages.extend_from_slice(&active.plan.page_offsets);
                src.recycle_active_window();
            }
        }

        let expected_pages =
            collect_mqda_page_offsets(&meta.mqda_spans, bounds.start_off, bounds.end_off);
        assert_eq!(
            visited_pages, expected_pages,
            "shrinking across span boundaries must never drop or duplicate pages"
        );
        assert_eq!(
            src.mqda_span_idx,
            meta.mqda_spans
                .partition_point(|&(_, span_end)| span_end <= bounds.end_off)
        );
    }

    #[test]
    fn streaming_v2_page_offsets_buffer_reuse_and_teardown() {
        let page_sz = PAGE_SIZE as u64;
        let chunk_len = 64 * 1024usize;
        let chunks: Vec<CompressedChunkDesc> = (0..12)
            .map(|i| CompressedChunkDesc {
                index: i,
                kind: ChunkKind::Compressed,
                payload_offset: i * (16 * 1024),
                payload_len: 16 * 1024,
                uncompressed_offset: (i as u64) * (chunk_len as u64),
                uncompressed_len: chunk_len,
            })
            .collect();
        let mqda_spans = vec![(0, 12 * (chunk_len as u64))];
        let meta = build_synthetic_v2_plan_meta(chunks, mqda_spans);
        let reader = BakReader::from_bytes(Arc::from(&[][..]));
        let bounds = StreamingV2Bounds {
            start_block: 0,
            end_block: 12,
            start_off: 0,
            end_off: 12 * (chunk_len as u64),
        };

        // Window size = 2 chunks (16 pages) per window, shrunk from greedy 4 chunks.
        let mut src =
            build_synthetic_streaming_v2_source(&reader, &meta, bounds, 160 * 1024, 256 * 1024, 0);

        assert!(src.prepare_next_window().expect("window 1"));
        let first_ptr = src
            .active_window
            .as_ref()
            .expect("active 1")
            .plan
            .page_offsets
            .as_ptr();
        let first_cap = src
            .active_window
            .as_ref()
            .expect("active 1")
            .plan
            .page_offsets
            .capacity();
        assert!(first_cap >= 16);

        // Simulate window completion recycling page_offsets back into StreamingV2Source.
        assert!(matches!(
            src.finish_window_outcome(WindowLoopOutcome::Finished)
                .expect("finish"),
            WindowOutcome::Continue
        ));
        assert!(src.active_window.is_none());
        assert_eq!(src.page_offsets_buf.capacity(), first_cap);
        assert_eq!(src.page_offsets_buf.len(), 0);

        // Subsequent windows reuse the exact same backing allocation (zero reallocations).
        assert!(src.prepare_next_window().expect("window 2"));
        let second_ptr = src
            .active_window
            .as_ref()
            .expect("active 2")
            .plan
            .page_offsets
            .as_ptr();
        assert_eq!(second_ptr, first_ptr, "page_offsets buffer must be reused");

        // Pausing a window mid-decode (`NeedBlockingSend`) + `release_persistent_permits`
        // keeps `active_window` narrowed for resume while releasing idle recycled scratch.
        {
            let active = src.active_window.as_mut().expect("active 2");
            active.page_idx = (chunk_len / PAGE_SIZE) + 1;
        }
        let dummy_batch = RecordBatch::new_empty(Arc::new(arrow_schema::Schema::empty()));
        assert!(matches!(
            src.finish_window_outcome(WindowLoopOutcome::NeedBlockingSend(dummy_batch))
                .expect("narrow"),
            WindowOutcome::NeedBlockingSend(_)
        ));
        assert!(src.active_window.is_some());
        assert_eq!(
            src.active_window.as_ref().expect("narrowed").w_start,
            3,
            "narrow_active_v2_window must advance w_start across completed chunks"
        );

        src.release_persistent_permits();
        assert_eq!(src.page_offsets_buf.capacity(), 0);
        assert_eq!(src.shrink_prefix.capacity(), 0);
        assert!(
            src.active_window.is_some(),
            "release_persistent_permits must preserve active_window for NeedBlockingSend resume"
        );
        assert_eq!(page_sz, PAGE_SIZE as u64);
    }

    #[test]
    fn streaming_v2_fragmented_tight_budget_planning_parity_and_reuse() {
        let page_sz = PAGE_SIZE as u64;
        let chunk_len = 64 * 1024usize;
        let num_chunks = 512usize;
        let chunks: Vec<CompressedChunkDesc> = (0..num_chunks)
            .map(|i| CompressedChunkDesc {
                index: i,
                kind: ChunkKind::Compressed,
                payload_offset: i * (24 * 1024),
                payload_len: 24 * 1024,
                uncompressed_offset: (i as u64) * (chunk_len as u64),
                uncompressed_len: chunk_len,
            })
            .collect();

        // 2,048 fragmented 1-page MQDA spans (4 spans per 64 KiB chunk, separated by 8 KiB gaps).
        let mut mqda_spans = Vec::with_capacity(num_chunks * 4);
        for i in 0..num_chunks {
            let base = (i as u64) * (chunk_len as u64);
            for j in 0..4u64 {
                let start = base + (j * 2) * page_sz;
                mqda_spans.push((start, start + page_sz));
            }
        }

        let meta = build_synthetic_v2_plan_meta(chunks, mqda_spans);
        let reader = BakReader::from_bytes(Arc::from(&[][..]));
        let bounds = StreamingV2Bounds {
            start_block: 0,
            end_block: num_chunks,
            start_off: 0,
            end_off: (num_chunks as u64) * (chunk_len as u64),
        };
        // Greedy target = 2 MiB (32 chunks); tight budget = 160 KiB (~2 chunks), forcing ~30 shrink
        // steps per window across 256 windows.
        let avail_for_windows = 160 * 1024;
        let window_target = 2 * 1024 * 1024;

        let ref_start = std::time::Instant::now();
        let (expected, ref_plan_calls) =
            reference_plan_all_windows(&meta, bounds, avail_for_windows, window_target, 0);
        let ref_elapsed = ref_start.elapsed();

        let inc_start = std::time::Instant::now();
        let mut src = build_synthetic_streaming_v2_source(
            &reader,
            &meta,
            bounds,
            avail_for_windows,
            window_target,
            0,
        );
        let mut actual = Vec::with_capacity(expected.len());
        let mut stable_ptr: Option<*const u64> = None;
        let mut ptr_reuses = 0usize;
        while src.has_more() {
            if src.prepare_next_window().expect("plan") {
                let w_end = src.next_w_start;
                let active = src.active_window.as_ref().expect("active");
                let cur_ptr = active.plan.page_offsets.as_ptr();
                if let Some(prev_ptr) = stable_ptr {
                    if cur_ptr == prev_ptr {
                        ptr_reuses += 1;
                    }
                } else {
                    stable_ptr = Some(cur_ptr);
                }
                actual.push(PlannedWindowSnapshot {
                    w_start: active.w_start,
                    w_end,
                    decomp_end: active.plan.decomp_end,
                    page_offsets: active.plan.page_offsets.clone(),
                    decomp_uncomp: active.plan.decomp_uncomp,
                    comp_scratch_bytes: active.plan.comp_scratch_bytes,
                    total_window_and_scratch: active.plan.total_window_and_scratch,
                    buf_base_off: active.plan.buf_base_off,
                });
                src.recycle_active_window();
            }
        }
        let inc_elapsed = inc_start.elapsed();

        assert_eq!(actual, expected);
        assert_eq!(expected.len(), 256);
        assert!(
            ref_plan_calls > expected.len() * 20,
            "reference planner must exercise repeated shrinks, got {ref_plan_calls}"
        );
        assert_eq!(
            ptr_reuses,
            expected.len() - 1,
            "incremental planner must reuse the same page_offsets buffer across all subsequent windows"
        );
        eprintln!(
            "streaming_v2_fragmented_tight_budget: windows={}, ref_plan_calls={}, ref_us={}, inc_us={}, page_buf_reuses={}",
            expected.len(),
            ref_plan_calls,
            ref_elapsed.as_micros(),
            inc_elapsed.as_micros(),
            ptr_reuses
        );
    }

    #[derive(Debug, PartialEq, Eq)]
    struct SelectivePlannedWindowSnapshot {
        start_idx: usize,
        end_idx: usize,
        runs: Vec<(usize, usize)>,
        unique_count: usize,
        total_uncomp: usize,
        comp_scratch_bytes: usize,
        combined_peak: usize,
    }

    fn build_synthetic_selective_decode_ctx(budget_capacity: usize) -> DecodeContext {
        let budget = Arc::new(ByteBudget::new(budget_capacity).expect("budget"));
        let (tx, _rx) = mpsc::channel(4);
        DecodeContext {
            meta: None,
            target_aus: HashSet::new(),
            cd_bit_mask: Vec::new(),
            max_lob_bytes: DEFAULT_MAX_LOB_BYTES,
            lob_cache_bytes: DEFAULT_LOB_CACHE_BYTES,
            target_batch_bytes: 64 * 1024,
            channel_cap: 4,
            max_rows: None,
            table_id: unbak_core::TableId::new("dbo", "synthetic"),
            budget,
            cancel: CancellationToken::new(),
            rt_handle: tokio::runtime::Handle::current(),
            tx,
            builder: ProjectedBatchBuilder::new(Arc::new(arrow_schema::Schema::empty()), &[])
                .expect("empty builder"),
            cd_row_scratch: CdRecordScratch::new(),
            cd_anchor_scratch: CdRecordScratch::new(),
            emitted_rows: 0,
            batches_sent: 0,
            receiver_closed: false,
        }
    }

    fn build_synthetic_selective_v2_source<'a>(
        reader: &'a BakReader,
        meta: &'a CachedBackupMetadata,
        target_pages: Vec<SelectiveTargetPage>,
        avail_for_windows: usize,
        lob_cache_bytes: usize,
        lob_decomp_scratch: usize,
        window_target: usize,
    ) -> SelectiveV2Source<'a> {
        SelectiveV2Source {
            core: V2WindowDecodeCore {
                reader,
                meta,
                allowed_lob_aus: Arc::new(HashSet::new()),
                lob_cache_bytes,
                lob_decomp_scratch,
                lob_resolver: None,
                decomp_scratch: SelectiveDecompressScratch::new(),
                plan_scratch: SelectivePlanScratch::default(),
                max_uncomp: MAX_TOTAL_UNCOMPRESSED_BYTES,
                avail_for_windows,
                lob_stats: LazyLobStats::default(),
                lob_overflow_ctx: "selective_v2_lob_plus_window",
                keep_permit_overflow_ctx: "selective_v2_keep_permit",
            },
            target_pages,
            window_target,
            next_page_idx: 0,
            active_window: None,
            stats: SelectiveReadStats {
                total_chunks: meta.container.chunks.len(),
                chunks_decompressed: 0,
                compressed_bytes_read: 0,
                total_compressed_bytes: 0,
            },
            plan_build_calls: 0,
        }
    }

    fn reference_selective_plan_all_windows(
        meta: &CachedBackupMetadata,
        target_pages: &[SelectiveTargetPage],
        avail_for_windows: usize,
        lob_cache_bytes: usize,
        lob_decomp_scratch: usize,
        window_target: usize,
        ctx: &DecodeContext,
    ) -> (Vec<SelectivePlannedWindowSnapshot>, usize) {
        let mut out = Vec::new();
        let mut plan_calls = 0usize;
        let mut next_page_idx = 0usize;
        let mut scratch = SelectivePlanScratch::default();
        let max_window_bytes = avail_for_windows.min(DEFAULT_STREAMING_WINDOW_BYTES);

        while next_page_idx < target_pages.len() {
            let start_idx = next_page_idx;
            let mut end_idx = start_idx;
            let mut greedy_uncomp = 0usize;
            scratch.reset_window();

            while let Some(page) = target_pages.get(end_idx) {
                let added_uncomp = scratch
                    .uncovered_uncomp_bytes(&meta.container, page.chunk_range.clone())
                    .expect("ref uncovered");
                let next_uncomp = greedy_uncomp
                    .checked_add(added_uncomp)
                    .expect("ref next_uncomp");
                if end_idx > start_idx && added_uncomp > 0 && next_uncomp > window_target {
                    break;
                }
                if end_idx > start_idx && added_uncomp > 0 {
                    scratch.chunk_boundaries.push(end_idx);
                }
                scratch.insert_range(page.chunk_range.clone());
                greedy_uncomp = next_uncomp;
                end_idx += 1;
            }

            let mut win_plan = build_selective_v2_window_plan_from_runs(
                meta,
                scratch.seen_runs.clone(),
                lob_cache_bytes,
                lob_decomp_scratch,
                MAX_TOTAL_UNCOMPRESSED_BYTES,
                ctx,
            )
            .expect("ref plan");
            plan_calls += 1;

            while win_plan.plan.peak_bytes().expect("ref peak") > max_window_bytes
                || win_plan
                    .plan
                    .total_uncomp
                    .saturating_add(lob_decomp_scratch)
                    > avail_for_windows
            {
                let Some(prev_end) = scratch.chunk_boundaries.pop() else {
                    break;
                };
                end_idx = prev_end;
                let _ = scratch.collect_runs_from_pages(&target_pages[start_idx..end_idx]);
                win_plan = build_selective_v2_window_plan_from_runs(
                    meta,
                    scratch.range_scratch.clone(),
                    lob_cache_bytes,
                    lob_decomp_scratch,
                    MAX_TOTAL_UNCOMPRESSED_BYTES,
                    ctx,
                )
                .expect("ref shrink plan");
                plan_calls += 1;
            }

            next_page_idx = end_idx;
            out.push(SelectivePlannedWindowSnapshot {
                start_idx,
                end_idx,
                runs: win_plan.plan.runs,
                unique_count: win_plan.plan.unique_count,
                total_uncomp: win_plan.plan.total_uncomp,
                comp_scratch_bytes: win_plan.plan.comp_scratch_bytes,
                combined_peak: win_plan.combined_peak,
            });
        }

        (out, plan_calls)
    }

    fn optimized_selective_plan_all_windows(
        src: &mut SelectiveV2Source<'_>,
        ctx: &DecodeContext,
    ) -> (Vec<SelectivePlannedWindowSnapshot>, usize) {
        let mut out = Vec::new();
        while src.has_more() {
            if src.prepare_next_window(ctx).expect("optimized plan") {
                let active = src.active_window.take().expect("active window");
                out.push(SelectivePlannedWindowSnapshot {
                    start_idx: active.page_idx,
                    end_idx: active.end_page_idx,
                    runs: active.plan.plan.runs,
                    unique_count: active.plan.plan.unique_count,
                    total_uncomp: active.plan.plan.total_uncomp,
                    comp_scratch_bytes: active.plan.plan.comp_scratch_bytes,
                    combined_peak: active.plan.combined_peak,
                });
            }
        }
        (out, src.plan_build_calls)
    }

    #[tokio::test]
    #[expect(clippy::too_many_lines)]
    async fn selective_v2_budget_sizing_and_binary_shrink_match_reference_across_edge_cases() {
        let reader = BakReader::from_bytes(Arc::from(&[][..]));

        // Scenario 1: Full 8 MiB windows (avail >= 16 MiB) where coalesced span scratch (256 KiB)
        // exceeds the largest single chunk payload (16 KiB), triggering binary shrink.
        {
            let chunk_len = 64 * 1024usize;
            let num_chunks = 300usize;
            let chunks: Vec<CompressedChunkDesc> = (0..num_chunks)
                .map(|i| CompressedChunkDesc {
                    index: i,
                    kind: ChunkKind::Compressed,
                    payload_offset: i * (16 * 1024 + 28),
                    payload_len: 16 * 1024,
                    uncompressed_offset: (i as u64) * (chunk_len as u64),
                    uncompressed_len: chunk_len,
                })
                .collect();
            let meta = build_synthetic_v2_plan_meta(chunks, Vec::new());
            // Include straddling pages (spanning 2 chunks) and zero-cost trailing pages.
            let mut pages = Vec::new();
            for i in 0..num_chunks {
                let base_off = (i as u64) * (chunk_len as u64);
                pages.push(SelectiveTargetPage {
                    mtf_off: base_off,
                    chunk_range: i..(i + 1),
                });
                pages.push(SelectiveTargetPage {
                    mtf_off: base_off + PAGE_SIZE as u64,
                    chunk_range: i..(i + 1),
                });
                if i + 1 < num_chunks && i.is_multiple_of(5) {
                    pages.push(SelectiveTargetPage {
                        mtf_off: base_off + (chunk_len - 4096) as u64,
                        chunk_range: i..(i + 2),
                    });
                }
            }
            let avail = 16 * 1024 * 1024;
            let window_target = DEFAULT_STREAMING_WINDOW_BYTES;
            let ctx = build_synthetic_selective_decode_ctx(avail);
            let (expected, ref_calls) = reference_selective_plan_all_windows(
                &meta,
                &pages,
                avail,
                0,
                0,
                window_target,
                &ctx,
            );
            let mut src = build_synthetic_selective_v2_source(
                &reader,
                &meta,
                pages,
                avail,
                0,
                0,
                window_target,
            );
            let (actual, opt_calls) = optimized_selective_plan_all_windows(&mut src, &ctx);
            assert_eq!(actual, expected, "full 8 MiB binary shrink parity");
            assert!(
                opt_calls <= ref_calls,
                "expected no more plan calls than reference: opt={opt_calls}, ref={ref_calls}"
            );
        }

        // Scenario 2: Tight LOB budget where greedy lower bound eliminates all shrink iterations.
        {
            let chunk_len = 64 * 1024usize;
            let num_chunks = 64usize;
            let chunks: Vec<CompressedChunkDesc> = (0..num_chunks)
                .map(|i| CompressedChunkDesc {
                    index: i,
                    kind: ChunkKind::Compressed,
                    payload_offset: i * (20 * 1024 + 28),
                    payload_len: 20 * 1024,
                    uncompressed_offset: (i as u64) * (chunk_len as u64),
                    uncompressed_len: chunk_len,
                })
                .collect();
            let meta = build_synthetic_v2_plan_meta(chunks, Vec::new());
            let pages: Vec<SelectiveTargetPage> = (0..num_chunks)
                .flat_map(|i| {
                    let base = (i as u64) * (chunk_len as u64);
                    [
                        SelectiveTargetPage {
                            mtf_off: base,
                            chunk_range: i..(i + 1),
                        },
                        SelectiveTargetPage {
                            mtf_off: base + PAGE_SIZE as u64,
                            chunk_range: i..(i + 1),
                        },
                    ]
                })
                .collect();
            let lob_cache = 256 * 1024;
            let avail = 1024 * 1024;
            let lob_decomp_scratch = 768 * 1024;
            let window_target = 512 * 1024;
            let ctx = build_synthetic_selective_decode_ctx(avail + lob_cache);
            let (expected, ref_calls) = reference_selective_plan_all_windows(
                &meta,
                &pages,
                avail,
                lob_cache,
                lob_decomp_scratch,
                window_target,
                &ctx,
            );
            let mut src = build_synthetic_selective_v2_source(
                &reader,
                &meta,
                pages,
                avail,
                lob_cache,
                lob_decomp_scratch,
                window_target,
            );
            let (actual, opt_calls) = optimized_selective_plan_all_windows(&mut src, &ctx);
            assert_eq!(actual, expected, "tight LOB budget parity");
            assert_eq!(
                opt_calls,
                expected.len(),
                "tight LOB budget should require exactly 1 plan call per window"
            );
            assert!(ref_calls > opt_calls);
        }

        // Scenario 3: Linear-fallback regime where avail_for_windows sits between
        // max_window_bytes and max_window_bytes + DEFAULT_COALESCED_CHUNK_SPAN_BYTES,
        // and where avail_for_windows < DEFAULT_STREAMING_WINDOW_BYTES.
        for (avail, window_target) in [
            (
                DEFAULT_STREAMING_WINDOW_BYTES + 128 * 1024,
                DEFAULT_STREAMING_WINDOW_BYTES,
            ),
            (320 * 1024, 320 * 1024),
        ] {
            let chunk_len = 64 * 1024usize;
            let num_chunks = 160usize;
            let chunks: Vec<CompressedChunkDesc> = (0..num_chunks)
                .map(|i| CompressedChunkDesc {
                    index: i,
                    kind: ChunkKind::Compressed,
                    payload_offset: i * (24 * 1024 + 28),
                    payload_len: 24 * 1024,
                    uncompressed_offset: (i as u64) * (chunk_len as u64),
                    uncompressed_len: chunk_len,
                })
                .collect();
            let meta = build_synthetic_v2_plan_meta(chunks, Vec::new());
            let pages: Vec<SelectiveTargetPage> = (0..num_chunks)
                .map(|i| SelectiveTargetPage {
                    mtf_off: (i as u64) * (chunk_len as u64),
                    chunk_range: i..(i + 1),
                })
                .collect();
            let ctx = build_synthetic_selective_decode_ctx(avail);
            let (expected, _) = reference_selective_plan_all_windows(
                &meta,
                &pages,
                avail,
                0,
                0,
                window_target,
                &ctx,
            );
            let mut src = build_synthetic_selective_v2_source(
                &reader,
                &meta,
                pages,
                avail,
                0,
                0,
                window_target,
            );
            let (actual, _) = optimized_selective_plan_all_windows(&mut src, &ctx);
            assert_eq!(
                actual, expected,
                "linear-fallback regime parity (avail={avail})"
            );
        }

        // Scenario 4: Unsorted chunk ranges (including left-prepend coalescing case) and single
        // oversized first page.
        {
            let chunks = vec![
                CompressedChunkDesc {
                    index: 0,
                    kind: ChunkKind::Compressed,
                    payload_offset: 0,
                    payload_len: 140 * 1024,
                    uncompressed_offset: 0,
                    uncompressed_len: 4 * 1024,
                },
                CompressedChunkDesc {
                    index: 1,
                    kind: ChunkKind::Compressed,
                    payload_offset: 140 * 1024 + 28,
                    payload_len: 110 * 1024,
                    uncompressed_offset: 4 * 1024,
                    uncompressed_len: 64 * 1024,
                },
                CompressedChunkDesc {
                    index: 2,
                    kind: ChunkKind::Compressed,
                    payload_offset: 250 * 1024 + 56,
                    payload_len: 145 * 1024,
                    uncompressed_offset: 68 * 1024,
                    uncompressed_len: 64 * 1024,
                },
                CompressedChunkDesc {
                    index: 3,
                    kind: ChunkKind::Compressed,
                    payload_offset: 512 * 1024,
                    payload_len: 400 * 1024,
                    uncompressed_offset: 132 * 1024,
                    uncompressed_len: 64 * 1024,
                },
            ];
            let meta = build_synthetic_v2_plan_meta(chunks, Vec::new());
            // Visit chunks 1, 2, then 0 (unsorted left-prepend), then oversized chunk 3.
            let pages = vec![
                SelectiveTargetPage {
                    mtf_off: 4 * 1024,
                    chunk_range: 1..2,
                },
                SelectiveTargetPage {
                    mtf_off: 68 * 1024,
                    chunk_range: 2..3,
                },
                SelectiveTargetPage {
                    mtf_off: 0,
                    chunk_range: 0..1,
                },
                SelectiveTargetPage {
                    mtf_off: 132 * 1024,
                    chunk_range: 3..4,
                },
            ];
            let avail = 384 * 1024;
            let window_target = 384 * 1024;
            let ctx = build_synthetic_selective_decode_ctx(avail);
            let (expected, _) = reference_selective_plan_all_windows(
                &meta,
                &pages,
                avail,
                0,
                0,
                window_target,
                &ctx,
            );
            let mut src = build_synthetic_selective_v2_source(
                &reader,
                &meta,
                pages,
                avail,
                0,
                0,
                window_target,
            );
            let (actual, _) = optimized_selective_plan_all_windows(&mut src, &ctx);
            assert_eq!(actual, expected, "unsorted and oversized-first-page parity");
        }

        // Scenario 5: Overflowing `payload_len` chunk descriptor still surfaces
        // `BakError::Overflow { context: "selective_peak_bytes" }`.
        {
            let chunks = vec![
                CompressedChunkDesc {
                    index: 0,
                    kind: ChunkKind::Compressed,
                    payload_offset: 0,
                    payload_len: 16 * 1024,
                    uncompressed_offset: 0,
                    uncompressed_len: 64 * 1024,
                },
                CompressedChunkDesc {
                    index: 1,
                    kind: ChunkKind::Compressed,
                    payload_offset: 16 * 1024 + 64,
                    payload_len: usize::MAX - 32 * 1024,
                    uncompressed_offset: 64 * 1024,
                    uncompressed_len: 64 * 1024,
                },
            ];
            let meta = build_synthetic_v2_plan_meta(chunks, Vec::new());
            let pages = vec![
                SelectiveTargetPage {
                    mtf_off: 0,
                    chunk_range: 0..1,
                },
                SelectiveTargetPage {
                    mtf_off: 64 * 1024,
                    chunk_range: 1..2,
                },
            ];
            let avail = 16 * 1024 * 1024;
            let ctx = build_synthetic_selective_decode_ctx(avail);
            let mut src = build_synthetic_selective_v2_source(
                &reader,
                &meta,
                pages,
                avail,
                0,
                0,
                DEFAULT_STREAMING_WINDOW_BYTES,
            );
            let err = src
                .prepare_next_window(&ctx)
                .expect_err("expected overflow from peak_bytes");
            assert!(
                matches!(
                    err,
                    BakError::Overflow {
                        context: "selective_peak_bytes"
                    }
                ),
                "unexpected error: {err:?}"
            );
        }
    }

    #[tokio::test]
    #[expect(clippy::too_many_lines)]
    async fn selective_v2_planning_plan_call_count_regression() {
        let reader = BakReader::from_bytes(Arc::from(&[][..]));
        let chunk_len = 64 * 1024usize;
        let num_chunks = 512usize;
        let chunks: Vec<CompressedChunkDesc> = (0..num_chunks)
            .map(|i| CompressedChunkDesc {
                index: i,
                kind: ChunkKind::Compressed,
                payload_offset: i * (8 * 1024 + 28),
                payload_len: 8 * 1024,
                uncompressed_offset: (i as u64) * (chunk_len as u64),
                uncompressed_len: chunk_len,
            })
            .collect();
        let meta = build_synthetic_v2_plan_meta(chunks, Vec::new());
        let pages: Vec<SelectiveTargetPage> = (0..num_chunks)
            .flat_map(|i| {
                let base = (i as u64) * (chunk_len as u64);
                (0..4u64).map(move |j| SelectiveTargetPage {
                    mtf_off: base + j * (PAGE_SIZE as u64),
                    chunk_range: i..(i + 1),
                })
            })
            .collect();

        // Workload A: Tight LOB budget (reference shrinks ~60 boundaries per window; optimized
        // takes 1 plan call per window with zero shrinks).
        {
            let avail = 1024 * 1024;
            let lob_cache = 256 * 1024;
            let lob_decomp_scratch = 768 * 1024;
            let window_target = 4 * 1024 * 1024;
            let ctx = build_synthetic_selective_decode_ctx(avail + lob_cache);

            let (expected, ref_calls) = reference_selective_plan_all_windows(
                &meta,
                &pages,
                avail,
                lob_cache,
                lob_decomp_scratch,
                window_target,
                &ctx,
            );

            let mut src = build_synthetic_selective_v2_source(
                &reader,
                &meta,
                pages
                    .iter()
                    .map(|p| SelectiveTargetPage {
                        mtf_off: p.mtf_off,
                        chunk_range: p.chunk_range.clone(),
                    })
                    .collect(),
                avail,
                lob_cache,
                lob_decomp_scratch,
                window_target,
            );
            let (actual, opt_calls) = optimized_selective_plan_all_windows(&mut src, &ctx);

            assert_eq!(actual, expected);
            assert_eq!(opt_calls, expected.len());
            assert!(
                ref_calls > expected.len() * 10,
                "reference planner should shrink heavily, got {ref_calls} for {} windows",
                expected.len()
            );
        }

        // Workload B: Full 8 MiB windows (avail = 16 MiB) with 8 KiB uncompressed chunks whose
        // 4 KiB payloads coalesce to 256 KiB span scratch (~32 chunks overshoot per window),
        // exercising galloping + binary shrink in O(log k) plan calls vs O(k) linear pops.
        {
            let small_chunk_len = 8 * 1024usize;
            let small_num_chunks = 2560usize;
            let small_chunks: Vec<CompressedChunkDesc> = (0..small_num_chunks)
                .map(|i| CompressedChunkDesc {
                    index: i,
                    kind: ChunkKind::Compressed,
                    payload_offset: i * (4 * 1024 + 28),
                    payload_len: 4 * 1024,
                    uncompressed_offset: (i as u64) * (small_chunk_len as u64),
                    uncompressed_len: small_chunk_len,
                })
                .collect();
            let small_meta = build_synthetic_v2_plan_meta(small_chunks, Vec::new());
            let small_pages: Vec<SelectiveTargetPage> = (0..small_num_chunks)
                .map(|i| SelectiveTargetPage {
                    mtf_off: (i as u64) * (small_chunk_len as u64),
                    chunk_range: i..(i + 1),
                })
                .collect();

            let avail = 16 * 1024 * 1024;
            let window_target = DEFAULT_STREAMING_WINDOW_BYTES;
            let ctx = build_synthetic_selective_decode_ctx(avail);

            let (expected, ref_calls) = reference_selective_plan_all_windows(
                &small_meta,
                &small_pages,
                avail,
                0,
                0,
                window_target,
                &ctx,
            );

            let mut src = build_synthetic_selective_v2_source(
                &reader,
                &small_meta,
                small_pages,
                avail,
                0,
                0,
                window_target,
            );
            let (actual, opt_calls) = optimized_selective_plan_all_windows(&mut src, &ctx);

            assert_eq!(actual, expected);
            assert!(
                opt_calls < ref_calls,
                "binary shrink should use strictly fewer plan calls than linear shrink: opt={opt_calls}, ref={ref_calls}"
            );
            assert!(
                opt_calls <= expected.len() * 14,
                "binary shrink should bound plan calls to O(log B) per window: opt={opt_calls}, windows={}",
                expected.len()
            );
        }
    }

    #[test]
    fn metadata_scan_accumulator_window_reservation_grows_lob_locations_geometrically() {
        let budget = Arc::new(ByteBudget::new(8 * 1024 * 1024).expect("budget"));
        let mut acc = MetadataScanAccumulator::new(Arc::clone(&budget));
        let windows = 64usize;
        let pages_per_window = 64usize;
        let mut reallocs = 0usize;
        let mut prev_cap = 0usize;
        let mut lob_page = build_test_lob_page_raw(1, 100, "lob");

        for w in 0..windows {
            let needed = acc.additional_budget_bytes_for_pages(pages_per_window, None);
            if needed > 0 {
                let permit = budget
                    .try_acquire(needed)
                    .expect("try_acquire")
                    .expect("permit");
                acc.reserve_with_permit(pages_per_window, None, permit)
                    .expect("reserve_with_permit");
            }
            if acc.lob_page_locations.capacity() != prev_cap {
                reallocs += 1;
                prev_cap = acc.lob_page_locations.capacity();
            }
            for p in 0..pages_per_window {
                let idx = w * pages_per_window + p;
                let pid = i32::try_from(idx + 1).expect("i32");
                lob_page[32..36].copy_from_slice(&pid.to_le_bytes());
                let off = u64::try_from(idx * PAGE_SIZE).expect("u64");
                let _ = acc.observe_page(off, &lob_page).expect("observe lob");
            }
        }

        assert_eq!(acc.lob_page_locations.len(), windows * pages_per_window);
        assert!(
            reallocs <= 10,
            "expected O(log W) reallocations across {windows} windows, got {reallocs}"
        );
        assert!(
            acc.permit_bytes()
                >= acc.lob_page_locations.capacity()
                    * std::mem::size_of::<(PageId, LobPageLocation)>()
        );
        drop(acc);
        assert_eq!(budget.stats().in_use, 0);
    }

    #[test]
    fn reserve_lob_slot_budgeted_halves_near_cap_and_rejects_when_full() {
        let max_entries = 1_500usize;
        let elem_size = std::mem::size_of::<(PageId, LobPageLocation)>();
        let budget = Arc::new(ByteBudget::new(max_entries * elem_size).expect("budget"));
        let mut acc = MetadataScanAccumulator::new(Arc::clone(&budget));
        let mut reallocs = 0usize;
        let mut prev_cap = 0usize;

        for i in 0..max_entries {
            acc.reserve_lob_slot_budgeted().expect("fits cap");
            if acc.lob_page_locations.capacity() != prev_cap {
                reallocs += 1;
                prev_cap = acc.lob_page_locations.capacity();
            }
            acc.lob_page_locations.push((
                PageId::new(1, i32::try_from(i).expect("i32")),
                LobPageLocation {
                    au_id: 1,
                    mtf_offset: 0,
                },
            ));
        }

        assert!(
            reallocs <= 20,
            "halving fallback should avoid reserve_exact(1) thrashing, got {reallocs} reallocs"
        );
        assert!(budget.stats().peak_in_use <= budget.capacity());
        assert_eq!(acc.lob_budgeted_bytes, max_entries * elem_size);

        let err = acc
            .reserve_lob_slot_budgeted()
            .expect_err("must reject when budget is full");
        assert!(matches!(
            err,
            BakError::Core(CoreError::BudgetExceeded { .. })
        ));
        drop(acc);
        assert_eq!(budget.stats().in_use, 0);
    }
}
