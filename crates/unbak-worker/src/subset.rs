//! Spillable kept-key store, deterministic FK-graph subsetting transforms, and topological
//! wave execution for multi-table [`CompiledPolicyPlan`] runs.

use std::cmp::Reverse;
use std::collections::{BTreeMap, BTreeSet, BinaryHeap, HashSet, VecDeque};
use std::fmt;
use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io::{BufReader, BufWriter, Read, Write};
#[cfg(not(unix))]
use std::io::{Seek, SeekFrom};
#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, FileExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, RwLock};

use arrow_array::builder::{BooleanBuilder, StringBuilder};
use arrow_array::{
    Array, BinaryArray, BooleanArray, Date32Array, Date64Array, Decimal128Array,
    FixedSizeBinaryArray, Float32Array, Float64Array, Int8Array, Int16Array, Int32Array,
    Int64Array, LargeBinaryArray, LargeStringArray, RecordBatch, StringArray,
    TimestampMicrosecondArray, TimestampMillisecondArray, TimestampNanosecondArray,
    TimestampSecondArray, UInt8Array, UInt16Array, UInt32Array, UInt64Array,
};
use arrow_schema::{DataType, Field, Schema, SchemaRef, TimeUnit};
use arrow_select::filter::filter_record_batch;
use hmac::{Hmac, KeyInit, Mac};
use sha2::{Digest, Sha256};
use tokio::task::{JoinError, JoinSet};
use tokio_util::sync::CancellationToken;
use unbak_core::{
    BudgetPermit, ByteBudget, CommitInfo, Ctx, DESTINATION_METADATA_COLUMNS,
    DestinationNamingConfig, Error, Partition, PartitionWrite, Selection, Sink, Source,
    StageHandle, TableId, TargetSchema, Transform, WriteMode, append_destination_metadata_fields,
    validate_destination_naming_config,
};
use unbak_policy::{
    AggregateId, BoundPredicate, CompiledPolicyPlan, CompiledTablePlan, ForeignKeyFilter,
    KeySetExport, KeySetId, RowPredicate, SubsetTableRole, TableMode,
};
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::aggregate::{AggregateAccumulatingTransform, AggregateInjectTransform, AggregateStore};

use crate::error::{Result, WorkerError};
use crate::lineage::PartitionExecutionReport;
use crate::post_job::{PostJobExecutionSummary, PostJobScriptSpec, execute_post_job_scripts};
use crate::runner::{WorkerConfig, WorkerRunner};
use crate::watermark::{
    TableWatermarkState, WatermarkFilterAndTrackTransform, WatermarkStore, WatermarkTracker,
    WatermarkValue, compose_watermark_predicate,
};

/// Default in-memory byte budget for [`KeptKeyStore`] before spilling sorted keyed-digest chunks
/// to disk (16 MiB).
pub const DEFAULT_KEPT_KEY_MEMORY_BUDGET: usize = 16 * 1024 * 1024;

/// Fixed width in bytes of each per-run keyed HMAC-SHA256 key digest stored in RAM and on disk.
pub(crate) const KEY_DIGEST_BYTES: usize = 32;

/// Page size in bytes for sparse fence-key indexing and coalesced positional reads (4 KiB).
pub(crate) const SPILL_PAGE_BYTES: usize = 4096;

/// Number of 32-byte key digests stored per 4 KiB page.
const DIGESTS_PER_PAGE: usize = SPILL_PAGE_BYTES / KEY_DIGEST_BYTES;

/// Number of contiguous 4 KiB pages read per batch when scanning a spill file for fence keys
/// (64 pages = 256 KiB).
const FENCE_INDEX_READ_BATCH_PAGES: usize = 64;

/// Maximum number of sorted files merged in one streaming k-way merge pass to stay well below
/// OS open file-descriptor limits.
const MAX_MERGE_FAN_IN: usize = 256;

/// Domain separation prefix mixed into every kept-key HMAC-SHA256 digest.
const KEPT_KEY_HMAC_DOMAIN: &[u8] = b"unbak-kept-key-v1\0";

/// Fixed-width 32-byte per-run keyed HMAC-SHA256 digest of an encoded key.
pub type KeyDigest = [u8; KEY_DIGEST_BYTES];
type FenceIndex = Arc<Vec<KeyDigest>>;
type HmacSha256 = Hmac<Sha256>;

/// Safe, stateless positional read wrapper around a read-only [`File`].
///
/// Uses lock-free `pread` (`FileExt::read_exact_at`) on Unix and a mutex-guarded `seek` +
/// `read_exact` fallback on non-Unix targets while preserving `#![forbid(unsafe_code)]`.
#[derive(Debug)]
pub(crate) struct PositionalFile {
    #[cfg(unix)]
    file: File,
    #[cfg(not(unix))]
    file: Mutex<File>,
}

impl PositionalFile {
    pub(crate) fn open_read_only(path: &Path) -> std::io::Result<Self> {
        let file = File::open(path)?;
        Ok(Self {
            #[cfg(unix)]
            file,
            #[cfg(not(unix))]
            file: Mutex::new(file),
        })
    }

    pub(crate) fn read_exact_at(&self, offset: u64, buf: &mut [u8]) -> std::io::Result<()> {
        #[cfg(unix)]
        {
            self.file.read_exact_at(buf, offset)
        }
        #[cfg(not(unix))]
        {
            let mut guard = self
                .file
                .lock()
                .map_err(|_| std::io::Error::other("positional file lock poisoned"))?;
            guard.seek(SeekFrom::Start(offset))?;
            guard.read_exact(buf)
        }
    }
}

fn positional_binary_search(
    file: &PositionalFile,
    count: u64,
    target: &KeyDigest,
) -> std::io::Result<bool> {
    if count == 0 {
        return Ok(false);
    }
    let mut lo: u64 = 0;
    let mut hi: u64 = count;
    let mut digest_buf = [0_u8; KEY_DIGEST_BYTES];
    let stride = u64::try_from(KEY_DIGEST_BYTES).unwrap_or(32);

    while lo < hi {
        let mid = lo.midpoint(hi);
        let byte_offset = mid.checked_mul(stride).ok_or_else(|| {
            std::io::Error::new(std::io::ErrorKind::InvalidData, "spill offset overflow")
        })?;
        file.read_exact_at(byte_offset, &mut digest_buf)?;

        match digest_buf.cmp(target) {
            std::cmp::Ordering::Equal => return Ok(true),
            std::cmp::Ordering::Less => lo = mid + 1,
            std::cmp::Ordering::Greater => hi = mid,
        }
    }
    Ok(false)
}

fn binary_search_page(page_bytes: &[u8], record_count: usize, target: &KeyDigest) -> bool {
    let mut lo = 0usize;
    let mut hi = record_count;
    while lo < hi {
        let mid = lo.midpoint(hi);
        let start = mid.saturating_mul(KEY_DIGEST_BYTES);
        let end = start.saturating_add(KEY_DIGEST_BYTES);
        let Some(slice) = page_bytes.get(start..end) else {
            return false;
        };
        match slice.cmp(target.as_slice()) {
            std::cmp::Ordering::Equal => return true,
            std::cmp::Ordering::Less => lo = mid + 1,
            std::cmp::Ordering::Greater => hi = mid,
        }
    }
    false
}

pub(crate) fn create_private_spill_file(path: &Path) -> std::io::Result<File> {
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        opts.mode(0o600);
    }
    opts.open(path)
}

fn build_fence_keys_from_sorted(digests: &[KeyDigest]) -> Vec<KeyDigest> {
    digests.iter().step_by(DIGESTS_PER_PAGE).copied().collect()
}

pub(crate) fn retain_fence_index_from_permit(
    budget: &ByteBudget,
    fence_keys: Vec<KeyDigest>,
    held_permit: &mut Option<BudgetPermit>,
    min_headroom: usize,
) -> (Option<Vec<KeyDigest>>, Option<BudgetPermit>) {
    let Some(index_bytes) = fence_keys.len().checked_mul(KEY_DIGEST_BYTES) else {
        return (None, None);
    };
    let max_index_bytes = budget.capacity().saturating_sub(min_headroom);
    let Some(permit) = held_permit.as_mut() else {
        return (None, None);
    };
    let post_available = budget.available().saturating_add(permit.bytes());
    if index_bytes == 0
        || index_bytes > max_index_bytes
        || index_bytes > permit.bytes()
        || post_available < index_bytes.saturating_add(min_headroom)
    {
        return (None, None);
    }
    match permit.split(index_bytes) {
        Ok(fence_permit) => (Some(fence_keys), Some(fence_permit)),
        Err(_) => (None, None),
    }
}

fn dedup_pending_digests(
    pending: &mut [(KeyDigest, usize)],
) -> (Vec<KeyDigest>, Vec<(usize, usize)>) {
    pending.sort_unstable_by_key(|a| a.0);
    let mut unique_digests = Vec::new();
    let mut unique_spans = Vec::new();
    let mut cursor = 0usize;
    while cursor < pending.len() {
        let digest = pending[cursor].0;
        let mut end = cursor + 1;
        while end < pending.len() && pending[end].0 == digest {
            end += 1;
        }
        unique_digests.push(digest);
        unique_spans.push((cursor, end));
        cursor = end;
    }
    (unique_digests, unique_spans)
}

struct IndexedSpillView<'a> {
    file: &'a PositionalFile,
    count: u64,
    fence_index: Option<&'a [KeyDigest]>,
    #[cfg(test)]
    page_reads: &'a AtomicU64,
}

fn read_and_search_page(
    view: &IndexedSpillView<'_>,
    page_idx: usize,
    page_buf: &mut [u8; SPILL_PAGE_BYTES],
    sorted_unique: &[KeyDigest],
    matched: &mut [bool],
    candidates: &[usize],
) -> std::io::Result<usize> {
    if candidates.is_empty() {
        return Ok(0);
    }
    let digests_per_page_u64 = u64::try_from(DIGESTS_PER_PAGE).unwrap_or(128);
    let digest_bytes_u64 = u64::try_from(KEY_DIGEST_BYTES).unwrap_or(32);

    let page_idx_u64 = u64::try_from(page_idx)
        .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidData, "page index overflow"))?;
    let page_start_record = page_idx_u64
        .checked_mul(digests_per_page_u64)
        .ok_or_else(|| {
            std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "page record offset overflow",
            )
        })?;
    let records_in_page_u64 = view
        .count
        .saturating_sub(page_start_record)
        .min(digests_per_page_u64);
    let records_in_page = usize::try_from(records_in_page_u64).unwrap_or(0);
    if records_in_page == 0 {
        return Ok(0);
    }
    let bytes_to_read = records_in_page
        .checked_mul(KEY_DIGEST_BYTES)
        .ok_or_else(|| {
            std::io::Error::new(std::io::ErrorKind::InvalidData, "page byte length overflow")
        })?;
    let byte_offset = page_start_record
        .checked_mul(digest_bytes_u64)
        .ok_or_else(|| {
            std::io::Error::new(std::io::ErrorKind::InvalidData, "page byte offset overflow")
        })?;
    let page_slice = page_buf.get_mut(..bytes_to_read).ok_or_else(|| {
        std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "page buffer slice overflow",
        )
    })?;
    view.file.read_exact_at(byte_offset, page_slice)?;
    #[cfg(test)]
    view.page_reads.fetch_add(1, Ordering::Relaxed);

    let mut newly_matched = 0usize;
    for &idx in candidates {
        if let Some(digest) = sorted_unique.get(idx)
            && binary_search_page(page_slice, records_in_page, digest)
            && let Some(slot) = matched.get_mut(idx)
            && !*slot
        {
            *slot = true;
            newly_matched = newly_matched.saturating_add(1);
        }
    }
    Ok(newly_matched)
}

fn lookup_sorted_unique_digests(
    view: &IndexedSpillView<'_>,
    sorted_unique: &[KeyDigest],
    matched: &mut [bool],
) -> std::io::Result<usize> {
    if view.count == 0 || sorted_unique.is_empty() {
        return Ok(0);
    }

    let mut newly_matched = 0usize;
    if let Some(fence_keys) = view.fence_index {
        let mut page_buf = [0_u8; SPILL_PAGE_BYTES];
        let mut current_page: Option<usize> = None;
        let mut page_candidates: Vec<usize> = Vec::new();

        for (idx, digest) in sorted_unique.iter().enumerate() {
            if matched.get(idx).copied().unwrap_or(true) {
                continue;
            }
            let pos = fence_keys.partition_point(|k| k <= digest);
            if pos == 0 {
                continue;
            }
            let page_idx = pos - 1;
            if fence_keys.get(page_idx) == Some(digest) {
                if let Some(slot) = matched.get_mut(idx) {
                    *slot = true;
                }
                newly_matched = newly_matched.saturating_add(1);
                continue;
            }
            if current_page != Some(page_idx) {
                if let Some(prev_page) = current_page {
                    newly_matched = newly_matched.saturating_add(read_and_search_page(
                        view,
                        prev_page,
                        &mut page_buf,
                        sorted_unique,
                        matched,
                        &page_candidates,
                    )?);
                    page_candidates.clear();
                }
                current_page = Some(page_idx);
            }
            page_candidates.push(idx);
        }

        if let Some(last_page) = current_page {
            newly_matched = newly_matched.saturating_add(read_and_search_page(
                view,
                last_page,
                &mut page_buf,
                sorted_unique,
                matched,
                &page_candidates,
            )?);
        }
        return Ok(newly_matched);
    }

    // Unindexed fallback (e.g. tiny ByteBudget): run lock-free positional binary search per
    // unresolved unique digest.
    for (idx, digest) in sorted_unique.iter().enumerate() {
        if matched.get(idx).copied().unwrap_or(true) {
            continue;
        }
        if positional_binary_search(view.file, view.count, digest)? {
            if let Some(slot) = matched.get_mut(idx) {
                *slot = true;
            }
            newly_matched = newly_matched.saturating_add(1);
        }
    }
    Ok(newly_matched)
}

/// On-disk sorted, deduplicated fixed-width 32-byte keyed-HMAC digest chunk enabling O(log N)
/// lock-free positional binary search and page-coalesced indexed lookups with zero plaintext
/// PK/FK values on disk (ADR 0008).
#[derive(Debug)]
struct SpillChunk {
    path: PathBuf,
    file: Arc<PositionalFile>,
    count: u64,
    min_digest: Option<KeyDigest>,
    max_digest: Option<KeyDigest>,
    fence_index: Option<FenceIndex>,
    fence_permit: Option<BudgetPermit>,
    #[cfg(test)]
    page_reads: Arc<AtomicU64>,
}

/// Lightweight lock-free reader snapshot of a [`SpillChunk`] without holding its [`BudgetPermit`].
struct SpillChunkSnapshot {
    file: Arc<PositionalFile>,
    count: u64,
    min_digest: Option<KeyDigest>,
    max_digest: Option<KeyDigest>,
    fence_index: Option<FenceIndex>,
    #[cfg(test)]
    page_reads: Arc<AtomicU64>,
}

impl SpillChunk {
    fn write_sorted(
        path: PathBuf,
        digests: &mut Vec<KeyDigest>,
    ) -> std::io::Result<(Self, Vec<KeyDigest>)> {
        digests.sort_unstable();
        digests.dedup();

        let min_digest = digests.first().copied();
        let max_digest = digests.last().copied();
        let fence_keys = build_fence_keys_from_sorted(digests);

        let file = create_private_spill_file(&path)?;
        let mut writer = BufWriter::new(file);
        for digest in digests.iter() {
            if let Err(err) = writer.write_all(digest) {
                drop(writer);
                let _ = fs::remove_file(&path);
                return Err(err);
            }
        }
        if let Err(err) = writer.flush() {
            drop(writer);
            let _ = fs::remove_file(&path);
            return Err(err);
        }
        drop(writer);

        let read_file = match PositionalFile::open_read_only(&path) {
            Ok(f) => Arc::new(f),
            Err(err) => {
                let _ = fs::remove_file(&path);
                return Err(err);
            }
        };

        Ok((
            Self {
                path,
                file: read_file,
                count: u64::try_from(digests.len()).unwrap_or(0),
                min_digest,
                max_digest,
                fence_index: None,
                fence_permit: None,
                #[cfg(test)]
                page_reads: Arc::new(AtomicU64::new(0)),
            },
            fence_keys,
        ))
    }

    fn snapshot(&self) -> SpillChunkSnapshot {
        SpillChunkSnapshot {
            file: Arc::clone(&self.file),
            count: self.count,
            min_digest: self.min_digest,
            max_digest: self.max_digest,
            fence_index: self.fence_index.clone(),
            #[cfg(test)]
            page_reads: Arc::clone(&self.page_reads),
        }
    }
}

#[derive(Debug)]
struct SealedSpilledFile {
    path: PathBuf,
    file: Arc<PositionalFile>,
    count: u64,
    fence_index: Option<FenceIndex>,
    #[cfg(test)]
    page_reads: AtomicU64,
}

impl SealedSpilledFile {
    fn contains_batch(&self, hashed: &[Option<KeyDigest>]) -> std::io::Result<Vec<bool>> {
        let mut results = vec![false; hashed.len()];
        if self.count == 0 {
            return Ok(results);
        }

        let mut pending: Vec<(KeyDigest, usize)> = Vec::new();
        for (row_idx, opt_digest) in hashed.iter().enumerate() {
            if let Some(digest) = opt_digest {
                pending.push((*digest, row_idx));
            }
        }
        if pending.is_empty() {
            return Ok(results);
        }

        let (unique_digests, unique_spans) = dedup_pending_digests(&mut pending);
        let mut unique_matched = vec![false; unique_digests.len()];
        let view = IndexedSpillView {
            file: &self.file,
            count: self.count,
            fence_index: self.fence_index.as_deref().map(Vec::as_slice),
            #[cfg(test)]
            page_reads: &self.page_reads,
        };
        let _ = lookup_sorted_unique_digests(&view, &unique_digests, &mut unique_matched)?;

        for (matched, (start, end)) in unique_matched.into_iter().zip(unique_spans) {
            if matched {
                for &(_, row_idx) in &pending[start..end] {
                    results[row_idx] = true;
                }
            }
        }
        Ok(results)
    }
}

#[derive(Debug)]
enum SealedKeySet {
    Empty,
    InMemory(HashSet<KeyDigest>),
    Spilled(SealedSpilledFile),
}

impl SealedKeySet {
    fn contains_batch(&self, hashed: &[Option<KeyDigest>]) -> std::io::Result<Vec<bool>> {
        match self {
            Self::Empty => Ok(vec![false; hashed.len()]),
            Self::InMemory(set) => Ok(hashed
                .iter()
                .map(|opt| opt.as_ref().is_some_and(|d| set.contains(d)))
                .collect()),
            Self::Spilled(spilled) => spilled.contains_batch(hashed),
        }
    }
}

#[derive(Default)]
struct MutableBucket {
    in_memory: HashSet<KeyDigest>,
    permit: Option<BudgetPermit>,
    spilled: Vec<SpillChunk>,
    spilling_in_flight: Vec<(u64, Arc<HashSet<KeyDigest>>)>,
}

impl MutableBucket {
    fn in_memory_bytes(&self) -> usize {
        self.permit.as_ref().map_or(0, BudgetPermit::bytes)
    }

    fn contains_in_memory_or_in_flight(&self, digest: &KeyDigest) -> bool {
        self.in_memory.contains(digest)
            || self
                .spilling_in_flight
                .iter()
                .any(|(_, set)| set.contains(digest))
    }
}

enum BucketState {
    Mutable(MutableBucket),
    Sealing,
    Sealed {
        sealed: Arc<SealedKeySet>,
        permit: Option<BudgetPermit>,
        spilling: bool,
    },
}

impl Default for BucketState {
    fn default() -> Self {
        Self::Mutable(MutableBucket::default())
    }
}

enum MergeSource {
    File(BufReader<File>),
    Memory {
        digests: Vec<KeyDigest>,
        cursor: usize,
    },
}

impl MergeSource {
    fn next_digest(&mut self) -> std::io::Result<Option<KeyDigest>> {
        match self {
            Self::File(reader) => {
                let mut buf = [0_u8; KEY_DIGEST_BYTES];
                let mut read = 0usize;
                while read < KEY_DIGEST_BYTES {
                    let n = reader.read(&mut buf[read..])?;
                    if n == 0 {
                        if read == 0 {
                            return Ok(None);
                        }
                        return Err(std::io::Error::new(
                            std::io::ErrorKind::UnexpectedEof,
                            "truncated digest in spill chunk",
                        ));
                    }
                    read += n;
                }
                Ok(Some(buf))
            }
            Self::Memory { digests, cursor } => {
                if let Some(&digest) = digests.get(*cursor) {
                    *cursor += 1;
                    Ok(Some(digest))
                } else {
                    Ok(None)
                }
            }
        }
    }
}

fn merge_sorted_streams(
    out_path: &Path,
    mut sources: Vec<MergeSource>,
    max_fence_keys: usize,
) -> std::io::Result<(u64, Option<Vec<KeyDigest>>)> {
    let out_file = create_private_spill_file(out_path)?;
    let mut writer = BufWriter::new(out_file);
    let mut heap: BinaryHeap<Reverse<(KeyDigest, usize)>> =
        BinaryHeap::with_capacity(sources.len());

    for (idx, source) in sources.iter_mut().enumerate() {
        match source.next_digest() {
            Ok(Some(digest)) => heap.push(Reverse((digest, idx))),
            Ok(None) => {}
            Err(err) => {
                drop(writer);
                let _ = fs::remove_file(out_path);
                return Err(err);
            }
        }
    }

    let digests_per_page_u64 = u64::try_from(DIGESTS_PER_PAGE).unwrap_or(128);
    let mut collect_fence_keys = max_fence_keys > 0;
    let mut fence_keys: Vec<KeyDigest> = Vec::new();
    let mut last_written: Option<KeyDigest> = None;
    let mut written_count: u64 = 0;

    while let Some(Reverse((digest, src_idx))) = heap.pop() {
        if last_written != Some(digest) {
            if let Err(err) = writer.write_all(&digest) {
                drop(writer);
                let _ = fs::remove_file(out_path);
                return Err(err);
            }
            if collect_fence_keys && written_count.is_multiple_of(digests_per_page_u64) {
                if fence_keys.len() < max_fence_keys {
                    fence_keys.push(digest);
                } else {
                    fence_keys.clear();
                    fence_keys.shrink_to_fit();
                    collect_fence_keys = false;
                }
            }
            last_written = Some(digest);
            written_count = written_count.saturating_add(1);
        }
        match sources[src_idx].next_digest() {
            Ok(Some(next)) => heap.push(Reverse((next, src_idx))),
            Ok(None) => {}
            Err(err) => {
                drop(writer);
                let _ = fs::remove_file(out_path);
                return Err(err);
            }
        }
    }

    if let Err(err) = writer.flush() {
        drop(writer);
        let _ = fs::remove_file(out_path);
        return Err(err);
    }
    drop(writer);
    let captured_fence = if collect_fence_keys && !fence_keys.is_empty() {
        Some(fence_keys)
    } else {
        None
    };
    Ok((written_count, captured_fence))
}

pub(crate) fn try_acquire_fence_index_permit(
    budget: &ByteBudget,
    num_pages: usize,
    min_headroom: usize,
) -> unbak_core::Result<Option<BudgetPermit>> {
    let Some(index_bytes) = num_pages.checked_mul(KEY_DIGEST_BYTES) else {
        return Ok(None);
    };
    // Keep at least `min_headroom` bytes of headroom in the budget so downstream buckets/waves
    // can insert entries without being starved by sealed fence indexes.
    let max_index_bytes = budget.capacity().saturating_sub(min_headroom);
    if index_bytes == 0
        || index_bytes > max_index_bytes
        || budget.available() < index_bytes.saturating_add(min_headroom)
    {
        return Ok(None);
    }
    budget.try_acquire(index_bytes)
}

fn build_fence_index(
    budget: &ByteBudget,
    file: &PositionalFile,
    count: u64,
) -> unbak_core::Result<(Option<FenceIndex>, Option<BudgetPermit>)> {
    if count == 0 {
        return Ok((None, None));
    }
    let digests_per_page_u64 = u64::try_from(DIGESTS_PER_PAGE).unwrap_or(128);
    let num_pages_u64 = count.div_ceil(digests_per_page_u64);
    let Ok(num_pages) = usize::try_from(num_pages_u64) else {
        return Ok((None, None));
    };
    let Some(permit) = try_acquire_fence_index_permit(budget, num_pages, KEY_DIGEST_BYTES)? else {
        return Ok((None, None));
    };

    let digest_bytes_u64 = u64::try_from(KEY_DIGEST_BYTES).unwrap_or(32);
    let page_bytes_u64 = u64::try_from(SPILL_PAGE_BYTES).unwrap_or(4096);
    let total_file_bytes = count
        .checked_mul(digest_bytes_u64)
        .ok_or_else(|| Error::bug("fence index file size overflow"))?;

    let max_batch_pages = num_pages.min(FENCE_INDEX_READ_BATCH_PAGES);
    let max_batch_bytes = max_batch_pages
        .checked_mul(SPILL_PAGE_BYTES)
        .ok_or_else(|| Error::bug("fence index batch size overflow"))?;
    let buf_len = usize::try_from(total_file_bytes).map_or(max_batch_bytes, |file_bytes| {
        file_bytes.min(max_batch_bytes)
    });
    let mut batch_buf = vec![0_u8; buf_len];

    let mut fence_keys = Vec::with_capacity(num_pages);
    let mut start_page = 0usize;
    while start_page < num_pages {
        let pages_in_batch = (num_pages - start_page).min(FENCE_INDEX_READ_BATCH_PAGES);
        let start_page_u64 =
            u64::try_from(start_page).map_err(|_| Error::bug("fence index page_idx overflow"))?;
        let offset = start_page_u64
            .checked_mul(page_bytes_u64)
            .ok_or_else(|| Error::bug("fence index offset overflow"))?;
        let remaining_file_bytes = total_file_bytes
            .checked_sub(offset)
            .ok_or_else(|| Error::bug("fence index remaining bytes underflow"))?;
        let desired_bytes = u64::try_from(pages_in_batch)
            .map_err(|_| Error::bug("fence index batch page count overflow"))?
            .checked_mul(page_bytes_u64)
            .ok_or_else(|| Error::bug("fence index batch byte count overflow"))?;
        let read_bytes_u64 = desired_bytes.min(remaining_file_bytes);
        let read_bytes = usize::try_from(read_bytes_u64)
            .map_err(|_| Error::bug("fence index read size overflow"))?;
        let read_slice = batch_buf
            .get_mut(..read_bytes)
            .ok_or_else(|| Error::bug("fence index batch buffer too small"))?;

        file.read_exact_at(offset, read_slice).map_err(|err| {
            Error::transient(
                "kept_key_fence_index",
                format!("failed to read fence keys starting at page {start_page}: {err}"),
            )
        })?;

        for rel_page in 0..pages_in_batch {
            let rel_offset = rel_page
                .checked_mul(SPILL_PAGE_BYTES)
                .ok_or_else(|| Error::bug("fence index relative offset overflow"))?;
            let end_offset = rel_offset
                .checked_add(KEY_DIGEST_BYTES)
                .ok_or_else(|| Error::bug("fence index digest end overflow"))?;
            let digest_bytes = read_slice
                .get(rel_offset..end_offset)
                .ok_or_else(|| Error::bug("fence index batch missing page digest"))?;
            let mut digest = [0_u8; KEY_DIGEST_BYTES];
            digest.copy_from_slice(digest_bytes);
            fence_keys.push(digest);
        }

        start_page += pages_in_batch;
    }

    Ok((Some(Arc::new(fence_keys)), Some(permit)))
}

struct KeptKeyStoreInner {
    #[cfg(any(test, feature = "test-support"))]
    spill_count: u64,
    active_spills: usize,
    buckets: BTreeMap<KeySetId, BucketState>,
}

enum SpillAction {
    Mutable {
        bucket_id: KeySetId,
        spill_id: u64,
        spill_path: PathBuf,
        detached: Arc<HashSet<KeyDigest>>,
        held_permit: Option<BudgetPermit>,
    },
    SealedInMemory {
        bucket_id: KeySetId,
        spill_path: PathBuf,
        sealed_ref: Arc<SealedKeySet>,
    },
    FenceDropped,
    WaitForInFlight,
    None,
}

/// [`ByteBudget`]-bounded kept-key store that hashes every encoded PK/FK tuple with a per-run
/// random 256-bit HMAC-SHA256 key (stored as a pre-keyed, zeroize-on-drop `Hmac<Sha256>` midstate)
/// and spills sorted 32-byte digest chunks to a private temporary directory (never writing
/// plaintext PHI/PK/FK bytes to disk; ADR 0008).
pub struct KeptKeyStore {
    base_mac: HmacSha256,
    spill_dir: PathBuf,
    budget: Arc<ByteBudget>,
    spill_seq: AtomicU64,
    inner: Mutex<KeptKeyStoreInner>,
    spill_done: Condvar,
    #[cfg(test)]
    budget_acquire_calls: AtomicU64,
    #[cfg(test)]
    lookup_batch_calls: AtomicU64,
    #[cfg(test)]
    lookup_key_count: AtomicU64,
}

impl fmt::Debug for KeptKeyStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let mut debug = f.debug_struct("KeptKeyStore");
        debug
            .field("base_mac", &"<redacted>")
            .field("spill_dir", &self.spill_dir)
            .field("budget", &self.budget);
        #[cfg(any(test, feature = "test-support"))]
        debug.field("spill_count", &self.spill_count());
        debug.finish()
    }
}

impl KeptKeyStore {
    /// Create a new [`KeptKeyStore`] backed by `budget` using a fresh owner-only spill directory
    /// under `parent_dir`.
    ///
    /// # Errors
    /// Returns [`WorkerError::InvalidConfig`] if `budget.capacity() < 32`, or a transient core
    /// error if CSPRNG key generation or spill directory creation fails.
    pub fn with_budget(budget: Arc<ByteBudget>, parent_dir: PathBuf) -> Result<Self> {
        if budget.capacity() < KEY_DIGEST_BYTES {
            return Err(WorkerError::InvalidConfig(format!(
                "kept-key ByteBudget capacity must be at least {KEY_DIGEST_BYTES} bytes"
            )));
        }

        let mut hmac_key = Zeroizing::new([0_u8; KEY_DIGEST_BYTES]);
        getrandom::fill(hmac_key.as_mut()).map_err(|err| {
            WorkerError::Core(Error::transient(
                "kept_key_rng",
                format!("failed to generate per-run kept-key HMAC key: {err}"),
            ))
        })?;
        let mut base_mac = <HmacSha256 as KeyInit>::new_from_slice(&*hmac_key)
            .map_err(|_| WorkerError::Core(Error::bug("HMAC-SHA256 key initialization failed")))?;
        base_mac.update(KEPT_KEY_HMAC_DOMAIN);
        drop(hmac_key);

        let spill_dir = parent_dir.join(format!("unbak-kept-keys-{}", Uuid::new_v4()));
        let mut dir_builder = DirBuilder::new();
        dir_builder.recursive(true);
        #[cfg(unix)]
        {
            dir_builder.mode(0o700);
        }
        dir_builder.create(&spill_dir).map_err(|err| {
            WorkerError::Core(Error::transient(
                "kept_key_spill_dir",
                format!("failed to create spill directory: {err}"),
            ))
        })?;
        #[cfg(unix)]
        {
            fs::set_permissions(&spill_dir, fs::Permissions::from_mode(0o700)).map_err(|err| {
                let _ = fs::remove_dir_all(&spill_dir);
                WorkerError::Core(Error::transient(
                    "kept_key_spill_dir",
                    format!("failed to tighten spill directory permissions: {err}"),
                ))
            })?;
        }

        Ok(Self {
            base_mac,
            spill_dir,
            budget,
            spill_seq: AtomicU64::new(0),
            inner: Mutex::new(KeptKeyStoreInner {
                #[cfg(any(test, feature = "test-support"))]
                spill_count: 0,
                active_spills: 0,
                buckets: BTreeMap::new(),
            }),
            spill_done: Condvar::new(),
            #[cfg(test)]
            budget_acquire_calls: AtomicU64::new(0),
            #[cfg(test)]
            lookup_batch_calls: AtomicU64::new(0),
            #[cfg(test)]
            lookup_key_count: AtomicU64::new(0),
        })
    }

    fn next_spill_seq(&self) -> u64 {
        self.spill_seq
            .fetch_add(1, Ordering::Relaxed)
            .saturating_add(1)
    }

    /// Create a new [`KeptKeyStore`] bounded by a dedicated [`ByteBudget`] of
    /// `memory_budget_bytes` using a fresh temporary spill directory under `parent_dir`.
    ///
    /// # Errors
    /// Returns [`WorkerError::InvalidConfig`] if `memory_budget_bytes < 32`, or an error if
    /// budget/RNG/directory creation fails.
    pub fn new(memory_budget_bytes: usize, parent_dir: PathBuf) -> Result<Self> {
        if memory_budget_bytes < KEY_DIGEST_BYTES {
            return Err(WorkerError::InvalidConfig(format!(
                "kept-key memory_budget_bytes must be at least {KEY_DIGEST_BYTES} bytes"
            )));
        }
        let budget = Arc::new(ByteBudget::new(memory_budget_bytes).map_err(WorkerError::Core)?);
        Self::with_budget(budget, parent_dir)
    }

    /// Create a new [`KeptKeyStore`] backed by `std::env::temp_dir()`.
    ///
    /// # Errors
    /// Returns [`WorkerError`] if `memory_budget_bytes < 32` or temp directory creation fails.
    pub fn in_temp_dir(memory_budget_bytes: usize) -> Result<Self> {
        Self::new(memory_budget_bytes, std::env::temp_dir())
    }

    /// Underlying [`ByteBudget`] governing in-memory key digests.
    #[must_use]
    pub fn budget(&self) -> &Arc<ByteBudget> {
        &self.budget
    }

    /// Compute the per-run keyed HMAC-SHA256 [`KeyDigest`] for an encoded key.
    ///
    /// Digests are bound to this store's per-run random HMAC key and are only valid for insertions
    /// and lookups against the same [`KeptKeyStore`] instance.
    #[must_use]
    pub fn hash_key(&self, encoded_key: &[u8]) -> KeyDigest {
        let mut mac = self.base_mac.clone();
        mac.update(encoded_key);
        let out = mac.finalize().into_bytes();
        let mut digest = [0_u8; KEY_DIGEST_BYTES];
        digest.copy_from_slice(&out);
        digest
    }

    /// Insert a batch of pre-hashed [`KeyDigest`] values into `key_set`, spilling sorted digest
    /// chunks to disk whenever [`ByteBudget`] reservations are full.
    ///
    /// Deduplicates `digests` outside the store mutex, looks up the target bucket once per chunk
    /// without per-key [`KeySetId`] clones, reserves [`ByteBudget`] permits in batch chunks, and
    /// performs spill sorting and disk writes outside the store lock.
    ///
    /// # Errors
    /// Returns [`unbak_core::Error`] on lock poisoning, budget exhaustion, post-seal insertion, or
    /// spill I/O failure.
    pub fn insert_digests(
        &self,
        key_set: &KeySetId,
        mut digests: Vec<KeyDigest>,
    ) -> unbak_core::Result<()> {
        if digests.is_empty() {
            return Ok(());
        }
        digests.sort_unstable();
        digests.dedup();

        let max_keys_by_capacity = (self.budget.capacity() / KEY_DIGEST_BYTES).max(1);
        let mut cursor = 0usize;

        while cursor < digests.len() {
            let spill_action = {
                let mut guard = self
                    .inner
                    .lock()
                    .map_err(|_| Error::bug("kept-key store lock poisoned"))?;

                match guard.buckets.get(key_set) {
                    Some(BucketState::Sealed { .. } | BucketState::Sealing) => {
                        return Err(Error::bug(format!(
                            "cannot insert into already-sealed kept-key set `{}` ({:?})",
                            key_set.source_table, key_set.columns
                        )));
                    }
                    Some(BucketState::Mutable(bucket))
                        if !bucket.in_memory.is_empty()
                            || !bucket.spilling_in_flight.is_empty() =>
                    {
                        let mut write = cursor;
                        for read in cursor..digests.len() {
                            let d = digests[read];
                            if !bucket.contains_in_memory_or_in_flight(&d) {
                                digests[write] = d;
                                write += 1;
                            }
                        }
                        digests.truncate(write);
                    }
                    _ => {}
                }

                if cursor >= digests.len() {
                    break;
                }

                let remaining = digests.len() - cursor;
                let available_keys = self.budget.available() / KEY_DIGEST_BYTES;
                if available_keys > 0 {
                    let chunk_keys = remaining.min(available_keys).min(max_keys_by_capacity);
                    let chunk_bytes = chunk_keys.saturating_mul(KEY_DIGEST_BYTES);
                    #[cfg(test)]
                    self.budget_acquire_calls.fetch_add(1, Ordering::Relaxed);
                    if let Some(mut permit) = self.budget.try_acquire(chunk_bytes)? {
                        let bucket = match guard.buckets.get_mut(key_set) {
                            Some(BucketState::Mutable(b)) => b,
                            Some(BucketState::Sealed { .. } | BucketState::Sealing) => {
                                drop(permit);
                                return Err(Error::bug(format!(
                                    "cannot insert into already-sealed kept-key set `{}` ({:?})",
                                    key_set.source_table, key_set.columns
                                )));
                            }
                            None => {
                                guard
                                    .buckets
                                    .insert(key_set.clone(), BucketState::default());
                                let Some(BucketState::Mutable(b)) = guard.buckets.get_mut(key_set)
                                else {
                                    drop(permit);
                                    return Err(Error::bug("inserted mutable bucket missing"));
                                };
                                b
                            }
                        };

                        bucket.in_memory.reserve(chunk_keys);
                        let mut inserted = 0usize;
                        for &digest in &digests[cursor..cursor + chunk_keys] {
                            if bucket.in_memory.insert(digest) {
                                inserted += 1;
                            }
                        }
                        let used_bytes = inserted.saturating_mul(KEY_DIGEST_BYTES);
                        if used_bytes < permit.bytes() {
                            let unused = permit.bytes() - used_bytes;
                            if let Ok(excess) = permit.split(unused) {
                                drop(excess);
                            }
                        }
                        if permit.bytes() > 0 {
                            match &mut bucket.permit {
                                Some(existing) => existing.merge(permit)?,
                                None => bucket.permit = Some(permit),
                            }
                        }
                        cursor += chunk_keys;
                        continue;
                    }
                }

                let action = detach_spill_victim(&self.spill_dir, &self.spill_seq, &mut guard)?;
                if matches!(action, SpillAction::WaitForInFlight) {
                    let _guard = self
                        .spill_done
                        .wait(guard)
                        .map_err(|_| Error::bug("kept-key store lock poisoned"))?;
                    continue;
                }
                action
            };

            match spill_action {
                SpillAction::Mutable {
                    bucket_id,
                    spill_id,
                    spill_path,
                    detached,
                    held_permit,
                } => {
                    self.complete_mutable_spill(
                        &bucket_id,
                        spill_id,
                        spill_path,
                        detached,
                        held_permit,
                    )?;
                }
                SpillAction::SealedInMemory {
                    bucket_id,
                    spill_path,
                    sealed_ref,
                } => {
                    self.complete_sealed_spill(&bucket_id, spill_path, sealed_ref)?;
                }
                SpillAction::FenceDropped => {}
                SpillAction::WaitForInFlight => {}
                SpillAction::None => {
                    return Err(Error::BudgetExceeded {
                        requested: KEY_DIGEST_BYTES,
                        capacity: self.budget.capacity(),
                    });
                }
            }
        }
        Ok(())
    }

    fn complete_mutable_spill(
        &self,
        bucket_id: &KeySetId,
        spill_id: u64,
        spill_path: PathBuf,
        detached: Arc<HashSet<KeyDigest>>,
        held_permit: Option<BudgetPermit>,
    ) -> unbak_core::Result<()> {
        // Sort and write the spill chunk completely outside `self.inner.lock()`.
        let mut digests: Vec<KeyDigest> = detached.iter().copied().collect();
        let write_result = SpillChunk::write_sorted(spill_path, &mut digests);
        drop(digests);

        let mut guard = self
            .inner
            .lock()
            .map_err(|_| Error::bug("kept-key store lock poisoned"))?;

        match write_result {
            Ok((mut chunk, fence_keys)) => {
                let mut removed_arc = None;
                let mut remaining_permit = held_permit;
                if let Some(BucketState::Mutable(bucket)) = guard.buckets.get_mut(bucket_id) {
                    if let Some(pos) = bucket
                        .spilling_in_flight
                        .iter()
                        .position(|(id, _)| *id == spill_id)
                    {
                        removed_arc = Some(bucket.spilling_in_flight.swap_remove(pos).1);
                    }
                    // Keep at least 75% of the budget free for in-memory buffering so unsealed
                    // chunk fence indexes never shrink the write buffer into tiny 1-key files.
                    let unsealed_headroom = self
                        .budget
                        .capacity()
                        .saturating_sub(self.budget.capacity() / 4)
                        .max(KEY_DIGEST_BYTES);
                    let (fence_keys, fence_permit) = retain_fence_index_from_permit(
                        &self.budget,
                        fence_keys,
                        &mut remaining_permit,
                        unsealed_headroom,
                    );
                    chunk.fence_index = fence_keys.map(Arc::new);
                    chunk.fence_permit = fence_permit;
                    bucket.spilled.push(chunk);
                }
                #[cfg(any(test, feature = "test-support"))]
                {
                    guard.spill_count = guard.spill_count.saturating_add(1);
                }
                drop(removed_arc);
                drop(detached);
                drop(remaining_permit);
                guard.active_spills = guard.active_spills.saturating_sub(1);
                self.spill_done.notify_all();
                Ok(())
            }
            Err(err) => {
                // `SpillChunk::write_sorted` already removed any partial file; restore detached
                // digests and permit so zero keys or budget permits are lost on I/O error.
                if let Some(BucketState::Mutable(bucket)) = guard.buckets.get_mut(bucket_id) {
                    if let Some(pos) = bucket
                        .spilling_in_flight
                        .iter()
                        .position(|(id, _)| *id == spill_id)
                    {
                        let _ = bucket.spilling_in_flight.swap_remove(pos);
                    }
                    let mut restored = 0usize;
                    for &digest in detached.iter() {
                        if bucket.in_memory.insert(digest) {
                            restored += 1;
                        }
                    }
                    if let Some(mut permit) = held_permit {
                        let needed = restored.saturating_mul(KEY_DIGEST_BYTES);
                        if needed < permit.bytes() {
                            let excess = permit.bytes() - needed;
                            if let Ok(extra) = permit.split(excess) {
                                drop(extra);
                            }
                        }
                        if permit.bytes() > 0 {
                            match &mut bucket.permit {
                                Some(existing) => {
                                    let _ = existing.merge(permit);
                                }
                                None => bucket.permit = Some(permit),
                            }
                        }
                    }
                } else {
                    drop(held_permit);
                }
                drop(detached);
                guard.active_spills = guard.active_spills.saturating_sub(1);
                self.spill_done.notify_all();
                Err(Error::transient(
                    "kept_key_spill_write",
                    format!("failed to spill kept-key chunk: {err}"),
                ))
            }
        }
    }

    fn complete_sealed_spill(
        &self,
        bucket_id: &KeySetId,
        spill_path: PathBuf,
        sealed_ref: Arc<SealedKeySet>,
    ) -> unbak_core::Result<()> {
        let write_result = match sealed_ref.as_ref() {
            SealedKeySet::InMemory(set) => {
                let mut digests: Vec<KeyDigest> = set.iter().copied().collect();
                let res = SpillChunk::write_sorted(spill_path, &mut digests);
                drop(digests);
                res
            }
            _ => Err(std::io::Error::other("expected in-memory sealed bucket")),
        };

        let mut guard = self
            .inner
            .lock()
            .map_err(|_| Error::bug("kept-key store lock poisoned"))?;

        match write_result {
            Ok((chunk, fence_keys)) => {
                let mut old_permit = None;
                let mut old_sealed = None;
                if let Some(BucketState::Sealed {
                    sealed,
                    permit,
                    spilling,
                }) = guard.buckets.get_mut(bucket_id)
                {
                    old_permit = permit.take();
                    let (fence_keys, fence_permit) = retain_fence_index_from_permit(
                        &self.budget,
                        fence_keys,
                        &mut old_permit,
                        KEY_DIGEST_BYTES,
                    );
                    let replacement = Arc::new(SealedKeySet::Spilled(SealedSpilledFile {
                        path: chunk.path,
                        file: chunk.file,
                        count: chunk.count,
                        fence_index: fence_keys.map(Arc::new),
                        #[cfg(test)]
                        page_reads: AtomicU64::new(0),
                    }));
                    old_sealed = Some(std::mem::replace(sealed, replacement));
                    *permit = fence_permit;
                    *spilling = false;
                }
                #[cfg(any(test, feature = "test-support"))]
                {
                    guard.spill_count = guard.spill_count.saturating_add(1);
                }
                drop(old_sealed);
                drop(sealed_ref);
                drop(old_permit);
                guard.active_spills = guard.active_spills.saturating_sub(1);
                self.spill_done.notify_all();
                Ok(())
            }
            Err(err) => {
                if let Some(BucketState::Sealed { spilling, .. }) = guard.buckets.get_mut(bucket_id)
                {
                    *spilling = false;
                }
                drop(sealed_ref);
                guard.active_spills = guard.active_spills.saturating_sub(1);
                self.spill_done.notify_all();
                Err(Error::transient(
                    "kept_key_spill_write",
                    format!("failed to spill sealed kept-key bucket: {err}"),
                ))
            }
        }
    }

    /// Seal `key_set` for lock-free concurrent reads by downstream workers.
    ///
    /// If `key_set` has spilled chunks on disk, performs a streaming k-way merge of its sorted
    /// chunk files and remaining in-memory digests into a single sorted, deduplicated 32-byte
    /// digest file, unlinks the superseded chunk files, and builds an optional [`ByteBudget`]-bounded
    /// sparse fence-key index (one minimum digest per 4 KiB page).
    ///
    /// Sealing an already-sealed key set is a no-op.
    ///
    /// # Errors
    /// Returns [`unbak_core::Error`] on lock poisoning, budget closure, or spill compaction I/O
    /// failure.
    pub fn seal_key_set(&self, key_set: &KeySetId) -> unbak_core::Result<()> {
        let mut bucket = {
            let mut guard = self
                .inner
                .lock()
                .map_err(|_| Error::bug("kept-key store lock poisoned"))?;

            loop {
                match guard.buckets.get(key_set) {
                    Some(BucketState::Sealed { .. }) => return Ok(()),
                    Some(BucketState::Sealing) => {
                        guard = self
                            .spill_done
                            .wait(guard)
                            .map_err(|_| Error::bug("kept-key store lock poisoned"))?;
                    }
                    Some(BucketState::Mutable(b)) if !b.spilling_in_flight.is_empty() => {
                        guard = self
                            .spill_done
                            .wait(guard)
                            .map_err(|_| Error::bug("kept-key store lock poisoned"))?;
                    }
                    None => {
                        guard.buckets.insert(
                            key_set.clone(),
                            BucketState::Sealed {
                                sealed: Arc::new(SealedKeySet::Empty),
                                permit: None,
                                spilling: false,
                            },
                        );
                        return Ok(());
                    }
                    Some(BucketState::Mutable(_)) => break,
                }
            }

            let Some(BucketState::Mutable(bucket)) =
                guard.buckets.insert(key_set.clone(), BucketState::Sealing)
            else {
                return Err(Error::bug("expected mutable bucket during seal_key_set"));
            };

            if bucket.spilled.is_empty() {
                let sealed = if bucket.in_memory.is_empty() {
                    drop(bucket.permit);
                    BucketState::Sealed {
                        sealed: Arc::new(SealedKeySet::Empty),
                        permit: None,
                        spilling: false,
                    }
                } else {
                    BucketState::Sealed {
                        sealed: Arc::new(SealedKeySet::InMemory(bucket.in_memory)),
                        permit: bucket.permit,
                        spilling: false,
                    }
                };
                guard.buckets.insert(key_set.clone(), sealed);
                self.spill_done.notify_all();
                return Ok(());
            }

            bucket
        };

        let seal_result = self.compact_and_seal_bucket(&mut bucket);
        match seal_result {
            Ok(sealed_state) => {
                let mut guard = self
                    .inner
                    .lock()
                    .map_err(|_| Error::bug("kept-key store lock poisoned"))?;
                guard.buckets.insert(key_set.clone(), sealed_state);
                self.spill_done.notify_all();
                Ok(())
            }
            Err(err) => {
                if let Ok(mut guard) = self.inner.lock() {
                    if matches!(guard.buckets.get(key_set), Some(BucketState::Sealing)) {
                        guard.buckets.remove(key_set);
                    }
                    self.spill_done.notify_all();
                }
                Err(err)
            }
        }
    }

    fn compact_and_seal_bucket(
        &self,
        bucket: &mut MutableBucket,
    ) -> unbak_core::Result<BucketState> {
        // Single already-sorted chunk with no remaining in-memory keys: adopt directly without
        // rewriting the file, building any sparse fence index outside the store mutex.
        if bucket.spilled.len() == 1 && bucket.in_memory.is_empty() {
            drop(bucket.permit.take());
            let Some(chunk) = bucket.spilled.pop() else {
                return Err(Error::bug("expected single spill chunk"));
            };
            let count = chunk.count;
            let path = chunk.path;
            let file = chunk.file;
            let existing_fence = chunk.fence_index;
            let existing_permit = chunk.fence_permit;

            let sealed_state = if count == 0 {
                drop(existing_fence);
                drop(existing_permit);
                let _ = fs::remove_file(&path);
                BucketState::Sealed {
                    sealed: Arc::new(SealedKeySet::Empty),
                    permit: None,
                    spilling: false,
                }
            } else {
                let (fence_index, index_permit) = match (existing_fence, existing_permit) {
                    (Some(fence), Some(permit)) => (Some(fence), Some(permit)),
                    (fence, permit) => {
                        drop(fence);
                        drop(permit);
                        build_fence_index(&self.budget, &file, count)?
                    }
                };
                BucketState::Sealed {
                    sealed: Arc::new(SealedKeySet::Spilled(SealedSpilledFile {
                        path,
                        file,
                        count,
                        fence_index,
                        #[cfg(test)]
                        page_reads: AtomicU64::new(0),
                    })),
                    permit: index_permit,
                    spilling: false,
                }
            };
            return Ok(sealed_state);
        }

        // Multi-chunk (or chunk + in_memory) streaming k-way merge into a single compacted file,
        // performed outside the store mutex so multiple key sets in a wave compact in parallel.
        let mut mem_digests: Vec<KeyDigest> = bucket.in_memory.drain().collect();
        mem_digests.sort_unstable();
        mem_digests.dedup();
        let held_permit = bucket.permit.take();

        let mut pending_paths: Vec<PathBuf> =
            bucket.spilled.iter().map(|c| c.path.clone()).collect();
        let mut superseded_paths: Vec<PathBuf> = pending_paths.clone();
        // Release chunk file handles held by this bucket before unlinking superseded files later.
        bucket.spilled.clear();

        // Multi-pass reduction if there are more than MAX_MERGE_FAN_IN chunks so we stay well
        // below OS open file descriptor limits.
        while pending_paths.len() > MAX_MERGE_FAN_IN {
            let mut next_round = Vec::with_capacity(pending_paths.len().div_ceil(MAX_MERGE_FAN_IN));
            for batch in pending_paths.chunks(MAX_MERGE_FAN_IN) {
                if batch.len() == 1 {
                    next_round.push(batch[0].clone());
                    continue;
                }
                let mut sources = Vec::with_capacity(batch.len());
                for path in batch {
                    let f = File::open(path).map_err(|err| {
                        Error::transient(
                            "kept_key_seal_open",
                            format!("failed to open spill chunk for compaction: {err}"),
                        )
                    })?;
                    sources.push(MergeSource::File(BufReader::new(f)));
                }
                let seq = self.next_spill_seq();
                let tmp_path = self.spill_dir.join(format!("merge-{seq:06}.bin"));
                let _ = merge_sorted_streams(&tmp_path, sources, 0).map_err(|err| {
                    Error::transient(
                        "kept_key_seal_merge",
                        format!("failed to compact spill chunks: {err}"),
                    )
                })?;
                superseded_paths.push(tmp_path.clone());
                next_round.push(tmp_path);
            }
            pending_paths = next_round;
        }

        let mut sources =
            Vec::with_capacity(pending_paths.len() + usize::from(!mem_digests.is_empty()));
        for path in &pending_paths {
            let f = File::open(path).map_err(|err| {
                Error::transient(
                    "kept_key_seal_open",
                    format!("failed to open spill chunk for compaction: {err}"),
                )
            })?;
            sources.push(MergeSource::File(BufReader::new(f)));
        }
        if !mem_digests.is_empty() {
            sources.push(MergeSource::Memory {
                digests: mem_digests,
                cursor: 0,
            });
        }

        let seq = self.next_spill_seq();
        let sealed_path = self.spill_dir.join(format!("sealed-{seq:06}.bin"));
        let max_fence_keys =
            self.budget.capacity().saturating_sub(KEY_DIGEST_BYTES) / KEY_DIGEST_BYTES;
        let (total_count, captured_fence_keys) =
            merge_sorted_streams(&sealed_path, sources, max_fence_keys).map_err(|err| {
                Error::transient(
                    "kept_key_seal_merge",
                    format!("failed to compact spill chunks: {err}"),
                )
            })?;
        drop(held_permit);

        for old_path in superseded_paths {
            let _ = fs::remove_file(old_path);
        }

        let sealed_state = if total_count == 0 {
            drop(captured_fence_keys);
            let _ = fs::remove_file(&sealed_path);
            BucketState::Sealed {
                sealed: Arc::new(SealedKeySet::Empty),
                permit: None,
                spilling: false,
            }
        } else {
            let read_file =
                Arc::new(PositionalFile::open_read_only(&sealed_path).map_err(|err| {
                    let _ = fs::remove_file(&sealed_path);
                    Error::transient(
                        "kept_key_seal_open",
                        format!("failed to open compacted spill file: {err}"),
                    )
                })?);
            let (fence_index, index_permit) = match captured_fence_keys {
                Some(fence_keys) => {
                    if let Some(permit) = try_acquire_fence_index_permit(
                        &self.budget,
                        fence_keys.len(),
                        KEY_DIGEST_BYTES,
                    )? {
                        (Some(Arc::new(fence_keys)), Some(permit))
                    } else {
                        drop(fence_keys);
                        (None, None)
                    }
                }
                None => (None, None),
            };
            BucketState::Sealed {
                sealed: Arc::new(SealedKeySet::Spilled(SealedSpilledFile {
                    path: sealed_path,
                    file: read_file,
                    count: total_count,
                    fence_index,
                    #[cfg(test)]
                    page_reads: AtomicU64::new(0),
                })),
                permit: index_permit,
                spilling: false,
            }
        };

        Ok(sealed_state)
    }

    /// Check membership for a batch of optional pre-hashed [`KeyDigest`] values against `key_set`.
    ///
    /// Entries with `None` (SQL NULL key columns) evaluate to `false`.
    ///
    /// Releases the internal store lock before issuing any disk I/O so concurrent workers scale
    /// across CPU cores on both sealed and unsealed spilled key sets.
    ///
    /// # Errors
    /// Returns [`unbak_core::Error`] on lock poisoning or spill I/O failure.
    pub fn contains_digests(
        &self,
        key_set: &KeySetId,
        hashed: &[Option<KeyDigest>],
    ) -> unbak_core::Result<Vec<bool>> {
        #[cfg(test)]
        {
            self.lookup_batch_calls.fetch_add(1, Ordering::Relaxed);
            let non_null = hashed.iter().filter(|d| d.is_some()).count() as u64;
            self.lookup_key_count.fetch_add(non_null, Ordering::Relaxed);
        }

        enum LookupSnapshot {
            Missing,
            Sealed(Arc<SealedKeySet>),
            Unsealed {
                results: Vec<bool>,
                chunks: Vec<SpillChunkSnapshot>,
            },
        }

        let snapshot = {
            let mut guard = self
                .inner
                .lock()
                .map_err(|_| Error::bug("kept-key store lock poisoned"))?;
            loop {
                match guard.buckets.get(key_set) {
                    None => break LookupSnapshot::Missing,
                    Some(BucketState::Sealing) => {
                        guard = self
                            .spill_done
                            .wait(guard)
                            .map_err(|_| Error::bug("kept-key store lock poisoned"))?;
                    }
                    Some(BucketState::Sealed { sealed, .. }) => {
                        break LookupSnapshot::Sealed(Arc::clone(sealed));
                    }
                    Some(BucketState::Mutable(bucket)) => {
                        let mut results = vec![false; hashed.len()];
                        let mut any_unresolved = false;
                        for (idx, opt_digest) in hashed.iter().enumerate() {
                            if let Some(digest) = opt_digest {
                                if bucket.contains_in_memory_or_in_flight(digest) {
                                    results[idx] = true;
                                } else {
                                    any_unresolved = true;
                                }
                            }
                        }
                        let chunks = if any_unresolved && !bucket.spilled.is_empty() {
                            bucket.spilled.iter().map(SpillChunk::snapshot).collect()
                        } else {
                            Vec::new()
                        };
                        break LookupSnapshot::Unsealed { results, chunks };
                    }
                }
            }
        };

        match snapshot {
            LookupSnapshot::Missing => Ok(vec![false; hashed.len()]),
            LookupSnapshot::Sealed(sealed) => sealed.contains_batch(hashed).map_err(|err| {
                Error::transient(
                    "kept_key_spill_read",
                    format!("sealed spill lookup failed: {err}"),
                )
            }),
            LookupSnapshot::Unsealed {
                mut results,
                chunks,
            } => {
                if chunks.is_empty() {
                    return Ok(results);
                }
                let mut pending: Vec<(KeyDigest, usize)> = Vec::new();
                for (row_idx, opt_digest) in hashed.iter().enumerate() {
                    if results[row_idx] {
                        continue;
                    }
                    if let Some(digest) = opt_digest {
                        pending.push((*digest, row_idx));
                    }
                }
                if pending.is_empty() {
                    return Ok(results);
                }

                let (unique_digests, unique_spans) = dedup_pending_digests(&mut pending);
                let mut unique_matched = vec![false; unique_digests.len()];
                let mut remaining_unresolved = unique_digests.len();

                for chunk in &chunks {
                    if remaining_unresolved == 0 {
                        break;
                    }
                    let (Some(min_digest), Some(max_digest)) = (chunk.min_digest, chunk.max_digest)
                    else {
                        continue;
                    };
                    let lo = unique_digests.partition_point(|d| d < &min_digest);
                    let hi = unique_digests.partition_point(|d| d <= &max_digest);
                    if lo >= hi {
                        continue;
                    }
                    let view = IndexedSpillView {
                        file: &chunk.file,
                        count: chunk.count,
                        fence_index: chunk.fence_index.as_deref().map(Vec::as_slice),
                        #[cfg(test)]
                        page_reads: &chunk.page_reads,
                    };
                    let newly_matched = lookup_sorted_unique_digests(
                        &view,
                        &unique_digests[lo..hi],
                        &mut unique_matched[lo..hi],
                    )
                    .map_err(|err| {
                        Error::transient(
                            "kept_key_spill_read",
                            format!("spill lookup failed: {err}"),
                        )
                    })?;
                    remaining_unresolved = remaining_unresolved.saturating_sub(newly_matched);
                }

                for (matched, (start, end)) in unique_matched.into_iter().zip(unique_spans) {
                    if matched {
                        for &(_, row_idx) in &pending[start..end] {
                            results[row_idx] = true;
                        }
                    }
                }
                Ok(results)
            }
        }
    }

    /// Number of disk spill chunks written so far (useful for observability and testing).
    #[cfg(any(test, feature = "test-support"))]
    pub fn spill_count(&self) -> u64 {
        self.inner.lock().map(|g| g.spill_count).unwrap_or(0)
    }

    /// Path to the temporary directory holding spilled keyed-digest chunks.
    pub fn spill_dir(&self) -> Option<PathBuf> {
        Some(self.spill_dir.clone())
    }
}

impl Drop for KeptKeyStore {
    fn drop(&mut self) {
        // `base_mac` inner `Sha256VarCore` ipad/opad states are scrubbed on drop via `sha2/zeroize`.
        match self.inner.get_mut() {
            Ok(inner) => inner.buckets.clear(),
            Err(poisoned) => poisoned.into_inner().buckets.clear(),
        }
        let _ = fs::remove_dir_all(&self.spill_dir);
    }
}

fn detach_spill_victim(
    spill_dir: &Path,
    spill_seq: &AtomicU64,
    inner: &mut KeptKeyStoreInner,
) -> unbak_core::Result<SpillAction> {
    // 1. Prefer spilling the largest mutable bucket with in-memory digests.
    let target_mutable = inner
        .buckets
        .iter()
        .filter_map(|(k, state)| match state {
            BucketState::Mutable(b) if !b.in_memory.is_empty() => Some((k, b.in_memory_bytes())),
            _ => None,
        })
        .max_by_key(|(_, bytes)| *bytes)
        .map(|(k, _)| k.clone());

    if let Some(bucket_id) = target_mutable {
        let seq = spill_seq.fetch_add(1, Ordering::Relaxed).saturating_add(1);
        let spill_path = spill_dir.join(format!("chunk-{seq:06}.bin"));

        let Some(BucketState::Mutable(bucket)) = inner.buckets.get_mut(&bucket_id) else {
            return Err(Error::bug("selected spill bucket missing"));
        };
        let detached = Arc::new(std::mem::take(&mut bucket.in_memory));
        let held_permit = bucket.permit.take();
        bucket.spilling_in_flight.push((seq, Arc::clone(&detached)));
        inner.active_spills = inner.active_spills.saturating_add(1);
        return Ok(SpillAction::Mutable {
            bucket_id,
            spill_id: seq,
            spill_path,
            detached,
            held_permit,
        });
    }

    // 2. Next, spill the largest sealed in-memory bucket to a single sorted file.
    let target_sealed_mem = inner
        .buckets
        .iter()
        .filter_map(|(k, state)| match state {
            BucketState::Sealed {
                sealed,
                permit: Some(permit),
                spilling: false,
            } if matches!(sealed.as_ref(), SealedKeySet::InMemory(_)) => Some((k, permit.bytes())),
            _ => None,
        })
        .max_by_key(|(_, bytes)| *bytes)
        .map(|(k, _)| k.clone());

    if let Some(bucket_id) = target_sealed_mem {
        let seq = spill_seq.fetch_add(1, Ordering::Relaxed).saturating_add(1);
        let spill_path = spill_dir.join(format!("sealed-{seq:06}.bin"));

        let Some(BucketState::Sealed {
            sealed, spilling, ..
        }) = inner.buckets.get_mut(&bucket_id)
        else {
            return Err(Error::bug("selected sealed spill bucket missing"));
        };
        *spilling = true;
        let sealed_ref = Arc::clone(sealed);
        inner.active_spills = inner.active_spills.saturating_add(1);
        return Ok(SpillAction::SealedInMemory {
            bucket_id,
            spill_path,
            sealed_ref,
        });
    }

    // 3. Last resort: drop the largest fence-key index across sealed spilled buckets and
    // unsealed spill chunks to reclaim budget permits.
    enum FenceVictim {
        Sealed(KeySetId),
        UnsealedChunk {
            bucket_id: KeySetId,
            chunk_idx: usize,
        },
    }

    let mut target_fence: Option<(FenceVictim, usize)> = None;
    for (k, state) in &inner.buckets {
        match state {
            BucketState::Sealed {
                sealed,
                permit: Some(permit),
                spilling: false,
            } if matches!(
                sealed.as_ref(),
                SealedKeySet::Spilled(SealedSpilledFile {
                    fence_index: Some(_),
                    ..
                })
            ) =>
            {
                let bytes = permit.bytes();
                if target_fence.as_ref().is_none_or(|(_, best)| bytes > *best) {
                    target_fence = Some((FenceVictim::Sealed(k.clone()), bytes));
                }
            }
            BucketState::Mutable(bucket) => {
                for (chunk_idx, chunk) in bucket.spilled.iter().enumerate() {
                    if chunk.fence_index.is_some()
                        && let Some(ref permit) = chunk.fence_permit
                    {
                        let bytes = permit.bytes();
                        if target_fence.as_ref().is_none_or(|(_, best)| bytes > *best) {
                            target_fence = Some((
                                FenceVictim::UnsealedChunk {
                                    bucket_id: k.clone(),
                                    chunk_idx,
                                },
                                bytes,
                            ));
                        }
                    }
                }
            }
            _ => {}
        }
    }

    if let Some((victim, _)) = target_fence {
        match victim {
            FenceVictim::Sealed(bucket_id) => {
                let Some(BucketState::Sealed { sealed, permit, .. }) =
                    inner.buckets.get_mut(&bucket_id)
                else {
                    return Err(Error::bug("selected sealed fence bucket missing"));
                };
                let SealedKeySet::Spilled(ref spilled) = *sealed.as_ref() else {
                    return Err(Error::bug("expected spilled sealed bucket"));
                };
                *sealed = Arc::new(SealedKeySet::Spilled(SealedSpilledFile {
                    path: spilled.path.clone(),
                    file: Arc::clone(&spilled.file),
                    count: spilled.count,
                    fence_index: None,
                    #[cfg(test)]
                    page_reads: AtomicU64::new(spilled.page_reads.load(Ordering::Relaxed)),
                }));
                let _ = permit.take();
                return Ok(SpillAction::FenceDropped);
            }
            FenceVictim::UnsealedChunk {
                bucket_id,
                chunk_idx,
            } => {
                let Some(BucketState::Mutable(bucket)) = inner.buckets.get_mut(&bucket_id) else {
                    return Err(Error::bug("selected unsealed fence bucket missing"));
                };
                let Some(chunk) = bucket.spilled.get_mut(chunk_idx) else {
                    return Err(Error::bug("selected unsealed fence chunk missing"));
                };
                chunk.fence_index = None;
                chunk.fence_permit = None;
                return Ok(SpillAction::FenceDropped);
            }
        }
    }

    if inner.active_spills > 0 {
        return Ok(SpillAction::WaitForInFlight);
    }

    Ok(SpillAction::None)
}

/// Typed Arrow array reference resolved once per [`RecordBatch`] so per-row canonical key encoding
/// avoids dynamic `DataType` matching and `downcast_ref` calls.
enum TypedKeyColumn<'a> {
    Int8(&'a Int8Array),
    Int16(&'a Int16Array),
    Int32(&'a Int32Array),
    Int64(&'a Int64Array),
    UInt8(&'a UInt8Array),
    UInt16(&'a UInt16Array),
    UInt32(&'a UInt32Array),
    UInt64(&'a UInt64Array),
    Utf8(&'a StringArray),
    LargeUtf8(&'a LargeStringArray),
    Binary(&'a BinaryArray),
    LargeBinary(&'a LargeBinaryArray),
    FixedSizeBinary(&'a FixedSizeBinaryArray),
    Boolean(&'a BooleanArray),
    Date32(&'a Date32Array),
    Date64(&'a Date64Array),
    Decimal128(&'a Decimal128Array),
    Float32(&'a Float32Array),
    Float64(&'a Float64Array),
    TimestampSecond(&'a TimestampSecondArray),
    TimestampMillisecond(&'a TimestampMillisecondArray),
    TimestampMicrosecond(&'a TimestampMicrosecondArray),
    TimestampNanosecond(&'a TimestampNanosecondArray),
}

impl<'a> TypedKeyColumn<'a> {
    fn from_array(arr: &'a dyn Array) -> unbak_core::Result<Self> {
        match arr.data_type() {
            DataType::Int8 => arr
                .as_any()
                .downcast_ref::<Int8Array>()
                .map(Self::Int8)
                .ok_or_else(|| Error::bug("expected Int8Array")),
            DataType::Int16 => arr
                .as_any()
                .downcast_ref::<Int16Array>()
                .map(Self::Int16)
                .ok_or_else(|| Error::bug("expected Int16Array")),
            DataType::Int32 => arr
                .as_any()
                .downcast_ref::<Int32Array>()
                .map(Self::Int32)
                .ok_or_else(|| Error::bug("expected Int32Array")),
            DataType::Int64 => arr
                .as_any()
                .downcast_ref::<Int64Array>()
                .map(Self::Int64)
                .ok_or_else(|| Error::bug("expected Int64Array")),
            DataType::UInt8 => arr
                .as_any()
                .downcast_ref::<UInt8Array>()
                .map(Self::UInt8)
                .ok_or_else(|| Error::bug("expected UInt8Array")),
            DataType::UInt16 => arr
                .as_any()
                .downcast_ref::<UInt16Array>()
                .map(Self::UInt16)
                .ok_or_else(|| Error::bug("expected UInt16Array")),
            DataType::UInt32 => arr
                .as_any()
                .downcast_ref::<UInt32Array>()
                .map(Self::UInt32)
                .ok_or_else(|| Error::bug("expected UInt32Array")),
            DataType::UInt64 => arr
                .as_any()
                .downcast_ref::<UInt64Array>()
                .map(Self::UInt64)
                .ok_or_else(|| Error::bug("expected UInt64Array")),
            DataType::Utf8 => arr
                .as_any()
                .downcast_ref::<StringArray>()
                .map(Self::Utf8)
                .ok_or_else(|| Error::bug("expected StringArray")),
            DataType::LargeUtf8 => arr
                .as_any()
                .downcast_ref::<LargeStringArray>()
                .map(Self::LargeUtf8)
                .ok_or_else(|| Error::bug("expected LargeStringArray")),
            DataType::Binary => arr
                .as_any()
                .downcast_ref::<BinaryArray>()
                .map(Self::Binary)
                .ok_or_else(|| Error::bug("expected BinaryArray")),
            DataType::LargeBinary => arr
                .as_any()
                .downcast_ref::<LargeBinaryArray>()
                .map(Self::LargeBinary)
                .ok_or_else(|| Error::bug("expected LargeBinaryArray")),
            DataType::FixedSizeBinary(_) => arr
                .as_any()
                .downcast_ref::<FixedSizeBinaryArray>()
                .map(Self::FixedSizeBinary)
                .ok_or_else(|| Error::bug("expected FixedSizeBinaryArray")),
            DataType::Boolean => arr
                .as_any()
                .downcast_ref::<BooleanArray>()
                .map(Self::Boolean)
                .ok_or_else(|| Error::bug("expected BooleanArray")),
            DataType::Date32 => arr
                .as_any()
                .downcast_ref::<Date32Array>()
                .map(Self::Date32)
                .ok_or_else(|| Error::bug("expected Date32Array")),
            DataType::Date64 => arr
                .as_any()
                .downcast_ref::<Date64Array>()
                .map(Self::Date64)
                .ok_or_else(|| Error::bug("expected Date64Array")),
            DataType::Decimal128(_, _) => arr
                .as_any()
                .downcast_ref::<Decimal128Array>()
                .map(Self::Decimal128)
                .ok_or_else(|| Error::bug("expected Decimal128Array")),
            DataType::Float32 => arr
                .as_any()
                .downcast_ref::<Float32Array>()
                .map(Self::Float32)
                .ok_or_else(|| Error::bug("expected Float32Array")),
            DataType::Float64 => arr
                .as_any()
                .downcast_ref::<Float64Array>()
                .map(Self::Float64)
                .ok_or_else(|| Error::bug("expected Float64Array")),
            DataType::Timestamp(unit, _) => match unit {
                TimeUnit::Second => arr
                    .as_any()
                    .downcast_ref::<TimestampSecondArray>()
                    .map(Self::TimestampSecond)
                    .ok_or_else(|| Error::bug("expected TimestampSecondArray")),
                TimeUnit::Millisecond => arr
                    .as_any()
                    .downcast_ref::<TimestampMillisecondArray>()
                    .map(Self::TimestampMillisecond)
                    .ok_or_else(|| Error::bug("expected TimestampMillisecondArray")),
                TimeUnit::Microsecond => arr
                    .as_any()
                    .downcast_ref::<TimestampMicrosecondArray>()
                    .map(Self::TimestampMicrosecond)
                    .ok_or_else(|| Error::bug("expected TimestampMicrosecondArray")),
                TimeUnit::Nanosecond => arr
                    .as_any()
                    .downcast_ref::<TimestampNanosecondArray>()
                    .map(Self::TimestampNanosecond)
                    .ok_or_else(|| Error::bug("expected TimestampNanosecondArray")),
            },
            other => Err(Error::data(
                "subset_key",
                format!("unsupported key column Arrow data type: {other:?}"),
            )),
        }
    }

    #[inline]
    fn is_null(&self, row_idx: usize) -> bool {
        match self {
            Self::Int8(a) => a.is_null(row_idx),
            Self::Int16(a) => a.is_null(row_idx),
            Self::Int32(a) => a.is_null(row_idx),
            Self::Int64(a) => a.is_null(row_idx),
            Self::UInt8(a) => a.is_null(row_idx),
            Self::UInt16(a) => a.is_null(row_idx),
            Self::UInt32(a) => a.is_null(row_idx),
            Self::UInt64(a) => a.is_null(row_idx),
            Self::Utf8(a) => a.is_null(row_idx),
            Self::LargeUtf8(a) => a.is_null(row_idx),
            Self::Binary(a) => a.is_null(row_idx),
            Self::LargeBinary(a) => a.is_null(row_idx),
            Self::FixedSizeBinary(a) => a.is_null(row_idx),
            Self::Boolean(a) => a.is_null(row_idx),
            Self::Date32(a) => a.is_null(row_idx),
            Self::Date64(a) => a.is_null(row_idx),
            Self::Decimal128(a) => a.is_null(row_idx),
            Self::Float32(a) => a.is_null(row_idx),
            Self::Float64(a) => a.is_null(row_idx),
            Self::TimestampSecond(a) => a.is_null(row_idx),
            Self::TimestampMillisecond(a) => a.is_null(row_idx),
            Self::TimestampMicrosecond(a) => a.is_null(row_idx),
            Self::TimestampNanosecond(a) => a.is_null(row_idx),
        }
    }

    #[inline]
    fn encode_value(&self, row_idx: usize, out: &mut Vec<u8>) -> unbak_core::Result<()> {
        match self {
            Self::Int8(a) => {
                out.push(1);
                out.extend_from_slice(&i128::from(a.value(row_idx)).to_le_bytes());
            }
            Self::Int16(a) => {
                out.push(1);
                out.extend_from_slice(&i128::from(a.value(row_idx)).to_le_bytes());
            }
            Self::Int32(a) => {
                out.push(1);
                out.extend_from_slice(&i128::from(a.value(row_idx)).to_le_bytes());
            }
            Self::Int64(a) => {
                out.push(1);
                out.extend_from_slice(&i128::from(a.value(row_idx)).to_le_bytes());
            }
            Self::UInt8(a) => {
                out.push(2);
                out.extend_from_slice(&u128::from(a.value(row_idx)).to_le_bytes());
            }
            Self::UInt16(a) => {
                out.push(2);
                out.extend_from_slice(&u128::from(a.value(row_idx)).to_le_bytes());
            }
            Self::UInt32(a) => {
                out.push(2);
                out.extend_from_slice(&u128::from(a.value(row_idx)).to_le_bytes());
            }
            Self::UInt64(a) => {
                out.push(2);
                out.extend_from_slice(&u128::from(a.value(row_idx)).to_le_bytes());
            }
            Self::Utf8(a) => {
                let s = a.value(row_idx).as_bytes();
                let len = u32::try_from(s.len())
                    .map_err(|_| Error::data("subset_key", "key too long"))?;
                out.push(3);
                out.extend_from_slice(&len.to_le_bytes());
                out.extend_from_slice(s);
            }
            Self::LargeUtf8(a) => {
                let s = a.value(row_idx).as_bytes();
                let len = u32::try_from(s.len())
                    .map_err(|_| Error::data("subset_key", "key too long"))?;
                out.push(3);
                out.extend_from_slice(&len.to_le_bytes());
                out.extend_from_slice(s);
            }
            Self::Binary(a) => {
                let b = a.value(row_idx);
                let len = u32::try_from(b.len())
                    .map_err(|_| Error::data("subset_key", "key too long"))?;
                out.push(4);
                out.extend_from_slice(&len.to_le_bytes());
                out.extend_from_slice(b);
            }
            Self::LargeBinary(a) => {
                let b = a.value(row_idx);
                let len = u32::try_from(b.len())
                    .map_err(|_| Error::data("subset_key", "key too long"))?;
                out.push(4);
                out.extend_from_slice(&len.to_le_bytes());
                out.extend_from_slice(b);
            }
            Self::FixedSizeBinary(a) => {
                let b = a.value(row_idx);
                let len = u32::try_from(b.len())
                    .map_err(|_| Error::data("subset_key", "key too long"))?;
                out.push(4);
                out.extend_from_slice(&len.to_le_bytes());
                out.extend_from_slice(b);
            }
            Self::Boolean(a) => {
                out.push(5);
                out.push(u8::from(a.value(row_idx)));
            }
            Self::Date32(a) => {
                out.push(6);
                out.extend_from_slice(&a.value(row_idx).to_le_bytes());
            }
            Self::Date64(a) => {
                out.push(7);
                out.extend_from_slice(&a.value(row_idx).to_le_bytes());
            }
            Self::Decimal128(a) => {
                out.push(8);
                out.extend_from_slice(&a.value(row_idx).to_le_bytes());
            }
            Self::Float32(a) => {
                out.push(9);
                out.extend_from_slice(&a.value(row_idx).to_bits().to_le_bytes());
            }
            Self::Float64(a) => {
                out.push(10);
                out.extend_from_slice(&a.value(row_idx).to_bits().to_le_bytes());
            }
            Self::TimestampSecond(a) => {
                out.push(11);
                out.extend_from_slice(&a.value(row_idx).to_le_bytes());
            }
            Self::TimestampMillisecond(a) => {
                out.push(11);
                out.extend_from_slice(&a.value(row_idx).to_le_bytes());
            }
            Self::TimestampMicrosecond(a) => {
                out.push(11);
                out.extend_from_slice(&a.value(row_idx).to_le_bytes());
            }
            Self::TimestampNanosecond(a) => {
                out.push(11);
                out.extend_from_slice(&a.value(row_idx).to_le_bytes());
            }
        }
        Ok(())
    }
}

/// Batch-level canonical key encoder resolved once per [`RecordBatch`] and writing into a
/// caller-owned reusable scratch buffer.
pub(crate) struct BatchKeyEncoder<'a> {
    columns: Vec<TypedKeyColumn<'a>>,
}

impl<'a> BatchKeyEncoder<'a> {
    pub(crate) fn try_new(
        batch: &'a RecordBatch,
        col_indices: &[usize],
    ) -> unbak_core::Result<Self> {
        let mut columns = Vec::with_capacity(col_indices.len());
        for &col_idx in col_indices {
            columns.push(TypedKeyColumn::from_array(batch.column(col_idx).as_ref())?);
        }
        Ok(Self { columns })
    }

    /// Encode the key tuple at `row_idx` into `out`, clearing `out` first.
    /// Returns `Ok(false)` if any key column is `NULL` at `row_idx`.
    #[inline]
    pub(crate) fn encode_row_into(
        &self,
        row_idx: usize,
        out: &mut Vec<u8>,
    ) -> unbak_core::Result<bool> {
        out.clear();
        for col in &self.columns {
            if col.is_null(row_idx) {
                return Ok(false);
            }
            col.encode_value(row_idx, out)?;
        }
        Ok(true)
    }
}

pub(crate) fn resolve_col_indices(
    schema: &SchemaRef,
    columns: &[String],
) -> unbak_core::Result<Vec<usize>> {
    let mut indices = Vec::with_capacity(columns.len());
    for name in columns {
        let idx = schema
            .index_of(name)
            .map_err(|_| Error::data("subset_key", format!("missing key column `{name}`")))?;
        indices.push(idx);
    }
    Ok(indices)
}

pub(crate) struct BoundPredicateList {
    schema: SchemaRef,
    predicates: Vec<BoundPredicate>,
}

struct BoundSinglePredicate {
    schema: SchemaRef,
    predicate: BoundPredicate,
}

struct BoundRootColumns {
    schema: SchemaRef,
    key_columns: Option<Vec<usize>>,
    parent_filters: Vec<Vec<usize>>,
    emit_key_sets: Vec<Vec<usize>>,
}

struct BoundForeignKeyColumns {
    schema: SchemaRef,
    filters: Vec<Vec<usize>>,
    emit_key_sets: Vec<Vec<usize>>,
}

fn get_or_bind_predicates(
    cache: &RwLock<Option<Arc<BoundPredicateList>>>,
    schema: &SchemaRef,
    predicates: &[RowPredicate],
    error_context: &'static str,
) -> unbak_core::Result<Arc<BoundPredicateList>> {
    {
        let guard = cache
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(cached) = guard.as_ref()
            && (Arc::ptr_eq(&cached.schema, schema) || cached.schema.as_ref() == schema.as_ref())
        {
            return Ok(Arc::clone(cached));
        }
    }

    let bound = predicates
        .iter()
        .map(|pred| {
            pred.bind(schema.as_ref())
                .map_err(|err| Error::data(error_context, err.to_string()))
        })
        .collect::<unbak_core::Result<Vec<_>>>()?;
    let entry = Arc::new(BoundPredicateList {
        schema: Arc::clone(schema),
        predicates: bound,
    });
    let mut guard = cache
        .write()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    *guard = Some(Arc::clone(&entry));
    Ok(entry)
}

fn get_or_bind_single_predicate(
    cache: &RwLock<Option<Arc<BoundSinglePredicate>>>,
    schema: &SchemaRef,
    predicate: &RowPredicate,
    error_context: &'static str,
) -> unbak_core::Result<Arc<BoundSinglePredicate>> {
    {
        let guard = cache
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(cached) = guard.as_ref()
            && (Arc::ptr_eq(&cached.schema, schema) || cached.schema.as_ref() == schema.as_ref())
        {
            return Ok(Arc::clone(cached));
        }
    }

    let bound = predicate
        .bind(schema.as_ref())
        .map_err(|err| Error::data(error_context, err.to_string()))?;
    let entry = Arc::new(BoundSinglePredicate {
        schema: Arc::clone(schema),
        predicate: bound,
    });
    let mut guard = cache
        .write()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    *guard = Some(Arc::clone(&entry));
    Ok(entry)
}

pub(crate) fn evaluate_exclusions(
    batch: &RecordBatch,
    exclude_predicates: &[RowPredicate],
    cache: &RwLock<Option<Arc<BoundPredicateList>>>,
) -> unbak_core::Result<Vec<bool>> {
    let n = batch.num_rows();
    let mut keep = vec![true; n];
    if exclude_predicates.is_empty() {
        return Ok(keep);
    }
    let bound = get_or_bind_predicates(
        cache,
        batch.schema_ref(),
        exclude_predicates,
        "subset_exclude",
    )?;
    for pred in &bound.predicates {
        let mask = pred
            .evaluate_mask(batch)
            .map_err(|err| Error::data("subset_exclude", err.to_string()))?;
        for (i, slot) in keep.iter_mut().enumerate() {
            if !mask.is_null(i) && mask.value(i) {
                *slot = false;
            }
        }
    }
    Ok(keep)
}

fn export_kept_key_set(
    batch: &RecordBatch,
    export: &KeySetExport,
    indices: &[usize],
    store: &KeptKeyStore,
    key_buf: &mut Vec<u8>,
) -> unbak_core::Result<()> {
    let encoder = BatchKeyEncoder::try_new(batch, indices)?;
    let mut digests = Vec::with_capacity(batch.num_rows());
    for row_idx in 0..batch.num_rows() {
        if encoder.encode_row_into(row_idx, key_buf)? {
            digests.push(store.hash_key(key_buf));
        }
    }
    store.insert_digests(&export.id, digests)
}

fn export_kept_keys(
    batch: &RecordBatch,
    exports: &[KeySetExport],
    export_col_indices: &[Vec<usize>],
    store: &KeptKeyStore,
) -> unbak_core::Result<()> {
    if batch.num_rows() == 0 || exports.is_empty() {
        return Ok(());
    }
    debug_assert_eq!(exports.len(), export_col_indices.len());
    let mut key_buf = Vec::new();
    for (export, indices) in exports.iter().zip(export_col_indices) {
        export_kept_key_set(batch, export, indices, store, &mut key_buf)?;
    }
    Ok(())
}

pub(crate) fn filter_batch_by_vec(
    batch: &RecordBatch,
    keep: &[bool],
) -> unbak_core::Result<RecordBatch> {
    let mut builder = BooleanBuilder::with_capacity(keep.len());
    for &flag in keep {
        builder.append_value(flag);
    }
    let mask = builder.finish();
    filter_record_batch(batch, &mask).map_err(|err| Error::arrow("subset_filter", &err))
}

fn apply_fk_filters_all(
    batch: &RecordBatch,
    filters: &[ForeignKeyFilter],
    filter_col_indices: &[Vec<usize>],
    key_store: &KeptKeyStore,
    keep: &mut [bool],
) -> unbak_core::Result<()> {
    if filters.is_empty() || !keep.iter().any(|&b| b) {
        return Ok(());
    }
    debug_assert_eq!(filters.len(), filter_col_indices.len());
    let mut key_buf = Vec::new();
    let mut query_rows: Vec<usize> = Vec::new();
    let mut query_digests: Vec<Option<KeyDigest>> = Vec::new();

    for (filter, indices) in filters.iter().zip(filter_col_indices) {
        let encoder = BatchKeyEncoder::try_new(batch, indices)?;
        query_rows.clear();
        query_digests.clear();

        for (row_idx, slot) in keep.iter_mut().enumerate() {
            if !*slot {
                continue;
            }
            if encoder.encode_row_into(row_idx, &mut key_buf)? {
                query_rows.push(row_idx);
                query_digests.push(Some(key_store.hash_key(&key_buf)));
            } else {
                *slot = false;
            }
        }

        if query_rows.is_empty() {
            break;
        }

        let matches = key_store.contains_digests(&filter.referenced_key_set, &query_digests)?;
        let mut any_remaining = false;
        for (&row_idx, matched) in query_rows.iter().zip(matches) {
            if matched {
                any_remaining = true;
            } else {
                keep[row_idx] = false;
            }
        }
        if !any_remaining {
            break;
        }
    }

    Ok(())
}

/// Deterministic root-table percentage sampling transform that records kept keys into
/// [`KeptKeyStore`] before downstream de-identification strips hidden helper columns.
pub struct RootSampleTransform {
    sample_percent: f64,
    base_hasher: Sha256,
    key_columns: Vec<String>,
    root_predicate: Option<RowPredicate>,
    bound_root_predicate: RwLock<Option<Arc<BoundSinglePredicate>>>,
    parent_filters: Vec<ForeignKeyFilter>,
    exclude_predicates: Vec<RowPredicate>,
    bound_exclude_predicates: RwLock<Option<Arc<BoundPredicateList>>>,
    emit_key_sets: Vec<KeySetExport>,
    emit_matches_key_columns: Vec<bool>,
    matching_emit_count: usize,
    bound_columns: RwLock<Option<Arc<BoundRootColumns>>>,
    key_store: Arc<KeptKeyStore>,
}

impl RootSampleTransform {
    /// Construct a new [`RootSampleTransform`].
    #[expect(clippy::too_many_arguments)]
    pub fn new(
        table: TableId,
        sample_percent: f64,
        seed_ref: String,
        key_columns: Vec<String>,
        root_predicate: Option<RowPredicate>,
        exclude_predicates: Vec<RowPredicate>,
        emit_key_sets: Vec<KeySetExport>,
        key_store: Arc<KeptKeyStore>,
    ) -> Self {
        let mut base_hasher = Sha256::new();
        base_hasher.update(b"unbak-subset-v1\0");
        base_hasher.update(seed_ref.as_bytes());
        base_hasher.update(b"\0");
        base_hasher.update(table.to_string().as_bytes());
        base_hasher.update(b"\0");

        let emit_matches_key_columns: Vec<bool> = emit_key_sets
            .iter()
            .map(|export| export.id.columns == key_columns)
            .collect();
        let matching_emit_count = emit_matches_key_columns.iter().filter(|&&m| m).count();

        Self {
            sample_percent,
            base_hasher,
            key_columns,
            root_predicate,
            bound_root_predicate: RwLock::new(None),
            parent_filters: Vec::new(),
            exclude_predicates,
            bound_exclude_predicates: RwLock::new(None),
            emit_key_sets,
            emit_matches_key_columns,
            matching_emit_count,
            bound_columns: RwLock::new(None),
            key_store,
        }
    }

    /// Attach parent foreign-key filters for a related target table so rows matching either this
    /// target's own root rule or all `parent_filters` are retained (union semantics).
    #[must_use]
    pub fn with_parent_filters(mut self, parent_filters: Vec<ForeignKeyFilter>) -> Self {
        self.parent_filters = parent_filters;
        self.bound_columns = RwLock::new(None);
        self
    }

    fn get_or_bind_columns(&self, schema: &SchemaRef) -> unbak_core::Result<Arc<BoundRootColumns>> {
        {
            let guard = self
                .bound_columns
                .read()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some(cached) = guard.as_ref()
                && (Arc::ptr_eq(&cached.schema, schema)
                    || cached.schema.as_ref() == schema.as_ref())
            {
                return Ok(Arc::clone(cached));
            }
        }

        let key_columns = if self.sample_percent < 100.0 {
            Some(resolve_col_indices(schema, &self.key_columns)?)
        } else {
            None
        };
        let parent_filters = self
            .parent_filters
            .iter()
            .map(|filter| resolve_col_indices(schema, &filter.local_columns))
            .collect::<unbak_core::Result<Vec<_>>>()?;
        let emit_key_sets = self
            .emit_key_sets
            .iter()
            .map(|export| resolve_col_indices(schema, &export.id.columns))
            .collect::<unbak_core::Result<Vec<_>>>()?;

        let entry = Arc::new(BoundRootColumns {
            schema: Arc::clone(schema),
            key_columns,
            parent_filters,
            emit_key_sets,
        });
        let mut guard = self
            .bound_columns
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        *guard = Some(Arc::clone(&entry));
        Ok(entry)
    }

    #[expect(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    fn row_in_sample(&self, key_bytes: &[u8]) -> bool {
        const BUCKETS: u64 = 1_000_000;
        if !self.sample_percent.is_finite() || self.sample_percent <= 0.0 {
            return false;
        }
        if self.sample_percent >= 100.0 {
            return true;
        }
        let mut hasher = self.base_hasher.clone();
        hasher.update(key_bytes);
        let digest = hasher.finalize();
        let mut prefix = [0_u8; 8];
        prefix.copy_from_slice(&digest[..8]);
        let bucket = u64::from_le_bytes(prefix) % BUCKETS;
        let threshold = (self.sample_percent * 10_000.0).round() as u64;
        bucket < threshold
    }
}

impl Transform for RootSampleTransform {
    fn name(&self) -> &'static str {
        "subset_root_sample"
    }

    fn output_schema(&self, input: &SchemaRef) -> unbak_core::Result<SchemaRef> {
        Ok(Arc::clone(input))
    }

    fn apply(&self, batch: RecordBatch) -> unbak_core::Result<RecordBatch> {
        if batch.num_rows() == 0 {
            return Ok(batch);
        }
        let n = batch.num_rows();
        let not_excluded = evaluate_exclusions(
            &batch,
            &self.exclude_predicates,
            &self.bound_exclude_predicates,
        )?;
        let mut keep = not_excluded.clone();

        if let Some(ref pred) = self.root_predicate {
            let bound_root = get_or_bind_single_predicate(
                &self.bound_root_predicate,
                batch.schema_ref(),
                pred,
                "subset_root_predicate",
            )?;
            let pred_mask = bound_root
                .predicate
                .evaluate_mask(&batch)
                .map_err(|err| Error::data("subset_root_predicate", err.to_string()))?;
            for (i, slot) in keep.iter_mut().enumerate() {
                if *slot && (pred_mask.is_null(i) || !pred_mask.value(i)) {
                    *slot = false;
                }
            }
        }

        let bound_cols = self.get_or_bind_columns(batch.schema_ref())?;
        let mut reused_digests = if self.sample_percent < 100.0 && self.matching_emit_count > 0 {
            Some(Vec::new())
        } else {
            None
        };
        let mut key_encoder_and_buf = None;

        if self.sample_percent < 100.0 {
            let key_indices = bound_cols.key_columns.as_deref().unwrap_or(&[]);
            let encoder = BatchKeyEncoder::try_new(&batch, key_indices)?;
            let mut key_buf = Vec::with_capacity(key_indices.len().saturating_mul(16));
            for (row_idx, slot) in keep.iter_mut().enumerate() {
                if !*slot {
                    continue;
                }
                if !encoder.encode_row_into(row_idx, &mut key_buf)? {
                    *slot = false;
                    continue;
                }
                if !self.row_in_sample(&key_buf) {
                    *slot = false;
                } else if let Some(ref mut digests) = reused_digests {
                    digests.push(self.key_store.hash_key(&key_buf));
                }
            }
            if reused_digests.is_some() && !self.parent_filters.is_empty() {
                key_encoder_and_buf = Some((encoder, key_buf));
            }
        }

        // Union semantics for related target tables: keep rows that either passed this target's
        // own root rule OR match ALL incoming parent FK filters (and are not excluded).
        if !self.parent_filters.is_empty() {
            let mut parent_keep: Vec<bool> = not_excluded
                .iter()
                .zip(keep.iter())
                .map(|(&allowed, &already_kept)| allowed && !already_kept)
                .collect();

            if parent_keep.iter().any(|&b| b) {
                apply_fk_filters_all(
                    &batch,
                    &self.parent_filters,
                    &bound_cols.parent_filters,
                    &self.key_store,
                    &mut parent_keep,
                )?;

                if let (Some(digests), Some((encoder, key_buf))) =
                    (&mut reused_digests, &mut key_encoder_and_buf)
                {
                    for (row_idx, (slot, matched_parent)) in
                        keep.iter_mut().zip(parent_keep).enumerate()
                    {
                        if matched_parent {
                            *slot = true;
                            if encoder.encode_row_into(row_idx, key_buf)? {
                                digests.push(self.key_store.hash_key(key_buf));
                            }
                        }
                    }
                } else {
                    for (slot, matched_parent) in keep.iter_mut().zip(parent_keep) {
                        *slot |= matched_parent;
                    }
                }
            }
        }
        drop(key_encoder_and_buf);

        let filtered = if keep.iter().all(|&b| b) && keep.len() == n {
            batch
        } else {
            filter_batch_by_vec(&batch, &keep)?
        };

        if let Some(mut digests) = reused_digests {
            if filtered.num_rows() > 0 {
                let mut remaining_matching = self.matching_emit_count;
                let mut extra_key_buf = Vec::new();
                for ((export, indices), &matches_key_cols) in self
                    .emit_key_sets
                    .iter()
                    .zip(&bound_cols.emit_key_sets)
                    .zip(&self.emit_matches_key_columns)
                {
                    if matches_key_cols {
                        remaining_matching -= 1;
                        let to_insert = if remaining_matching == 0 {
                            std::mem::take(&mut digests)
                        } else {
                            digests.clone()
                        };
                        self.key_store.insert_digests(&export.id, to_insert)?;
                    } else {
                        export_kept_key_set(
                            &filtered,
                            export,
                            indices,
                            &self.key_store,
                            &mut extra_key_buf,
                        )?;
                    }
                }
            }
        } else {
            export_kept_keys(
                &filtered,
                &self.emit_key_sets,
                &bound_cols.emit_key_sets,
                &self.key_store,
            )?;
        }
        Ok(filtered)
    }
}

/// Filter combination mode for [`ForeignKeyFilterTransform`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FilterCombineMode {
    /// Keep row only if ALL foreign-key filters match (used for downstream dependent tables).
    All,
    /// Keep row if ANY foreign-key filter matches (used for referenced-only upstream lookup tables).
    Any,
}

/// Foreign-key membership filter transform backed by [`KeptKeyStore`].
pub struct ForeignKeyFilterTransform {
    filters: Vec<ForeignKeyFilter>,
    combine_mode: FilterCombineMode,
    exclude_predicates: Vec<RowPredicate>,
    bound_exclude_predicates: RwLock<Option<Arc<BoundPredicateList>>>,
    emit_key_sets: Vec<KeySetExport>,
    bound_columns: RwLock<Option<Arc<BoundForeignKeyColumns>>>,
    key_store: Arc<KeptKeyStore>,
}

impl ForeignKeyFilterTransform {
    /// Construct a new [`ForeignKeyFilterTransform`].
    pub fn new(
        filters: Vec<ForeignKeyFilter>,
        combine_mode: FilterCombineMode,
        exclude_predicates: Vec<RowPredicate>,
        emit_key_sets: Vec<KeySetExport>,
        key_store: Arc<KeptKeyStore>,
    ) -> Self {
        Self {
            filters,
            combine_mode,
            exclude_predicates,
            bound_exclude_predicates: RwLock::new(None),
            emit_key_sets,
            bound_columns: RwLock::new(None),
            key_store,
        }
    }

    fn get_or_bind_columns(
        &self,
        schema: &SchemaRef,
    ) -> unbak_core::Result<Arc<BoundForeignKeyColumns>> {
        {
            let guard = self
                .bound_columns
                .read()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some(cached) = guard.as_ref()
                && (Arc::ptr_eq(&cached.schema, schema)
                    || cached.schema.as_ref() == schema.as_ref())
            {
                return Ok(Arc::clone(cached));
            }
        }

        let filters = self
            .filters
            .iter()
            .map(|filter| resolve_col_indices(schema, &filter.local_columns))
            .collect::<unbak_core::Result<Vec<_>>>()?;
        let emit_key_sets = self
            .emit_key_sets
            .iter()
            .map(|export| resolve_col_indices(schema, &export.id.columns))
            .collect::<unbak_core::Result<Vec<_>>>()?;

        let entry = Arc::new(BoundForeignKeyColumns {
            schema: Arc::clone(schema),
            filters,
            emit_key_sets,
        });
        let mut guard = self
            .bound_columns
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        *guard = Some(Arc::clone(&entry));
        Ok(entry)
    }
}

impl Transform for ForeignKeyFilterTransform {
    fn name(&self) -> &'static str {
        "subset_fk_filter"
    }

    fn output_schema(&self, input: &SchemaRef) -> unbak_core::Result<SchemaRef> {
        Ok(Arc::clone(input))
    }

    fn apply(&self, batch: RecordBatch) -> unbak_core::Result<RecordBatch> {
        if batch.num_rows() == 0 {
            return Ok(batch);
        }
        let n = batch.num_rows();
        let mut keep = evaluate_exclusions(
            &batch,
            &self.exclude_predicates,
            &self.bound_exclude_predicates,
        )?;
        let bound_cols = self.get_or_bind_columns(batch.schema_ref())?;
        if !self.filters.is_empty() && keep.iter().any(|&b| b) {
            match self.combine_mode {
                FilterCombineMode::All => {
                    apply_fk_filters_all(
                        &batch,
                        &self.filters,
                        &bound_cols.filters,
                        &self.key_store,
                        &mut keep,
                    )?;
                }
                FilterCombineMode::Any => {
                    let mut key_buf = Vec::new();
                    let mut query_rows: Vec<usize> = Vec::new();
                    let mut query_digests: Vec<Option<KeyDigest>> = Vec::new();
                    let mut fk_keep = vec![false; n];
                    for (filter, indices) in self.filters.iter().zip(&bound_cols.filters) {
                        let encoder = BatchKeyEncoder::try_new(&batch, indices)?;
                        query_rows.clear();
                        query_digests.clear();
                        let mut unresolved_count = 0usize;

                        for row_idx in 0..n {
                            if !keep[row_idx] || fk_keep[row_idx] {
                                continue;
                            }
                            unresolved_count += 1;
                            if encoder.encode_row_into(row_idx, &mut key_buf)? {
                                query_rows.push(row_idx);
                                query_digests.push(Some(self.key_store.hash_key(&key_buf)));
                            }
                        }

                        if unresolved_count == 0 {
                            break;
                        }

                        if !query_rows.is_empty() {
                            let matches = self
                                .key_store
                                .contains_digests(&filter.referenced_key_set, &query_digests)?;
                            let mut newly_matched = 0usize;
                            for (&row_idx, matched) in query_rows.iter().zip(matches) {
                                if matched {
                                    fk_keep[row_idx] = true;
                                    newly_matched += 1;
                                }
                            }
                            if newly_matched == unresolved_count {
                                break;
                            }
                        }
                    }

                    for (slot, fk_ok) in keep.iter_mut().zip(fk_keep) {
                        *slot &= fk_ok;
                    }
                }
            }
        }

        let filtered = if keep.iter().all(|&b| b) {
            batch
        } else {
            filter_batch_by_vec(&batch, &keep)?
        };

        export_kept_keys(
            &filtered,
            &self.emit_key_sets,
            &bound_cols.emit_key_sets,
            &self.key_store,
        )?;
        Ok(filtered)
    }
}

/// Execution report for one table within a multi-table [`CompiledPolicyPlan`] run.
#[derive(Debug, Clone)]
pub struct TableExecutionReport {
    /// Source table identifier.
    pub table: TableId,
    /// Resolved destination `(namespace, table)` identifier reported by the sink stage handle.
    pub destination_table: TableId,
    /// Execution mode (`DeIdentify`, `Incremental`, `Truncate`, or `PreserveDestination`).
    pub mode: TableMode,
    /// Wave index in which this table executed.
    pub wave_index: usize,
    /// Sink commit metadata (zeroed for `PreserveDestination` tables, which skip sink commits).
    pub commit_info: CommitInfo,
    /// Per-partition execution reports (empty for `Truncate` and `PreserveDestination` tables).
    pub partition_reports: Vec<PartitionExecutionReport>,
    /// Canonical watermark value committed for [`TableMode::Incremental`] tables, if any.
    pub committed_watermark: Option<String>,
}

/// Execution report for a complete multi-table [`CompiledPolicyPlan`] run.
#[derive(Debug, Clone)]
pub struct MultiTableExecutionReport {
    /// Per-table execution reports keyed by [`TableId`].
    pub table_reports: BTreeMap<TableId, TableExecutionReport>,
    /// Ordered topological waves as executed.
    pub wave_order: Vec<Vec<TableId>>,
    /// Number of kept-key disk spills performed during the run.
    #[cfg(any(test, feature = "test-support"))]
    pub kept_key_spills: u64,
    /// Post-commit SQL script execution summary (empty when no scripts were configured).
    pub post_job: PostJobExecutionSummary,
}

struct IncrementalStepContext {
    watermark_column: String,
    tracker: WatermarkTracker,
    prior_watermark: Option<TableWatermarkState>,
}

enum ValidatedWaveStep {
    Truncate {
        table: TableId,
        target_schema: TargetSchema,
    },
    PreserveDestination {
        table: TableId,
    },
    KeyScanOnly {
        table: TableId,
        mode: TableMode,
        selection: Selection,
        transforms: Arc<Vec<Arc<dyn Transform>>>,
        emit_key_sets: Vec<KeySetId>,
    },
    DeIdentify {
        table: TableId,
        mode: TableMode,
        selection: Selection,
        target_schema: TargetSchema,
        write_mode_override: Option<WriteMode>,
        transforms: Arc<Vec<Arc<dyn Transform>>>,
        emit_key_sets: Vec<KeySetId>,
        emit_aggregates: Vec<AggregateId>,
        incremental: Option<Box<IncrementalStepContext>>,
    },
}

struct PreparedDeIdentifyTable {
    table: TableId,
    mode: TableMode,
    stage: Option<StageHandle>,
    transforms: Arc<Vec<Arc<dyn Transform>>>,
    emit_key_sets: Vec<KeySetId>,
    emit_aggregates: Vec<AggregateId>,
    partitions: Vec<Partition>,
    incremental: Option<IncrementalStepContext>,
}

enum PrepareStepOutcome {
    Truncated(TableExecutionReport),
    Preserved(TableExecutionReport),
    DeIdentify {
        step_idx: usize,
        prepared: PreparedDeIdentifyTable,
    },
}

struct WaveTableContext {
    stage: Option<StageHandle>,
    transforms: Arc<Vec<Arc<dyn Transform>>>,
}

struct WavePartitionTask {
    table_idx: usize,
    partition: Partition,
}

/// Maximum number of rows cached in [`DestinationMetadataTransform`]'s reusable constant metadata
/// arrays.
///
/// Arrow's [`RecordBatch::get_array_memory_size`] reports the full backing buffer size of a sliced
/// array, so capping the cached high-water mark prevents a single oversized batch from inflating
/// `ByteBudget` permits for subsequent small batches.
const DESTINATION_METADATA_CACHE_MAX_ROWS: usize = 65_536;
const DESTINATION_METADATA_CACHE_MAX_BYTES: usize = 256 * 1024;

type CachedMetadataSchema = (SchemaRef, SchemaRef);
type CachedMetadataArrays = (Arc<dyn Array>, Arc<dyn Array>);

/// Appends opt-in provenance metadata columns (`_unbak_run_id` and `_unbak_extracted_at`)
/// to every Arrow [`RecordBatch`] emitted for a table.
pub struct DestinationMetadataTransform {
    run_id: String,
    extracted_at_micros: i64,
    schema_cache: RwLock<Option<CachedMetadataSchema>>,
    array_cache: RwLock<Option<CachedMetadataArrays>>,
}

impl fmt::Debug for DestinationMetadataTransform {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DestinationMetadataTransform")
            .field("run_id", &self.run_id)
            .field("extracted_at_micros", &self.extracted_at_micros)
            .finish_non_exhaustive()
    }
}

impl Clone for DestinationMetadataTransform {
    fn clone(&self) -> Self {
        Self::new(self.run_id.clone(), self.extracted_at_micros)
    }
}

impl DestinationMetadataTransform {
    /// Create a transform that appends constant `_unbak_run_id` and UTC `_unbak_extracted_at`
    /// (microseconds since the Unix epoch) columns to each batch.
    #[must_use]
    pub fn new(run_id: impl Into<String>, extracted_at_micros: i64) -> Self {
        Self {
            run_id: run_id.into(),
            extracted_at_micros,
            schema_cache: RwLock::new(None),
            array_cache: RwLock::new(None),
        }
    }

    fn constant_metadata_arrays(
        &self,
        num_rows: usize,
    ) -> unbak_core::Result<CachedMetadataArrays> {
        {
            let guard = self
                .array_cache
                .read()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some((cached_run_id, cached_extracted_at)) = guard.as_ref() {
                let cached_len = cached_run_id.len();
                if cached_len == num_rows {
                    return Ok((Arc::clone(cached_run_id), Arc::clone(cached_extracted_at)));
                }
                if cached_len > num_rows && num_rows.saturating_mul(2) >= cached_len {
                    return Ok((
                        cached_run_id.slice(0, num_rows),
                        cached_extracted_at.slice(0, num_rows),
                    ));
                }
            }
        }

        let run_id_bytes = num_rows
            .checked_mul(self.run_id.len())
            .ok_or_else(|| Error::data("destination_metadata", "run_id byte length overflow"))?;
        let mut run_id_builder = StringBuilder::with_capacity(num_rows, run_id_bytes);
        for _ in 0..num_rows {
            run_id_builder.append_value(&self.run_id);
        }
        let run_id_array: Arc<dyn Array> = Arc::new(run_id_builder.finish());
        let extracted_at_array: Arc<dyn Array> = Arc::new(TimestampMicrosecondArray::from_value(
            self.extracted_at_micros,
            num_rows,
        ));

        let cached_bytes = run_id_array
            .get_array_memory_size()
            .saturating_add(extracted_at_array.get_array_memory_size());
        if num_rows <= DESTINATION_METADATA_CACHE_MAX_ROWS
            && cached_bytes <= DESTINATION_METADATA_CACHE_MAX_BYTES
        {
            let mut guard = self
                .array_cache
                .write()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if guard
                .as_ref()
                .is_none_or(|(cached_run_id, _)| cached_run_id.len() < num_rows)
            {
                *guard = Some((Arc::clone(&run_id_array), Arc::clone(&extracted_at_array)));
            }
        }

        Ok((run_id_array, extracted_at_array))
    }
}

impl Transform for DestinationMetadataTransform {
    fn name(&self) -> &'static str {
        "destination_metadata"
    }

    fn output_schema(&self, input: &SchemaRef) -> unbak_core::Result<SchemaRef> {
        {
            let guard = self
                .schema_cache
                .read()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some((cached_input, cached_output)) = guard.as_ref()
                && (Arc::ptr_eq(cached_input, input) || cached_input.as_ref() == input.as_ref())
            {
                return Ok(Arc::clone(cached_output));
            }
        }

        let output = append_destination_metadata_fields(input)?;
        let mut guard = self
            .schema_cache
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        *guard = Some((Arc::clone(input), Arc::clone(&output)));
        Ok(output)
    }

    fn apply(&self, batch: RecordBatch) -> unbak_core::Result<RecordBatch> {
        let output_schema = self.output_schema(batch.schema_ref())?;
        let (run_id_array, extracted_at_array) = self.constant_metadata_arrays(batch.num_rows())?;

        let mut columns = Vec::with_capacity(batch.num_columns().saturating_add(2));
        columns.extend_from_slice(batch.columns());
        columns.push(run_id_array);
        columns.push(extracted_at_array);

        RecordBatch::try_new(output_schema, columns)
            .map_err(|err| Error::data("destination_metadata", err.to_string()))
    }
}

#[expect(clippy::too_many_arguments)]
async fn validate_wave_steps(
    plan: &CompiledPolicyPlan,
    wave: &unbak_policy::ExecutionWave,
    table_transforms: &BTreeMap<TableId, Vec<Arc<dyn Transform>>>,
    key_store: &Arc<KeptKeyStore>,
    aggregate_store: &Arc<AggregateStore>,
    destination_naming: Option<&DestinationNamingConfig>,
    include_destination_metadata_columns: bool,
    run_metadata: (&str, i64),
    clear_only: bool,
    selected_tables: Option<&std::collections::HashSet<TableId>>,
    watermark_context: Option<(Uuid, &Arc<dyn WatermarkStore>)>,
) -> Result<Vec<ValidatedWaveStep>> {
    if let Some(naming) = destination_naming {
        validate_destination_naming_config(naming).map_err(WorkerError::Core)?;
    }
    let mut validated = Vec::with_capacity(wave.tables.len());
    for step in &wave.tables {
        if let Some(selected) = selected_tables
            && !selected.contains(&step.table)
        {
            continue;
        }
        let table_plan = plan.tables.get(&step.table).ok_or_else(|| {
            WorkerError::InvalidConfig(format!(
                "compiled policy plan missing table `{}`",
                step.table
            ))
        })?;
        let base_output_schema = table_plan
            .output_schema()
            .map_err(|err| WorkerError::Core(Error::data("output_schema", err.to_string())))?;
        let attach_destination_metadata =
            include_destination_metadata_columns || step.mode == TableMode::FullRefreshAppend;
        let output_schema = if attach_destination_metadata {
            for reserved in DESTINATION_METADATA_COLUMNS {
                if base_output_schema.index_of(reserved).is_ok() {
                    return Err(WorkerError::InvalidConfig(format!(
                        "table `{}` already exports reserved destination metadata column `{reserved}`",
                        step.table
                    )));
                }
            }
            append_destination_metadata_fields(&base_output_schema).map_err(WorkerError::Core)?
        } else {
            base_output_schema
        };
        let target_schema = TargetSchema {
            table: step.table.clone(),
            arrow_schema: output_schema,
            primary_key: if step.mode == TableMode::Incremental {
                table_plan.primary_key.clone()
            } else {
                Vec::new()
            },
            destination_naming: destination_naming.cloned(),
        };

        if clear_only || step.mode == TableMode::Truncate || step.role == SubsetTableRole::Truncate
        {
            validated.push(ValidatedWaveStep::Truncate {
                table: step.table.clone(),
                target_schema,
            });
            continue;
        }
        if step.mode == TableMode::PreserveDestination {
            validated.push(ValidatedWaveStep::PreserveDestination {
                table: step.table.clone(),
            });
            continue;
        }

        let mut selection = table_plan.selection.clone();
        let mut chain: Vec<Arc<dyn Transform>> = Vec::new();
        let mut write_mode_override: Option<WriteMode> =
            (step.mode == TableMode::FullRefreshAppend).then_some(WriteMode::FullRefreshAppend);
        let mut incremental_ctx: Option<IncrementalStepContext> = None;

        if step.mode == TableMode::Incremental {
            let inc_cfg = table_plan.incremental.as_ref().ok_or_else(|| {
                WorkerError::InvalidConfig(format!(
                    "incremental table `{}` missing compiled incremental configuration",
                    step.table
                ))
            })?;
            let wm_type = table_plan.watermark_column_type.as_ref().ok_or_else(|| {
                WorkerError::InvalidConfig(format!(
                    "incremental table `{}` missing watermark column type",
                    step.table
                ))
            })?;
            let prior_watermark = if let Some((pipeline_id, store)) = watermark_context {
                store.get_watermark(pipeline_id, &step.table).await?
            } else {
                None
            };
            let tracker = WatermarkTracker::new();
            let filter_threshold = match prior_watermark.as_ref() {
                Some(state) if state.watermark_column == inc_cfg.watermark_column => {
                    let parsed = WatermarkValue::parse(&state.watermark_value, wm_type)?;
                    let threshold = parsed.subtract_lookback_seconds(inc_cfg.lookback_seconds);
                    let inclusive = inc_cfg.lookback_seconds > 0;
                    let (combined_pred, _direct_pred) = compose_watermark_predicate(
                        selection.row_predicate.as_deref(),
                        &inc_cfg.watermark_column,
                        threshold,
                        inclusive,
                    )?;
                    selection.row_predicate = Some(combined_pred);
                    write_mode_override = Some(WriteMode::Incremental);
                    Some((threshold, inclusive))
                }
                _ => {
                    // Initial load or post-reset full backfill: read all source rows and prepare
                    // a ReplacingMergeTree(_version) / Lake target so subsequent delta runs can
                    // append/upsert cleanly.
                    write_mode_override = Some(WriteMode::Lake);
                    None
                }
            };
            chain.push(Arc::new(WatermarkFilterAndTrackTransform::new(
                inc_cfg.watermark_column.clone(),
                filter_threshold,
                tracker.clone(),
            )));
            incremental_ctx = Some(IncrementalStepContext {
                watermark_column: inc_cfg.watermark_column.clone(),
                tracker,
                prior_watermark,
            });
        }

        match &step.role {
            SubsetTableRole::Root {
                sample_percent,
                seed_ref,
                key_columns,
                root_predicate,
                parent_filters,
            } => {
                chain.push(Arc::new(
                    RootSampleTransform::new(
                        step.table.clone(),
                        *sample_percent,
                        seed_ref.clone(),
                        key_columns.clone(),
                        root_predicate.clone(),
                        table_plan.exclude_predicates.clone(),
                        step.emit_key_sets.clone(),
                        Arc::clone(key_store),
                    )
                    .with_parent_filters(parent_filters.clone()),
                ));
            }
            SubsetTableRole::Downstream { parent_filters } => {
                chain.push(Arc::new(ForeignKeyFilterTransform::new(
                    parent_filters.clone(),
                    FilterCombineMode::All,
                    table_plan.exclude_predicates.clone(),
                    step.emit_key_sets.clone(),
                    Arc::clone(key_store),
                )));
            }
            SubsetTableRole::UpstreamLookup { child_filters } => {
                chain.push(Arc::new(ForeignKeyFilterTransform::new(
                    child_filters.clone(),
                    FilterCombineMode::Any,
                    table_plan.exclude_predicates.clone(),
                    step.emit_key_sets.clone(),
                    Arc::clone(key_store),
                )));
            }
            SubsetTableRole::Full
            | SubsetTableRole::Incremental
            | SubsetTableRole::Truncate
            | SubsetTableRole::PreserveDestination => {}
        }

        if step.key_scan_only {
            validated.push(ValidatedWaveStep::KeyScanOnly {
                table: step.table.clone(),
                mode: step.mode,
                selection,
                transforms: Arc::new(chain),
                emit_key_sets: step.emit_key_sets.iter().map(|e| e.id.clone()).collect(),
            });
            continue;
        }

        if !step.import_aggregates.is_empty() {
            chain.push(Arc::new(AggregateInjectTransform::new(
                step.import_aggregates.clone(),
                Arc::clone(aggregate_store),
            )));
        }

        if !step.emit_aggregates.is_empty() {
            let inner = table_transforms
                .get(&step.table)
                .cloned()
                .unwrap_or_default();
            chain.push(Arc::new(AggregateAccumulatingTransform::new(
                table_plan.exclude_predicates.clone(),
                inner,
                step.emit_aggregates.clone(),
                Arc::clone(aggregate_store),
            )));
        } else if let Some(extra) = table_transforms.get(&step.table) {
            chain.extend(extra.iter().cloned());
        }

        if attach_destination_metadata {
            let (run_id, extracted_at_micros) = run_metadata;
            chain.push(Arc::new(DestinationMetadataTransform::new(
                run_id,
                extracted_at_micros,
            )));
        }

        verify_transform_chain_strips_hidden_columns(
            &step.table,
            table_plan,
            &target_schema.arrow_schema,
            &chain,
        )?;

        validated.push(ValidatedWaveStep::DeIdentify {
            table: step.table.clone(),
            mode: step.mode,
            selection,
            target_schema,
            write_mode_override,
            transforms: Arc::new(chain),
            emit_key_sets: step.emit_key_sets.iter().map(|e| e.id.clone()).collect(),
            emit_aggregates: step.emit_aggregates.iter().map(|e| e.id.clone()).collect(),
            incremental: incremental_ctx.map(Box::new),
        });
    }
    Ok(validated)
}

async fn abort_uncommitted_stages(
    ctx: &Ctx,
    sink: &Arc<dyn Sink>,
    uncommitted_stages: &Arc<Mutex<BTreeMap<TableId, StageHandle>>>,
) {
    let stages: Vec<StageHandle> = match uncommitted_stages.lock() {
        Ok(mut guard) => std::mem::take(&mut *guard).into_values().collect(),
        Err(poisoned) => std::mem::take(&mut *poisoned.into_inner())
            .into_values()
            .collect(),
    };
    for stage in stages {
        let _ = sink.abort(ctx, stage).await;
    }
}

async fn cancel_and_abort_wave<T: 'static>(
    ctx: &Ctx,
    wave_cancel: &CancellationToken,
    join_set: &mut JoinSet<T>,
    sink: &Arc<dyn Sink>,
    uncommitted_stages: &Arc<Mutex<BTreeMap<TableId, StageHandle>>>,
) {
    wave_cancel.cancel();
    join_set.abort_all();
    while join_set.join_next().await.is_some() {}
    abort_uncommitted_stages(ctx, sink, uncommitted_stages).await;
}

fn pop_wave_queue_item<T>(
    cancel: &CancellationToken,
    queue: &Mutex<VecDeque<T>>,
    poison_msg: &str,
) -> Result<Option<T>> {
    if cancel.is_cancelled() {
        return Err(WorkerError::Core(Error::Cancelled));
    }
    let mut guard = queue
        .lock()
        .map_err(|_| WorkerError::TaskJoin(poison_msg.to_owned()))?;
    Ok(guard.pop_front())
}

fn record_uncommitted_stage(
    uncommitted_stages: &Mutex<BTreeMap<TableId, StageHandle>>,
    table: &TableId,
    stage: &StageHandle,
) -> Result<()> {
    let mut guard = uncommitted_stages
        .lock()
        .map_err(|_| WorkerError::TaskJoin("uncommitted stages lock poisoned".to_owned()))?;
    guard.insert(table.clone(), stage.clone());
    Ok(())
}

fn remove_uncommitted_stage(
    uncommitted_stages: &Mutex<BTreeMap<TableId, StageHandle>>,
    table: &TableId,
) -> Result<()> {
    let mut guard = uncommitted_stages
        .lock()
        .map_err(|_| WorkerError::TaskJoin("uncommitted stages lock poisoned".to_owned()))?;
    guard.remove(table);
    Ok(())
}

async fn drain_wave_join_set<T, F, E>(
    ctx: &Ctx,
    wave_cancel: &CancellationToken,
    join_set: &mut JoinSet<Result<T>>,
    sink: &Arc<dyn Sink>,
    uncommitted_stages: &Arc<Mutex<BTreeMap<TableId, StageHandle>>>,
    mut on_ok: F,
    map_join_err: E,
) -> Result<()>
where
    T: 'static,
    F: FnMut(T),
    E: FnOnce(JoinError) -> WorkerError,
{
    while let Some(joined) = join_set.join_next().await {
        match joined {
            Ok(Ok(value)) => on_ok(value),
            Ok(Err(err)) => {
                cancel_and_abort_wave(ctx, wave_cancel, join_set, sink, uncommitted_stages).await;
                return Err(err);
            }
            Err(join_err) => {
                cancel_and_abort_wave(ctx, wave_cancel, join_set, sink, uncommitted_stages).await;
                return Err(map_join_err(join_err));
            }
        }
    }
    Ok(())
}

#[expect(clippy::too_many_arguments)]
async fn prepare_wave_steps(
    ctx: &Ctx,
    wave_ctx: &Ctx,
    wave_cancel: &CancellationToken,
    wave_index: usize,
    worker_count: usize,
    source: &Arc<dyn Source>,
    sink: &Arc<dyn Sink>,
    write_mode: WriteMode,
    validated_steps: Vec<ValidatedWaveStep>,
    uncommitted_stages: &Arc<Mutex<BTreeMap<TableId, StageHandle>>>,
) -> Result<(Vec<TableExecutionReport>, Vec<PreparedDeIdentifyTable>)> {
    if validated_steps.is_empty() {
        return Ok((Vec::new(), Vec::new()));
    }

    let task_count = worker_count.min(validated_steps.len());
    let queue: Arc<Mutex<VecDeque<(usize, ValidatedWaveStep)>>> = Arc::new(Mutex::new(
        validated_steps.into_iter().enumerate().collect(),
    ));
    let mut join_set: JoinSet<Result<Vec<PrepareStepOutcome>>> = JoinSet::new();

    for _ in 0..task_count {
        let queue = Arc::clone(&queue);
        let source = Arc::clone(source);
        let sink = Arc::clone(sink);
        let task_ctx = Ctx::new(
            wave_ctx.run_id().clone(),
            Arc::clone(wave_ctx.budget()),
            wave_cancel.child_token(),
        );
        let uncommitted_stages = Arc::clone(uncommitted_stages);

        join_set.spawn(async move {
            let mut outcomes = Vec::new();
            while let Some((step_idx, step)) = pop_wave_queue_item(
                task_ctx.cancel(),
                &queue,
                "wave prepare queue lock poisoned",
            )? {
                match step {
                    ValidatedWaveStep::Truncate {
                        table,
                        target_schema,
                    } => {
                        let stage = sink.prepare(&task_ctx, &target_schema, write_mode).await?;
                        let destination_table = stage.target_table.clone();
                        record_uncommitted_stage(&uncommitted_stages, &table, &stage)?;
                        if task_ctx.is_cancelled() {
                            return Err(WorkerError::Core(Error::Cancelled));
                        }
                        let commit_info = sink.commit(&task_ctx, stage, Vec::new()).await?;
                        remove_uncommitted_stage(&uncommitted_stages, &table)?;
                        outcomes.push(PrepareStepOutcome::Truncated(TableExecutionReport {
                            table,
                            destination_table,
                            mode: TableMode::Truncate,
                            wave_index,
                            commit_info,
                            partition_reports: Vec::new(),
                            committed_watermark: None,
                        }));
                    }
                    ValidatedWaveStep::PreserveDestination { table } => {
                        outcomes.push(PrepareStepOutcome::Preserved(TableExecutionReport {
                            destination_table: table.clone(),
                            table,
                            mode: TableMode::PreserveDestination,
                            wave_index,
                            commit_info: CommitInfo {
                                commit_id: String::new(),
                                partitions_committed: 0,
                                total_rows: 0,
                                total_bytes: 0,
                            },
                            partition_reports: Vec::new(),
                            committed_watermark: None,
                        }));
                    }
                    ValidatedWaveStep::KeyScanOnly {
                        table,
                        mode,
                        selection,
                        transforms,
                        emit_key_sets,
                    } => {
                        let read_plan = source.plan(&task_ctx, &selection).await?;
                        if task_ctx.is_cancelled() {
                            return Err(WorkerError::Core(Error::Cancelled));
                        }
                        outcomes.push(PrepareStepOutcome::DeIdentify {
                            step_idx,
                            prepared: PreparedDeIdentifyTable {
                                table,
                                mode,
                                stage: None,
                                transforms,
                                emit_key_sets,
                                emit_aggregates: Vec::new(),
                                partitions: read_plan.partitions,
                                incremental: None,
                            },
                        });
                    }
                    ValidatedWaveStep::DeIdentify {
                        table,
                        mode,
                        selection,
                        target_schema,
                        write_mode_override,
                        transforms,
                        emit_key_sets,
                        emit_aggregates,
                        incremental,
                    } => {
                        let read_plan = source.plan(&task_ctx, &selection).await?;
                        if task_ctx.is_cancelled() {
                            return Err(WorkerError::Core(Error::Cancelled));
                        }
                        let effective_write_mode = write_mode_override.unwrap_or(write_mode);
                        let stage = sink
                            .prepare(&task_ctx, &target_schema, effective_write_mode)
                            .await?;
                        record_uncommitted_stage(&uncommitted_stages, &table, &stage)?;
                        if task_ctx.is_cancelled() {
                            return Err(WorkerError::Core(Error::Cancelled));
                        }
                        outcomes.push(PrepareStepOutcome::DeIdentify {
                            step_idx,
                            prepared: PreparedDeIdentifyTable {
                                table,
                                mode,
                                stage: Some(stage),
                                transforms,
                                emit_key_sets,
                                emit_aggregates,
                                partitions: read_plan.partitions,
                                incremental: incremental.map(|ctx| *ctx),
                            },
                        });
                    }
                }
            }
            Ok(outcomes)
        });
    }

    let mut truncated_reports = Vec::new();
    let mut prepared_indexed = Vec::new();
    drain_wave_join_set(
        ctx,
        wave_cancel,
        &mut join_set,
        sink,
        uncommitted_stages,
        |outcomes| {
            for outcome in outcomes {
                match outcome {
                    PrepareStepOutcome::Truncated(report)
                    | PrepareStepOutcome::Preserved(report) => truncated_reports.push(report),
                    PrepareStepOutcome::DeIdentify { step_idx, prepared } => {
                        prepared_indexed.push((step_idx, prepared));
                    }
                }
            }
        },
        |join_err| WorkerError::TaskJoin(join_err.to_string()),
    )
    .await?;

    // Preserve canonical `wave.tables` order for downstream scheduling and reporting.
    prepared_indexed.sort_by_key(|(step_idx, _)| *step_idx);
    let prepared_tables = prepared_indexed
        .into_iter()
        .map(|(_, prepared)| prepared)
        .collect();
    Ok((truncated_reports, prepared_tables))
}

#[expect(clippy::too_many_arguments)]
async fn execute_wave_partitions(
    ctx: &Ctx,
    wave_cancel: &CancellationToken,
    worker_count: usize,
    per_worker_budget_bytes: usize,
    source: &Arc<dyn Source>,
    sink: &Arc<dyn Sink>,
    prepared_tables: &[PreparedDeIdentifyTable],
    uncommitted_stages: &Arc<Mutex<BTreeMap<TableId, StageHandle>>>,
) -> Result<Vec<Vec<PartitionExecutionReport>>> {
    let mut reports_by_table: Vec<Vec<PartitionExecutionReport>> =
        vec![Vec::new(); prepared_tables.len()];

    // Interleave partitions round-robin across tables so small tables and independent tables
    // overlap immediately on the shared worker pool.
    let mut table_iters: Vec<(usize, std::slice::Iter<'_, Partition>)> = prepared_tables
        .iter()
        .enumerate()
        .map(|(idx, table)| (idx, table.partitions.iter()))
        .collect();
    let mut tasks = VecDeque::new();
    loop {
        let mut pushed_any = false;
        for (table_idx, iter) in &mut table_iters {
            if let Some(partition) = iter.next() {
                tasks.push_back(WavePartitionTask {
                    table_idx: *table_idx,
                    partition: partition.clone(),
                });
                pushed_any = true;
            }
        }
        if !pushed_any {
            break;
        }
    }

    if tasks.is_empty() {
        return Ok(reports_by_table);
    }

    let table_contexts: Arc<Vec<WaveTableContext>> = Arc::new(
        prepared_tables
            .iter()
            .map(|t| WaveTableContext {
                stage: t.stage.clone(),
                transforms: Arc::clone(&t.transforms),
            })
            .collect(),
    );
    let active_workers = worker_count.min(tasks.len());
    let queue = Arc::new(Mutex::new(tasks));
    let mut join_set: JoinSet<Result<Vec<(usize, PartitionExecutionReport)>>> = JoinSet::new();

    for idx in 0..active_workers {
        let worker_budget = match ByteBudget::new(per_worker_budget_bytes) {
            Ok(budget) => Arc::new(budget),
            Err(err) => {
                cancel_and_abort_wave(ctx, wave_cancel, &mut join_set, sink, uncommitted_stages)
                    .await;
                return Err(WorkerError::Core(err));
            }
        };
        let mut cfg = WorkerConfig::new(format!("worker-{idx}"));
        cfg.byte_budget_bytes = per_worker_budget_bytes;
        let runner = match WorkerRunner::new(cfg) {
            Ok(runner) => runner,
            Err(err) => {
                cancel_and_abort_wave(ctx, wave_cancel, &mut join_set, sink, uncommitted_stages)
                    .await;
                return Err(err);
            }
        };

        let queue = Arc::clone(&queue);
        let table_contexts = Arc::clone(&table_contexts);
        let source = Arc::clone(source);
        let sink = Arc::clone(sink);
        let worker_ctx = Ctx::new(
            ctx.run_id().clone(),
            worker_budget,
            wave_cancel.child_token(),
        );

        join_set.spawn(async move {
            let mut local_reports = Vec::new();
            while let Some(task) = pop_wave_queue_item(
                worker_ctx.cancel(),
                &queue,
                "wave partition queue lock poisoned",
            )? {
                let WaveTableContext { stage, transforms } = &table_contexts[task.table_idx];
                if let Some(stage) = stage {
                    let report = runner
                        .execute_partition(
                            &worker_ctx,
                            source.as_ref(),
                            transforms.as_slice(),
                            sink.as_ref(),
                            stage,
                            &task.partition,
                        )
                        .await?;
                    local_reports.push((task.table_idx, report));
                } else {
                    // Key-scan-only pass (no sink writes): offload subsetting transforms to a
                    // blocking worker thread to populate `KeptKeyStore` without starving async
                    // Tokio workers.
                    runner
                        .execute_partition_scan_only(
                            &worker_ctx,
                            source.as_ref(),
                            transforms.as_slice(),
                            &task.partition,
                        )
                        .await?;
                }
            }
            Ok(local_reports)
        });
    }

    drain_wave_join_set(
        ctx,
        wave_cancel,
        &mut join_set,
        sink,
        uncommitted_stages,
        |worker_reports| {
            for (table_idx, report) in worker_reports {
                reports_by_table[table_idx].push(report);
            }
        },
        |join_err| WorkerError::TaskJoin(join_err.to_string()),
    )
    .await?;

    for reports in &mut reports_by_table {
        reports.sort_by_key(|r| r.write.partition_id);
    }

    Ok(reports_by_table)
}

#[expect(clippy::too_many_arguments)]
async fn commit_wave_tables(
    ctx: &Ctx,
    wave_ctx: &Ctx,
    wave_cancel: &CancellationToken,
    wave_index: usize,
    worker_count: usize,
    sink: &Arc<dyn Sink>,
    prepared_tables: Vec<PreparedDeIdentifyTable>,
    reports_by_table: Vec<Vec<PartitionExecutionReport>>,
    uncommitted_stages: &Arc<Mutex<BTreeMap<TableId, StageHandle>>>,
    watermark_context: Option<(Uuid, Arc<dyn WatermarkStore>)>,
) -> Result<(
    Vec<TableExecutionReport>,
    BTreeSet<KeySetId>,
    BTreeSet<AggregateId>,
)> {
    let mut exported_key_sets = BTreeSet::new();
    let mut exported_aggregates = BTreeSet::new();
    let mut commit_jobs = VecDeque::with_capacity(prepared_tables.len());
    for (table, partition_reports) in prepared_tables.into_iter().zip(reports_by_table) {
        exported_key_sets.extend(table.emit_key_sets);
        exported_aggregates.extend(table.emit_aggregates);
        let Some(stage) = table.stage else {
            // Key-scan-only pass has no sink stage to commit.
            continue;
        };
        let writes: Vec<PartitionWrite> =
            partition_reports.iter().map(|r| r.write.clone()).collect();
        commit_jobs.push_back((
            table.table,
            table.mode,
            stage,
            writes,
            partition_reports,
            table.incremental,
        ));
    }

    if commit_jobs.is_empty() {
        return Ok((Vec::new(), exported_key_sets, exported_aggregates));
    }

    let task_count = worker_count.min(commit_jobs.len());
    let queue = Arc::new(Mutex::new(commit_jobs));
    let mut join_set: JoinSet<Result<Vec<TableExecutionReport>>> = JoinSet::new();

    for _ in 0..task_count {
        let queue = Arc::clone(&queue);
        let sink = Arc::clone(sink);
        let task_ctx = Ctx::new(
            wave_ctx.run_id().clone(),
            Arc::clone(wave_ctx.budget()),
            wave_cancel.child_token(),
        );
        let uncommitted_stages = Arc::clone(uncommitted_stages);
        let wm_ctx = watermark_context
            .as_ref()
            .map(|(pid, store)| (*pid, Arc::clone(store)));

        join_set.spawn(async move {
            let mut committed = Vec::new();
            while let Some((table, mode, stage, writes, partition_reports, incremental)) =
                pop_wave_queue_item(task_ctx.cancel(), &queue, "wave commit queue lock poisoned")?
            {
                let destination_table = stage.target_table.clone();
                let commit_info = sink.commit(&task_ctx, stage, writes).await?;
                remove_uncommitted_stage(&uncommitted_stages, &table)?;

                // Advance the control-plane watermark strictly after `sink.commit` succeeds
                // (ADR 0010). If `upsert_watermark` fails after `sink.commit` already succeeded,
                // the next run replays from the prior watermark (at-least-once): ClickHouse
                // `ReplacingMergeTree(_version)` deduplicates overlapping keys on merge, while
                // Iceberg appends a new Parquet snapshot that may contain duplicate rows until
                // downstream deduplication/compaction.
                let committed_watermark = if let Some(inc_ctx) = incremental {
                    if let Some(max_val) = inc_ctx.tracker.max_observed() {
                        let canonical = max_val.to_canonical_string();
                        if let Some((pipeline_id, ref store)) = wm_ctx {
                            store
                                .upsert_watermark(
                                    pipeline_id,
                                    &table,
                                    TableWatermarkState {
                                        watermark_column: inc_ctx.watermark_column,
                                        watermark_value: canonical.clone(),
                                        watermark_type: max_val.type_name().to_owned(),
                                        last_run_id: Some(task_ctx.run_id().to_string()),
                                        last_delta_rows: commit_info.total_rows,
                                    },
                                )
                                .await?;
                        }
                        Some(canonical)
                    } else {
                        inc_ctx.prior_watermark.map(|p| p.watermark_value)
                    }
                } else {
                    None
                };

                committed.push(TableExecutionReport {
                    table,
                    destination_table,
                    mode,
                    wave_index,
                    commit_info,
                    partition_reports,
                    committed_watermark,
                });
            }
            Ok(committed)
        });
    }

    let mut committed_reports = Vec::new();
    drain_wave_join_set(
        ctx,
        wave_cancel,
        &mut join_set,
        sink,
        uncommitted_stages,
        |mut reports| committed_reports.append(&mut reports),
        |join_err| WorkerError::TaskJoin(join_err.to_string()),
    )
    .await?;

    Ok((committed_reports, exported_key_sets, exported_aggregates))
}

async fn seal_wave_aggregates(
    ctx: &Ctx,
    wave_cancel: &CancellationToken,
    worker_count: usize,
    sink: &Arc<dyn Sink>,
    aggregate_store: &Arc<AggregateStore>,
    exported_aggregates: BTreeSet<AggregateId>,
    uncommitted_stages: &Arc<Mutex<BTreeMap<TableId, StageHandle>>>,
) -> Result<()> {
    if exported_aggregates.is_empty() {
        return Ok(());
    }

    let task_count = worker_count.min(exported_aggregates.len());
    let queue: Arc<Mutex<VecDeque<AggregateId>>> =
        Arc::new(Mutex::new(exported_aggregates.into_iter().collect()));
    let mut join_set: JoinSet<Result<()>> = JoinSet::new();

    for _ in 0..task_count {
        let queue = Arc::clone(&queue);
        let store = Arc::clone(aggregate_store);
        let cancel = wave_cancel.child_token();

        join_set.spawn_blocking(move || {
            while let Some(agg_id) =
                pop_wave_queue_item(&cancel, &queue, "wave aggregate seal queue lock poisoned")?
            {
                store.seal_aggregate(&agg_id)?;
            }
            Ok(())
        });
    }

    drain_wave_join_set(
        ctx,
        wave_cancel,
        &mut join_set,
        sink,
        uncommitted_stages,
        |()| {},
        |join_err| {
            WorkerError::Core(Error::transient(
                "aggregate_seal_join",
                format!("aggregate sealing task failed: {join_err}"),
            ))
        },
    )
    .await
}

async fn seal_wave_key_sets(
    ctx: &Ctx,
    wave_cancel: &CancellationToken,
    worker_count: usize,
    sink: &Arc<dyn Sink>,
    key_store: &Arc<KeptKeyStore>,
    exported_key_sets: BTreeSet<KeySetId>,
    uncommitted_stages: &Arc<Mutex<BTreeMap<TableId, StageHandle>>>,
) -> Result<()> {
    if exported_key_sets.is_empty() {
        return Ok(());
    }

    let task_count = worker_count.min(exported_key_sets.len());
    let queue: Arc<Mutex<VecDeque<KeySetId>>> =
        Arc::new(Mutex::new(exported_key_sets.into_iter().collect()));
    let mut join_set: JoinSet<Result<()>> = JoinSet::new();

    for _ in 0..task_count {
        let queue = Arc::clone(&queue);
        let store = Arc::clone(key_store);
        let cancel = wave_cancel.child_token();

        join_set.spawn_blocking(move || {
            while let Some(key_set) =
                pop_wave_queue_item(&cancel, &queue, "wave seal queue lock poisoned")?
            {
                store.seal_key_set(&key_set)?;
            }
            Ok(())
        });
    }

    drain_wave_join_set(
        ctx,
        wave_cancel,
        &mut join_set,
        sink,
        uncommitted_stages,
        |()| {},
        |join_err| {
            WorkerError::Core(Error::transient(
                "kept_key_seal_join",
                format!("key-set sealing task failed: {join_err}"),
            ))
        },
    )
    .await
}

impl WorkerRunner {
    /// Execute a compiled multi-table [`CompiledPolicyPlan`] in topological wave order.
    ///
    /// - Tables in [`TableMode::Truncate`] skip `source.plan` and `source.read` entirely,
    ///   preparing the sink with the exact compiled Arrow output schema and committing zero rows.
    /// - Tables in [`TableMode::PreserveDestination`] skip `source.plan`, `source.read`,
    ///   `sink.prepare`, `sink.write`, and `sink.commit` entirely, leaving existing destination
    ///   rows untouched and emitting a zero-row [`TableExecutionReport`].
    /// - Independent tables within each [`unbak_policy::ExecutionWave`] overlap planning, sink
    ///   preparation, truncate commits, partition execution, table commits, and key-set sealing
    ///   across a shared bounded pool of `worker_count` workers while preserving deterministic
    ///   `PartitionId` commit ordering (ADR 0010).
    /// - Root and dependent tables execute wave-by-wave, passing compact kept-key sets through a
    ///   memory-bounded, disk-spilling [`KeptKeyStore`].
    ///
    /// # Errors
    /// Returns [`WorkerError`] on configuration, source, transform, spill, or sink failure.
    #[expect(clippy::too_many_arguments)]
    pub async fn run_policy_plan(
        ctx: &Ctx,
        worker_count: usize,
        per_worker_budget_bytes: usize,
        kept_key_memory_budget_bytes: usize,
        source: Arc<dyn Source>,
        sink: Arc<dyn Sink>,
        plan: &CompiledPolicyPlan,
        write_mode: WriteMode,
        table_transforms: &BTreeMap<TableId, Vec<Arc<dyn Transform>>>,
    ) -> Result<MultiTableExecutionReport> {
        Self::run_policy_plan_inner(
            ctx,
            worker_count,
            per_worker_budget_bytes,
            kept_key_memory_budget_bytes,
            source,
            sink,
            plan,
            write_mode,
            table_transforms,
            &[],
            None,
            false,
            false,
            None,
            None,
        )
        .await
    }

    /// Execute a compiled multi-table [`CompiledPolicyPlan`] with optional destination naming
    /// overrides and opt-in destination metadata columns (`_unbak_run_id`, `_unbak_extracted_at`).
    ///
    /// # Errors
    /// Returns [`WorkerError`] on configuration, metadata column collision, source, transform,
    /// spill, or sink failure.
    #[expect(clippy::too_many_arguments)]
    pub async fn run_policy_plan_with_destination_metadata(
        ctx: &Ctx,
        worker_count: usize,
        per_worker_budget_bytes: usize,
        kept_key_memory_budget_bytes: usize,
        source: Arc<dyn Source>,
        sink: Arc<dyn Sink>,
        plan: &CompiledPolicyPlan,
        write_mode: WriteMode,
        table_transforms: &BTreeMap<TableId, Vec<Arc<dyn Transform>>>,
        post_job_scripts: &[PostJobScriptSpec],
        destination_naming: Option<&DestinationNamingConfig>,
        include_destination_metadata_columns: bool,
    ) -> Result<MultiTableExecutionReport> {
        Self::run_policy_plan_inner(
            ctx,
            worker_count,
            per_worker_budget_bytes,
            kept_key_memory_budget_bytes,
            source,
            sink,
            plan,
            write_mode,
            table_transforms,
            post_job_scripts,
            destination_naming,
            include_destination_metadata_columns,
            false,
            None,
            None,
        )
        .await
    }

    /// Execute a compiled multi-table [`CompiledPolicyPlan`] with control-plane watermark
    /// persistence for [`TableMode::Incremental`] tables.
    ///
    /// - When a stored watermark exists for `(pipeline_id, table)`, composes a validated
    ///   watermark predicate onto `Selection::row_predicate`, filters non-pushdown sources in
    ///   Arrow, and prepares the sink with [`WriteMode::Incremental`].
    /// - When no watermark exists (first run or after reset), falls back to a full load and
    ///   persists the maximum observed source watermark atomically after `Sink::commit` succeeds.
    /// - On failure or cancellation before commit, the stored watermark remains unchanged.
    ///
    /// # Errors
    /// Returns [`WorkerError`] on configuration, watermark, source, transform, spill, or sink failure.
    #[expect(clippy::too_many_arguments)]
    pub async fn run_policy_plan_with_watermarks(
        ctx: &Ctx,
        worker_count: usize,
        per_worker_budget_bytes: usize,
        kept_key_memory_budget_bytes: usize,
        source: Arc<dyn Source>,
        sink: Arc<dyn Sink>,
        plan: &CompiledPolicyPlan,
        write_mode: WriteMode,
        table_transforms: &BTreeMap<TableId, Vec<Arc<dyn Transform>>>,
        pipeline_id: Uuid,
        watermark_store: Arc<dyn WatermarkStore>,
    ) -> Result<MultiTableExecutionReport> {
        Self::run_policy_plan_inner(
            ctx,
            worker_count,
            per_worker_budget_bytes,
            kept_key_memory_budget_bytes,
            source,
            sink,
            plan,
            write_mode,
            table_transforms,
            &[],
            None,
            false,
            false,
            None,
            Some((pipeline_id, watermark_store)),
        )
        .await
    }

    /// Execute a destination clear-only run against a compiled [`CompiledPolicyPlan`].
    ///
    /// Every targeted table (all policy tables when `selected_tables` is `None`, or only the
    /// requested subset when `Some`) executes through the [`TableMode::Truncate`] sink path:
    /// `sink.prepare` followed by a zero-row `sink.commit`. Source planning (`source.plan`),
    /// source reads (`source.read`), and `post_job_scripts` are skipped unconditionally.
    ///
    /// # Errors
    /// Returns [`WorkerError`] on configuration, naming validation, cancellation, or sink
    /// prepare/commit failure.
    #[expect(clippy::too_many_arguments)]
    pub async fn run_policy_plan_clear_only(
        ctx: &Ctx,
        worker_count: usize,
        per_worker_budget_bytes: usize,
        kept_key_memory_budget_bytes: usize,
        source: Arc<dyn Source>,
        sink: Arc<dyn Sink>,
        plan: &CompiledPolicyPlan,
        write_mode: WriteMode,
        table_transforms: &BTreeMap<TableId, Vec<Arc<dyn Transform>>>,
        post_job_scripts: &[PostJobScriptSpec],
        destination_naming: Option<&DestinationNamingConfig>,
        selected_tables: Option<&std::collections::HashSet<TableId>>,
    ) -> Result<MultiTableExecutionReport> {
        Self::run_policy_plan_inner(
            ctx,
            worker_count,
            per_worker_budget_bytes,
            kept_key_memory_budget_bytes,
            source,
            sink,
            plan,
            write_mode,
            table_transforms,
            post_job_scripts,
            destination_naming,
            false,
            true,
            selected_tables,
            None,
        )
        .await
    }

    #[expect(clippy::too_many_arguments)]
    async fn run_policy_plan_inner(
        ctx: &Ctx,
        worker_count: usize,
        per_worker_budget_bytes: usize,
        kept_key_memory_budget_bytes: usize,
        source: Arc<dyn Source>,
        sink: Arc<dyn Sink>,
        plan: &CompiledPolicyPlan,
        write_mode: WriteMode,
        table_transforms: &BTreeMap<TableId, Vec<Arc<dyn Transform>>>,
        post_job_scripts: &[PostJobScriptSpec],
        destination_naming: Option<&DestinationNamingConfig>,
        include_destination_metadata_columns: bool,
        clear_only: bool,
        selected_tables: Option<&std::collections::HashSet<TableId>>,
        watermark_context: Option<(Uuid, Arc<dyn WatermarkStore>)>,
    ) -> Result<MultiTableExecutionReport> {
        if worker_count == 0 {
            return Err(WorkerError::InvalidConfig(
                "worker_count must be >= 1".to_owned(),
            ));
        }
        if let Some(naming) = destination_naming {
            validate_destination_naming_config(naming).map_err(WorkerError::Core)?;
        }

        let run_metadata = (
            ctx.run_id().as_str(),
            jiff::Timestamp::now().as_microsecond(),
        );

        let key_store = Arc::new(KeptKeyStore::in_temp_dir(kept_key_memory_budget_bytes)?);
        let aggregate_store = Arc::new(AggregateStore::in_temp_dir(kept_key_memory_budget_bytes)?);
        let mut table_reports = BTreeMap::new();
        let mut wave_order = Vec::with_capacity(plan.waves.len());

        for wave in &plan.waves {
            if ctx.is_cancelled() {
                return Err(WorkerError::Core(Error::Cancelled));
            }

            let wave_tables: Vec<TableId> = wave
                .tables
                .iter()
                .filter(|step| {
                    selected_tables.is_none_or(|selected| selected.contains(&step.table))
                })
                .map(|step| step.table.clone())
                .collect();
            let validated_steps = validate_wave_steps(
                plan,
                wave,
                table_transforms,
                &key_store,
                &aggregate_store,
                destination_naming,
                include_destination_metadata_columns,
                run_metadata,
                clear_only,
                selected_tables,
                watermark_context.as_ref().map(|(pid, store)| (*pid, store)),
            )
            .await?;

            let wave_cancel = ctx.cancel().child_token();
            let wave_ctx = Ctx::new(
                ctx.run_id().clone(),
                Arc::clone(ctx.budget()),
                wave_cancel.clone(),
            );
            let uncommitted_stages: Arc<Mutex<BTreeMap<TableId, StageHandle>>> =
                Arc::new(Mutex::new(BTreeMap::new()));

            let (truncated_reports, prepared_tables) = prepare_wave_steps(
                ctx,
                &wave_ctx,
                &wave_cancel,
                wave.index,
                worker_count,
                &source,
                &sink,
                write_mode,
                validated_steps,
                &uncommitted_stages,
            )
            .await?;

            for report in truncated_reports {
                table_reports.insert(report.table.clone(), report);
            }

            let reports_by_table = execute_wave_partitions(
                ctx,
                &wave_cancel,
                worker_count,
                per_worker_budget_bytes,
                &source,
                &sink,
                &prepared_tables,
                &uncommitted_stages,
            )
            .await?;

            let (committed_reports, exported_key_sets, exported_aggregates) = commit_wave_tables(
                ctx,
                &wave_ctx,
                &wave_cancel,
                wave.index,
                worker_count,
                &sink,
                prepared_tables,
                reports_by_table,
                &uncommitted_stages,
                watermark_context
                    .as_ref()
                    .map(|(pid, store)| (*pid, Arc::clone(store))),
            )
            .await?;

            for report in committed_reports {
                table_reports.insert(report.table.clone(), report);
            }

            seal_wave_key_sets(
                ctx,
                &wave_cancel,
                worker_count,
                &sink,
                &key_store,
                exported_key_sets,
                &uncommitted_stages,
            )
            .await?;

            seal_wave_aggregates(
                ctx,
                &wave_cancel,
                worker_count,
                &sink,
                &aggregate_store,
                exported_aggregates,
                &uncommitted_stages,
            )
            .await?;

            wave_order.push(wave_tables);
        }

        #[cfg(any(test, feature = "test-support"))]
        let kept_key_spills = key_store.spill_count();
        let commit_id = table_reports
            .values()
            .next_back()
            .map(|r| r.commit_info.commit_id.clone())
            .unwrap_or_else(|| format!("subset-{}", ctx.run_id()));
        let post_job = if clear_only {
            PostJobExecutionSummary {
                commit_id,
                outcomes: Vec::new(),
                failed: false,
                warnings: Vec::new(),
            }
        } else {
            execute_post_job_scripts(ctx, sink.as_ref(), &commit_id, post_job_scripts).await?
        };
        Ok(MultiTableExecutionReport {
            table_reports,
            wave_order,
            #[cfg(any(test, feature = "test-support"))]
            kept_key_spills,
            post_job,
        })
    }
}

/// Fail closed (ADR 0006) if any hidden helper column projected for row rules or FK subsetting
/// survives the table's transform chain, or if the chained output schema contains any column not
/// allow-listed in `expected_output_schema`.
fn verify_transform_chain_strips_hidden_columns(
    table: &TableId,
    table_plan: &CompiledTablePlan,
    expected_output_schema: &SchemaRef,
    chain: &[Arc<dyn Transform>],
) -> Result<()> {
    let mut probe_fields = Vec::with_capacity(table_plan.selection.projection.columns().len());
    for col_name in table_plan.selection.projection.columns() {
        if let Ok(idx) = expected_output_schema.index_of(col_name) {
            probe_fields.push(expected_output_schema.field(idx).clone());
        } else {
            probe_fields.push(Field::new(col_name, DataType::Utf8, true));
        }
    }
    let mut effective_schema: SchemaRef = Arc::new(Schema::new(probe_fields));
    for transform in chain {
        effective_schema = transform
            .output_schema(&effective_schema)
            .map_err(WorkerError::Core)?;
    }

    for hidden in &table_plan.hidden_columns {
        if effective_schema.index_of(hidden).is_ok() {
            return Err(WorkerError::InvalidConfig(format!(
                "table `{table}` projects hidden subsetting/predicate column `{hidden}` without a downstream transform that strips it (ADR 0006)"
            )));
        }
    }

    for field in effective_schema.fields() {
        if expected_output_schema.index_of(field.name()).is_err() {
            return Err(WorkerError::InvalidConfig(format!(
                "table `{table}` transform chain emits unapproved column `{}` outside compiled output schema (ADR 0006)",
                field.name()
            )));
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use unbak_core::{ColumnMeta, Projection, Selection, TableMeta};
    use unbak_policy::{ClassificationLabel, ColumnRule, CompiledColumnPlan, EnvironmentTag};
    use unbak_types::{LogicalType, NativeType};

    fn insert_test_keys<I, K>(
        store: &KeptKeyStore,
        key_set: &KeySetId,
        keys: I,
    ) -> unbak_core::Result<()>
    where
        I: IntoIterator<Item = K>,
        K: AsRef<[u8]>,
    {
        let digests: Vec<KeyDigest> = keys
            .into_iter()
            .map(|key| store.hash_key(key.as_ref()))
            .collect();
        store.insert_digests(key_set, digests)
    }

    fn contains_test_keys<K: AsRef<[u8]>>(
        store: &KeptKeyStore,
        key_set: &KeySetId,
        keys: &[Option<K>],
    ) -> unbak_core::Result<Vec<bool>> {
        let digests: Vec<Option<KeyDigest>> = keys
            .iter()
            .map(|opt_key| opt_key.as_ref().map(|key| store.hash_key(key.as_ref())))
            .collect();
        store.contains_digests(key_set, &digests)
    }

    struct StripHiddenTransform {
        output_schema: SchemaRef,
    }

    impl Transform for StripHiddenTransform {
        fn name(&self) -> &'static str {
            "strip_hidden_test"
        }

        fn output_schema(&self, _input: &SchemaRef) -> unbak_core::Result<SchemaRef> {
            Ok(Arc::clone(&self.output_schema))
        }

        fn apply(&self, batch: RecordBatch) -> unbak_core::Result<RecordBatch> {
            Ok(batch)
        }
    }

    #[test]
    fn kept_key_store_hashes_spilled_keys_uses_byte_budget_and_cleans_up_on_drop() {
        let canary = b"MRN-CANARY-987654321".to_vec();
        let budget = Arc::new(ByteBudget::new(64).expect("64B budget"));
        let spill_dir: PathBuf;
        {
            let store = KeptKeyStore::with_budget(Arc::clone(&budget), std::env::temp_dir())
                .expect("store");
            spill_dir = store.spill_dir().expect("spill_dir");
            let key_set = KeySetId {
                source_table: TableId::new("dbo", "patients"),
                columns: vec!["mrn".to_owned()],
            };

            let keys = vec![
                canary.clone(),
                b"MRN-CANARY-111111111".to_vec(),
                b"MRN-CANARY-222222222".to_vec(),
                b"MRN-CANARY-333333333".to_vec(),
                b"MRN-CANARY-444444444".to_vec(),
            ];
            insert_test_keys(&store, &key_set, &keys).expect("insert");

            assert!(store.spill_count() > 0, "64B budget must trigger spills");
            assert!(
                budget.stats().in_use <= 64,
                "ByteBudget in_use must stay bounded by 64B (got {})",
                budget.stats().in_use
            );

            // Verify zero plaintext PK/FK bytes appear in any spilled file on disk.
            let mut spill_files = 0usize;
            for entry in fs::read_dir(&spill_dir).expect("read spill_dir") {
                let path = entry.expect("entry").path();
                let raw = fs::read(&path).expect("read spill chunk");
                assert_eq!(
                    raw.len() % KEY_DIGEST_BYTES,
                    0,
                    "spill chunk must store fixed-width 32-byte digests"
                );
                assert!(
                    !raw.array_windows().any(|w| w == b"MRN-CANARY"),
                    "plaintext PK canary leaked into spill file {path:?}"
                );
                assert!(
                    !raw.array_windows().any(|w| w == b"987654321"),
                    "plaintext PK suffix leaked into spill file {path:?}"
                );
                spill_files += 1;
            }
            assert!(spill_files > 0);

            let lookups = vec![
                Some(canary.clone()),
                Some(b"MRN-CANARY-333333333".to_vec()),
                Some(b"MRN-ABSENT-000000000".to_vec()),
                None,
            ];
            let matched = contains_test_keys(&store, &key_set, &lookups).expect("contains_digests");
            assert_eq!(matched, vec![true, true, false, false]);
        }

        // Drop cleans up temporary spill directory and releases all ByteBudget permits.
        assert!(
            !spill_dir.exists(),
            "KeptKeyStore::drop must delete spill_dir"
        );
        assert_eq!(
            budget.stats().in_use,
            0,
            "all ByteBudget permits must be released on drop"
        );
    }

    #[test]
    fn verify_transform_chain_fails_closed_when_hidden_helper_columns_remain() {
        let table = TableId::new("dbo", "orders");
        let meta = TableMeta {
            id: table.clone(),
            columns: vec![
                ColumnMeta {
                    name: "order_id".to_owned(),
                    ordinal: 0,
                    native_type: NativeType::new("bigint"),
                    logical_type: LogicalType::Int64,
                    nullable: false,
                    is_primary_key: true,
                },
                ColumnMeta {
                    name: "hidden_customer_id".to_owned(),
                    ordinal: 1,
                    native_type: NativeType::new("bigint"),
                    logical_type: LogicalType::Int64,
                    nullable: false,
                    is_primary_key: false,
                },
            ],
            primary_key: vec!["order_id".to_owned()],
            foreign_keys: vec![],
            estimated_rows: None,
            estimated_bytes: None,
        };
        let proj = Projection::for_table(
            &table,
            vec!["order_id".to_owned(), "hidden_customer_id".to_owned()],
        )
        .expect("proj")
        .resolve(&meta)
        .expect("resolve");
        let table_plan = CompiledTablePlan {
            policy_id: "pol-hidden-check".to_owned(),
            policy_version: 1,
            environment: EnvironmentTag::LowerEnv,
            table: table.clone(),
            mode: TableMode::DeIdentify,
            primary_key: Vec::new(),
            incremental: None,
            watermark_column_type: None,
            selection: Selection::new(table.clone(), proj),
            output_columns: vec![CompiledColumnPlan {
                name: "order_id".to_owned(),
                output_name: "order_id".to_owned(),
                source_type: LogicalType::Int64,
                output_type: LogicalType::Int64,
                nullable: false,
                classification: ClassificationLabel::Public,
                rule: ColumnRule::Keep,
                entity_type: None,
                entity_key_column: None,
                consistency_key_column: None,
                link_group: None,
            }],
            evaluation_order: vec![0],
            hidden_columns: vec!["hidden_customer_id".to_owned()],
            exclude_predicates: vec![],
            conditional_rules: vec![],
            entity_binding: None,
            required_key_refs: std::collections::BTreeSet::new(),
            where_filter: None,
        };
        let output_schema = table_plan.output_schema().expect("output_schema");
        let key_store = Arc::new(KeptKeyStore::in_temp_dir(1024).expect("store"));
        let fk_only: Vec<Arc<dyn Transform>> = vec![Arc::new(ForeignKeyFilterTransform::new(
            vec![],
            FilterCombineMode::All,
            vec![],
            vec![],
            key_store,
        ))];

        let err = verify_transform_chain_strips_hidden_columns(
            &table,
            &table_plan,
            &output_schema,
            &fk_only,
        )
        .expect_err("must fail closed when hidden helper columns survive transform chain");
        assert!(
            matches!(err, WorkerError::InvalidConfig(ref msg) if msg.contains("hidden_customer_id")),
            "expected InvalidConfig naming hidden column, got {err:?}"
        );

        let mut with_strip = fk_only;
        with_strip.push(Arc::new(StripHiddenTransform {
            output_schema: Arc::clone(&output_schema),
        }));
        verify_transform_chain_strips_hidden_columns(
            &table,
            &table_plan,
            &output_schema,
            &with_strip,
        )
        .expect("must succeed once downstream transform strips hidden columns");
    }

    fn sealed_spilled_stats(
        store: &KeptKeyStore,
        key_set: &KeySetId,
    ) -> Option<(Option<usize>, u64)> {
        let guard = store.inner.lock().expect("lock");
        match guard.buckets.get(key_set) {
            Some(BucketState::Sealed { sealed, .. }) => match sealed.as_ref() {
                SealedKeySet::Spilled(spilled) => Some((
                    spilled.fence_index.as_deref().map(Vec::len),
                    spilled.page_reads.load(Ordering::Relaxed),
                )),
                _ => None,
            },
            _ => None,
        }
    }

    #[test]
    fn seal_key_set_compacts_chunks_preserves_permissions_respects_tiny_budget_and_cleans_up_on_drop()
     {
        let canary = b"MRN-SEAL-CANARY-987654321".to_vec();
        let budget = Arc::new(ByteBudget::new(64).expect("64B budget"));
        let spill_dir: PathBuf;
        {
            let store = KeptKeyStore::with_budget(Arc::clone(&budget), std::env::temp_dir())
                .expect("store");
            spill_dir = store.spill_dir().expect("spill_dir");
            let key_set = KeySetId {
                source_table: TableId::new("dbo", "patients"),
                columns: vec!["mrn".to_owned()],
            };

            let mut keys: Vec<Vec<u8>> = (0..20)
                .map(|i| format!("MRN-SEAL-{i:06}").into_bytes())
                .collect();
            keys.push(canary.clone());
            // Include duplicates across batches so compaction deduplication is exercised.
            keys.push(canary.clone());
            keys.push(b"MRN-SEAL-000005".to_vec());

            insert_test_keys(&store, &key_set, keys).expect("insert");
            assert!(
                store.spill_count() > 1,
                "64B budget with 21 unique keys must create multiple spill chunks"
            );
            let pre_seal_files = fs::read_dir(&spill_dir).expect("read spill_dir").count();
            assert!(
                pre_seal_files > 1,
                "expected multiple chunk files before sealing, got {pre_seal_files}"
            );

            store.seal_key_set(&key_set).expect("seal_key_set");
            // Sealing is idempotent.
            store.seal_key_set(&key_set).expect("seal_key_set twice");

            assert!(
                budget.stats().in_use <= 64,
                "ByteBudget in_use must stay bounded by 64B after seal (got {})",
                budget.stats().in_use
            );

            let entries: Vec<PathBuf> = fs::read_dir(&spill_dir)
                .expect("read spill_dir")
                .map(|e| e.expect("entry").path())
                .collect();
            assert_eq!(
                entries.len(),
                1,
                "sealing must compact all chunks into exactly one file, found {entries:?}"
            );

            let compacted = &entries[0];
            #[cfg(unix)]
            {
                let mode = fs::metadata(compacted)
                    .expect("metadata")
                    .permissions()
                    .mode()
                    & 0o777;
                assert_eq!(
                    mode, 0o600,
                    "compacted spill file must have 0o600 permissions (got {mode:o})"
                );
            }

            let raw = fs::read(compacted).expect("read compacted file");
            assert_eq!(
                raw.len(),
                21 * KEY_DIGEST_BYTES,
                "compacted file must contain exactly 21 deduplicated 32-byte digests"
            );
            assert!(
                !raw.array_windows().any(|w| w == b"MRN-SEAL"),
                "plaintext PK canary leaked into compacted spill file"
            );

            let mut lookups: Vec<Option<Vec<u8>>> = (0..20)
                .map(|i| Some(format!("MRN-SEAL-{i:06}").into_bytes()))
                .collect();
            lookups.push(Some(canary));
            lookups.push(Some(b"MRN-ABSENT-000000".to_vec()));
            lookups.push(None);

            let matched = contains_test_keys(&store, &key_set, &lookups).expect("contains_digests");
            let mut expected = vec![true; 21];
            expected.push(false);
            expected.push(false);
            assert_eq!(matched, expected);

            // Inserting into a sealed key set must return a clear bug error rather than silently
            // losing keys.
            let insert_err = insert_test_keys(&store, &key_set, [b"MRN-LATE-000001"])
                .expect_err("insert_digests after seal must fail");
            assert!(
                matches!(insert_err, Error::Invariant { .. }),
                "expected Error::Invariant when inserting into sealed key set, got {insert_err:?}"
            );
        }

        assert!(
            !spill_dir.exists(),
            "KeptKeyStore::drop must delete spill_dir"
        );
        assert_eq!(
            budget.stats().in_use,
            0,
            "all ByteBudget permits must be released on drop"
        );
    }

    #[test]
    fn sealed_sparse_fence_index_coalesces_page_reads_and_respects_budget() {
        let budget = Arc::new(ByteBudget::new(4096).expect("4 KiB budget"));
        let spill_dir: PathBuf;
        {
            let store = KeptKeyStore::with_budget(Arc::clone(&budget), std::env::temp_dir())
                .expect("store");
            spill_dir = store.spill_dir().expect("spill_dir");
            let key_set = KeySetId {
                source_table: TableId::new("dbo", "orders"),
                columns: vec!["order_id".to_owned()],
            };

            let keys: Vec<Vec<u8>> = (0..500)
                .map(|i| format!("ORD-{i:06}").into_bytes())
                .collect();
            insert_test_keys(&store, &key_set, keys).expect("insert");
            assert!(store.spill_count() > 0);

            store.seal_key_set(&key_set).expect("seal");

            let expected_pages = 500_usize.div_ceil(DIGESTS_PER_PAGE); // 4 pages
            let (fence_len, reads_before) =
                sealed_spilled_stats(&store, &key_set).expect("sealed spilled stats");
            assert_eq!(fence_len, Some(expected_pages));
            assert_eq!(reads_before, 0);
            assert_eq!(
                budget.stats().in_use,
                expected_pages * KEY_DIGEST_BYTES,
                "fence index must be accounted for in ByteBudget"
            );

            // Query all 500 present keys + 100 absent keys + None in one batch:
            // coalescing guarantees at most `expected_pages` (4) positional reads total!
            let mut lookups: Vec<Option<Vec<u8>>> = (0..600)
                .map(|i| Some(format!("ORD-{i:06}").into_bytes()))
                .collect();
            lookups.push(None);

            let matched = contains_test_keys(&store, &key_set, &lookups).expect("contains_digests");
            assert_eq!(matched.len(), 601);
            assert!(matched[..500].iter().all(|&b| b));
            assert!(matched[500..].iter().all(|&b| !b));

            let (_, reads_after_batch) =
                sealed_spilled_stats(&store, &key_set).expect("sealed spilled stats");
            assert!(
                reads_after_batch <= expected_pages as u64,
                "coalesced batch lookup across {expected_pages} pages issued {reads_after_batch} reads"
            );

            // Querying a single unique key repeated 32 times must issue at most 1 positional read.
            let repeated = vec![Some(b"ORD-000123".to_vec()); 32];
            let rep_matched =
                contains_test_keys(&store, &key_set, &repeated).expect("repeated contains_digests");
            assert!(rep_matched.iter().all(|&b| b));
            let (_, reads_after_repeat) =
                sealed_spilled_stats(&store, &key_set).expect("sealed spilled stats");
            assert!(
                reads_after_repeat - reads_after_batch <= 1,
                "repeated lookup for same key issued {} reads",
                reads_after_repeat - reads_after_batch
            );
        }

        assert!(!spill_dir.exists());
        assert_eq!(budget.stats().in_use, 0);
    }

    #[test]
    fn sealed_multi_page_omits_fence_index_under_tiny_budget_and_falls_back_to_binary_search() {
        let budget = Arc::new(ByteBudget::new(64).expect("64B budget"));
        {
            let store = KeptKeyStore::with_budget(Arc::clone(&budget), std::env::temp_dir())
                .expect("store");
            let key_set_a = KeySetId {
                source_table: TableId::new("dbo", "customers"),
                columns: vec!["id".to_owned()],
            };
            let key_set_b = KeySetId {
                source_table: TableId::new("dbo", "orders"),
                columns: vec!["id".to_owned()],
            };

            // 200 unique keys span 2 pages (64B fence index), which exceeds the 32B headroom cap
            // of a 64B budget -> must omit fence index and fall back to positional binary search.
            let keys_a: Vec<Vec<u8>> = (0..200)
                .map(|i| format!("CUST-{i:06}").into_bytes())
                .collect();
            insert_test_keys(&store, &key_set_a, keys_a).expect("insert a");
            store.seal_key_set(&key_set_a).expect("seal a");

            let (fence_len, _) =
                sealed_spilled_stats(&store, &key_set_a).expect("sealed spilled stats");
            assert_eq!(
                fence_len, None,
                "2-page fence index must be omitted under 64B budget"
            );
            assert_eq!(budget.stats().in_use, 0);

            // Downstream wave can still insert into a second key set under the same 64B budget.
            let keys_b: Vec<Vec<u8>> = (0..10)
                .map(|i| format!("ORD-{i:06}").into_bytes())
                .collect();
            insert_test_keys(&store, &key_set_b, keys_b).expect("insert b");
            store.seal_key_set(&key_set_b).expect("seal b");
            assert!(budget.stats().in_use <= 64);

            let lookups_a: Vec<Option<Vec<u8>>> = (0..220)
                .map(|i| Some(format!("CUST-{i:06}").into_bytes()))
                .collect();
            let res_a = contains_test_keys(&store, &key_set_a, &lookups_a).expect("contains a");
            assert!(res_a[..200].iter().all(|&b| b));
            assert!(res_a[200..].iter().all(|&b| !b));

            let lookups_b: Vec<Option<Vec<u8>>> = (0..15)
                .map(|i| Some(format!("ORD-{i:06}").into_bytes()))
                .collect();
            let res_b = contains_test_keys(&store, &key_set_b, &lookups_b).expect("contains b");
            assert!(res_b[..10].iter().all(|&b| b));
            assert!(res_b[10..].iter().all(|&b| !b));
        }

        assert_eq!(budget.stats().in_use, 0);
    }

    #[test]
    fn concurrent_spilled_contains_batch_works_for_unsealed_and_sealed_buckets() {
        let store = Arc::new(KeptKeyStore::in_temp_dir(2048).expect("store"));
        let key_set = KeySetId {
            source_table: TableId::new("dbo", "events"),
            columns: vec!["event_id".to_owned()],
        };
        let keys: Vec<Vec<u8>> = (0..1024)
            .map(|i| format!("EVT-{i:06}").into_bytes())
            .collect();
        insert_test_keys(&store, &key_set, keys).expect("insert");
        assert!(store.spill_count() > 0);

        let lookups: Arc<Vec<Option<KeyDigest>>> = Arc::new(
            (0..1200)
                .map(|i| {
                    if i % 100 == 99 {
                        None
                    } else {
                        let key = format!("EVT-{i:06}");
                        Some(store.hash_key(key.as_bytes()))
                    }
                })
                .collect(),
        );
        let expected: Vec<bool> = (0..1200).map(|i| i < 1024 && i % 100 != 99).collect();

        // 1. Concurrent reads on unsealed spilled bucket.
        let mut handles = Vec::new();
        for _ in 0..4 {
            let store = Arc::clone(&store);
            let key_set = key_set.clone();
            let lookups = Arc::clone(&lookups);
            handles.push(std::thread::spawn(move || {
                store
                    .contains_digests(&key_set, &lookups)
                    .expect("unsealed contains_digests")
            }));
        }
        for h in handles {
            assert_eq!(h.join().expect("join"), expected);
        }

        // 2. Seal and run concurrent reads on compacted indexed bucket.
        store.seal_key_set(&key_set).expect("seal");
        let mut handles = Vec::new();
        for _ in 0..4 {
            let store = Arc::clone(&store);
            let key_set = key_set.clone();
            let lookups = Arc::clone(&lookups);
            handles.push(std::thread::spawn(move || {
                store
                    .contains_digests(&key_set, &lookups)
                    .expect("sealed contains_digests")
            }));
        }
        for h in handles {
            assert_eq!(h.join().expect("join"), expected);
        }
    }

    #[test]
    fn seal_key_set_handles_missing_and_evicts_sealed_in_memory_under_budget_pressure() {
        let budget = Arc::new(ByteBudget::new(64).expect("64B budget"));
        {
            let store = KeptKeyStore::with_budget(Arc::clone(&budget), std::env::temp_dir())
                .expect("store");
            let empty_ks = KeySetId {
                source_table: TableId::new("dbo", "empty_root"),
                columns: vec!["id".to_owned()],
            };
            store.seal_key_set(&empty_ks).expect("seal missing");
            let res = contains_test_keys(&store, &empty_ks, &[Some(b"any".as_slice()), None])
                .expect("contains missing");
            assert_eq!(res, vec![false, false]);

            // Insert 2 keys (64B, no spill yet) into key_set_a and seal it while in-memory.
            let ks_a = KeySetId {
                source_table: TableId::new("dbo", "small_a"),
                columns: vec!["id".to_owned()],
            };
            insert_test_keys(&store, &ks_a, [b"A-1", b"A-2"]).expect("insert a");
            assert_eq!(store.spill_count(), 0);
            store.seal_key_set(&ks_a).expect("seal a");

            // Now insert into ks_b under the same 64B budget: must evict sealed ks_a to disk
            // rather than failing with BudgetExceeded.
            let ks_b = KeySetId {
                source_table: TableId::new("dbo", "small_b"),
                columns: vec!["id".to_owned()],
            };
            insert_test_keys(&store, &ks_b, [b"B-1", b"B-2", b"B-3"]).expect("insert b");
            assert!(store.spill_count() > 0);
            assert!(budget.stats().in_use <= 64);

            assert_eq!(
                contains_test_keys(
                    &store,
                    &ks_a,
                    &[
                        Some(b"A-1".as_slice()),
                        Some(b"A-2".as_slice()),
                        Some(b"A-3".as_slice()),
                    ],
                )
                .expect("contains a"),
                vec![true, true, false]
            );
            assert_eq!(
                contains_test_keys(
                    &store,
                    &ks_b,
                    &[
                        Some(b"B-1".as_slice()),
                        Some(b"B-3".as_slice()),
                        Some(b"B-9".as_slice()),
                    ],
                )
                .expect("contains b"),
                vec![true, true, false]
            );
        }
        assert_eq!(budget.stats().in_use, 0);
    }

    #[test]
    fn evicted_sealed_bucket_retains_fence_index_and_coalesces_page_reads() {
        let budget = Arc::new(ByteBudget::new(512 * KEY_DIGEST_BYTES).expect("16 KiB budget"));
        {
            let store = KeptKeyStore::with_budget(Arc::clone(&budget), std::env::temp_dir())
                .expect("store");
            let ks_a = KeySetId {
                source_table: TableId::new("dbo", "evicted_parents"),
                columns: vec!["id".to_owned()],
            };
            let ks_b = KeySetId {
                source_table: TableId::new("dbo", "pressure_parents"),
                columns: vec!["id".to_owned()],
            };

            let keys_a: Vec<Vec<u8>> = (0..512)
                .map(|i| format!("EVICT-A-{i:06}").into_bytes())
                .collect();
            insert_test_keys(&store, &ks_a, keys_a).expect("insert a");
            assert_eq!(store.spill_count(), 0);
            store.seal_key_set(&ks_a).expect("seal a");

            // Inserting into ks_b forces complete_sealed_spill on ks_a.
            let keys_b: Vec<Vec<u8>> = (0..16)
                .map(|i| format!("EVICT-B-{i:06}").into_bytes())
                .collect();
            insert_test_keys(&store, &ks_b, keys_b).expect("insert b");
            assert_eq!(store.spill_count(), 1);

            let expected_pages = 512_usize.div_ceil(DIGESTS_PER_PAGE); // 4 pages
            let (fence_len, reads_before) =
                sealed_spilled_stats(&store, &ks_a).expect("evicted sealed spilled stats");
            assert_eq!(
                fence_len,
                Some(expected_pages),
                "evicted sealed bucket must retain its sparse 4 KiB fence index"
            );
            assert_eq!(reads_before, 0);
            // Only ks_a's 128B fence index + ks_b's 16*32B in-memory keys should be budgeted.
            assert_eq!(
                budget.stats().in_use,
                expected_pages * KEY_DIGEST_BYTES + 16 * KEY_DIGEST_BYTES,
                "evicting sealed bucket must release >99% of its old permit"
            );

            // Query all 512 present + 100 absent + None in one batch: bounded by expected_pages.
            let mut lookups: Vec<Option<Vec<u8>>> = (0..612)
                .map(|i| Some(format!("EVICT-A-{i:06}").into_bytes()))
                .collect();
            lookups.push(None);
            let matched = contains_test_keys(&store, &ks_a, &lookups).expect("contains_digests");
            assert_eq!(matched.len(), 613);
            assert!(matched[..512].iter().all(|&b| b));
            assert!(matched[512..].iter().all(|&b| !b));

            let (_, reads_after) =
                sealed_spilled_stats(&store, &ks_a).expect("evicted sealed spilled stats");
            assert!(
                reads_after > 0,
                "expected indexed page reads to be recorded"
            );
            assert!(
                reads_after <= expected_pages as u64,
                "evicted sealed lookup across {expected_pages} pages issued {reads_after} reads"
            );

            // Repeated single-key lookup issues at most 1 page read.
            let repeated = vec![Some(b"EVICT-A-000250".to_vec()); 32];
            let rep_matched =
                contains_test_keys(&store, &ks_a, &repeated).expect("repeated contains_digests");
            assert!(rep_matched.iter().all(|&b| b));
            let (_, reads_after_rep) =
                sealed_spilled_stats(&store, &ks_a).expect("evicted sealed spilled stats");
            assert!(
                reads_after_rep - reads_after <= 1,
                "repeated lookup issued {} reads",
                reads_after_rep - reads_after
            );
        }
        assert_eq!(budget.stats().in_use, 0);

        // Minimal 32B budget: evicted sealed bucket cannot keep a fence index due to headroom rule
        // and must fall back cleanly to binary search with identical membership semantics.
        let tiny_budget = Arc::new(ByteBudget::new(KEY_DIGEST_BYTES).expect("32B budget"));
        {
            let store = KeptKeyStore::with_budget(Arc::clone(&tiny_budget), std::env::temp_dir())
                .expect("tiny store");
            let ks_a = KeySetId {
                source_table: TableId::new("dbo", "tiny_a"),
                columns: vec!["id".to_owned()],
            };
            let ks_b = KeySetId {
                source_table: TableId::new("dbo", "tiny_b"),
                columns: vec!["id".to_owned()],
            };
            insert_test_keys(&store, &ks_a, [b"ONLY-1"]).expect("insert tiny a");
            store.seal_key_set(&ks_a).expect("seal tiny a");
            insert_test_keys(&store, &ks_b, [b"ONLY-2"]).expect("insert tiny b");

            let (fence_len, _) =
                sealed_spilled_stats(&store, &ks_a).expect("tiny evicted sealed stats");
            assert_eq!(
                fence_len, None,
                "32B budget must omit fence index to preserve one-digest headroom"
            );
            assert_eq!(
                contains_test_keys(
                    &store,
                    &ks_a,
                    &[Some(b"ONLY-1".as_slice()), Some(b"MISS".as_slice()), None],
                )
                .expect("tiny contains a"),
                vec![true, false, false]
            );
        }
        assert_eq!(tiny_budget.stats().in_use, 0);
    }

    #[test]
    fn unsealed_spilled_batch_lookup_deduplicates_prunes_chunks_and_coalesces_pages() {
        let budget = Arc::new(ByteBudget::new(4096).expect("4 KiB budget"));
        {
            let store = KeptKeyStore::with_budget(Arc::clone(&budget), std::env::temp_dir())
                .expect("store");
            let key_set = KeySetId {
                source_table: TableId::new("dbo", "unsealed_orders"),
                columns: vec!["order_id".to_owned()],
            };

            let keys: Vec<Vec<u8>> = (0..500)
                .map(|i| format!("UNSEALED-{i:06}").into_bytes())
                .collect();
            insert_test_keys(&store, &key_set, keys).expect("insert");

            // Snapshot unsealed chunk metadata before any reads.
            struct ChunkStats {
                fence_len: Option<usize>,
                min_digest: Option<KeyDigest>,
                max_digest: Option<KeyDigest>,
                page_reads: u64,
            }
            let chunk_snapshot = |store: &KeptKeyStore| -> Vec<ChunkStats> {
                let guard = store.inner.lock().expect("lock");
                let Some(BucketState::Mutable(bucket)) = guard.buckets.get(&key_set) else {
                    panic!("expected mutable bucket");
                };
                bucket
                    .spilled
                    .iter()
                    .map(|c| ChunkStats {
                        fence_len: c.fence_index.as_ref().map(|f| f.len()),
                        min_digest: c.min_digest,
                        max_digest: c.max_digest,
                        page_reads: c.page_reads.load(Ordering::Relaxed),
                    })
                    .collect()
            };

            let before = chunk_snapshot(&store);
            assert!(
                before.len() >= 3,
                "expected multiple unsealed spill chunks, got {}",
                before.len()
            );
            let mut total_pages = 0u64;
            for stats in &before {
                let pages = stats
                    .fence_len
                    .expect("unsealed chunk must retain fence index");
                total_pages += pages as u64;
                assert!(stats.min_digest.is_some() && stats.max_digest.is_some());
                assert!(stats.min_digest <= stats.max_digest);
                assert_eq!(stats.page_reads, 0);
            }

            // Query all 500 present keys + duplicates + absent keys + None in one batch.
            let mut lookups: Vec<Option<Vec<u8>>> = (0..600)
                .map(|i| Some(format!("UNSEALED-{i:06}").into_bytes()))
                .collect();
            for _ in 0..32 {
                lookups.push(Some(b"UNSEALED-000010".to_vec()));
                lookups.push(Some(b"UNSEALED-999999".to_vec()));
                lookups.push(None);
            }
            let matched =
                contains_test_keys(&store, &key_set, &lookups).expect("unsealed contains_digests");
            assert!(matched[..500].iter().all(|&b| b));
            assert!(matched[500..600].iter().all(|&b| !b));
            for triple in matched[600..].as_chunks::<3>().0 {
                assert_eq!(triple, &[true, false, false]);
            }

            let after_batch = chunk_snapshot(&store);
            let total_reads_after_batch: u64 = after_batch.iter().map(|c| c.page_reads).sum();
            assert!(
                total_reads_after_batch > 0,
                "expected page-coalesced reads on unsealed spilled chunks"
            );
            assert!(
                total_reads_after_batch <= total_pages,
                "coalesced unsealed batch issued {total_reads_after_batch} reads across {total_pages} total pages"
            );

            // Out-of-range digests must be pruned by [min_digest, max_digest] with zero disk reads.
            let min_all = before
                .iter()
                .filter_map(|c| c.min_digest)
                .min()
                .expect("min digest across chunks");
            let max_all = before
                .iter()
                .filter_map(|c| c.max_digest)
                .max()
                .expect("max digest across chunks");
            let mut out_of_range = Vec::new();
            if min_all > [0_u8; KEY_DIGEST_BYTES] {
                out_of_range.push(Some([0_u8; KEY_DIGEST_BYTES]));
            }
            if max_all < [0xFF_u8; KEY_DIGEST_BYTES] {
                out_of_range.push(Some([0xFF_u8; KEY_DIGEST_BYTES]));
            }
            if !out_of_range.is_empty() {
                let pruned = store
                    .contains_digests(&key_set, &out_of_range)
                    .expect("out-of-range contains_digests");
                assert!(pruned.iter().all(|&b| !b));
                let after_pruned = chunk_snapshot(&store);
                let total_reads_after_pruned: u64 = after_pruned.iter().map(|c| c.page_reads).sum();
                assert_eq!(
                    total_reads_after_pruned, total_reads_after_batch,
                    "out-of-range digests must prune all chunks with zero disk reads"
                );
            }
        }
        assert_eq!(budget.stats().in_use, 0);
    }

    #[test]
    fn unsealed_chunk_fence_indexes_are_evicted_under_extreme_budget_pressure() {
        let budget = Arc::new(ByteBudget::new(256).expect("256B budget"));
        {
            let store = KeptKeyStore::with_budget(Arc::clone(&budget), std::env::temp_dir())
                .expect("store");
            let ks_a = KeySetId {
                source_table: TableId::new("dbo", "tight_a"),
                columns: vec!["id".to_owned()],
            };
            let ks_b = KeySetId {
                source_table: TableId::new("dbo", "tight_b"),
                columns: vec!["id".to_owned()],
            };
            let ks_c = KeySetId {
                source_table: TableId::new("dbo", "tight_c"),
                columns: vec!["id".to_owned()],
            };

            // 8 keys fill 256B; inserting into ks_b spills ks_a's 8-key chunk with a 32B fence
            // index while leaving ks_a.in_memory empty.
            let keys_a: Vec<Vec<u8>> = (0..8)
                .map(|i| format!("TIGHT-A-{i:04}").into_bytes())
                .collect();
            insert_test_keys(&store, &ks_a, keys_a).expect("insert tight a");
            insert_test_keys(&store, &ks_b, [b"TIGHT-B-0000"]).expect("insert tight b0");

            let has_unsealed_fence = |store: &KeptKeyStore| -> bool {
                let guard = store.inner.lock().expect("lock");
                let Some(BucketState::Mutable(bucket)) = guard.buckets.get(&ks_a) else {
                    return false;
                };
                bucket.spilled.iter().any(|c| c.fence_index.is_some())
            };
            assert!(
                has_unsealed_fence(&store),
                "expected initial unsealed chunk to retain a fence index"
            );

            // Occupy the remaining 192B externally, force ks_b to spill and seal into an unindexed
            // Sealed::Spilled bucket, then occupy the freed 32B so ks_a's 32B unsealed fence index
            // is the sole reclaimable ByteBudget victim.
            let ext_1 = budget
                .try_acquire(192)
                .expect("try_acquire")
                .expect("external permit 192B");
            insert_test_keys(&store, &ks_b, [b"TIGHT-B-0001"]).expect("insert tight b1");
            store.seal_key_set(&ks_b).expect("seal tight b");
            let ext_2 = budget
                .try_acquire(32)
                .expect("try_acquire")
                .expect("external permit 32B");
            assert_eq!(budget.available(), 0);

            // Inserting into ks_c must invoke detach_spill_victim Step 3 and drop ks_a's unsealed
            // chunk fence index rather than failing with BudgetExceeded.
            insert_test_keys(&store, &ks_c, [b"TIGHT-C-0000"])
                .expect("insert tight c must evict unsealed fence index");
            assert!(
                !has_unsealed_fence(&store),
                "detach_spill_victim must evict unsealed chunk fence index under budget pressure"
            );
            drop(ext_2);
            drop(ext_1);
            assert!(budget.stats().in_use <= 256);

            let lookups_a: Vec<Option<Vec<u8>>> = (0..10)
                .map(|i| Some(format!("TIGHT-A-{i:04}").into_bytes()))
                .collect();
            let res_a = contains_test_keys(&store, &ks_a, &lookups_a).expect("contains tight a");
            assert!(res_a[..8].iter().all(|&b| b));
            assert!(res_a[8..].iter().all(|&b| !b));

            let res_b = contains_test_keys(
                &store,
                &ks_b,
                &[
                    Some(b"TIGHT-B-0000".as_slice()),
                    Some(b"TIGHT-B-0001".as_slice()),
                    Some(b"TIGHT-B-9999".as_slice()),
                    None,
                ],
            )
            .expect("contains tight b");
            assert_eq!(res_b, vec![true, true, false, false]);

            let res_c =
                contains_test_keys(&store, &ks_c, &[Some(b"TIGHT-C-0000".as_slice()), None])
                    .expect("contains tight c");
            assert_eq!(res_c, vec![true, false]);
        }
        assert_eq!(budget.stats().in_use, 0);
    }

    #[test]
    fn seal_single_chunk_reuses_shared_fence_index_arc_without_cloning() {
        let budget = Arc::new(ByteBudget::new(256).expect("256B budget"));
        {
            let store = KeptKeyStore::with_budget(Arc::clone(&budget), std::env::temp_dir())
                .expect("store");
            let ks_a = KeySetId {
                source_table: TableId::new("dbo", "shared_fence_a"),
                columns: vec!["id".to_owned()],
            };
            let ks_b = KeySetId {
                source_table: TableId::new("dbo", "shared_fence_b"),
                columns: vec!["id".to_owned()],
            };

            // Fill 256B with 8 keys in ks_a, then insert into ks_b to spill ks_a into a single
            // indexed chunk with empty in_memory.
            let keys_a: Vec<Vec<u8>> = (0..8)
                .map(|i| format!("SHARED-A-{i:04}").into_bytes())
                .collect();
            insert_test_keys(&store, &ks_a, keys_a).expect("insert shared a");
            insert_test_keys(&store, &ks_b, [b"SHARED-B-0000"]).expect("insert shared b");

            // Simulate a concurrent reader holding a SpillChunkSnapshot while ks_a is sealed.
            let snapshot = {
                let guard = store.inner.lock().expect("lock");
                let Some(BucketState::Mutable(bucket)) = guard.buckets.get(&ks_a) else {
                    panic!("expected mutable bucket for ks_a");
                };
                assert_eq!(bucket.spilled.len(), 1);
                assert!(bucket.in_memory.is_empty());
                bucket.spilled[0].snapshot()
            };
            let snapshot_arc = snapshot
                .fence_index
                .clone()
                .expect("expected fence index on unsealed chunk");
            let in_use_before = budget.stats().in_use;

            store.seal_key_set(&ks_a).expect("seal ks_a");

            assert_eq!(
                budget.stats().in_use,
                in_use_before,
                "sealing a single chunk with a live reader snapshot must not duplicate or leak permits"
            );
            {
                let guard = store.inner.lock().expect("lock");
                let Some(BucketState::Sealed { sealed, .. }) = guard.buckets.get(&ks_a) else {
                    panic!("expected sealed bucket for ks_a");
                };
                let SealedKeySet::Spilled(spilled) = sealed.as_ref() else {
                    panic!("expected spilled sealed bucket for ks_a");
                };
                let sealed_arc = spilled
                    .fence_index
                    .as_ref()
                    .expect("expected fence index on sealed bucket");
                assert!(
                    Arc::ptr_eq(&snapshot_arc, sealed_arc),
                    "seal_key_set must reuse the shared Arc<Vec<KeyDigest>> without cloning the heap buffer"
                );
            }
            drop(snapshot_arc);
            drop(snapshot);

            let lookups: Vec<Option<Vec<u8>>> = (0..10)
                .map(|i| Some(format!("SHARED-A-{i:04}").into_bytes()))
                .collect();
            let res = contains_test_keys(&store, &ks_a, &lookups).expect("contains sealed ks_a");
            assert!(res[..8].iter().all(|&b| b));
            assert!(res[8..].iter().all(|&b| !b));
        }
        assert_eq!(budget.stats().in_use, 0);
    }

    #[test]
    fn parallel_seal_key_set_compacts_multiple_spilled_buckets_concurrently() {
        let budget = Arc::new(ByteBudget::new(256).expect("256B budget"));
        {
            let store = KeptKeyStore::with_budget(Arc::clone(&budget), std::env::temp_dir())
                .expect("store");
            let key_sets: Vec<KeySetId> = (0..4)
                .map(|idx| KeySetId {
                    source_table: TableId::new("dbo", format!("parallel_seal_{idx}")),
                    columns: vec!["id".to_owned()],
                })
                .collect();

            for (idx, ks) in key_sets.iter().enumerate() {
                let batch: Vec<Vec<u8>> = (0..64_u32)
                    .map(|k| format!("t{idx}-k{k:04}").into_bytes())
                    .collect();
                insert_test_keys(&store, ks, batch).expect("insert_digests");
            }
            assert!(
                store.spill_count() >= 4,
                "expected disk spills across buckets before parallel seal"
            );

            std::thread::scope(|s| {
                for ks in &key_sets {
                    let store_ref = &store;
                    s.spawn(move || {
                        store_ref.seal_key_set(ks).expect("parallel seal_key_set");
                    });
                }
            });

            for (idx, ks) in key_sets.iter().enumerate() {
                let mut queries: Vec<Option<Vec<u8>>> = (0..64_u32)
                    .map(|k| Some(format!("t{idx}-k{k:04}").into_bytes()))
                    .collect();
                queries.push(Some(format!("t{idx}-missing").into_bytes()));
                queries.push(None);
                let hits = contains_test_keys(&store, ks, &queries).expect("contains_digests");
                assert!(hits[..64].iter().all(|&b| b));
                assert!(!hits[64]);
                assert!(!hits[65]);
            }
        }
        assert_eq!(budget.stats().in_use, 0);
    }

    #[test]
    fn typed_batch_encoder_and_prekeyed_hashers_match_reference_across_all_arrow_types() {
        let fixed_bin = FixedSizeBinaryArray::try_from_sparse_iter_with_size(
            vec![Some([0xAA_u8, 0xBB, 0xCC, 0xDD].as_slice()), None].into_iter(),
            4,
        )
        .expect("fixed_bin");
        let dec = Decimal128Array::from(vec![Some(123_456_789_012_345_i128), None])
            .with_precision_and_scale(18, 2)
            .expect("decimal128");

        let schema = Arc::new(Schema::new(vec![
            Field::new("c_i8", DataType::Int8, true),
            Field::new("c_i16", DataType::Int16, true),
            Field::new("c_i32", DataType::Int32, true),
            Field::new("c_i64", DataType::Int64, true),
            Field::new("c_u8", DataType::UInt8, true),
            Field::new("c_u16", DataType::UInt16, true),
            Field::new("c_u32", DataType::UInt32, true),
            Field::new("c_u64", DataType::UInt64, true),
            Field::new("c_utf8", DataType::Utf8, true),
            Field::new("c_lutf8", DataType::LargeUtf8, true),
            Field::new("c_bin", DataType::Binary, true),
            Field::new("c_lbin", DataType::LargeBinary, true),
            Field::new("c_fsb", DataType::FixedSizeBinary(4), true),
            Field::new("c_bool", DataType::Boolean, true),
            Field::new("c_d32", DataType::Date32, true),
            Field::new("c_d64", DataType::Date64, true),
            Field::new("c_dec", DataType::Decimal128(18, 2), true),
            Field::new("c_f32", DataType::Float32, true),
            Field::new("c_f64", DataType::Float64, true),
            Field::new("c_ts_s", DataType::Timestamp(TimeUnit::Second, None), true),
            Field::new(
                "c_ts_ms",
                DataType::Timestamp(TimeUnit::Millisecond, None),
                true,
            ),
            Field::new(
                "c_ts_us",
                DataType::Timestamp(TimeUnit::Microsecond, None),
                true,
            ),
            Field::new(
                "c_ts_ns",
                DataType::Timestamp(TimeUnit::Nanosecond, None),
                true,
            ),
        ]));

        let batch = RecordBatch::try_new(
            schema,
            vec![
                Arc::new(Int8Array::from(vec![Some(-42_i8), None])),
                Arc::new(Int16Array::from(vec![Some(-1024_i16), None])),
                Arc::new(Int32Array::from(vec![Some(-999_999_i32), None])),
                Arc::new(Int64Array::from(vec![Some(i64::MIN + 7), None])),
                Arc::new(UInt8Array::from(vec![Some(200_u8), None])),
                Arc::new(UInt16Array::from(vec![Some(60_000_u16), None])),
                Arc::new(UInt32Array::from(vec![Some(3_000_000_000_u32), None])),
                Arc::new(UInt64Array::from(vec![Some(u64::MAX - 5), None])),
                Arc::new(StringArray::from(vec![Some("alpha-utf8"), None])),
                Arc::new(LargeStringArray::from(vec![Some("beta-large-utf8"), None])),
                Arc::new(BinaryArray::from_opt_vec(vec![Some(b"\x00\x01\x02"), None])),
                Arc::new(LargeBinaryArray::from_opt_vec(vec![
                    Some(b"\xfe\xff"),
                    None,
                ])),
                Arc::new(fixed_bin),
                Arc::new(BooleanArray::from(vec![Some(true), None])),
                Arc::new(Date32Array::from(vec![Some(19_500_i32), None])),
                Arc::new(Date64Array::from(vec![Some(1_700_000_000_000_i64), None])),
                Arc::new(dec),
                Arc::new(Float32Array::from(vec![Some(3.25_f32), None])),
                Arc::new(Float64Array::from(vec![Some(-123.625_f64), None])),
                Arc::new(TimestampSecondArray::from(vec![Some(1_700_000_001), None])),
                Arc::new(TimestampMillisecondArray::from(vec![
                    Some(1_700_000_002_000),
                    None,
                ])),
                Arc::new(TimestampMicrosecondArray::from(vec![
                    Some(1_700_000_003_000_000),
                    None,
                ])),
                Arc::new(TimestampNanosecondArray::from(vec![
                    Some(1_700_000_004_000_000_000),
                    None,
                ])),
            ],
        )
        .expect("all-types batch");

        let mut expected = Vec::new();
        // Signed ints (tag 1 + i128 LE)
        for v in [
            i128::from(-42_i8),
            i128::from(-1024_i16),
            i128::from(-999_999_i32),
            i128::from(i64::MIN + 7),
        ] {
            expected.push(1);
            expected.extend_from_slice(&v.to_le_bytes());
        }
        // Unsigned ints (tag 2 + u128 LE)
        for v in [
            u128::from(200_u8),
            u128::from(60_000_u16),
            u128::from(3_000_000_000_u32),
            u128::from(u64::MAX - 5),
        ] {
            expected.push(2);
            expected.extend_from_slice(&v.to_le_bytes());
        }
        // Utf8 / LargeUtf8 (tag 3 + u32 len LE + bytes)
        for s in ["alpha-utf8", "beta-large-utf8"] {
            expected.push(3);
            expected.extend_from_slice(&(s.len() as u32).to_le_bytes());
            expected.extend_from_slice(s.as_bytes());
        }
        // Binary / LargeBinary / FixedSizeBinary (tag 4 + u32 len LE + bytes)
        for b in [
            b"\x00\x01\x02".as_slice(),
            b"\xfe\xff".as_slice(),
            [0xAA_u8, 0xBB, 0xCC, 0xDD].as_slice(),
        ] {
            expected.push(4);
            expected.extend_from_slice(&(b.len() as u32).to_le_bytes());
            expected.extend_from_slice(b);
        }
        // Boolean (tag 5)
        expected.push(5);
        expected.push(1);
        // Date32 (tag 6)
        expected.push(6);
        expected.extend_from_slice(&19_500_i32.to_le_bytes());
        // Date64 (tag 7)
        expected.push(7);
        expected.extend_from_slice(&1_700_000_000_000_i64.to_le_bytes());
        // Decimal128 (tag 8)
        expected.push(8);
        expected.extend_from_slice(&123_456_789_012_345_i128.to_le_bytes());
        // Float32 (tag 9)
        expected.push(9);
        expected.extend_from_slice(&3.25_f32.to_bits().to_le_bytes());
        // Float64 (tag 10)
        expected.push(10);
        expected.extend_from_slice(&(-123.625_f64).to_bits().to_le_bytes());
        // Timestamps (tag 11 + i64 LE)
        for ts in [
            1_700_000_001_i64,
            1_700_000_002_000_i64,
            1_700_000_003_000_000_i64,
            1_700_000_004_000_000_000_i64,
        ] {
            expected.push(11);
            expected.extend_from_slice(&ts.to_le_bytes());
        }

        let all_indices: Vec<usize> = (0..batch.num_columns()).collect();
        let encoder = BatchKeyEncoder::try_new(&batch, &all_indices).expect("encoder");
        let mut scratch = Vec::new();
        assert!(
            encoder
                .encode_row_into(0, &mut scratch)
                .expect("encode row 0"),
            "row 0 has no nulls"
        );
        assert_eq!(
            scratch, expected,
            "canonical key bytes must match reference"
        );
        assert!(
            !encoder
                .encode_row_into(1, &mut scratch)
                .expect("encode row 1"),
            "row 1 has nulls and must return false"
        );

        // Verify pre-keyed HmacSha256 midstate matches fresh KeyInit + domain update.
        let mut key = Zeroizing::new([0_u8; KEY_DIGEST_BYTES]);
        getrandom::fill(key.as_mut()).expect("random test key");
        let mut base_mac =
            <HmacSha256 as KeyInit>::new_from_slice(key.as_slice()).expect("hmac init");
        base_mac.update(KEPT_KEY_HMAC_DOMAIN);
        let mut cloned_mac = base_mac.clone();
        cloned_mac.update(&expected);
        let digest_from_midstate = cloned_mac.finalize().into_bytes();

        let mut fresh_mac =
            <HmacSha256 as KeyInit>::new_from_slice(key.as_slice()).expect("hmac init");
        fresh_mac.update(KEPT_KEY_HMAC_DOMAIN);
        fresh_mac.update(&expected);
        let digest_from_fresh = fresh_mac.finalize().into_bytes();
        assert_eq!(digest_from_midstate, digest_from_fresh);

        // Verify RootSampleTransform pre-initialized Sha256 midstate matches fresh per-row hash.
        let store = Arc::new(KeptKeyStore::in_temp_dir(4096).expect("store"));
        let table = TableId::new("dbo", "parity_root");
        let seed_ref = "seed-parity-v1".to_owned();
        let transform = RootSampleTransform::new(
            table.clone(),
            37.0,
            seed_ref.clone(),
            vec!["id".to_owned()],
            None,
            Vec::new(),
            Vec::new(),
            store,
        );
        for i in 0..200_i64 {
            let mut key_bytes = vec![1_u8];
            key_bytes.extend_from_slice(&i128::from(i).to_le_bytes());

            let mut ref_hasher = Sha256::new();
            ref_hasher.update(b"unbak-subset-v1\0");
            ref_hasher.update(seed_ref.as_bytes());
            ref_hasher.update(b"\0");
            ref_hasher.update(table.to_string().as_bytes());
            ref_hasher.update(b"\0");
            ref_hasher.update(&key_bytes);
            let ref_digest = ref_hasher.finalize();
            let mut prefix = [0_u8; 8];
            prefix.copy_from_slice(&ref_digest[..8]);
            let ref_keep = (u64::from_le_bytes(prefix) % 1_000_000) < 370_000;

            assert_eq!(
                transform.row_in_sample(&key_bytes),
                ref_keep,
                "RootSampleTransform midstate decision diverged at key {i}"
            );
        }

        // Non-finite and non-positive sample percentages must always fail closed to false.
        for bad_pct in [f64::INFINITY, f64::NEG_INFINITY, f64::NAN, 0.0, -5.0] {
            let bad_transform = RootSampleTransform::new(
                table.clone(),
                bad_pct,
                seed_ref.clone(),
                vec!["id".to_owned()],
                None,
                Vec::new(),
                Vec::new(),
                Arc::new(KeptKeyStore::in_temp_dir(4096).expect("store")),
            );
            assert!(
                !bad_transform.row_in_sample(&[1_u8, 42]),
                "expected sample_percent={bad_pct} to fail closed"
            );
        }
    }

    #[test]
    fn fk_filter_short_circuits_resolved_rows_and_exits_early_for_all_and_any() {
        let store = Arc::new(KeptKeyStore::in_temp_dir(64 * 1024).expect("store"));
        let ks_a = KeySetId {
            source_table: TableId::new("dbo", "parent_a"),
            columns: vec!["fk_a".to_owned()],
        };
        let ks_b = KeySetId {
            source_table: TableId::new("dbo", "parent_b"),
            columns: vec!["fk_b".to_owned()],
        };
        let ks_c = KeySetId {
            source_table: TableId::new("dbo", "parent_c"),
            columns: vec!["fk_c".to_owned()],
        };

        let encode_i64 = |v: i64| -> Vec<u8> {
            let mut buf = Vec::with_capacity(17);
            buf.push(1);
            buf.extend_from_slice(&i128::from(v).to_le_bytes());
            buf
        };

        // Rows 0..100:
        // - ks_a contains 0..20 (20 matches)
        // - ks_b contains 0..5 and 20..30 (5 overlap with ks_a)
        // - ks_c contains 0..2 and 30..40 (2 overlap with ks_a & ks_b)
        insert_test_keys(&store, &ks_a, (0..20_i64).map(encode_i64)).expect("insert a");
        insert_test_keys(&store, &ks_b, (0..5_i64).chain(20..30_i64).map(encode_i64))
            .expect("insert b");
        insert_test_keys(&store, &ks_c, (0..2_i64).chain(30..40_i64).map(encode_i64))
            .expect("insert c");
        store.seal_key_set(&ks_a).expect("seal a");
        store.seal_key_set(&ks_b).expect("seal b");
        store.seal_key_set(&ks_c).expect("seal c");

        let schema = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int64, false),
            Field::new("fk_a", DataType::Int64, true),
            Field::new("fk_b", DataType::Int64, true),
            Field::new("fk_c", DataType::Int64, true),
        ]));
        let ids: Vec<i64> = (0..100).collect();
        let batch = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![
                Arc::new(Int64Array::from(ids.clone())),
                Arc::new(Int64Array::from(ids.clone())),
                Arc::new(Int64Array::from(ids.clone())),
                Arc::new(Int64Array::from(ids)),
            ],
        )
        .expect("batch");

        let filters = vec![
            ForeignKeyFilter {
                constraint_name: "fk_a".to_owned(),
                local_columns: vec!["fk_a".to_owned()],
                referenced_key_set: ks_a.clone(),
            },
            ForeignKeyFilter {
                constraint_name: "fk_b".to_owned(),
                local_columns: vec!["fk_b".to_owned()],
                referenced_key_set: ks_b.clone(),
            },
            ForeignKeyFilter {
                constraint_name: "fk_c".to_owned(),
                local_columns: vec!["fk_c".to_owned()],
                referenced_key_set: ks_c.clone(),
            },
        ];

        // 1. FilterCombineMode::All partial short-circuit: 100 + 20 + 5 = 125 lookups (not 300).
        store.lookup_batch_calls.store(0, Ordering::Relaxed);
        store.lookup_key_count.store(0, Ordering::Relaxed);
        let all_tx = ForeignKeyFilterTransform::new(
            filters.clone(),
            FilterCombineMode::All,
            Vec::new(),
            Vec::new(),
            Arc::clone(&store),
        );
        let out_all = all_tx.apply(batch.clone()).expect("apply all");
        assert_eq!(out_all.num_rows(), 2);
        assert_eq!(store.lookup_batch_calls.load(Ordering::Relaxed), 3);
        assert_eq!(
            store.lookup_key_count.load(Ordering::Relaxed),
            125,
            "All mode must skip already-false rows in later filters"
        );

        // 2. FilterCombineMode::All early exit when filter 1 rejects every row.
        let disjoint_ids: Vec<i64> = (1000..1100).collect();
        let disjoint_batch = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![
                Arc::new(Int64Array::from(disjoint_ids.clone())),
                Arc::new(Int64Array::from(disjoint_ids.clone())),
                Arc::new(Int64Array::from(disjoint_ids.clone())),
                Arc::new(Int64Array::from(disjoint_ids)),
            ],
        )
        .expect("disjoint batch");
        store.lookup_batch_calls.store(0, Ordering::Relaxed);
        store.lookup_key_count.store(0, Ordering::Relaxed);
        let out_empty = all_tx.apply(disjoint_batch).expect("apply all empty");
        assert_eq!(out_empty.num_rows(), 0);
        assert_eq!(
            store.lookup_batch_calls.load(Ordering::Relaxed),
            1,
            "All mode must exit the filter loop early when zero rows remain"
        );
        assert_eq!(store.lookup_key_count.load(Ordering::Relaxed), 100);

        // 3. FilterCombineMode::Any partial short-circuit:
        // Filter 1 checks 100 (matches 20), Filter 2 checks 80 (matches 10), Filter 3 checks 70.
        // Total lookups = 100 + 80 + 70 = 250 (not 300), total kept = 20 + 10 + 10 = 40.
        store.lookup_batch_calls.store(0, Ordering::Relaxed);
        store.lookup_key_count.store(0, Ordering::Relaxed);
        let any_tx = ForeignKeyFilterTransform::new(
            filters,
            FilterCombineMode::Any,
            Vec::new(),
            Vec::new(),
            Arc::clone(&store),
        );
        let out_any = any_tx.apply(batch).expect("apply any");
        assert_eq!(out_any.num_rows(), 40);
        assert_eq!(store.lookup_batch_calls.load(Ordering::Relaxed), 3);
        assert_eq!(
            store.lookup_key_count.load(Ordering::Relaxed),
            250,
            "Any mode must skip already-true rows in later filters"
        );

        // 4. FilterCombineMode::Any early exit when filter 1 matches every row.
        let all_match_ids: Vec<i64> = (0..20).collect();
        let all_match_batch = RecordBatch::try_new(
            schema,
            vec![
                Arc::new(Int64Array::from(all_match_ids.clone())),
                Arc::new(Int64Array::from(all_match_ids.clone())),
                Arc::new(Int64Array::from(all_match_ids.clone())),
                Arc::new(Int64Array::from(all_match_ids)),
            ],
        )
        .expect("all_match batch");
        store.lookup_batch_calls.store(0, Ordering::Relaxed);
        store.lookup_key_count.store(0, Ordering::Relaxed);
        let out_all_match = any_tx.apply(all_match_batch).expect("apply any all match");
        assert_eq!(out_all_match.num_rows(), 20);
        assert_eq!(
            store.lookup_batch_calls.load(Ordering::Relaxed),
            1,
            "Any mode must exit the filter loop early when every kept row already matched"
        );
        assert_eq!(store.lookup_key_count.load(Ordering::Relaxed), 20);
    }

    #[test]
    fn root_sample_with_parent_filters_union_exclusions_nulls_and_short_circuit() {
        let store = Arc::new(KeptKeyStore::in_temp_dir(64 * 1024).expect("store"));
        let ks_a = KeySetId {
            source_table: TableId::new("dbo", "parent_a"),
            columns: vec!["fk_a".to_owned()],
        };
        let ks_b = KeySetId {
            source_table: TableId::new("dbo", "parent_b"),
            columns: vec!["fk_b".to_owned()],
        };
        let ks_c = KeySetId {
            source_table: TableId::new("dbo", "parent_c"),
            columns: vec!["fk_c".to_owned()],
        };

        let encode_i64 = |v: i64| -> Vec<u8> {
            let mut buf = Vec::with_capacity(17);
            buf.push(1);
            buf.extend_from_slice(&i128::from(v).to_le_bytes());
            buf
        };

        insert_test_keys(
            &store,
            &ks_a,
            [10_i64, 20, 30, 40, 50].into_iter().map(encode_i64),
        )
        .expect("insert a");
        insert_test_keys(&store, &ks_b, [20_i64, 30, 50].into_iter().map(encode_i64))
            .expect("insert b");
        insert_test_keys(&store, &ks_c, [30_i64, 50].into_iter().map(encode_i64))
            .expect("insert c");
        store.seal_key_set(&ks_a).expect("seal a");
        store.seal_key_set(&ks_b).expect("seal b");
        store.seal_key_set(&ks_c).expect("seal c");

        let schema = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int64, false),
            Field::new("status", DataType::Utf8, true),
            Field::new("fk_a", DataType::Int64, true),
            Field::new("fk_b", DataType::Int64, true),
            Field::new("fk_c", DataType::Int64, true),
        ]));

        // Row breakdown (root rule: id <= 2, exclusion: status = 'deleted'):
        // - id=1: active, null FKs       -> kept by root rule (must not query parent filters)
        // - id=2: deleted, FKs=(30,30,30)-> excluded despite root + all parent filters matching
        // - id=3: deleted, FKs=(30,30,30)-> excluded despite all parent filters matching
        // - id=4: active, FKs=(30,30,30) -> kept by parent conjunction union
        // - id=5: active, FKs=(20,20,20) -> matches a & b, rejected by c
        // - id=6: active, FKs=(10,10,10) -> matches a, rejected by b (short-circuited before c)
        // - id=7: active, FKs=(99,30,30) -> rejected by a (short-circuited before b & c)
        // - id=8: active, FKs=(None,30,30) -> null key in a (rejected without querying a, b, c)
        // - id=9: active, FKs=(50,None,50) -> matches a, null key in b (rejected without querying b, c)
        let batch = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![
                Arc::new(Int64Array::from(vec![1, 2, 3, 4, 5, 6, 7, 8, 9])),
                Arc::new(StringArray::from(vec![
                    Some("active"),
                    Some("deleted"),
                    Some("deleted"),
                    Some("active"),
                    Some("active"),
                    Some("active"),
                    Some("active"),
                    Some("active"),
                    Some("active"),
                ])),
                Arc::new(Int64Array::from(vec![
                    None,
                    Some(30),
                    Some(30),
                    Some(30),
                    Some(20),
                    Some(10),
                    Some(99),
                    None,
                    Some(50),
                ])),
                Arc::new(Int64Array::from(vec![
                    None,
                    Some(30),
                    Some(30),
                    Some(30),
                    Some(20),
                    Some(10),
                    Some(30),
                    Some(30),
                    None,
                ])),
                Arc::new(Int64Array::from(vec![
                    None,
                    Some(30),
                    Some(30),
                    Some(30),
                    Some(20),
                    Some(10),
                    Some(30),
                    Some(30),
                    Some(50),
                ])),
            ],
        )
        .expect("batch");

        let parent_filters = vec![
            ForeignKeyFilter {
                constraint_name: "fk_a".to_owned(),
                local_columns: vec!["fk_a".to_owned()],
                referenced_key_set: ks_a,
            },
            ForeignKeyFilter {
                constraint_name: "fk_b".to_owned(),
                local_columns: vec!["fk_b".to_owned()],
                referenced_key_set: ks_b,
            },
            ForeignKeyFilter {
                constraint_name: "fk_c".to_owned(),
                local_columns: vec!["fk_c".to_owned()],
                referenced_key_set: ks_c,
            },
        ];

        let transform = RootSampleTransform::new(
            TableId::new("dbo", "child_root"),
            100.0,
            "seed".to_owned(),
            vec!["id".to_owned()],
            Some(RowPredicate::parse("id <= 2").expect("root pred")),
            vec![RowPredicate::parse("status = 'deleted'").expect("excl pred")],
            Vec::new(),
            Arc::clone(&store),
        )
        .with_parent_filters(parent_filters);

        store.lookup_batch_calls.store(0, Ordering::Relaxed);
        store.lookup_key_count.store(0, Ordering::Relaxed);
        let out = transform
            .apply(batch)
            .expect("apply root with parent filters");
        let kept_ids: Vec<i64> = out
            .column(0)
            .as_any()
            .downcast_ref::<Int64Array>()
            .expect("id col")
            .values()
            .to_vec();
        assert_eq!(
            kept_ids,
            vec![1, 4],
            "must keep root-matched and all-parent-matched non-excluded rows only"
        );
        assert_eq!(store.lookup_batch_calls.load(Ordering::Relaxed), 3);
        // Filter a queries ids {4,5,6,7,9} = 5; filter b queries {4,5,6} = 3; filter c queries {4,5} = 2.
        assert_eq!(
            store.lookup_key_count.load(Ordering::Relaxed),
            10,
            "parent filters must skip root-kept, excluded, null-key, and already-rejected rows"
        );

        // Early exit 1: filter a rejects every non-root candidate -> never query filters b or c.
        let miss_batch = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![
                Arc::new(Int64Array::from(vec![1, 10, 11, 12])),
                Arc::new(StringArray::from(vec![
                    Some("active"),
                    Some("active"),
                    Some("active"),
                    Some("active"),
                ])),
                Arc::new(Int64Array::from(vec![
                    None,
                    Some(991),
                    Some(992),
                    Some(993),
                ])),
                Arc::new(Int64Array::from(vec![None, Some(30), Some(30), Some(30)])),
                Arc::new(Int64Array::from(vec![None, Some(30), Some(30), Some(30)])),
            ],
        )
        .expect("miss batch");
        store.lookup_batch_calls.store(0, Ordering::Relaxed);
        store.lookup_key_count.store(0, Ordering::Relaxed);
        let miss_out = transform.apply(miss_batch).expect("apply miss batch");
        let miss_ids: Vec<i64> = miss_out
            .column(0)
            .as_any()
            .downcast_ref::<Int64Array>()
            .expect("id col")
            .values()
            .to_vec();
        assert_eq!(miss_ids, vec![1]);
        assert_eq!(
            store.lookup_batch_calls.load(Ordering::Relaxed),
            1,
            "must exit parent filter loop early when filter 1 rejects every candidate row"
        );
        assert_eq!(store.lookup_key_count.load(Ordering::Relaxed), 3);

        // Early exit 2: every non-root candidate has a null key in filter 1 -> zero store lookups.
        let null_batch = RecordBatch::try_new(
            schema,
            vec![
                Arc::new(Int64Array::from(vec![1, 10, 11])),
                Arc::new(StringArray::from(vec![
                    Some("active"),
                    Some("active"),
                    Some("active"),
                ])),
                Arc::new(Int64Array::from(vec![None, None, None])),
                Arc::new(Int64Array::from(vec![None, Some(30), Some(30)])),
                Arc::new(Int64Array::from(vec![None, Some(30), Some(30)])),
            ],
        )
        .expect("null batch");
        store.lookup_batch_calls.store(0, Ordering::Relaxed);
        store.lookup_key_count.store(0, Ordering::Relaxed);
        let null_out = transform.apply(null_batch).expect("apply null batch");
        let null_ids: Vec<i64> = null_out
            .column(0)
            .as_any()
            .downcast_ref::<Int64Array>()
            .expect("id col")
            .values()
            .to_vec();
        assert_eq!(null_ids, vec![1]);
        assert_eq!(
            store.lookup_batch_calls.load(Ordering::Relaxed),
            0,
            "must exit early before querying store when all candidates have null keys"
        );
        assert_eq!(store.lookup_key_count.load(Ordering::Relaxed), 0);
    }

    #[test]
    fn insert_batch_acquires_byte_budget_in_chunks_not_per_key() {
        let store = KeptKeyStore::in_temp_dir(64 * 1024).expect("store");
        let ks = KeySetId {
            source_table: TableId::new("dbo", "chunk_budget"),
            columns: vec!["id".to_owned()],
        };
        let keys: Vec<Vec<u8>> = (0..1_000_u32)
            .map(|i| format!("CHUNK-{i:06}").into_bytes())
            .collect();
        insert_test_keys(&store, &ks, keys).expect("insert 1000");
        assert_eq!(
            store.budget_acquire_calls.load(Ordering::Relaxed),
            1,
            "1000 keys within a 64 KiB budget must perform exactly 1 chunked try_acquire call"
        );

        // Tight 4 KiB budget (128 keys/chunk -> 8 chunks for 1000 keys): must acquire per chunk,
        // never per key.
        let tight_store = KeptKeyStore::in_temp_dir(4096).expect("tight store");
        let keys2: Vec<Vec<u8>> = (0..1_000_u32)
            .map(|i| format!("TIGHT-{i:06}").into_bytes())
            .collect();
        insert_test_keys(&tight_store, &ks, keys2).expect("insert 1000 tight");
        let calls = tight_store.budget_acquire_calls.load(Ordering::Relaxed);
        assert!(
            calls <= 16,
            "expected chunked ByteBudget acquisition (<= 16 calls for 1000 keys in 4 KiB), got {calls}"
        );
        assert!(tight_store.spill_count() >= 7);
    }

    #[test]
    fn concurrent_inserts_reads_and_seals_under_tight_budget_preserve_all_keys_and_permits() {
        let budget = Arc::new(ByteBudget::new(256).expect("256B budget"));
        let spill_dir: PathBuf;
        {
            let store = Arc::new(
                KeptKeyStore::with_budget(Arc::clone(&budget), std::env::temp_dir())
                    .expect("store"),
            );
            spill_dir = store.spill_dir().expect("spill_dir");
            let key_sets: Vec<KeySetId> = (0..4)
                .map(|w| KeySetId {
                    source_table: TableId::new("dbo", format!("concurrent_spill_{w}")),
                    columns: vec!["id".to_owned()],
                })
                .collect();
            let writers_done = Arc::new(std::sync::atomic::AtomicBool::new(false));

            std::thread::scope(|s| {
                // 4 concurrent writers inserting 256 keys each under a 256B (8-key) budget.
                for (w, ks) in key_sets.iter().enumerate() {
                    let store = Arc::clone(&store);
                    let budget = Arc::clone(&budget);
                    s.spawn(move || {
                        for chunk in 0..16_u32 {
                            let batch: Vec<Vec<u8>> = (0..16_u32)
                                .map(|i| format!("W{w}-K{:04}", chunk * 16 + i).into_bytes())
                                .collect();
                            insert_test_keys(&store, ks, batch).expect("concurrent insert");
                            assert!(
                                budget.stats().in_use <= 256,
                                "ByteBudget exceeded during concurrent spills"
                            );
                        }
                    });
                }

                // 2 concurrent readers probing active buckets while spills happen outside the lock.
                for r in 0..2 {
                    let store = Arc::clone(&store);
                    let key_sets = key_sets.clone();
                    let writers_done = Arc::clone(&writers_done);
                    s.spawn(move || {
                        let probe = vec![
                            Some(format!("W{r}-K0000").into_bytes()),
                            Some(format!("W{r}-K0127").into_bytes()),
                            Some(b"ABSENT-KEY".to_vec()),
                            None,
                        ];
                        for _ in 0..32 {
                            let hits = contains_test_keys(&store, &key_sets[r], &probe)
                                .expect("concurrent contains_digests");
                            assert!(!hits[2]);
                            assert!(!hits[3]);
                            if writers_done.load(Ordering::Relaxed) {
                                break;
                            }
                        }
                    });
                }
            });
            writers_done.store(true, Ordering::Relaxed);
            assert!(store.spill_count() > 0);

            // Seal all 4 key sets concurrently, including duplicate seal calls on the same key set.
            std::thread::scope(|s| {
                for ks in &key_sets {
                    for _ in 0..2 {
                        let store = Arc::clone(&store);
                        s.spawn(move || {
                            store.seal_key_set(ks).expect("concurrent seal_key_set");
                        });
                    }
                }
            });

            // Verify zero lost keys across all 4 sealed buckets.
            for (w, ks) in key_sets.iter().enumerate() {
                let mut queries: Vec<Option<Vec<u8>>> = (0..256_u32)
                    .map(|k| Some(format!("W{w}-K{k:04}").into_bytes()))
                    .collect();
                queries.push(Some(format!("W{w}-MISSING").into_bytes()));
                queries.push(None);
                let hits =
                    contains_test_keys(&store, ks, &queries).expect("post-seal contains_digests");
                assert!(
                    hits[..256].iter().all(|&b| b),
                    "lost key in bucket {w} after concurrent spills and seal"
                );
                assert!(!hits[256]);
                assert!(!hits[257]);
            }
        }

        assert!(!spill_dir.exists(), "spill_dir must be cleaned up on drop");
        assert_eq!(
            budget.stats().in_use,
            0,
            "zero ByteBudget permits may leak after concurrent spills and seals"
        );
    }

    #[test]
    fn subset_transforms_bind_predicates_once_per_schema() {
        let store =
            Arc::new(KeptKeyStore::new(1024 * 1024, std::env::temp_dir()).expect("key store"));

        let schema = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int64, false),
            Field::new("status", DataType::Utf8, true),
        ]));
        let batch1 = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![
                Arc::new(Int64Array::from(vec![1, 2, 3])),
                Arc::new(StringArray::from(vec![
                    Some("active"),
                    Some("deleted"),
                    Some("active"),
                ])),
            ],
        )
        .expect("batch1");
        let batch2 = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![
                Arc::new(Int64Array::from(vec![4, 5])),
                Arc::new(StringArray::from(vec![Some("deleted"), Some("active")])),
            ],
        )
        .expect("batch2");

        let root_xform = RootSampleTransform::new(
            TableId::new("dbo", "patients"),
            100.0,
            "seed".to_owned(),
            vec!["id".to_owned()],
            Some(RowPredicate::parse("id >= 2").expect("root pred")),
            vec![RowPredicate::parse("status = 'deleted'").expect("excl pred")],
            vec![],
            Arc::clone(&store),
        );
        let out1 = root_xform.apply(batch1.clone()).expect("root batch1");
        assert_eq!(out1.num_rows(), 1);
        let root_ptr_1 = Arc::as_ptr(
            root_xform
                .bound_root_predicate
                .read()
                .expect("read")
                .as_ref()
                .expect("bound root"),
        );
        let excl_ptr_1 = Arc::as_ptr(
            root_xform
                .bound_exclude_predicates
                .read()
                .expect("read")
                .as_ref()
                .expect("bound excl"),
        );

        let out2 = root_xform.apply(batch2.clone()).expect("root batch2");
        assert_eq!(out2.num_rows(), 1);
        let root_ptr_2 = Arc::as_ptr(
            root_xform
                .bound_root_predicate
                .read()
                .expect("read")
                .as_ref()
                .expect("bound root"),
        );
        let excl_ptr_2 = Arc::as_ptr(
            root_xform
                .bound_exclude_predicates
                .read()
                .expect("read")
                .as_ref()
                .expect("bound excl"),
        );
        assert_eq!(root_ptr_1, root_ptr_2, "root predicate must not re-bind");
        assert_eq!(excl_ptr_1, excl_ptr_2, "exclude predicate must not re-bind");

        let fk_xform = ForeignKeyFilterTransform::new(
            vec![],
            FilterCombineMode::All,
            vec![RowPredicate::parse("status = 'deleted'").expect("excl pred")],
            vec![],
            store,
        );
        let fk_out1 = fk_xform.apply(batch1).expect("fk batch1");
        assert_eq!(fk_out1.num_rows(), 2);
        let fk_ptr_1 = Arc::as_ptr(
            fk_xform
                .bound_exclude_predicates
                .read()
                .expect("read")
                .as_ref()
                .expect("fk bound excl"),
        );
        let fk_out2 = fk_xform.apply(batch2).expect("fk batch2");
        assert_eq!(fk_out2.num_rows(), 1);
        let fk_ptr_2 = Arc::as_ptr(
            fk_xform
                .bound_exclude_predicates
                .read()
                .expect("read")
                .as_ref()
                .expect("fk bound excl"),
        );
        assert_eq!(fk_ptr_1, fk_ptr_2, "fk exclude predicate must not re-bind");
    }

    fn synthetic_sorted_digests(count: usize) -> Vec<KeyDigest> {
        let mut digests = Vec::with_capacity(count);
        for i in 0..count {
            let mut d = [0_u8; KEY_DIGEST_BYTES];
            let bytes = (i as u64).to_be_bytes();
            d[..8].copy_from_slice(&bytes);
            d[31] = (i & 0xff) as u8;
            digests.push(d);
        }
        digests
    }

    #[test]
    fn merge_sorted_streams_inline_fence_keys_match_sorted_parity_and_respect_cap() {
        let temp_dir = std::env::temp_dir().join(format!("unbak-merge-fence-{}", Uuid::new_v4()));
        fs::create_dir_all(&temp_dir).expect("create temp dir");

        let unique_count = DIGESTS_PER_PAGE * 3 + 17; // 4 pages, partial final page
        let expected_sorted = synthetic_sorted_digests(unique_count);
        let expected_fence = build_fence_keys_from_sorted(&expected_sorted);
        assert_eq!(expected_fence.len(), 4);

        // Split into 3 overlapping sorted streams with duplicates across streams.
        let mut s0 = Vec::new();
        let mut s1 = Vec::new();
        let mut s2 = Vec::new();
        for (idx, &digest) in expected_sorted.iter().enumerate() {
            match idx % 3 {
                0 => s0.push(digest),
                1 => s1.push(digest),
                _ => s2.push(digest),
            }
            if idx.is_multiple_of(11) {
                s0.push(digest);
                s2.push(digest);
            }
        }
        s0.sort_unstable();
        s0.dedup();
        s1.sort_unstable();
        s1.dedup();
        s2.sort_unstable();
        s2.dedup();

        let make_sources = || {
            vec![
                MergeSource::Memory {
                    digests: s0.clone(),
                    cursor: 0,
                },
                MergeSource::Memory {
                    digests: s1.clone(),
                    cursor: 0,
                },
                MergeSource::Memory {
                    digests: s2.clone(),
                    cursor: 0,
                },
            ]
        };

        // Exact cap fits all 4 fence keys and matches build_fence_keys_from_sorted.
        let out_exact = temp_dir.join("exact.bin");
        let (written, captured) =
            merge_sorted_streams(&out_exact, make_sources(), expected_fence.len())
                .expect("merge exact cap");
        assert_eq!(written, unique_count as u64);
        assert_eq!(captured.as_deref(), Some(expected_fence.as_slice()));

        // Cap below page count clears and disables inline collection.
        let out_capped = temp_dir.join("capped.bin");
        let (written_capped, captured_capped) =
            merge_sorted_streams(&out_capped, make_sources(), expected_fence.len() - 1)
                .expect("merge below cap");
        assert_eq!(written_capped, unique_count as u64);
        assert_eq!(captured_capped, None);

        // Zero cap (intermediate reduction pass) skips collection entirely.
        let out_zero = temp_dir.join("zero.bin");
        let (written_zero, captured_zero) =
            merge_sorted_streams(&out_zero, make_sources(), 0).expect("merge zero cap");
        assert_eq!(written_zero, unique_count as u64);
        assert_eq!(captured_zero, None);

        // Empty merge produces count 0 and no fence keys.
        let out_empty = temp_dir.join("empty.bin");
        let (written_empty, captured_empty) =
            merge_sorted_streams(&out_empty, Vec::new(), 16).expect("merge empty");
        assert_eq!(written_empty, 0);
        assert_eq!(captured_empty, None);

        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn compact_and_seal_multi_page_merge_matches_sorted_fence_index_parity() {
        let budget = Arc::new(ByteBudget::new(4096).expect("4 KiB budget"));
        {
            let store = KeptKeyStore::with_budget(Arc::clone(&budget), std::env::temp_dir())
                .expect("store");
            let key_set = KeySetId {
                source_table: TableId::new("dbo", "merge_parity"),
                columns: vec!["id".to_owned()],
            };

            let unique_count = DIGESTS_PER_PAGE * 3 + 116; // 500 keys across 4 pages
            let mut keys: Vec<Vec<u8>> = (0..unique_count)
                .map(|i| format!("PARITY-{i:06}").into_bytes())
                .collect();
            // Add duplicates to exercise deduplication during k-way merge.
            for i in 0..50 {
                keys.push(format!("PARITY-{i:06}").into_bytes());
            }

            let mut expected_digests: Vec<KeyDigest> =
                keys.iter().map(|k| store.hash_key(k)).collect();
            expected_digests.sort_unstable();
            expected_digests.dedup();
            let expected_fence = build_fence_keys_from_sorted(&expected_digests);

            insert_test_keys(&store, &key_set, keys).expect("insert");
            assert!(
                store.spill_count() >= 2,
                "expected multiple spill chunks to exercise k-way merge compaction"
            );

            store.seal_key_set(&key_set).expect("seal");

            let actual_fence = {
                let guard = store.inner.lock().expect("lock");
                let Some(BucketState::Sealed { sealed, .. }) = guard.buckets.get(&key_set) else {
                    panic!("expected sealed bucket");
                };
                let SealedKeySet::Spilled(spilled) = sealed.as_ref() else {
                    panic!("expected spilled sealed bucket");
                };
                assert_eq!(spilled.count, unique_count as u64);
                spilled
                    .fence_index
                    .clone()
                    .expect("expected inline captured fence index")
            };

            assert_eq!(
                actual_fence.as_slice(),
                expected_fence.as_slice(),
                "inline captured fence index must match build_fence_keys_from_sorted"
            );
            assert_eq!(
                budget.stats().in_use,
                expected_fence.len() * KEY_DIGEST_BYTES,
                "fence index permit must match captured fence key byte size"
            );

            let lookups: Vec<Option<Vec<u8>>> = (0..unique_count + 20)
                .map(|i| Some(format!("PARITY-{i:06}").into_bytes()))
                .collect();
            let hits = contains_test_keys(&store, &key_set, &lookups).expect("contains");
            assert!(hits[..unique_count].iter().all(|&b| b));
            assert!(hits[unique_count..].iter().all(|&b| !b));
        }
        assert_eq!(budget.stats().in_use, 0);
    }

    #[test]
    fn build_fence_index_batched_reads_handle_partial_pages_and_single_chunk_fallback() {
        let temp_dir = std::env::temp_dir().join(format!("unbak-batch-fence-{}", Uuid::new_v4()));
        fs::create_dir_all(&temp_dir).expect("create temp dir");

        let counts = [
            1usize,
            DIGESTS_PER_PAGE,
            DIGESTS_PER_PAGE * 3 + 17,
            DIGESTS_PER_PAGE * (FENCE_INDEX_READ_BATCH_PAGES + 2) + 5,
        ];
        let budget = Arc::new(ByteBudget::new(1024 * 1024).expect("1 MiB budget"));

        for (case_idx, count) in counts.into_iter().enumerate() {
            let mut digests = synthetic_sorted_digests(count);
            let expected = build_fence_keys_from_sorted(&digests);
            let path = temp_dir.join(format!("chunk-{case_idx}.bin"));
            let (chunk, _) = SpillChunk::write_sorted(path, &mut digests).expect("write chunk");

            let (fence_opt, permit_opt) =
                build_fence_index(&budget, &chunk.file, chunk.count).expect("build_fence_index");
            let fence = fence_opt.expect("expected fence index");
            let permit = permit_opt.expect("expected fence permit");
            assert_eq!(
                fence.as_slice(),
                expected.as_slice(),
                "batched build_fence_index mismatch for count={count}"
            );
            assert_eq!(permit.bytes(), expected.len() * KEY_DIGEST_BYTES);
            drop(permit);
        }
        assert_eq!(budget.stats().in_use, 0);

        // Single-chunk adoption fallback when the unsealed chunk lacks a retained fence index
        // and ends on a partial final page.
        {
            let store = KeptKeyStore::with_budget(Arc::clone(&budget), std::env::temp_dir())
                .expect("store");
            let key_set = KeySetId {
                source_table: TableId::new("dbo", "single_chunk_fallback"),
                columns: vec!["id".to_owned()],
            };

            let count = DIGESTS_PER_PAGE * 2 + 44; // 300 keys: 2 full pages + partial final page
            let mut digests: Vec<KeyDigest> = (0..count)
                .map(|i| store.hash_key(format!("SINGLE-{i:06}").as_bytes()))
                .collect();
            let chunk_path = store
                .spill_dir()
                .expect("spill_dir")
                .join("single-fallback.bin");
            let (chunk, expected_fence) =
                SpillChunk::write_sorted(chunk_path, &mut digests).expect("write single chunk");
            assert!(chunk.fence_index.is_none());

            {
                let mut guard = store.inner.lock().expect("lock");
                guard.buckets.insert(
                    key_set.clone(),
                    BucketState::Mutable(MutableBucket {
                        in_memory: HashSet::new(),
                        permit: None,
                        spilled: vec![chunk],
                        spilling_in_flight: Vec::new(),
                    }),
                );
            }

            store.seal_key_set(&key_set).expect("seal single chunk");

            let actual_fence = {
                let guard = store.inner.lock().expect("lock");
                let Some(BucketState::Sealed { sealed, .. }) = guard.buckets.get(&key_set) else {
                    panic!("expected sealed bucket");
                };
                let SealedKeySet::Spilled(spilled) = sealed.as_ref() else {
                    panic!("expected spilled sealed bucket");
                };
                assert_eq!(spilled.count, count as u64);
                spilled
                    .fence_index
                    .clone()
                    .expect("single-chunk fallback must rebuild fence index")
            };

            assert_eq!(actual_fence.as_slice(), expected_fence.as_slice());
            assert_eq!(
                budget.stats().in_use,
                expected_fence.len() * KEY_DIGEST_BYTES
            );

            let lookups: Vec<Option<Vec<u8>>> = (0..count + 10)
                .map(|i| Some(format!("SINGLE-{i:06}").into_bytes()))
                .collect();
            let hits = contains_test_keys(&store, &key_set, &lookups).expect("contains");
            assert!(hits[..count].iter().all(|&b| b));
            assert!(hits[count..].iter().all(|&b| !b));
        }

        assert_eq!(budget.stats().in_use, 0);
        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn compact_and_seal_rejects_inline_fence_index_when_budget_headroom_is_exhausted() {
        // Capacity 1024B allows max_fence_keys = 31 during merge_sorted_streams,
        // so 200 keys (2 pages = 64B) are captured inline, but holding 960B externally
        // leaves only 64B available (< 64B + 32B headroom), forcing clean unindexed fallback.
        let budget = Arc::new(ByteBudget::new(1024).expect("1024B budget"));
        {
            let store = KeptKeyStore::with_budget(Arc::clone(&budget), std::env::temp_dir())
                .expect("store");
            let key_set = KeySetId {
                source_table: TableId::new("dbo", "budget_exhausted"),
                columns: vec!["id".to_owned()],
            };

            let spill_dir = store.spill_dir().expect("spill_dir");
            let mut digests_a: Vec<KeyDigest> = (0..100)
                .map(|i| store.hash_key(format!("EXH-{i:06}").as_bytes()))
                .collect();
            let mut digests_b: Vec<KeyDigest> = (100..200)
                .map(|i| store.hash_key(format!("EXH-{i:06}").as_bytes()))
                .collect();
            let (chunk_a, _) =
                SpillChunk::write_sorted(spill_dir.join("exh-a.bin"), &mut digests_a)
                    .expect("write chunk a");
            let (chunk_b, _) =
                SpillChunk::write_sorted(spill_dir.join("exh-b.bin"), &mut digests_b)
                    .expect("write chunk b");
            {
                let mut guard = store.inner.lock().expect("lock");
                guard.buckets.insert(
                    key_set.clone(),
                    BucketState::Mutable(MutableBucket {
                        in_memory: HashSet::new(),
                        permit: None,
                        spilled: vec![chunk_a, chunk_b],
                        spilling_in_flight: Vec::new(),
                    }),
                );
            }

            // Occupy 960B externally so only 64B remains (< 64B index + 32B headroom).
            let external_permit = budget
                .try_acquire(1024 - KEY_DIGEST_BYTES * 2)
                .expect("try_acquire")
                .expect("external permit");
            assert_eq!(budget.available(), KEY_DIGEST_BYTES * 2);

            store.seal_key_set(&key_set).expect("seal under exhaustion");

            let (fence_len, _) = sealed_spilled_stats(&store, &key_set).expect("stats");
            assert_eq!(
                fence_len, None,
                "sealed bucket must fall back to unindexed when headroom is exhausted"
            );
            assert_eq!(
                budget.stats().in_use,
                external_permit.bytes(),
                "no fence index permit may be held after rejection"
            );
            drop(external_permit);
            assert_eq!(budget.stats().in_use, 0);

            let lookups: Vec<Option<Vec<u8>>> = (0..215)
                .map(|i| Some(format!("EXH-{i:06}").into_bytes()))
                .collect();
            let hits = contains_test_keys(&store, &key_set, &lookups).expect("contains");
            assert!(hits[..200].iter().all(|&b| b));
            assert!(hits[200..].iter().all(|&b| !b));
        }
        assert_eq!(budget.stats().in_use, 0);
    }

    #[test]
    fn column_index_caches_reuse_identical_schemas_and_rebind_on_schema_change() {
        let store = Arc::new(KeptKeyStore::in_temp_dir(1024 * 1024).expect("store"));
        let parent_a_ks = KeySetId {
            source_table: TableId::new("dbo", "cache_parent_a"),
            columns: vec!["parent_a".to_owned()],
        };
        let parent_b_ks = KeySetId {
            source_table: TableId::new("dbo", "cache_parent_b"),
            columns: vec!["parent_b".to_owned()],
        };

        // Populate parent key sets via canonical encoder.
        let p_schema = Arc::new(Schema::new(vec![
            Field::new("parent_a", DataType::Int64, false),
            Field::new("parent_b", DataType::Int64, false),
        ]));
        let p_batch = RecordBatch::try_new(
            Arc::clone(&p_schema),
            vec![
                Arc::new(Int64Array::from(vec![10, 20])),
                Arc::new(Int64Array::from(vec![100, 200])),
            ],
        )
        .expect("parent batch");
        export_kept_keys(
            &p_batch,
            &[
                KeySetExport {
                    id: parent_a_ks.clone(),
                },
                KeySetExport {
                    id: parent_b_ks.clone(),
                },
            ],
            &[vec![0], vec![1]],
            &store,
        )
        .expect("export parent keys");
        store.seal_key_set(&parent_a_ks).expect("seal a");
        store.seal_key_set(&parent_b_ks).expect("seal b");

        let root_table = TableId::new("dbo", "cache_root");
        let root_export = KeySetExport {
            id: KeySetId {
                source_table: root_table.clone(),
                columns: vec!["id".to_owned(), "tenant".to_owned()],
            },
        };
        let root_xform = RootSampleTransform::new(
            root_table,
            50.0,
            "cache-seed".to_owned(),
            vec!["id".to_owned(), "tenant".to_owned()],
            None,
            vec![],
            vec![root_export.clone()],
            Arc::clone(&store),
        );

        let schema1 = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int64, false),
            Field::new("tenant", DataType::Utf8, false),
            Field::new("payload", DataType::Utf8, false),
        ]));
        let schema1_equal = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int64, false),
            Field::new("tenant", DataType::Utf8, false),
            Field::new("payload", DataType::Utf8, false),
        ]));
        let schema2_reordered = Arc::new(Schema::new(vec![
            Field::new("payload", DataType::Utf8, false),
            Field::new("tenant", DataType::Utf8, false),
            Field::new("id", DataType::Int64, false),
        ]));

        let batch1 = RecordBatch::try_new(
            Arc::clone(&schema1),
            vec![
                Arc::new(Int64Array::from(vec![1, 2, 3, 4])),
                Arc::new(StringArray::from(vec!["t1", "t1", "t2", "t2"])),
                Arc::new(StringArray::from(vec!["a", "b", "c", "d"])),
            ],
        )
        .expect("batch1");
        let batch2 = RecordBatch::try_new(
            Arc::clone(&schema1),
            vec![
                Arc::new(Int64Array::from(vec![5, 6])),
                Arc::new(StringArray::from(vec!["t1", "t2"])),
                Arc::new(StringArray::from(vec!["e", "f"])),
            ],
        )
        .expect("batch2");
        let batch3 = RecordBatch::try_new(
            schema1_equal,
            vec![
                Arc::new(Int64Array::from(vec![7, 8])),
                Arc::new(StringArray::from(vec!["t1", "t2"])),
                Arc::new(StringArray::from(vec!["g", "h"])),
            ],
        )
        .expect("batch3");
        let batch4 = RecordBatch::try_new(
            schema2_reordered,
            vec![
                Arc::new(StringArray::from(vec!["a", "b", "c", "d"])),
                Arc::new(StringArray::from(vec!["t1", "t1", "t2", "t2"])),
                Arc::new(Int64Array::from(vec![1, 2, 3, 4])),
            ],
        )
        .expect("batch4");

        let out1 = root_xform.apply(batch1).expect("root batch1");
        let root_ptr_1 = Arc::as_ptr(
            root_xform
                .bound_columns
                .read()
                .expect("read")
                .as_ref()
                .expect("bound root cols"),
        );

        let _ = root_xform.apply(batch2).expect("root batch2");
        let root_ptr_2 = Arc::as_ptr(
            root_xform
                .bound_columns
                .read()
                .expect("read")
                .as_ref()
                .expect("bound root cols"),
        );
        assert_eq!(
            root_ptr_1, root_ptr_2,
            "same SchemaRef pointer must hit cache"
        );

        let _ = root_xform.apply(batch3).expect("root batch3");
        let root_ptr_3 = Arc::as_ptr(
            root_xform
                .bound_columns
                .read()
                .expect("read")
                .as_ref()
                .expect("bound root cols"),
        );
        assert_eq!(root_ptr_1, root_ptr_3, "equal Schema value must hit cache");

        let out4 = root_xform.apply(batch4).expect("root batch4");
        let root_guard_4 = root_xform.bound_columns.read().expect("read");
        let root_bound_4 = root_guard_4.as_ref().expect("bound root cols");
        assert_ne!(
            root_ptr_1,
            Arc::as_ptr(root_bound_4),
            "reordered schema must rebind column indices"
        );
        assert_eq!(root_bound_4.key_columns.as_deref(), Some(&[2, 1][..]));
        assert_eq!(root_bound_4.emit_key_sets, vec![vec![2, 1]]);
        assert_eq!(
            out1.num_rows(),
            out4.num_rows(),
            "reordered schema with same rows must sample identical row count"
        );
        drop(root_guard_4);

        // ForeignKeyFilterTransform cache hit and rebind for both All and Any modes.
        let fk_filters = vec![
            ForeignKeyFilter {
                constraint_name: "fk_a".to_owned(),
                local_columns: vec!["parent_a".to_owned()],
                referenced_key_set: parent_a_ks,
            },
            ForeignKeyFilter {
                constraint_name: "fk_b".to_owned(),
                local_columns: vec!["parent_b".to_owned()],
                referenced_key_set: parent_b_ks,
            },
        ];
        let fk_export_all = KeySetExport {
            id: KeySetId {
                source_table: TableId::new("dbo", "cache_fk_all"),
                columns: vec!["id".to_owned()],
            },
        };
        let fk_export_any = KeySetExport {
            id: KeySetId {
                source_table: TableId::new("dbo", "cache_fk_any"),
                columns: vec!["id".to_owned()],
            },
        };

        let fk_schema1 = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int64, false),
            Field::new("parent_a", DataType::Int64, false),
            Field::new("parent_b", DataType::Int64, false),
        ]));
        let fk_schema2 = Arc::new(Schema::new(vec![
            Field::new("parent_b", DataType::Int64, false),
            Field::new("id", DataType::Int64, false),
            Field::new("parent_a", DataType::Int64, false),
        ]));

        let fk_batch1 = RecordBatch::try_new(
            Arc::clone(&fk_schema1),
            vec![
                Arc::new(Int64Array::from(vec![1, 2, 3, 4])),
                Arc::new(Int64Array::from(vec![10, 10, 99, 99])),
                Arc::new(Int64Array::from(vec![100, 999, 200, 999])),
            ],
        )
        .expect("fk_batch1");
        let fk_batch2 = RecordBatch::try_new(
            fk_schema2,
            vec![
                Arc::new(Int64Array::from(vec![100, 999, 200, 999])),
                Arc::new(Int64Array::from(vec![1, 2, 3, 4])),
                Arc::new(Int64Array::from(vec![10, 10, 99, 99])),
            ],
        )
        .expect("fk_batch2");

        for (mode, export, expected_ids) in [
            (FilterCombineMode::All, fk_export_all, vec![1]),
            (FilterCombineMode::Any, fk_export_any, vec![1, 2, 3]),
        ] {
            let fk_xform = ForeignKeyFilterTransform::new(
                fk_filters.clone(),
                mode,
                vec![],
                vec![export],
                Arc::clone(&store),
            );
            let out_a = fk_xform.apply(fk_batch1.clone()).expect("fk batch1");
            let ptr_a = Arc::as_ptr(
                fk_xform
                    .bound_columns
                    .read()
                    .expect("read")
                    .as_ref()
                    .expect("bound fk cols"),
            );
            let _ = fk_xform.apply(fk_batch1.clone()).expect("fk batch1 repeat");
            let ptr_b = Arc::as_ptr(
                fk_xform
                    .bound_columns
                    .read()
                    .expect("read")
                    .as_ref()
                    .expect("bound fk cols"),
            );
            assert_eq!(ptr_a, ptr_b, "FK filter must reuse cached indices");

            let out_c = fk_xform.apply(fk_batch2.clone()).expect("fk batch2");
            let guard_c = fk_xform.bound_columns.read().expect("read");
            let bound_c = guard_c.as_ref().expect("bound fk cols");
            assert_ne!(
                ptr_a,
                Arc::as_ptr(bound_c),
                "reordered FK schema must rebind column indices"
            );
            assert_eq!(bound_c.filters, vec![vec![2], vec![0]]);
            assert_eq!(bound_c.emit_key_sets, vec![vec![1]]);

            let ids_a = out_a
                .column(0)
                .as_any()
                .downcast_ref::<Int64Array>()
                .expect("id col")
                .values()
                .to_vec();
            let ids_c = out_c
                .column(1)
                .as_any()
                .downcast_ref::<Int64Array>()
                .expect("id col reordered")
                .values()
                .to_vec();
            assert_eq!(ids_a, expected_ids);
            assert_eq!(ids_c, expected_ids);
        }
    }

    #[test]
    fn root_sample_digest_reuse_matches_direct_export_and_skips_empty_filtered_batches() {
        let store = Arc::new(KeptKeyStore::in_temp_dir(1024 * 1024).expect("store"));
        let ref_store = Arc::new(KeptKeyStore::in_temp_dir(1024 * 1024).expect("ref store"));
        let table = TableId::new("dbo", "reuse_equiv");

        let matching_export = KeySetExport {
            id: KeySetId {
                source_table: table.clone(),
                columns: vec!["id".to_owned(), "tenant".to_owned()],
            },
        };
        let reversed_export = KeySetExport {
            id: KeySetId {
                source_table: table.clone(),
                columns: vec!["tenant".to_owned(), "id".to_owned()],
            },
        };
        let alt_export = KeySetExport {
            id: KeySetId {
                source_table: table.clone(),
                columns: vec!["alt_key".to_owned()],
            },
        };
        let exports = vec![
            matching_export.clone(),
            reversed_export.clone(),
            alt_export.clone(),
        ];

        let transform = RootSampleTransform::new(
            table.clone(),
            35.0,
            "equiv-seed".to_owned(),
            vec!["id".to_owned(), "tenant".to_owned()],
            None,
            vec![],
            exports.clone(),
            Arc::clone(&store),
        );

        let schema = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int64, false),
            Field::new("tenant", DataType::Utf8, false),
            Field::new("alt_key", DataType::Utf8, true),
        ]));
        let row_count = 200usize;
        let ids: Vec<i64> = (0..row_count as i64).collect();
        let tenants: Vec<String> = (0..row_count).map(|i| format!("t-{}", i % 7)).collect();
        let alt_keys: Vec<Option<String>> = (0..row_count)
            .map(|i| (!i.is_multiple_of(5)).then(|| format!("ALT-{i:04}")))
            .collect();
        let batch = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![
                Arc::new(Int64Array::from(ids)),
                Arc::new(StringArray::from(tenants)),
                Arc::new(StringArray::from(alt_keys)),
            ],
        )
        .expect("batch");

        let filtered = transform.apply(batch.clone()).expect("apply");
        assert!(filtered.num_rows() > 0 && filtered.num_rows() < row_count);

        // Populate ref_store directly from `filtered` using export_kept_keys.
        export_kept_keys(
            &filtered,
            &exports,
            &[vec![0, 1], vec![1, 0], vec![2]],
            &ref_store,
        )
        .expect("ref export");

        for (export, col_indices) in [
            (&matching_export, vec![0usize, 1]),
            (&reversed_export, vec![1usize, 0]),
            (&alt_export, vec![2usize]),
        ] {
            store.seal_key_set(&export.id).expect("seal store");
            ref_store.seal_key_set(&export.id).expect("seal ref_store");

            let encoder = BatchKeyEncoder::try_new(&batch, &col_indices).expect("encoder");
            let mut buf = Vec::new();
            let mut probe_store = Vec::with_capacity(row_count);
            let mut probe_ref = Vec::with_capacity(row_count);
            for r in 0..row_count {
                if encoder.encode_row_into(r, &mut buf).expect("encode") {
                    probe_store.push(Some(store.hash_key(&buf)));
                    probe_ref.push(Some(ref_store.hash_key(&buf)));
                } else {
                    probe_store.push(None);
                    probe_ref.push(None);
                }
            }
            let actual = store
                .contains_digests(&export.id, &probe_store)
                .expect("contains actual");
            let expected = ref_store
                .contains_digests(&export.id, &probe_ref)
                .expect("contains expected");
            assert_eq!(
                actual, expected,
                "exported digests mismatch for {:?}",
                export.id.columns
            );
        }

        // Zero-kept-row batch must skip insert_digests and leave no bucket behind.
        let empty_store = Arc::new(KeptKeyStore::in_temp_dir(1024 * 1024).expect("empty store"));
        let empty_export = KeySetExport {
            id: KeySetId {
                source_table: table,
                columns: vec!["id".to_owned(), "tenant".to_owned()],
            },
        };
        let zero_xform = RootSampleTransform::new(
            TableId::new("dbo", "reuse_empty"),
            0.0,
            "zero-seed".to_owned(),
            vec!["id".to_owned(), "tenant".to_owned()],
            None,
            vec![],
            vec![empty_export.clone()],
            Arc::clone(&empty_store),
        );
        let zero_out = zero_xform.apply(batch).expect("zero apply");
        assert_eq!(zero_out.num_rows(), 0);
        let guard = empty_store.inner.lock().expect("lock");
        assert!(
            !guard.buckets.contains_key(&empty_export.id),
            "zero-row filtered batch must skip insert_digests"
        );
    }

    #[test]
    fn root_sample_union_with_parent_filters_reuses_and_exports_extra_rows_skipping_null_keys() {
        let store = Arc::new(KeptKeyStore::in_temp_dir(1024 * 1024).expect("store"));
        let ref_store = Arc::new(KeptKeyStore::in_temp_dir(1024 * 1024).expect("ref store"));

        // Seed parent key set with parent_id in {100, 200}.
        let parent_ks = KeySetId {
            source_table: TableId::new("dbo", "union_parent"),
            columns: vec!["parent_id".to_owned()],
        };
        let p_schema = Arc::new(Schema::new(vec![Field::new(
            "parent_id",
            DataType::Int64,
            false,
        )]));
        let p_batch =
            RecordBatch::try_new(p_schema, vec![Arc::new(Int64Array::from(vec![100, 200]))])
                .expect("parent batch");
        export_kept_keys(
            &p_batch,
            &[KeySetExport {
                id: parent_ks.clone(),
            }],
            &[vec![0]],
            &store,
        )
        .expect("export parent");
        store.seal_key_set(&parent_ks).expect("seal parent");

        let table = TableId::new("dbo", "union_child_root");
        let id_export = KeySetExport {
            id: KeySetId {
                source_table: table.clone(),
                columns: vec!["id".to_owned()],
            },
        };
        let code_export = KeySetExport {
            id: KeySetId {
                source_table: table.clone(),
                columns: vec!["code".to_owned()],
            },
        };
        let exports = vec![id_export.clone(), code_export.clone()];

        let transform = RootSampleTransform::new(
            table,
            25.0,
            "union-seed".to_owned(),
            vec!["id".to_owned()],
            None,
            vec![RowPredicate::parse("status = 'deleted'").expect("excl pred")],
            exports.clone(),
            Arc::clone(&store),
        )
        .with_parent_filters(vec![ForeignKeyFilter {
            constraint_name: "fk_union_parent".to_owned(),
            local_columns: vec!["parent_id".to_owned()],
            referenced_key_set: parent_ks,
        }]);

        let schema = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int64, true),
            Field::new("parent_id", DataType::Int64, true),
            Field::new("code", DataType::Utf8, false),
            Field::new("status", DataType::Utf8, false),
        ]));

        // Build rows covering:
        // - 0..40: non-null id, no parent match (some kept by 25% sampling)
        // - 40..60: non-null id, parent_id=100 (all kept by union even when sampling rejects)
        // - row 60: id=NULL, parent_id=200 (kept by union, id digest must be skipped, code exported)
        // - row 61: id=999, parent_id=100, status='deleted' (excluded, must NOT be kept or exported)
        let mut ids: Vec<Option<i64>> = (0..60_i64).map(Some).collect();
        let mut parent_ids: Vec<Option<i64>> = (0..60)
            .map(|i| if i >= 40 { Some(100) } else { Some(999) })
            .collect();
        let mut codes: Vec<String> = (0..60).map(|i| format!("C-{i:03}")).collect();
        let mut statuses: Vec<&str> = vec!["active"; 60];

        ids.push(None);
        parent_ids.push(Some(200));
        codes.push("C-NULL-KEY".to_owned());
        statuses.push("active");

        ids.push(Some(999));
        parent_ids.push(Some(100));
        codes.push("C-EXCLUDED".to_owned());
        statuses.push("deleted");

        let batch = RecordBatch::try_new(
            schema,
            vec![
                Arc::new(Int64Array::from(ids)),
                Arc::new(Int64Array::from(parent_ids)),
                Arc::new(StringArray::from(codes)),
                Arc::new(StringArray::from(statuses)),
            ],
        )
        .expect("union batch");

        let filtered = transform.apply(batch.clone()).expect("apply union");
        // All rows 40..60 (20 rows) + row 60 (null id, parent 200) must be kept, plus some from 0..40.
        assert!(filtered.num_rows() > 21);

        // Verify the NULL-id row survived in `filtered` while excluded row did not.
        let filtered_codes = filtered
            .column(2)
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("code col");
        let kept_code_values: Vec<&str> = (0..filtered.num_rows())
            .map(|i| filtered_codes.value(i))
            .collect();
        assert!(kept_code_values.contains(&"C-NULL-KEY"));
        assert!(!kept_code_values.contains(&"C-EXCLUDED"));

        // Verify exported key sets match direct export_kept_keys on `filtered`.
        export_kept_keys(&filtered, &exports, &[vec![0], vec![2]], &ref_store).expect("ref export");

        for (export, col_indices) in [(&id_export, vec![0usize]), (&code_export, vec![2usize])] {
            store.seal_key_set(&export.id).expect("seal store");
            ref_store.seal_key_set(&export.id).expect("seal ref_store");

            let encoder = BatchKeyEncoder::try_new(&batch, &col_indices).expect("encoder");
            let mut buf = Vec::new();
            let mut probe_store = Vec::with_capacity(batch.num_rows());
            let mut probe_ref = Vec::with_capacity(batch.num_rows());
            for r in 0..batch.num_rows() {
                if encoder.encode_row_into(r, &mut buf).expect("encode") {
                    probe_store.push(Some(store.hash_key(&buf)));
                    probe_ref.push(Some(ref_store.hash_key(&buf)));
                } else {
                    probe_store.push(None);
                    probe_ref.push(None);
                }
            }
            let actual = store
                .contains_digests(&export.id, &probe_store)
                .expect("contains actual");
            let expected = ref_store
                .contains_digests(&export.id, &probe_ref)
                .expect("contains expected");
            assert_eq!(
                actual, expected,
                "union exported digests mismatch for {:?}",
                export.id.columns
            );
        }
    }

    struct ScanTestGate {
        released: Mutex<bool>,
        cvar: Condvar,
    }

    impl ScanTestGate {
        fn new() -> Self {
            Self {
                released: Mutex::new(false),
                cvar: Condvar::new(),
            }
        }

        fn wait_blocking(&self) {
            let guard = self.released.lock().expect("gate lock");
            let _guard = self
                .cvar
                .wait_while(guard, |released| !*released)
                .expect("gate condvar");
        }

        fn release(&self) {
            {
                let mut released = self.released.lock().expect("gate lock");
                *released = true;
            }
            self.cvar.notify_all();
        }
    }

    struct ScanOnlyTestSource {
        batches: Vec<unbak_core::Result<RecordBatch>>,
        hang_after_batches: bool,
    }

    #[async_trait::async_trait]
    impl Source for ScanOnlyTestSource {
        fn kind(&self) -> &'static str {
            "scan-only-test"
        }

        async fn discover(&self, _ctx: &Ctx) -> unbak_core::Result<unbak_core::Catalog> {
            Ok(unbak_core::Catalog::default())
        }

        async fn sample(
            &self,
            _ctx: &Ctx,
            _req: unbak_core::SampleRequest,
        ) -> unbak_core::Result<unbak_core::SendableBatchStream> {
            Ok(Box::pin(futures::stream::empty()))
        }

        async fn plan(
            &self,
            _ctx: &Ctx,
            _sel: &Selection,
        ) -> unbak_core::Result<unbak_core::ReadPlan> {
            Ok(unbak_core::ReadPlan {
                mode: unbak_core::ReadMode::Selective,
                partitions: vec![],
                estimated_bytes: None,
                estimated_rows: None,
                warnings: vec![],
            })
        }

        async fn read(
            &self,
            _ctx: &Ctx,
            _part: &Partition,
        ) -> unbak_core::Result<unbak_core::SendableBatchStream> {
            let items: Vec<unbak_core::Result<RecordBatch>> = self
                .batches
                .iter()
                .map(|res| match res {
                    Ok(batch) => Ok(batch.clone()),
                    Err(err) => Err(Error::transient("scan_only_test_source", err.to_string())),
                })
                .collect();
            let stream = futures::stream::iter(items);
            if self.hang_after_batches {
                Ok(Box::pin(futures::StreamExt::chain(
                    stream,
                    futures::stream::pending(),
                )))
            } else {
                Ok(Box::pin(stream))
            }
        }

        fn capabilities(&self) -> unbak_core::SourceCaps {
            unbak_core::SourceCaps::default()
        }
    }

    struct UnusedScanSink;

    struct UnusedScanMapper;

    impl unbak_core::TypeMapper for UnusedScanMapper {
        fn kind(&self) -> &'static str {
            "unused-scan-sink"
        }

        fn to_sink_ddl(
            &self,
            logical: &unbak_types::LogicalType,
            _nullable: bool,
        ) -> std::result::Result<String, unbak_types::TypeError> {
            Ok(logical.to_string())
        }
    }

    #[async_trait::async_trait]
    impl Sink for UnusedScanSink {
        fn kind(&self) -> &'static str {
            "unused-scan-sink"
        }

        async fn prepare(
            &self,
            _ctx: &Ctx,
            _schema: &TargetSchema,
            _mode: WriteMode,
        ) -> unbak_core::Result<StageHandle> {
            unreachable!("key-scan-only waves must not prepare sink stages")
        }

        async fn write(
            &self,
            _ctx: &Ctx,
            _handle: &StageHandle,
            _part: &Partition,
            _batches: unbak_core::SendableBatchStream,
        ) -> unbak_core::Result<PartitionWrite> {
            unreachable!("key-scan-only waves must not write to sink")
        }

        async fn commit(
            &self,
            _ctx: &Ctx,
            _handle: StageHandle,
            _writes: Vec<PartitionWrite>,
        ) -> unbak_core::Result<CommitInfo> {
            unreachable!("key-scan-only waves must not commit sink stages")
        }

        async fn abort(&self, _ctx: &Ctx, _handle: StageHandle) -> unbak_core::Result<()> {
            Ok(())
        }

        fn type_mapper(&self) -> &dyn unbak_core::TypeMapper {
            &UnusedScanMapper
        }
    }

    struct BlockingKeyScanTransform {
        inner: Arc<dyn Transform>,
        entered: Arc<tokio::sync::Notify>,
        gate: Arc<ScanTestGate>,
        block_first_only: bool,
        calls: std::sync::atomic::AtomicUsize,
        worker_thread: Mutex<Option<std::thread::ThreadId>>,
    }

    impl Transform for BlockingKeyScanTransform {
        fn name(&self) -> &'static str {
            "blocking_key_scan"
        }

        fn output_schema(&self, input: &SchemaRef) -> unbak_core::Result<SchemaRef> {
            self.inner.output_schema(input)
        }

        fn apply(&self, batch: RecordBatch) -> unbak_core::Result<RecordBatch> {
            let call_idx = self.calls.fetch_add(1, Ordering::SeqCst);
            *self.worker_thread.lock().expect("thread lock") = Some(std::thread::current().id());
            if !self.block_first_only || call_idx == 0 {
                self.entered.notify_one();
                self.gate.wait_blocking();
            }
            self.inner.apply(batch)
        }
    }

    struct FailingScanTransform;

    impl Transform for FailingScanTransform {
        fn name(&self) -> &'static str {
            "failing_scan"
        }

        fn output_schema(&self, input: &SchemaRef) -> unbak_core::Result<SchemaRef> {
            Ok(Arc::clone(input))
        }

        fn apply(&self, _batch: RecordBatch) -> unbak_core::Result<RecordBatch> {
            Err(Error::data("policy", "synthetic scan transform failure"))
        }
    }

    fn scan_test_batch(ids: &[i64]) -> RecordBatch {
        let schema = Arc::new(Schema::new(vec![Field::new("id", DataType::Int64, false)]));
        RecordBatch::try_new(schema, vec![Arc::new(Int64Array::from(ids.to_vec()))])
            .expect("scan test batch")
    }

    fn scan_test_partition(table: &TableId, ordinal: u64) -> Partition {
        let proj = unbak_core::Projection::for_table(table, vec!["id".to_owned()]).expect("proj");
        Partition::new(
            "scan-only-test",
            Selection::new(table.clone(), proj),
            unbak_core::PartitionSpec::Range {
                ordinal,
                start_offset: ordinal * 10,
                end_offset: (ordinal + 1) * 10,
            },
            None,
        )
    }

    #[tokio::test(flavor = "current_thread")]
    async fn key_scan_only_offloads_blocking_transform_without_starving_async_heartbeat() {
        let runtime_thread = std::thread::current().id();
        let table = TableId::new("dbo", "scan_only_parent");
        let store = Arc::new(KeptKeyStore::in_temp_dir(1024 * 1024).expect("key store"));
        let export = KeySetExport {
            id: KeySetId {
                source_table: table.clone(),
                columns: vec!["id".to_owned()],
            },
        };
        let root_xform = Arc::new(RootSampleTransform::new(
            table.clone(),
            100.0,
            "scan-only-seed".to_owned(),
            vec!["id".to_owned()],
            None,
            vec![RowPredicate::parse("id = 20").expect("exclude pred")],
            vec![export.clone()],
            Arc::clone(&store),
        ));

        let entered = Arc::new(tokio::sync::Notify::new());
        let gate = Arc::new(ScanTestGate::new());
        let blocking_xform = Arc::new(BlockingKeyScanTransform {
            inner: root_xform,
            entered: Arc::clone(&entered),
            gate: Arc::clone(&gate),
            block_first_only: true,
            calls: std::sync::atomic::AtomicUsize::new(0),
            worker_thread: Mutex::new(None),
        });

        let batch0 = scan_test_batch(&[10, 20]);
        let batch1 = scan_test_batch(&[30, 40]);
        let batch2 = scan_test_batch(&[50, 60]);
        // Budget tight enough to hold only 1-2 batches at a time so permits must be released.
        let tight_budget = batch0.get_array_memory_size().max(1) * 2;
        let source: Arc<dyn Source> = Arc::new(ScanOnlyTestSource {
            batches: vec![Ok(batch0), Ok(batch1), Ok(batch2)],
            hang_after_batches: false,
        });
        let sink: Arc<dyn Sink> = Arc::new(UnusedScanSink);
        let prepared = vec![PreparedDeIdentifyTable {
            table: table.clone(),
            mode: TableMode::DeIdentify,
            stage: None,
            transforms: Arc::new(vec![blocking_xform.clone() as Arc<dyn Transform>]),
            emit_key_sets: vec![export.id.clone()],
            emit_aggregates: Vec::new(),
            partitions: vec![scan_test_partition(&table, 0)],
            incremental: None,
        }];

        let ctx = Ctx::new(
            unbak_core::RunId::new("scan-only-heartbeat"),
            Arc::new(ByteBudget::new(tight_budget).expect("budget")),
            CancellationToken::new(),
        );
        let wave_cancel = ctx.cancel().child_token();
        let uncommitted: Arc<Mutex<BTreeMap<TableId, StageHandle>>> =
            Arc::new(Mutex::new(BTreeMap::new()));

        let heartbeat_ticks = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let hb_ticks_clone = Arc::clone(&heartbeat_ticks);
        let entered_clone = Arc::clone(&entered);
        let gate_clone = Arc::clone(&gate);
        let hb_task = tokio::spawn(async move {
            entered_clone.notified().await;
            for _ in 0..5 {
                hb_ticks_clone.fetch_add(1, Ordering::SeqCst);
                tokio::task::yield_now().await;
            }
            gate_clone.release();
        });

        let reports = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            execute_wave_partitions(
                &ctx,
                &wave_cancel,
                1,
                tight_budget,
                &source,
                &sink,
                &prepared,
                &uncommitted,
            ),
        )
        .await
        .expect("execute_wave_partitions must not deadlock on single-worker runtime")
        .expect("execute_wave_partitions");
        hb_task.await.expect("heartbeat task");

        assert_eq!(reports.len(), 1);
        assert!(reports[0].is_empty());
        assert_eq!(heartbeat_ticks.load(Ordering::SeqCst), 5);
        assert_ne!(
            *blocking_xform.worker_thread.lock().expect("thread lock"),
            Some(runtime_thread),
            "KeyScanOnly transform must execute on a blocking thread off the Tokio worker"
        );

        store.seal_key_set(&export.id).expect("seal");
        let probe_batch = scan_test_batch(&[10, 20, 30, 40, 50, 60, 99]);
        let encoder = BatchKeyEncoder::try_new(&probe_batch, &[0]).expect("encoder");
        let mut buf = Vec::new();
        let digests: Vec<Option<KeyDigest>> = (0..probe_batch.num_rows())
            .map(|r| {
                encoder.encode_row_into(r, &mut buf).expect("encode");
                Some(store.hash_key(&buf))
            })
            .collect();
        let kept = store.contains_digests(&export.id, &digests).expect("probe");
        assert_eq!(kept, vec![true, false, true, true, true, true, false]);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn execute_partition_scan_only_aborts_promptly_on_cancellation() {
        let table = TableId::new("dbo", "scan_cancel");
        let partition = scan_test_partition(&table, 0);
        let mut cfg = WorkerConfig::new("scan-cancel-worker");
        cfg.channel_capacity = 2;
        let runner = WorkerRunner::new(cfg).expect("runner");

        // 1. Non-empty transforms: cancel while blocked in transform, verify prompt abort.
        let entered = Arc::new(tokio::sync::Notify::new());
        let gate = Arc::new(ScanTestGate::new());
        let xform = Arc::new(BlockingKeyScanTransform {
            inner: Arc::new(RootSampleTransform::new(
                table.clone(),
                100.0,
                "cancel-seed".to_owned(),
                vec!["id".to_owned()],
                None,
                vec![],
                vec![],
                Arc::new(KeptKeyStore::in_temp_dir(1024 * 1024).expect("store")),
            )),
            entered: Arc::clone(&entered),
            gate: Arc::clone(&gate),
            block_first_only: true,
            calls: std::sync::atomic::AtomicUsize::new(0),
            worker_thread: Mutex::new(None),
        });
        let source = ScanOnlyTestSource {
            batches: vec![
                Ok(scan_test_batch(&[1])),
                Ok(scan_test_batch(&[2])),
                Ok(scan_test_batch(&[3])),
            ],
            hang_after_batches: true,
        };
        let worker_ctx = Ctx::new(
            unbak_core::RunId::new("scan-cancel-transform"),
            Arc::new(ByteBudget::new(1024 * 1024).expect("budget")),
            CancellationToken::new(),
        );
        let cancel_clone = worker_ctx.cancel().clone();
        let entered_clone = Arc::clone(&entered);
        let gate_clone = Arc::clone(&gate);
        let canceller = tokio::spawn(async move {
            entered_clone.notified().await;
            cancel_clone.cancel();
            gate_clone.release();
        });

        let err = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            runner.execute_partition_scan_only(
                &worker_ctx,
                &source,
                &[xform.clone() as Arc<dyn Transform>],
                &partition,
            ),
        )
        .await
        .expect("cancellation must not hang")
        .expect_err("must return cancelled error");
        canceller.await.expect("canceller");
        assert!(matches!(err, WorkerError::Core(Error::Cancelled)));
        assert_eq!(xform.calls.load(Ordering::SeqCst), 1);

        // 2. Empty transforms: cancel while source stream is pending.
        let empty_ctx = Ctx::new(
            unbak_core::RunId::new("scan-cancel-empty"),
            Arc::new(ByteBudget::new(1024 * 1024).expect("budget")),
            CancellationToken::new(),
        );
        let pending_source = ScanOnlyTestSource {
            batches: vec![],
            hang_after_batches: true,
        };
        let empty_cancel = empty_ctx.cancel().clone();
        let cancel_task = tokio::spawn(async move {
            tokio::task::yield_now().await;
            empty_cancel.cancel();
        });
        let empty_err = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            runner.execute_partition_scan_only(&empty_ctx, &pending_source, &[], &partition),
        )
        .await
        .expect("empty-transform cancellation must not hang")
        .expect_err("must return cancelled error");
        cancel_task.await.expect("cancel task");
        assert!(matches!(empty_err, WorkerError::Core(Error::Cancelled)));

        // 3. Source stream error preserves FailureOrigin::Source.
        let err_source = ScanOnlyTestSource {
            batches: vec![Err(Error::transient("src", "synthetic read failure"))],
            hang_after_batches: false,
        };
        let src_ctx = Ctx::new(
            unbak_core::RunId::new("scan-source-err"),
            Arc::new(ByteBudget::new(1024 * 1024).expect("budget")),
            CancellationToken::new(),
        );
        let src_err = runner
            .execute_partition_scan_only(&src_ctx, &err_source, &[], &partition)
            .await
            .expect_err("source error must propagate");
        assert_eq!(
            src_err.failure_origin(),
            crate::error::FailureOrigin::Source
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn execute_partition_scan_only_propagates_transform_error_without_hanging() {
        let table = TableId::new("dbo", "scan_error");
        let partition = scan_test_partition(&table, 0);
        let mut cfg = WorkerConfig::new("scan-error-worker");
        cfg.channel_capacity = 1;
        let runner = WorkerRunner::new(cfg).expect("runner");

        // Stream emits batch 0 (which fails in transform) then hangs forever; reader must notice
        // the closed channel and return the FailureOrigin::Policy error promptly.
        let source = ScanOnlyTestSource {
            batches: vec![Ok(scan_test_batch(&[1, 2]))],
            hang_after_batches: true,
        };
        let worker_ctx = Ctx::new(
            unbak_core::RunId::new("scan-transform-err"),
            Arc::new(ByteBudget::new(1024 * 1024).expect("budget")),
            CancellationToken::new(),
        );

        let err = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            runner.execute_partition_scan_only(
                &worker_ctx,
                &source,
                &[Arc::new(FailingScanTransform)],
                &partition,
            ),
        )
        .await
        .expect("transform error must not hang")
        .expect_err("transform error must propagate");
        assert_eq!(err.failure_origin(), crate::error::FailureOrigin::Policy);
    }

    #[test]
    fn destination_metadata_transform_appends_constant_run_id_and_utc_timestamp() {
        let schema = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int64, false),
            Field::new("label", DataType::Utf8, true),
        ]));
        let extracted_at_us: i64 = 1_766_956_800_123_456;
        let transform = DestinationMetadataTransform::new("run-abc-123", extracted_at_us);
        assert_eq!(transform.name(), "destination_metadata");

        let batch = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![
                Arc::new(Int64Array::from(vec![10, 20, 30])),
                Arc::new(StringArray::from(vec![Some("a"), None, Some("c")])),
            ],
        )
        .expect("input batch");

        let out = transform.apply(batch).expect("apply metadata transform");
        assert_eq!(out.num_rows(), 3);
        assert_eq!(out.num_columns(), 4);
        assert_eq!(out.schema().field(2).name(), "_unbak_run_id");
        assert_eq!(out.schema().field(3).name(), "_unbak_extracted_at");

        let run_ids = out
            .column(2)
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("_unbak_run_id StringArray");
        for row in 0..3 {
            assert_eq!(run_ids.value(row), "run-abc-123");
        }

        let timestamps = out
            .column(3)
            .as_any()
            .downcast_ref::<TimestampMicrosecondArray>()
            .expect("_unbak_extracted_at TimestampMicrosecondArray");
        for row in 0..3 {
            assert_eq!(timestamps.value(row), extracted_at_us);
        }

        // Empty batch should preserve schema with zero-length metadata arrays.
        let empty = RecordBatch::new_empty(schema);
        let out_empty = transform.apply(empty).expect("apply on empty batch");
        assert_eq!(out_empty.num_rows(), 0);
        assert_eq!(out_empty.num_columns(), 4);
        assert_eq!(out_empty.schema().field(2).name(), "_unbak_run_id");
        assert_eq!(out_empty.schema().field(3).name(), "_unbak_extracted_at");
    }

    fn make_metadata_test_batch(schema: &SchemaRef, num_rows: usize) -> RecordBatch {
        let ids: Vec<i64> = (0..num_rows)
            .map(|i| i64::try_from(i).expect("row index fits i64"))
            .collect();
        let labels: Vec<Option<String>> = (0..num_rows).map(|i| Some(format!("row-{i}"))).collect();
        RecordBatch::try_new(
            Arc::clone(schema),
            vec![
                Arc::new(Int64Array::from(ids)),
                Arc::new(StringArray::from(labels)),
            ],
        )
        .expect("input batch")
    }

    fn assert_metadata_columns(batch: &RecordBatch, expected_run_id: &str, expected_ts: i64) {
        let n = batch.num_rows();
        let col_count = batch.num_columns();
        assert!(col_count >= 2);
        let run_ids = batch
            .column(col_count - 2)
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("_unbak_run_id StringArray");
        let timestamps = batch
            .column(col_count - 1)
            .as_any()
            .downcast_ref::<TimestampMicrosecondArray>()
            .expect("_unbak_extracted_at TimestampMicrosecondArray");
        assert_eq!(run_ids.len(), n);
        assert_eq!(timestamps.len(), n);
        for row in 0..n {
            assert_eq!(run_ids.value(row), expected_run_id);
            assert_eq!(timestamps.value(row), expected_ts);
        }
    }

    #[test]
    fn destination_metadata_transform_reuses_cached_schema_and_arrays() {
        let schema = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int64, false),
            Field::new("label", DataType::Utf8, true),
        ]));
        let equal_schema = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int64, false),
            Field::new("label", DataType::Utf8, true),
        ]));
        let extracted_at_us: i64 = 1_766_956_800_123_456;
        let transform = DestinationMetadataTransform::new("run-cache-1", extracted_at_us);

        let first = transform
            .apply(make_metadata_test_batch(&schema, 16))
            .expect("first batch");
        let second = transform
            .apply(make_metadata_test_batch(&schema, 16))
            .expect("second batch");
        let third = transform
            .apply(make_metadata_test_batch(&equal_schema, 8))
            .expect("third batch with equal schema and fewer rows within 2x reuse threshold");
        let fourth = transform
            .apply(make_metadata_test_batch(&equal_schema, 4))
            .expect("fourth batch below 2x reuse threshold");

        assert!(Arc::ptr_eq(first.schema_ref(), second.schema_ref()));
        assert!(Arc::ptr_eq(first.schema_ref(), third.schema_ref()));
        assert!(Arc::ptr_eq(first.schema_ref(), fourth.schema_ref()));
        assert!(Arc::ptr_eq(first.column(2), second.column(2)));
        assert!(Arc::ptr_eq(first.column(3), second.column(3)));

        // Shrinking batch within 2x of the cached length should zero-copy slice the backing buffers.
        assert_eq!(
            first.column(2).to_data().buffers()[0].as_ptr(),
            third.column(2).to_data().buffers()[0].as_ptr()
        );
        assert_eq!(
            first.column(3).to_data().buffers()[0].as_ptr(),
            third.column(3).to_data().buffers()[0].as_ptr()
        );
        // Shrinking well below the cached length rebuilds a right-sized array.
        assert_ne!(
            first.column(2).to_data().buffers()[0].as_ptr(),
            fourth.column(2).to_data().buffers()[0].as_ptr()
        );
        assert_metadata_columns(&first, "run-cache-1", extracted_at_us);
        assert_metadata_columns(&second, "run-cache-1", extracted_at_us);
        assert_metadata_columns(&third, "run-cache-1", extracted_at_us);
        assert_metadata_columns(&fourth, "run-cache-1", extracted_at_us);
    }

    #[test]
    fn destination_metadata_transform_handles_growing_shrinking_and_zero_row_batches() {
        let schema = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int64, false),
            Field::new("label", DataType::Utf8, true),
        ]));
        let extracted_at_us: i64 = 1_766_956_800_999_000;
        let transform = DestinationMetadataTransform::new("run-sizes", extracted_at_us);

        for row_count in [0, 0, 3, 16, 5, 0, 1, 32, 0] {
            let input = if row_count == 0 {
                RecordBatch::new_empty(Arc::clone(&schema))
            } else {
                make_metadata_test_batch(&schema, row_count)
            };
            let out = transform.apply(input).expect("apply batch");
            assert_eq!(out.num_rows(), row_count);
            assert_metadata_columns(&out, "run-sizes", extracted_at_us);
        }
    }

    #[test]
    fn destination_metadata_transform_caps_cached_array_length_for_oversized_batches() {
        let schema = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int64, false),
            Field::new("label", DataType::Utf8, true),
        ]));
        let extracted_at_us: i64 = 1_766_956_800_000_001;
        let transform = DestinationMetadataTransform::new("run-cap", extracted_at_us);

        let small_before = transform
            .apply(make_metadata_test_batch(&schema, 4))
            .expect("small batch before");
        let oversized_rows = DESTINATION_METADATA_CACHE_MAX_ROWS + 1;
        let oversized_ids: Vec<i64> = vec![1; oversized_rows];
        let oversized_labels: Vec<&str> = vec!["x"; oversized_rows];
        let oversized_batch = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![
                Arc::new(Int64Array::from(oversized_ids)),
                Arc::new(StringArray::from(oversized_labels)),
            ],
        )
        .expect("oversized batch");
        let oversized_out = transform.apply(oversized_batch).expect("oversized apply");
        assert_eq!(oversized_out.num_rows(), oversized_rows);
        let run_ids = oversized_out
            .column(2)
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("_unbak_run_id");
        assert_eq!(run_ids.value(0), "run-cap");
        assert_eq!(run_ids.value(oversized_rows - 1), "run-cap");

        let small_after = transform
            .apply(make_metadata_test_batch(&schema, 4))
            .expect("small batch after");
        assert!(Arc::ptr_eq(small_before.column(2), small_after.column(2)));
        assert!(Arc::ptr_eq(small_before.column(3), small_after.column(3)));
        assert_eq!(
            small_before.get_array_memory_size(),
            small_after.get_array_memory_size()
        );
    }

    #[test]
    fn destination_metadata_transform_preserves_reserved_column_collision_errors() {
        let valid_schema = Arc::new(Schema::new(vec![Field::new("id", DataType::Int64, false)]));
        let colliding_run_id = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int64, false),
            Field::new("_unbak_run_id", DataType::Utf8, false),
        ]));
        let colliding_ts = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int64, false),
            Field::new("_unbak_extracted_at", DataType::Int64, false),
        ]));
        let transform = DestinationMetadataTransform::new("run-collide", 42);

        let valid_out = transform
            .output_schema(&valid_schema)
            .expect("valid schema");
        assert!(transform.output_schema(&colliding_run_id).is_err());
        assert!(
            transform
                .apply(RecordBatch::new_empty(colliding_ts))
                .is_err()
        );

        let valid_out_again = transform
            .output_schema(&valid_schema)
            .expect("valid schema still works");
        assert!(Arc::ptr_eq(&valid_out, &valid_out_again));
    }

    #[test]
    fn destination_metadata_transform_handles_different_schemas_and_clone() {
        fn assert_send_sync_clone_debug<T: Send + Sync + Clone + fmt::Debug>() {}
        assert_send_sync_clone_debug::<DestinationMetadataTransform>();

        let schema_a = Arc::new(Schema::new(vec![Field::new("a", DataType::Int64, false)]));
        let schema_b = Arc::new(Schema::new(vec![
            Field::new("b1", DataType::Utf8, true),
            Field::new("b2", DataType::Int64, false),
        ]));
        let transform = DestinationMetadataTransform::new("run-multi-schema", 77);

        let out_a = transform
            .apply(
                RecordBatch::try_new(
                    Arc::clone(&schema_a),
                    vec![Arc::new(Int64Array::from(vec![1]))],
                )
                .expect("batch a"),
            )
            .expect("apply a");
        assert_eq!(out_a.num_columns(), 3);
        assert_eq!(out_a.schema().field(0).name(), "a");
        assert_metadata_columns(&out_a, "run-multi-schema", 77);

        let out_b = transform
            .apply(
                RecordBatch::try_new(
                    Arc::clone(&schema_b),
                    vec![
                        Arc::new(StringArray::from(vec![Some("v")])),
                        Arc::new(Int64Array::from(vec![2])),
                    ],
                )
                .expect("batch b"),
            )
            .expect("apply b");
        assert_eq!(out_b.num_columns(), 4);
        assert_eq!(out_b.schema().field(0).name(), "b1");
        assert_metadata_columns(&out_b, "run-multi-schema", 77);

        let cloned = transform.clone();
        let cloned_schema_b = cloned
            .output_schema(&schema_b)
            .expect("cloned output schema");
        assert_eq!(cloned_schema_b.as_ref(), out_b.schema_ref().as_ref());
        assert!(!Arc::ptr_eq(&cloned_schema_b, out_b.schema_ref()));
        assert!(format!("{cloned:?}").contains("DestinationMetadataTransform"));
    }

    #[test]
    fn destination_metadata_transform_is_safe_under_concurrent_threads() {
        let schema = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int64, false),
            Field::new("label", DataType::Utf8, true),
        ]));
        let extracted_at_us: i64 = 1_766_956_800_555_666;
        let transform = Arc::new(DestinationMetadataTransform::new(
            "run-concurrent",
            extracted_at_us,
        ));
        let thread_count = 4;
        let barrier = Arc::new(std::sync::Barrier::new(thread_count));
        let sizes = [0usize, 7, 128, 1_024, 64, 512, 16, 0];

        let handles: Vec<_> = (0..thread_count)
            .map(|tid| {
                let schema = Arc::clone(&schema);
                let transform = Arc::clone(&transform);
                let barrier = Arc::clone(&barrier);
                std::thread::spawn(move || {
                    barrier.wait();
                    for round in 0..8 {
                        let row_count = sizes[(tid + round) % sizes.len()];
                        let batch = if row_count == 0 {
                            RecordBatch::new_empty(Arc::clone(&schema))
                        } else {
                            make_metadata_test_batch(&schema, row_count)
                        };
                        let out = transform.apply(batch).expect("concurrent apply");
                        assert_eq!(out.num_rows(), row_count);
                        assert_metadata_columns(&out, "run-concurrent", extracted_at_us);
                    }
                })
            })
            .collect();

        for handle in handles {
            handle.join().expect("worker thread panicked");
        }
    }

    fn make_simple_compiled_plan(
        table: TableId,
        columns: Vec<(&str, LogicalType)>,
    ) -> CompiledPolicyPlan {
        let output_columns: Vec<CompiledColumnPlan> = columns
            .iter()
            .map(|(name, logical_type)| CompiledColumnPlan {
                name: (*name).to_owned(),
                output_name: (*name).to_owned(),
                source_type: logical_type.clone(),
                output_type: logical_type.clone(),
                nullable: false,
                classification: ClassificationLabel::Public,
                rule: ColumnRule::Keep,
                entity_type: None,
                entity_key_column: None,
                link_group: None,
                consistency_key_column: None,
            })
            .collect();
        let evaluation_order: Vec<usize> = (0..output_columns.len()).collect();
        let col_names: Vec<String> = columns.iter().map(|(name, _)| (*name).to_owned()).collect();
        let selection = Selection {
            table: table.clone(),
            projection: Projection::new(col_names).expect("projection"),
            row_predicate: None,
        };
        let table_plan = CompiledTablePlan {
            policy_id: "pol-meta-test".to_owned(),
            policy_version: 1,
            environment: EnvironmentTag::LowerEnv,
            table: table.clone(),
            mode: TableMode::DeIdentify,
            selection,
            output_columns,
            evaluation_order,
            hidden_columns: Vec::new(),
            exclude_predicates: Vec::new(),
            conditional_rules: Vec::new(),
            entity_binding: None,
            required_key_refs: BTreeSet::new(),
            primary_key: vec![columns[0].0.to_owned()],
            incremental: None,
            watermark_column_type: None,
            where_filter: None,
        };
        let mut tables = BTreeMap::new();
        tables.insert(table.clone(), table_plan);
        CompiledPolicyPlan {
            policy_id: "pol-meta-test".to_owned(),
            policy_version: 1,
            environment: EnvironmentTag::LowerEnv,
            tables,
            waves: vec![unbak_policy::ExecutionWave {
                index: 0,
                tables: vec![unbak_policy::TableExecutionStep {
                    table,
                    mode: TableMode::DeIdentify,
                    role: SubsetTableRole::Full,
                    key_scan_only: false,
                    emit_key_sets: Vec::new(),
                    emit_aggregates: Vec::new(),
                    import_aggregates: Vec::new(),
                }],
            }],
            fk_inheritance: BTreeMap::new(),
        }
    }

    #[tokio::test]
    async fn validate_wave_steps_destination_metadata_toggle_and_collision_rejection() {
        let table = TableId::new("dbo", "invoices");
        let plan = make_simple_compiled_plan(
            table.clone(),
            vec![("id", LogicalType::Int64), ("amount", LogicalType::Int64)],
        );
        let key_store = Arc::new(KeptKeyStore::in_temp_dir(1024 * 1024).expect("key store"));
        let agg_store = Arc::new(AggregateStore::in_temp_dir(1024 * 1024).expect("agg store"));
        let transforms = BTreeMap::new();

        let extracted_at_us = 1_766_956_800_000_000;

        // 1. Default off: schema stays unchanged and no DestinationMetadataTransform is pushed.
        let steps_off = validate_wave_steps(
            &plan,
            &plan.waves[0],
            &transforms,
            &key_store,
            &agg_store,
            None,
            false,
            ("run-meta-00", extracted_at_us),
            false,
            None,
            None,
        )
        .await
        .expect("validate off");
        assert_eq!(steps_off.len(), 1);
        match &steps_off[0] {
            ValidatedWaveStep::DeIdentify {
                target_schema,
                transforms,
                ..
            } => {
                assert_eq!(target_schema.arrow_schema.fields().len(), 2);
                assert!(transforms.is_empty());
            }
            _ => panic!("expected DeIdentify step"),
        }

        // 2. Opt-in enabled: schema gains _unbak_run_id and _unbak_extracted_at, and transform chain emits them.
        let steps_on = validate_wave_steps(
            &plan,
            &plan.waves[0],
            &transforms,
            &key_store,
            &agg_store,
            None,
            true,
            ("run-meta-01", extracted_at_us),
            false,
            None,
            None,
        )
        .await
        .expect("validate on");
        assert_eq!(steps_on.len(), 1);
        match &steps_on[0] {
            ValidatedWaveStep::DeIdentify {
                target_schema,
                transforms,
                ..
            } => {
                assert_eq!(target_schema.arrow_schema.fields().len(), 4);
                assert_eq!(target_schema.arrow_schema.field(2).name(), "_unbak_run_id");
                assert_eq!(
                    target_schema.arrow_schema.field(3).name(),
                    "_unbak_extracted_at"
                );
                assert_eq!(transforms.len(), 1);
                assert_eq!(transforms[0].name(), "destination_metadata");
            }
            _ => panic!("expected DeIdentify step"),
        }

        // 3. Collision rejection: source table already exporting _unbak_run_id or _unbak_extracted_at
        //    must fail with WorkerError::InvalidConfig.
        for reserved in DESTINATION_METADATA_COLUMNS {
            let colliding_plan = make_simple_compiled_plan(
                table.clone(),
                vec![("id", LogicalType::Int64), (reserved, LogicalType::Utf8)],
            );
            let res = validate_wave_steps(
                &colliding_plan,
                &colliding_plan.waves[0],
                &transforms,
                &key_store,
                &agg_store,
                None,
                true,
                ("run-meta-02", extracted_at_us),
                false,
                None,
                None,
            )
            .await;
            let Err(err) = res else {
                panic!("colliding column `{reserved}` must be rejected");
            };
            assert!(
                matches!(err, WorkerError::InvalidConfig(ref msg) if msg.contains(reserved)),
                "expected InvalidConfig mentioning `{reserved}`, got {err:?}"
            );
        }
    }

    #[tokio::test]
    async fn validate_wave_steps_full_refresh_append_sets_write_mode_and_attaches_metadata() {
        let table = TableId::new("public", "audit_snapshots");
        let mut plan = make_simple_compiled_plan(
            table.clone(),
            vec![
                ("snapshot_id", LogicalType::Int64),
                ("region", LogicalType::Utf8),
            ],
        );
        plan.tables.get_mut(&table).expect("table plan").mode = TableMode::FullRefreshAppend;
        plan.waves[0].tables[0].mode = TableMode::FullRefreshAppend;

        let key_store = Arc::new(KeptKeyStore::in_temp_dir(1024 * 1024).expect("key store"));
        let agg_store = Arc::new(AggregateStore::in_temp_dir(1024 * 1024).expect("agg store"));
        let transforms = BTreeMap::new();
        let extracted_at_us = 1_766_956_800_000_000;

        // Even when pipeline-level include_destination_metadata_columns is false,
        // TableMode::FullRefreshAppend must attach _unbak_run_id and _unbak_extracted_at
        // and set write_mode_override = Some(WriteMode::FullRefreshAppend).
        let steps = validate_wave_steps(
            &plan,
            &plan.waves[0],
            &transforms,
            &key_store,
            &agg_store,
            None,
            false,
            ("run-fra-01", extracted_at_us),
            false,
            None,
            None,
        )
        .await
        .expect("validate full_refresh_append");
        assert_eq!(steps.len(), 1);
        match &steps[0] {
            ValidatedWaveStep::DeIdentify {
                mode,
                selection,
                target_schema,
                write_mode_override,
                transforms,
                incremental,
                ..
            } => {
                assert_eq!(*mode, TableMode::FullRefreshAppend);
                assert_eq!(*write_mode_override, Some(WriteMode::FullRefreshAppend));
                assert!(selection.row_predicate.is_none());
                assert!(incremental.is_none());
                assert_eq!(target_schema.arrow_schema.fields().len(), 4);
                assert_eq!(target_schema.arrow_schema.field(2).name(), "_unbak_run_id");
                assert_eq!(
                    target_schema.arrow_schema.field(3).name(),
                    "_unbak_extracted_at"
                );
                assert_eq!(transforms.len(), 1);
                assert_eq!(transforms[0].name(), "destination_metadata");
            }
            _ => panic!("expected DeIdentify step for FullRefreshAppend"),
        }

        // Collision rejection: FullRefreshAppend must reject source schemas exporting reserved columns
        // even when include_destination_metadata_columns is false.
        for reserved in DESTINATION_METADATA_COLUMNS {
            let mut colliding_plan = make_simple_compiled_plan(
                table.clone(),
                vec![
                    ("snapshot_id", LogicalType::Int64),
                    (reserved, LogicalType::Utf8),
                ],
            );
            colliding_plan
                .tables
                .get_mut(&table)
                .expect("table plan")
                .mode = TableMode::FullRefreshAppend;
            colliding_plan.waves[0].tables[0].mode = TableMode::FullRefreshAppend;

            let res = validate_wave_steps(
                &colliding_plan,
                &colliding_plan.waves[0],
                &transforms,
                &key_store,
                &agg_store,
                None,
                false,
                ("run-fra-02", extracted_at_us),
                false,
                None,
                None,
            )
            .await;
            let Err(err) = res else {
                panic!("colliding column `{reserved}` must be rejected in FullRefreshAppend");
            };
            assert!(
                matches!(err, WorkerError::InvalidConfig(ref msg) if msg.contains(reserved)),
                "expected InvalidConfig mentioning `{reserved}`, got {err:?}"
            );
        }
    }
}
