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

use std::collections::{BTreeSet, HashSet};
use std::io::Read as _;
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
    BakContainer, ContainerFormat, MAX_TOTAL_UNCOMPRESSED_BYTES, decompress_mssqlbak_v2_with_permit,
};
use crate::error::{BakError, BakResult};
use crate::fuzzy::{FuzzyBackupReport, measure_fuzzy_backup};
use crate::lob::{DEFAULT_MAX_LOB_BYTES, LobPageStore};
use crate::mtf::{extract_mqda_pages, iter_mqda_pages_with_offsets};
use crate::page::{PAGE_SIZE, Page, PageType, is_zeroed_page};
use crate::page_compression::{PageCompressionInfo, is_page_compressed};
use crate::record::parse_record;
use crate::record_cd::{is_cd_record, parse_cd_record, parse_cd_record_page};
use crate::selective::{
    AllocationIndex, ExtentRange, PageId, SelectiveReadStats, decompress_selected_chunks,
    slice_page_from_runs,
};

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
}

/// Immutable metadata snapshot derived solely from the backup input bytes (ADR 0010).
#[derive(Debug)]
struct CachedBackupMetadata {
    container: BakContainer,
    discovered: DiscoveredBackup,
    alloc_index: AllocationIndex,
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

                let (raw, permit) =
                    tokio::task::spawn_blocking(move || -> CoreResult<(Vec<u8>, BudgetPermit)> {
                        let mut buf = Vec::with_capacity(len_usize);
                        // Read at most `file_len + 1` bytes from the already-open file descriptor
                        // so concurrent file growth cannot exceed the ByteBudget reservation.
                        file.take(file_len.saturating_add(1))
                            .read_to_end(&mut buf)
                            .map_err(CoreError::Io)?;
                        if buf.len() != len_usize {
                            return Err(CoreError::data(
                                "source_mssql_bak",
                                "backup file size changed while reading",
                            ));
                        }
                        Ok((buf, permit))
                    })
                    .await
                    .map_err(|_| {
                        CoreError::transient("source_mssql_bak", "file read task aborted")
                    })??;

                Ok((Arc::from(raw), permit))
            }
        }
    }

    /// Re-read a `BakInput::Path` backup under a pre-acquired combined [`BudgetPermit`], re-parse
    /// its container header, and verify that both file length and decompression plan match the
    /// reserved budget.
    async fn reload_path_under_combined_permit(
        path: PathBuf,
        expected_raw_bytes: usize,
        expected_plan: crate::container::V2DecompressionPlan,
        max_uncompressed_bytes: usize,
        combined_permit: BudgetPermit,
    ) -> CoreResult<(Arc<[u8]>, BakContainer, BudgetPermit)> {
        tokio::task::spawn_blocking(
            move || -> CoreResult<(Arc<[u8]>, BakContainer, BudgetPermit)> {
                let file = std::fs::File::open(&path).map_err(CoreError::Io)?;
                let file_len = file.metadata().map_err(CoreError::Io)?.len();
                let expected_u64 = u64::try_from(expected_raw_bytes).map_err(|_| {
                    CoreError::data("source_mssql_bak", "backup file length exceeds u64")
                })?;
                if file_len != expected_u64 {
                    return Err(CoreError::data(
                        "source_mssql_bak",
                        "backup file size changed while reloading",
                    ));
                }
                let mut buf = Vec::with_capacity(expected_raw_bytes);
                file.take(expected_u64.saturating_add(1))
                    .read_to_end(&mut buf)
                    .map_err(CoreError::Io)?;
                if buf.len() != expected_raw_bytes {
                    return Err(CoreError::data(
                        "source_mssql_bak",
                        "backup file size changed while reloading",
                    ));
                }
                let container = BakContainer::parse(&buf).map_err(CoreError::from)?;
                let reloaded_plan = container
                    .plan_v2_decompression(max_uncompressed_bytes)
                    .map_err(CoreError::from)?;
                if reloaded_plan != expected_plan {
                    return Err(CoreError::data(
                        "source_mssql_bak",
                        "backup file changed while reloading",
                    ));
                }
                Ok((Arc::from(buf), container, combined_permit))
            },
        )
        .await
        .map_err(|_| CoreError::transient("source_mssql_bak", "file reload task aborted"))?
    }

    /// Materialize the uncompressed MTF byte buffer (either zero-copy view for `TAPE` or
    /// budgeted decompression for `MSSQLBAK` v2), plus the parsed [`BakContainer`].
    async fn load_mtf_stream(
        &self,
        ctx: &Ctx,
    ) -> CoreResult<(BakContainer, MtfBuffer, BudgetPermit)> {
        let (raw, raw_permit) = self.load_raw_input(ctx).await?;
        // Move both `raw` and `raw_permit` into the blocking parse task so `raw_permit` stays
        // bound to `raw`'s lifetime if the awaiting future is dropped or aborted.
        let (raw, container, raw_permit) = tokio::task::spawn_blocking(
            move || -> CoreResult<(Arc<[u8]>, BakContainer, BudgetPermit)> {
                let container = BakContainer::parse(&raw).map_err(CoreError::from)?;
                Ok((raw, container, raw_permit))
            },
        )
        .await
        .map_err(|_| CoreError::transient("source_mssql_bak", "container parse task aborted"))??;

        match container.format {
            ContainerFormat::MtfUncompressed => Ok((container, MtfBuffer::Shared(raw), raw_permit)),
            ContainerFormat::MssqlBakV2 { .. } => {
                let plan = container
                    .plan_v2_decompression(self.config.max_uncompressed_bytes)
                    .map_err(CoreError::from)?;
                let capacity = ctx.budget().capacity();
                let raw_bytes = raw_permit.bytes();
                let Some(combined) = raw_bytes.checked_add(plan.total_with_scratch) else {
                    drop(raw);
                    drop(raw_permit);
                    return Err(CoreError::BudgetExceeded {
                        requested: usize::MAX,
                        capacity,
                    });
                };
                if combined > capacity {
                    drop(raw);
                    drop(raw_permit);
                    return Err(CoreError::BudgetExceeded {
                        requested: combined,
                        capacity,
                    });
                }
                if ctx.is_cancelled() {
                    return Err(CoreError::Cancelled);
                }

                // Attempt a non-blocking acquisition for the decompression working set first.
                // If permits are not immediately free, release `raw_permit` (and `raw` itself on
                // `BakInput::Path` so parked tasks do not retain unbudgeted buffers in RAM) and
                // acquire a single combined permit so no task ever holds one permit while awaiting
                // another on the same `ByteBudget`.
                let (raw, container, combined_permit) = if let Some(decomp_permit) =
                    ctx.budget().try_acquire(plan.total_with_scratch)?
                {
                    let mut permit = raw_permit;
                    permit.merge(decomp_permit)?;
                    (raw, container, permit)
                } else {
                    match &self.input {
                        BakInput::Path(path) => {
                            drop(raw);
                            drop(raw_permit);
                            drop(container);
                            let combined_permit = ctx
                                .budget()
                                .acquire_cancellable(combined, ctx.cancel())
                                .await?;
                            Self::reload_path_under_combined_permit(
                                path.clone(),
                                raw_bytes,
                                plan,
                                self.config.max_uncompressed_bytes,
                                combined_permit,
                            )
                            .await?
                        }
                        BakInput::Bytes(_) => {
                            drop(raw_permit);
                            let combined_permit = ctx
                                .budget()
                                .acquire_cancellable(combined, ctx.cancel())
                                .await?;
                            (raw, container, combined_permit)
                        }
                    }
                };

                let cancel = ctx.cancel().clone();
                let (container, mtf_vec, permit) = tokio::task::spawn_blocking(
                    move || -> CoreResult<(BakContainer, Vec<u8>, BudgetPermit)> {
                        let (mtf_vec, mut permit) = decompress_mssqlbak_v2_with_permit(
                            &container,
                            &plan,
                            &raw,
                            combined_permit,
                            &cancel,
                        )
                        .map_err(CoreError::from)?;

                        // Drop the compressed input buffer and release its permit bytes inside the
                        // blocking closure so permit accounting matches resident memory even if the
                        // awaiting future is dropped.
                        drop(raw);
                        if raw_bytes > 0 {
                            permit.release(raw_bytes)?;
                        }
                        Ok((container, mtf_vec, permit))
                    },
                )
                .await
                .map_err(|_| {
                    CoreError::transient("source_mssql_bak", "decompression task aborted")
                })??;

                Ok((container, MtfBuffer::Owned(mtf_vec), permit))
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
                        iter_mqda_pages_with_offsets(mtf, |off, raw_page| {
                            page_offsets.push((off, raw_page));
                            Ok(())
                        })?;
                        let alloc_index =
                            AllocationIndex::from_mtf_pages_for_aus(page_offsets, &relevant_aus)?;

                        Ok(CachedBackupMetadata {
                            container,
                            discovered,
                            alloc_index,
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
        let budget = Arc::clone(ctx.budget());
        let cancel = ctx.cancel().clone();
        let table_id = selection.table.clone();
        let target_aus: HashSet<u64> = layout.allocation_unit_ids.iter().copied().collect();
        let cd_bit_mask = layout.cd_bit_column_mask();

        // Check whether Selective compressed-chunk decompression applies!
        if let Some(PartitionSpec::Selective {
            file_id,
            start_extent,
            end_extent,
        }) = spec
        {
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

            if matches!(meta.container.format, ContainerFormat::MssqlBakV2 { .. }) {
                let (raw, raw_permit) = self.load_raw_input(ctx).await?;
                let target_batch_bytes = self.config.target_batch_bytes;
                let (tx, rx) = mpsc::channel(channel_cap);
                let rt_handle = tokio::runtime::Handle::current();

                // Collect target chunks for the requested extent range (plus LOB chunks & offsets
                // ONLY if a projected column is variable-length and the table has LOB AUs!).
                let target_chunks = meta
                    .alloc_index
                    .chunks_for_extent_range(&meta.container, extent_range);
                let has_projected_var = projected_cols.iter().any(|c| c.leaf_offset < 0);
                let (lob_chunks, lob_page_offsets) =
                    if has_projected_var && !layout.lob_allocation_unit_ids.is_empty() {
                        let lob_aus: HashSet<u64> =
                            layout.lob_allocation_unit_ids.iter().copied().collect();
                        let lob_pages = meta.alloc_index.page_set_for_aus(&lob_aus);
                        let mut cset = BTreeSet::new();
                        let mut offsets = Vec::with_capacity(lob_pages.len());
                        for &pid in lob_pages.iter() {
                            if let Some(&off) = meta.alloc_index.page_mtf_offsets.get(&pid) {
                                offsets.push(off);
                                for c_idx in
                                    crate::selective::chunks_overlapping_page(&meta.container, off)
                                {
                                    cset.insert(c_idx);
                                }
                            }
                        }
                        (cset.into_iter().collect::<Vec<usize>>(), offsets)
                    } else {
                        (Vec::new(), Vec::new())
                    };

                tokio::task::spawn_blocking(move || {
                    let res = run_selective_v2_decode(
                        raw,
                        raw_permit,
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
                        forward_stream_error(&rt_handle, &tx, &cancel, CoreError::from(err));
                    }
                });

                return Ok(channel_batch_stream(rx));
            }
        }

        // Standard Streaming (or Selective on uncompressed MTF) path with bounded channel!
        let (container, mtf_buf, mtf_permit) = self.load_mtf_stream(ctx).await?;
        let scan_filter = resolve_mtf_scan_filter(&container, spec)?;
        let target_batch_bytes = self.config.target_batch_bytes;
        let (tx, rx) = mpsc::channel(channel_cap);
        let rt_handle = tokio::runtime::Handle::current();

        tokio::task::spawn_blocking(move || {
            let held_by_self = mtf_permit.bytes();
            let effective_batch_bytes = compute_effective_batch_bytes(
                target_batch_bytes,
                &budget,
                held_by_self,
                channel_cap,
            );
            let _mtf_permit = mtf_permit;
            let res = run_mtf_streaming_decode(
                mtf_buf.as_slice(),
                scan_filter,
                &target_aus,
                &cd_bit_mask,
                projected_schema,
                &projected_cols,
                max_lob_bytes,
                effective_batch_bytes,
                held_by_self,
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

#[derive(Debug, Clone, Copy)]
enum MtfScanFilter {
    All,
    ByteRange(u64, u64),
    ExtentRange(ExtentRange),
}

fn resolve_mtf_scan_filter(
    container: &BakContainer,
    spec: Option<&PartitionSpec>,
) -> CoreResult<MtfScanFilter> {
    let Some(spec) = spec else {
        return Ok(MtfScanFilter::All);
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
            match container.format {
                ContainerFormat::MtfUncompressed => {
                    if start_block == 0 && end_block == 1 {
                        Ok(MtfScanFilter::ByteRange(
                            0,
                            container.total_uncompressed_bytes,
                        ))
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
                    Ok(MtfScanFilter::ByteRange(start_off, end_off))
                }
            }
        }
        PartitionSpec::Selective {
            file_id,
            start_extent,
            end_extent,
        } => {
            if end_extent <= start_extent {
                return Err(CoreError::data(
                    "source_mssql_bak",
                    "empty or inverted selective partition extent range",
                ));
            }
            Ok(MtfScanFilter::ExtentRange(ExtentRange {
                file_id,
                start_extent,
                end_extent,
            }))
        }
        _ => Err(CoreError::data(
            "source_mssql_bak",
            "unsupported PartitionSpec variant for mssql-bak",
        )),
    }
}

#[allow(clippy::too_many_arguments, clippy::too_many_lines)]
fn run_selective_v2_decode(
    raw_bak: Arc<[u8]>,
    raw_permit: BudgetPermit,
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

    let (runs, stats) = decompress_selected_chunks(
        &raw_bak,
        &meta.container,
        &combined_chunks,
        max_uncomp,
        Some(budget),
    )?;

    // Release the compressed backup buffer and its ByteBudget permit immediately once target
    // chunks are decompressed so batch permits never contend with `raw_permit`.
    drop(raw_bak);
    drop(raw_permit);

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

#[allow(clippy::too_many_arguments)]
fn run_mtf_streaming_decode(
    mtf_bytes: &[u8],
    filter: MtfScanFilter,
    target_aus: &HashSet<u64>,
    cd_bit_mask: &[bool],
    projected_schema: arrow_schema::SchemaRef,
    projected_cols: &[PhysicalColumn],
    max_lob_bytes: usize,
    effective_batch_bytes: usize,
    held_by_self: usize,
    max_rows: Option<usize>,
    table_id: &unbak_core::TableId,
    budget: &ByteBudget,
    cancel: &tokio_util::sync::CancellationToken,
    rt_handle: &tokio::runtime::Handle,
    tx: &mpsc::Sender<CoreResult<(RecordBatch, BudgetPermit)>>,
) -> BakResult<()> {
    // Only index LOB pages if at least one projected column is variable-length (ADR 0006).
    let has_projected_var = projected_cols.iter().any(|c| c.leaf_offset < 0);
    let mut lob_store = LobPageStore::new();
    if has_projected_var {
        iter_mqda_pages_with_offsets(mtf_bytes, |_off, raw_page| {
            let _ = lob_store.insert_page(raw_page)?;
            Ok(())
        })?;
    }
    let lob_ref = (lob_store.page_count() > 0).then_some(&lob_store);

    let mut builder = ProjectedBatchBuilder::new(projected_schema, projected_cols)?;
    let mut emitted_rows = 0usize;
    let mut batches_sent = 0usize;
    let mut receiver_closed = false;

    iter_mqda_pages_with_offsets(mtf_bytes, |page_mtf_offset, raw_page| {
        if receiver_closed {
            return Ok(());
        }
        if cancel.is_cancelled() {
            return Err(BakError::Core(CoreError::Cancelled));
        }
        if let MtfScanFilter::ByteRange(start_off, end_off) = filter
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
        if let MtfScanFilter::ExtentRange(ext_range) = filter {
            let Ok(fid_u16) = u16::try_from(hdr.file_id) else {
                return Ok(());
            };
            let Some(ext) = PageId::new(hdr.file_id, hdr.page_id).extent_id() else {
                return Ok(());
            };
            if fid_u16 != ext_range.file_id
                || ext < ext_range.start_extent
                || ext >= ext_range.end_extent
            {
                return Ok(());
            }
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
        }

        Ok(())
    })?;

    if !receiver_closed && builder.row_count() > 0 {
        let batch = builder.finish_batch()?;
        let _ = send_budgeted_batch(batch, budget, held_by_self, cancel, rt_handle, tx)?;
        batches_sent += 1;
    }

    tracing::debug!(
        table = %table_id,
        mode = "streaming",
        rows = emitted_rows,
        batches = batches_sent,
        "decoded SQL Server streaming backup partition"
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
            Ok(())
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

        Ok(())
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

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use tokio_util::sync::CancellationToken;
    use unbak_core::RunId;

    use super::*;
    use crate::container::{CHUNK_HEADER_SIZE, MSSQLBAK_HEADER_SIZE};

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
        if payload.len() >= 4 {
            payload[0..4].copy_from_slice(b"TAPE");
        }
        buf.extend_from_slice(&payload);

        // Segment end marker (0x24) padded to next 4 KiB boundary.
        buf.extend_from_slice(&0x24u32.to_le_bytes());
        let aligned = buf.len().div_ceil(4096) * 4096;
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
    async fn mssqlbak_v2_load_mtf_stream_releases_raw_permit_under_contention() {
        // 16 sectors = 8 KiB uncompressed, raw file = 12 KiB, combined = 20 KiB.
        let container_bytes = build_synthetic_v2_uncompressed_container(16);
        let raw_len = container_bytes.len();
        let total_uncomp = 16 * 512;
        let combined = raw_len + total_uncomp;
        let capacity = combined + 4096;

        let budget = Arc::new(ByteBudget::new(capacity).expect("create ByteBudget"));
        // Hold enough bytes so `load_raw_input` (raw_len) succeeds, but `try_acquire(total_uncomp)`
        // returns `None`, exercising the drop-raw-permit + combined `acquire_cancellable` path.
        let contender_bytes = capacity - raw_len - (total_uncomp / 2);
        let contender_permit = budget
            .acquire(contender_bytes)
            .await
            .expect("acquire contender permit");

        let cancel = CancellationToken::new();
        let ctx = Ctx::new(
            RunId::new("verify-contention"),
            Arc::clone(&budget),
            cancel.clone(),
        );
        let source = MssqlBakSource::from_bytes(container_bytes);

        let release_handle = tokio::task::spawn_blocking(move || {
            std::thread::sleep(Duration::from_millis(50));
            drop(contender_permit);
        });

        let (_, mtf_buf, mtf_permit) =
            with_timeout(Duration::from_secs(2), source.load_mtf_stream(&ctx))
                .await
                .expect("load_mtf_stream must not deadlock under contention")
                .expect("load_mtf_stream should succeed once contender releases");
        release_handle.await.expect("contender task finished");

        assert_eq!(mtf_buf.as_slice().len(), total_uncomp);
        assert_eq!(mtf_permit.bytes(), total_uncomp);
        drop(mtf_permit);
        assert_eq!(budget.stats().in_use, 0);
    }

    #[tokio::test]
    async fn mssqlbak_v2_path_contention_drops_raw_and_reloads_under_combined_permit() {
        let container_bytes = build_synthetic_v2_uncompressed_container(16);
        let raw_len = container_bytes.len();
        let total_uncomp = 16 * 512;
        let combined = raw_len + total_uncomp;
        let capacity = combined + 4096;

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
        // Hold enough bytes so initial `load_raw_input` succeeds, but `try_acquire(total_uncomp)`
        // returns `None`, triggering the drop-`raw` + drop-`raw_permit` + reload path.
        let contender_bytes = capacity - raw_len - (total_uncomp / 2);
        let contender_permit = budget
            .acquire(contender_bytes)
            .await
            .expect("acquire contender permit");

        let cancel = CancellationToken::new();
        let ctx = Ctx::new(
            RunId::new("verify-path-contention"),
            Arc::clone(&budget),
            cancel,
        );
        let source = MssqlBakSource::from_path(&fixture_path);

        let release_handle = tokio::task::spawn_blocking(move || {
            std::thread::sleep(Duration::from_millis(50));
            drop(contender_permit);
        });

        let (_, mtf_buf, mtf_permit) =
            with_timeout(Duration::from_secs(2), source.load_mtf_stream(&ctx))
                .await
                .expect("path load_mtf_stream must not deadlock under contention")
                .expect("path load_mtf_stream should reload and succeed once contender releases");
        release_handle.await.expect("contender task finished");

        assert_eq!(mtf_buf.as_slice().len(), total_uncomp);
        assert_eq!(mtf_permit.bytes(), total_uncomp);
        drop(mtf_permit);
        assert_eq!(budget.stats().in_use, 0);
    }

    fn build_multi_chunk_xpress_bak(num_chunks: usize, chunk_sectors: u32) -> (Vec<u8>, Vec<u8>) {
        let chunk_len = usize::try_from(chunk_sectors).expect("usize") * 512;
        let mut table = [0u8; 256];
        let sym = usize::from(b'A');
        let byte_idx = sym / 2;
        if sym % 2 == 0 {
            table[byte_idx] |= 1;
        } else {
            table[byte_idx] |= 1 << 4;
        }
        let mut payload = table.to_vec();
        payload.resize(table.len() + (chunk_len / 8) + 4, 0);
        let comp_len = u32::try_from(payload.len()).expect("payload len fits u16");

        let mut buf = vec![0u8; MSSQLBAK_HEADER_SIZE];
        buf[0..8].copy_from_slice(b"MSSQLBAK");
        buf[8..12].copy_from_slice(&2u32.to_le_bytes());
        buf[12..16].copy_from_slice(&3u32.to_le_bytes()); // XPRESS

        for _ in 0..num_chunks {
            let w0: u32 = 0x21u32 | (chunk_sectors << 8) | (comp_len << 16);
            buf.extend_from_slice(&w0.to_le_bytes());
            buf.extend_from_slice(&[0u8; CHUNK_HEADER_SIZE - 4]);
            buf.extend_from_slice(&payload);
        }
        buf.extend_from_slice(&0x24u32.to_le_bytes());
        let rem = buf.len() % 4096;
        if rem != 0 {
            buf.resize(buf.len() + (4096 - rem), 0);
        }

        let expected = vec![b'A'; chunk_len * num_chunks];
        (buf, expected)
    }

    fn build_multi_chunk_zstd_bak(num_chunks: usize, chunk_sectors: u32) -> (Vec<u8>, Vec<u8>) {
        use ruzstd::encoding::{CompressionLevel, compress_to_vec};

        let chunk_len = usize::try_from(chunk_sectors).expect("usize") * 512;
        let mut plain = vec![0u8; chunk_len];
        for (i, b) in plain.iter_mut().enumerate() {
            *b = u8::try_from((i * 31 + 17) & 0xff).expect("u8");
        }
        let comp = compress_to_vec(plain.as_slice(), CompressionLevel::Fastest);
        let comp_len = u32::try_from(comp.len()).expect("comp len fits u16");

        let mut buf = vec![0u8; MSSQLBAK_HEADER_SIZE];
        buf[0..8].copy_from_slice(b"MSSQLBAK");
        buf[8..12].copy_from_slice(&2u32.to_le_bytes());
        buf[12..16].copy_from_slice(&4u32.to_le_bytes()); // ZSTD

        for _ in 0..num_chunks {
            let w0: u32 = 0x21u32 | (chunk_sectors << 8) | (comp_len << 16);
            buf.extend_from_slice(&w0.to_le_bytes());
            buf.extend_from_slice(&[0u8; CHUNK_HEADER_SIZE - 4]);
            buf.extend_from_slice(&comp);
        }
        buf.extend_from_slice(&0x24u32.to_le_bytes());
        let rem = buf.len() % 4096;
        if rem != 0 {
            buf.resize(buf.len() + (4096 - rem), 0);
        }

        let mut expected = Vec::with_capacity(chunk_len * num_chunks);
        for _ in 0..num_chunks {
            expected.extend_from_slice(&plain);
        }
        (buf, expected)
    }

    #[tokio::test(flavor = "current_thread")]
    async fn load_mtf_stream_offloads_xpress_and_zstd_and_cancels_cleanly() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

        let fixtures = [
            build_multi_chunk_xpress_bak(32, 16), // 32 * 8 KiB = 256 KiB XPRESS
            build_multi_chunk_zstd_bak(32, 16),   // 32 * 8 KiB = 256 KiB ZSTD
        ];

        for (bak, expected) in fixtures {
            let budget = Arc::new(ByteBudget::new(8 * 1024 * 1024).expect("budget"));
            let cancel = CancellationToken::new();
            let ctx = Ctx::new(RunId::new("test-offload"), Arc::clone(&budget), cancel);
            let source = MssqlBakSource::from_bytes(bak.clone());

            let done = Arc::new(AtomicBool::new(false));
            let ticks = Arc::new(AtomicUsize::new(0));
            let done_hb = Arc::clone(&done);
            let ticks_hb = Arc::clone(&ticks);
            let hb = tokio::spawn(async move {
                while !done_hb.load(Ordering::Relaxed) {
                    ticks_hb.fetch_add(1, Ordering::Relaxed);
                    tokio::task::yield_now().await;
                }
            });

            let (container, mtf_buf, mtf_permit) =
                source.load_mtf_stream(&ctx).await.expect("load_mtf_stream");
            done.store(true, Ordering::Relaxed);
            hb.await.expect("heartbeat task");

            assert!(
                ticks.load(Ordering::Relaxed) > 0,
                "heartbeat task must tick while load_mtf_stream parses and decompresses"
            );
            assert_eq!(container.chunks.len(), 32);
            assert_eq!(mtf_buf.as_slice(), expected.as_slice());
            // Compressed input permit must already be released; only the decompressed MTF permit remains.
            assert_eq!(mtf_permit.bytes(), expected.len());
            assert_eq!(budget.stats().in_use, expected.len());
            drop(mtf_permit);
            assert_eq!(budget.stats().in_use, 0);

            // Cancelled context stops cleanly with zero leaked budget.
            let cancelled = CancellationToken::new();
            cancelled.cancel();
            let cancelled_ctx = Ctx::new(
                RunId::new("test-offload-cancel"),
                Arc::clone(&budget),
                cancelled,
            );
            let err = source.load_mtf_stream(&cancelled_ctx).await;
            assert!(matches!(err, Err(CoreError::Cancelled)));
            assert_eq!(budget.stats().in_use, 0);
        }
    }
}
