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
use std::sync::{Arc, Mutex};

use arrow_array::builder::BooleanBuilder;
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
use tokio::task::JoinSet;
use tokio_util::sync::CancellationToken;
use unbak_core::{
    BudgetPermit, ByteBudget, CommitInfo, Ctx, Error, Partition, PartitionWrite, Selection, Sink,
    Source, StageHandle, TableId, TargetSchema, Transform, WriteMode,
};
use unbak_policy::{
    CompiledPolicyPlan, CompiledTablePlan, ForeignKeyFilter, KeySetExport, KeySetId, RowPredicate,
    SubsetTableRole, TableMode,
};
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::error::{Result, WorkerError};
use crate::lineage::PartitionExecutionReport;
use crate::runner::{WorkerConfig, WorkerRunner};

/// Default in-memory byte budget for [`KeptKeyStore`] before spilling sorted keyed-digest chunks
/// to disk (16 MiB).
pub const DEFAULT_KEPT_KEY_MEMORY_BUDGET: usize = 16 * 1024 * 1024;

/// Fixed width in bytes of each per-run keyed HMAC-SHA256 key digest stored in RAM and on disk.
const KEY_DIGEST_BYTES: usize = 32;

/// Page size in bytes for sparse fence-key indexing and coalesced positional reads (4 KiB).
const SPILL_PAGE_BYTES: usize = 4096;

/// Number of 32-byte key digests stored per 4 KiB page.
const DIGESTS_PER_PAGE: usize = SPILL_PAGE_BYTES / KEY_DIGEST_BYTES;

/// Maximum number of sorted files merged in one streaming k-way merge pass to stay well below
/// OS open file-descriptor limits.
const MAX_MERGE_FAN_IN: usize = 256;

/// Domain separation prefix mixed into every kept-key HMAC-SHA256 digest.
const KEPT_KEY_HMAC_DOMAIN: &[u8] = b"unbak-kept-key-v1\0";

type KeyDigest = [u8; KEY_DIGEST_BYTES];
type HmacSha256 = Hmac<Sha256>;

/// Safe, stateless positional read wrapper around a read-only [`File`].
///
/// Uses lock-free `pread` (`FileExt::read_exact_at`) on Unix and a mutex-guarded `seek` +
/// `read_exact` fallback on non-Unix targets while preserving `#![forbid(unsafe_code)]`.
#[derive(Debug)]
struct PositionalFile {
    #[cfg(unix)]
    file: File,
    #[cfg(not(unix))]
    file: Mutex<File>,
}

impl PositionalFile {
    fn open_read_only(path: &Path) -> std::io::Result<Self> {
        let file = File::open(path)?;
        Ok(Self {
            #[cfg(unix)]
            file,
            #[cfg(not(unix))]
            file: Mutex::new(file),
        })
    }

    fn read_exact_at(&self, offset: u64, buf: &mut [u8]) -> std::io::Result<()> {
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
        let mid = lo + (hi - lo) / 2;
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
        let mid = lo + (hi - lo) / 2;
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

fn create_private_spill_file(path: &Path) -> std::io::Result<File> {
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        opts.mode(0o600);
    }
    opts.open(path)
}

/// On-disk sorted, deduplicated fixed-width 32-byte keyed-HMAC digest chunk enabling O(log N)
/// lock-free positional binary search with zero plaintext PK/FK values on disk (ADR 0008).
#[derive(Debug)]
struct SpillChunk {
    path: PathBuf,
    file: Arc<PositionalFile>,
    count: u64,
}

impl SpillChunk {
    fn write_sorted(path: PathBuf, digests: &mut Vec<KeyDigest>) -> std::io::Result<Self> {
        digests.sort_unstable();
        digests.dedup();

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

        Ok(Self {
            path,
            file: read_file,
            count: u64::try_from(digests.len()).unwrap_or(0),
        })
    }

    fn contains(&self, target: &KeyDigest) -> std::io::Result<bool> {
        positional_binary_search(&self.file, self.count, target)
    }
}

#[derive(Debug)]
struct SealedSpilledFile {
    path: PathBuf,
    file: Arc<PositionalFile>,
    count: u64,
    fence_index: Option<Vec<KeyDigest>>,
    page_reads: AtomicU64,
}

impl SealedSpilledFile {
    fn contains_batch(&self, hashed: &[Option<KeyDigest>]) -> std::io::Result<Vec<bool>> {
        let mut results = vec![false; hashed.len()];
        if self.count == 0 {
            return Ok(results);
        }

        if let Some(ref fence_keys) = self.fence_index {
            let mut pending: Vec<(usize, usize, KeyDigest)> = Vec::new();
            for (row_idx, opt_digest) in hashed.iter().enumerate() {
                let Some(digest) = opt_digest else {
                    continue;
                };
                let pos = fence_keys.partition_point(|k| k <= digest);
                if pos == 0 {
                    continue;
                }
                let page_idx = pos - 1;
                if fence_keys.get(page_idx) == Some(digest) {
                    results[row_idx] = true;
                    continue;
                }
                pending.push((page_idx, row_idx, *digest));
            }

            pending.sort_unstable_by_key(|(page_idx, _, _)| *page_idx);

            let mut page_buf = [0_u8; SPILL_PAGE_BYTES];
            let digests_per_page_u64 = u64::try_from(DIGESTS_PER_PAGE).unwrap_or(128);
            let digest_bytes_u64 = u64::try_from(KEY_DIGEST_BYTES).unwrap_or(32);

            let mut cursor = 0usize;
            while cursor < pending.len() {
                let page_idx = pending[cursor].0;
                let mut end = cursor + 1;
                while end < pending.len() && pending[end].0 == page_idx {
                    end += 1;
                }

                let page_idx_u64 = u64::try_from(page_idx).map_err(|_| {
                    std::io::Error::new(std::io::ErrorKind::InvalidData, "page index overflow")
                })?;
                let page_start_record =
                    page_idx_u64
                        .checked_mul(digests_per_page_u64)
                        .ok_or_else(|| {
                            std::io::Error::new(
                                std::io::ErrorKind::InvalidData,
                                "page record offset overflow",
                            )
                        })?;
                let records_in_page_u64 = self
                    .count
                    .saturating_sub(page_start_record)
                    .min(digests_per_page_u64);
                let records_in_page = usize::try_from(records_in_page_u64).unwrap_or(0);
                if records_in_page > 0 {
                    let bytes_to_read =
                        records_in_page
                            .checked_mul(KEY_DIGEST_BYTES)
                            .ok_or_else(|| {
                                std::io::Error::new(
                                    std::io::ErrorKind::InvalidData,
                                    "page byte length overflow",
                                )
                            })?;
                    let byte_offset =
                        page_start_record
                            .checked_mul(digest_bytes_u64)
                            .ok_or_else(|| {
                                std::io::Error::new(
                                    std::io::ErrorKind::InvalidData,
                                    "page byte offset overflow",
                                )
                            })?;
                    self.file
                        .read_exact_at(byte_offset, &mut page_buf[..bytes_to_read])?;
                    self.page_reads.fetch_add(1, Ordering::Relaxed);

                    for &(_, row_idx, ref digest) in &pending[cursor..end] {
                        if binary_search_page(&page_buf[..bytes_to_read], records_in_page, digest) {
                            results[row_idx] = true;
                        }
                    }
                }

                cursor = end;
            }
            return Ok(results);
        }

        // Unindexed fallback (e.g. tiny ByteBudget): deduplicate queries within the batch and
        // run lock-free positional binary search on the single merged file.
        let mut pending: Vec<(KeyDigest, usize)> = Vec::new();
        for (row_idx, opt_digest) in hashed.iter().enumerate() {
            if let Some(digest) = opt_digest {
                pending.push((*digest, row_idx));
            }
        }
        pending.sort_unstable_by_key(|a| a.0);

        let mut cursor = 0usize;
        while cursor < pending.len() {
            let digest = pending[cursor].0;
            let mut end = cursor + 1;
            while end < pending.len() && pending[end].0 == digest {
                end += 1;
            }
            let found = positional_binary_search(&self.file, self.count, &digest)?;
            if found {
                for &(_, row_idx) in &pending[cursor..end] {
                    results[row_idx] = true;
                }
            }
            cursor = end;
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
    spilled: Vec<Arc<SpillChunk>>,
}

impl MutableBucket {
    fn in_memory_bytes(&self) -> usize {
        self.permit.as_ref().map_or(0, BudgetPermit::bytes)
    }
}

enum BucketState {
    Mutable(MutableBucket),
    Sealed {
        sealed: Arc<SealedKeySet>,
        permit: Option<BudgetPermit>,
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

fn merge_sorted_streams(out_path: &Path, mut sources: Vec<MergeSource>) -> std::io::Result<u64> {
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

    let mut last_written: Option<KeyDigest> = None;
    let mut written_count: u64 = 0;

    while let Some(Reverse((digest, src_idx))) = heap.pop() {
        if last_written != Some(digest) {
            if let Err(err) = writer.write_all(&digest) {
                drop(writer);
                let _ = fs::remove_file(out_path);
                return Err(err);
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
    Ok(written_count)
}

fn build_fence_index(
    budget: &ByteBudget,
    file: &PositionalFile,
    count: u64,
) -> unbak_core::Result<(Option<Vec<KeyDigest>>, Option<BudgetPermit>)> {
    if count == 0 {
        return Ok((None, None));
    }
    let digests_per_page_u64 = u64::try_from(DIGESTS_PER_PAGE).unwrap_or(128);
    let num_pages_u64 = count.div_ceil(digests_per_page_u64);
    let Ok(num_pages) = usize::try_from(num_pages_u64) else {
        return Ok((None, None));
    };
    let Some(index_bytes) = num_pages.checked_mul(KEY_DIGEST_BYTES) else {
        return Ok((None, None));
    };
    // Keep at least one digest of headroom in the budget so downstream waves can insert keys
    // without being starved by sealed fence indexes.
    let max_index_bytes = budget.capacity().saturating_sub(KEY_DIGEST_BYTES);
    if index_bytes == 0
        || index_bytes > max_index_bytes
        || budget.available() < index_bytes.saturating_add(KEY_DIGEST_BYTES)
    {
        return Ok((None, None));
    }
    let Some(permit) = budget.try_acquire(index_bytes)? else {
        return Ok((None, None));
    };

    let mut fence_keys = Vec::with_capacity(num_pages);
    let page_bytes_u64 = u64::try_from(SPILL_PAGE_BYTES).unwrap_or(4096);
    let mut buf = [0_u8; KEY_DIGEST_BYTES];
    for page_idx in 0..num_pages {
        let page_idx_u64 =
            u64::try_from(page_idx).map_err(|_| Error::bug("fence index page_idx overflow"))?;
        let offset = page_idx_u64
            .checked_mul(page_bytes_u64)
            .ok_or_else(|| Error::bug("fence index offset overflow"))?;
        file.read_exact_at(offset, &mut buf).map_err(|err| {
            Error::transient(
                "kept_key_fence_index",
                format!("failed to read fence key for page {page_idx}: {err}"),
            )
        })?;
        fence_keys.push(buf);
    }

    Ok((Some(fence_keys), Some(permit)))
}

struct KeptKeyStoreInner {
    spill_count: u64,
    buckets: BTreeMap<KeySetId, BucketState>,
}

/// [`ByteBudget`]-bounded kept-key store that hashes every encoded PK/FK tuple with a per-run
/// random 256-bit HMAC-SHA256 key (`Zeroizing<[u8; 32]>`) and spills sorted 32-byte digest chunks
/// to a private temporary directory (never writing plaintext PHI/PK/FK bytes to disk; ADR 0008).
pub struct KeptKeyStore {
    hmac_key: Zeroizing<[u8; KEY_DIGEST_BYTES]>,
    spill_dir: PathBuf,
    budget: Arc<ByteBudget>,
    spill_seq: AtomicU64,
    inner: Mutex<KeptKeyStoreInner>,
}

impl fmt::Debug for KeptKeyStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("KeptKeyStore")
            .field("hmac_key", &"<redacted>")
            .field("spill_dir", &self.spill_dir)
            .field("budget", &self.budget)
            .field("spill_count", &self.spill_count())
            .finish()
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
            hmac_key,
            spill_dir,
            budget,
            spill_seq: AtomicU64::new(0),
            inner: Mutex::new(KeptKeyStoreInner {
                spill_count: 0,
                buckets: BTreeMap::new(),
            }),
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

    fn hash_key(&self, encoded_key: &[u8]) -> unbak_core::Result<KeyDigest> {
        let mut mac = <HmacSha256 as KeyInit>::new_from_slice(&*self.hmac_key)
            .map_err(|_| Error::bug("HMAC-SHA256 key initialization failed"))?;
        mac.update(KEPT_KEY_HMAC_DOMAIN);
        mac.update(encoded_key);
        let out = mac.finalize().into_bytes();
        let mut digest = [0_u8; KEY_DIGEST_BYTES];
        digest.copy_from_slice(&out);
        Ok(digest)
    }

    /// Insert a batch of encoded keys into `key_set`, hashing each key with the per-run HMAC key
    /// and spilling sorted digest chunks to disk whenever [`ByteBudget`] reservations are full.
    ///
    /// # Errors
    /// Returns [`unbak_core::Error`] on lock poisoning, budget exhaustion, or spill I/O failure.
    pub fn insert_batch(&self, key_set: &KeySetId, keys: Vec<Vec<u8>>) -> unbak_core::Result<()> {
        if keys.is_empty() {
            return Ok(());
        }
        let mut digests = Vec::with_capacity(keys.len());
        for key in &keys {
            digests.push(self.hash_key(key)?);
        }
        drop(keys);

        let mut guard = self
            .inner
            .lock()
            .map_err(|_| Error::bug("kept-key store lock poisoned"))?;
        if matches!(guard.buckets.get(key_set), Some(BucketState::Sealed { .. })) {
            return Err(Error::bug(format!(
                "cannot insert into already-sealed kept-key set `{}` ({:?})",
                key_set.source_table, key_set.columns
            )));
        }
        for digest in digests {
            let already_present = match guard.buckets.get(key_set) {
                Some(BucketState::Mutable(b)) => b.in_memory.contains(&digest),
                Some(BucketState::Sealed { .. }) => {
                    return Err(Error::bug(format!(
                        "cannot insert into already-sealed kept-key set `{}` ({:?})",
                        key_set.source_table, key_set.columns
                    )));
                }
                None => false,
            };
            if already_present {
                continue;
            }
            let permit = loop {
                if let Some(permit) = self.budget.try_acquire(KEY_DIGEST_BYTES)? {
                    break permit;
                }
                if !spill_largest_bucket(&self.spill_dir, &self.spill_seq, &mut guard)? {
                    return Err(Error::BudgetExceeded {
                        requested: KEY_DIGEST_BYTES,
                        capacity: self.budget.capacity(),
                    });
                }
            };
            let entry = guard.buckets.entry(key_set.clone()).or_default();
            let BucketState::Mutable(bucket) = entry else {
                return Err(Error::bug(format!(
                    "cannot insert into already-sealed kept-key set `{}` ({:?})",
                    key_set.source_table, key_set.columns
                )));
            };
            if bucket.in_memory.insert(digest) {
                match &mut bucket.permit {
                    Some(existing) => existing.merge(permit)?,
                    None => bucket.permit = Some(permit),
                }
            }
        }
        Ok(())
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

            match guard.buckets.get(key_set) {
                Some(BucketState::Sealed { .. }) => return Ok(()),
                None => {
                    guard.buckets.insert(
                        key_set.clone(),
                        BucketState::Sealed {
                            sealed: Arc::new(SealedKeySet::Empty),
                            permit: None,
                        },
                    );
                    return Ok(());
                }
                Some(BucketState::Mutable(_)) => {}
            }

            let Some(BucketState::Mutable(bucket)) = guard.buckets.remove(key_set) else {
                return Err(Error::bug("expected mutable bucket during seal_key_set"));
            };

            if bucket.spilled.is_empty() {
                let sealed = if bucket.in_memory.is_empty() {
                    drop(bucket.permit);
                    BucketState::Sealed {
                        sealed: Arc::new(SealedKeySet::Empty),
                        permit: None,
                    }
                } else {
                    BucketState::Sealed {
                        sealed: Arc::new(SealedKeySet::InMemory(bucket.in_memory)),
                        permit: bucket.permit,
                    }
                };
                guard.buckets.insert(key_set.clone(), sealed);
                return Ok(());
            }

            bucket
        };

        // Single already-sorted chunk with no remaining in-memory keys: adopt directly without
        // rewriting the file, building any sparse fence index outside the store mutex.
        if bucket.spilled.len() == 1 && bucket.in_memory.is_empty() {
            drop(bucket.permit);
            let Some(chunk) = bucket.spilled.pop() else {
                return Err(Error::bug("expected single spill chunk"));
            };
            let count = chunk.count;
            let path = chunk.path.clone();
            let file = Arc::clone(&chunk.file);
            drop(chunk);

            let sealed_state = if count == 0 {
                let _ = fs::remove_file(&path);
                BucketState::Sealed {
                    sealed: Arc::new(SealedKeySet::Empty),
                    permit: None,
                }
            } else {
                let (fence_index, index_permit) = build_fence_index(&self.budget, &file, count)?;
                BucketState::Sealed {
                    sealed: Arc::new(SealedKeySet::Spilled(SealedSpilledFile {
                        path,
                        file,
                        count,
                        fence_index,
                        page_reads: AtomicU64::new(0),
                    })),
                    permit: index_permit,
                }
            };

            let mut guard = self
                .inner
                .lock()
                .map_err(|_| Error::bug("kept-key store lock poisoned"))?;
            guard.buckets.insert(key_set.clone(), sealed_state);
            return Ok(());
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
        drop(bucket.spilled);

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
                merge_sorted_streams(&tmp_path, sources).map_err(|err| {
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
        let total_count = merge_sorted_streams(&sealed_path, sources).map_err(|err| {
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
            let _ = fs::remove_file(&sealed_path);
            BucketState::Sealed {
                sealed: Arc::new(SealedKeySet::Empty),
                permit: None,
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
            let (fence_index, index_permit) =
                build_fence_index(&self.budget, &read_file, total_count)?;
            BucketState::Sealed {
                sealed: Arc::new(SealedKeySet::Spilled(SealedSpilledFile {
                    path: sealed_path,
                    file: read_file,
                    count: total_count,
                    fence_index,
                    page_reads: AtomicU64::new(0),
                })),
                permit: index_permit,
            }
        };

        let mut guard = self
            .inner
            .lock()
            .map_err(|_| Error::bug("kept-key store lock poisoned"))?;
        guard.buckets.insert(key_set.clone(), sealed_state);
        Ok(())
    }

    /// Check membership for a batch of optional encoded keys against `key_set`.
    ///
    /// Entries with `None` (SQL NULL key columns) evaluate to `false`.
    ///
    /// Releases the internal store lock before issuing any disk I/O so concurrent workers scale
    /// across CPU cores on both sealed and unsealed spilled key sets.
    ///
    /// # Errors
    /// Returns [`unbak_core::Error`] on lock poisoning or spill I/O failure.
    pub fn contains_batch(
        &self,
        key_set: &KeySetId,
        keys: &[Option<Vec<u8>>],
    ) -> unbak_core::Result<Vec<bool>> {
        let mut hashed = Vec::with_capacity(keys.len());
        for opt_key in keys {
            match opt_key.as_deref() {
                Some(key) => hashed.push(Some(self.hash_key(key)?)),
                None => hashed.push(None),
            }
        }

        enum LookupSnapshot {
            Missing,
            Sealed(Arc<SealedKeySet>),
            Unsealed {
                results: Vec<bool>,
                chunks: Vec<Arc<SpillChunk>>,
            },
        }

        let snapshot = {
            let guard = self
                .inner
                .lock()
                .map_err(|_| Error::bug("kept-key store lock poisoned"))?;
            match guard.buckets.get(key_set) {
                None => LookupSnapshot::Missing,
                Some(BucketState::Sealed { sealed, .. }) => {
                    LookupSnapshot::Sealed(Arc::clone(sealed))
                }
                Some(BucketState::Mutable(bucket)) => {
                    let mut results = vec![false; hashed.len()];
                    let mut any_unresolved = false;
                    for (idx, opt_digest) in hashed.iter().enumerate() {
                        if let Some(digest) = opt_digest {
                            if bucket.in_memory.contains(digest) {
                                results[idx] = true;
                            } else {
                                any_unresolved = true;
                            }
                        }
                    }
                    let chunks = if any_unresolved && !bucket.spilled.is_empty() {
                        bucket.spilled.clone()
                    } else {
                        Vec::new()
                    };
                    LookupSnapshot::Unsealed { results, chunks }
                }
            }
        };

        match snapshot {
            LookupSnapshot::Missing => Ok(vec![false; hashed.len()]),
            LookupSnapshot::Sealed(sealed) => sealed.contains_batch(&hashed).map_err(|err| {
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
                for (idx, opt_digest) in hashed.iter().enumerate() {
                    if results[idx] {
                        continue;
                    }
                    let Some(digest) = opt_digest else {
                        continue;
                    };
                    for chunk in &chunks {
                        if chunk.contains(digest).map_err(|err| {
                            Error::transient(
                                "kept_key_spill_read",
                                format!("spill lookup failed: {err}"),
                            )
                        })? {
                            results[idx] = true;
                            break;
                        }
                    }
                }
                Ok(results)
            }
        }
    }

    /// Number of disk spill chunks written so far (useful for observability and testing).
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
        match self.inner.get_mut() {
            Ok(inner) => inner.buckets.clear(),
            Err(poisoned) => poisoned.into_inner().buckets.clear(),
        }
        let _ = fs::remove_dir_all(&self.spill_dir);
    }
}

fn spill_largest_bucket(
    spill_dir: &Path,
    spill_seq: &AtomicU64,
    inner: &mut KeptKeyStoreInner,
) -> unbak_core::Result<bool> {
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
        let mut digests: Vec<KeyDigest> = bucket.in_memory.drain().collect();
        let held_permit = bucket.permit.take();

        let chunk = SpillChunk::write_sorted(spill_path, &mut digests).map_err(|err| {
            Error::transient(
                "kept_key_spill_write",
                format!("failed to spill kept-key chunk: {err}"),
            )
        })?;
        drop(digests);
        drop(held_permit);
        bucket.spilled.push(Arc::new(chunk));
        inner.spill_count = inner.spill_count.saturating_add(1);
        return Ok(true);
    }

    // 2. Next, spill the largest sealed in-memory bucket to a single sorted file.
    let target_sealed_mem = inner
        .buckets
        .iter()
        .filter_map(|(k, state)| match state {
            BucketState::Sealed {
                sealed,
                permit: Some(permit),
            } if matches!(sealed.as_ref(), SealedKeySet::InMemory(_)) => Some((k, permit.bytes())),
            _ => None,
        })
        .max_by_key(|(_, bytes)| *bytes)
        .map(|(k, _)| k.clone());

    if let Some(bucket_id) = target_sealed_mem {
        let seq = spill_seq.fetch_add(1, Ordering::Relaxed).saturating_add(1);
        let spill_path = spill_dir.join(format!("sealed-{seq:06}.bin"));

        let Some(BucketState::Sealed { sealed, permit }) = inner.buckets.get_mut(&bucket_id) else {
            return Err(Error::bug("selected sealed spill bucket missing"));
        };
        let SealedKeySet::InMemory(ref set) = *sealed.as_ref() else {
            return Err(Error::bug("expected in-memory sealed bucket"));
        };
        let mut digests: Vec<KeyDigest> = set.iter().copied().collect();
        let chunk = SpillChunk::write_sorted(spill_path, &mut digests).map_err(|err| {
            Error::transient(
                "kept_key_spill_write",
                format!("failed to spill sealed kept-key bucket: {err}"),
            )
        })?;
        drop(digests);
        *sealed = Arc::new(SealedKeySet::Spilled(SealedSpilledFile {
            path: chunk.path,
            file: chunk.file,
            count: chunk.count,
            fence_index: None,
            page_reads: AtomicU64::new(0),
        }));
        let _ = permit.take();
        inner.spill_count = inner.spill_count.saturating_add(1);
        return Ok(true);
    }

    // 3. Last resort: drop the largest sealed fence-key index to reclaim budget permits.
    let target_fence = inner
        .buckets
        .iter()
        .filter_map(|(k, state)| match state {
            BucketState::Sealed {
                sealed,
                permit: Some(permit),
            } if matches!(
                sealed.as_ref(),
                SealedKeySet::Spilled(SealedSpilledFile {
                    fence_index: Some(_),
                    ..
                })
            ) =>
            {
                Some((k, permit.bytes()))
            }
            _ => None,
        })
        .max_by_key(|(_, bytes)| *bytes)
        .map(|(k, _)| k.clone());

    if let Some(bucket_id) = target_fence {
        let Some(BucketState::Sealed { sealed, permit }) = inner.buckets.get_mut(&bucket_id) else {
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
            page_reads: AtomicU64::new(spilled.page_reads.load(Ordering::Relaxed)),
        }));
        let _ = permit.take();
        return Ok(true);
    }

    Ok(false)
}

/// Encode a tuple of columns at `row_idx` into a canonical byte key.
/// Returns `Ok(None)` if any column in `col_indices` is `NULL` at `row_idx`.
fn encode_row_key(
    batch: &RecordBatch,
    col_indices: &[usize],
    row_idx: usize,
) -> unbak_core::Result<Option<Vec<u8>>> {
    let mut buf = Vec::with_capacity(col_indices.len().saturating_mul(12));
    for &col_idx in col_indices {
        let arr = batch.column(col_idx);
        if arr.is_null(row_idx) {
            return Ok(None);
        }
        encode_scalar(arr.as_ref(), row_idx, &mut buf)?;
    }
    Ok(Some(buf))
}

fn encode_scalar(arr: &dyn Array, row_idx: usize, out: &mut Vec<u8>) -> unbak_core::Result<()> {
    match arr.data_type() {
        DataType::Int8 => {
            let v = arr
                .as_any()
                .downcast_ref::<Int8Array>()
                .ok_or_else(|| Error::bug("expected Int8Array"))?
                .value(row_idx);
            out.push(1);
            out.extend_from_slice(&i128::from(v).to_le_bytes());
        }
        DataType::Int16 => {
            let v = arr
                .as_any()
                .downcast_ref::<Int16Array>()
                .ok_or_else(|| Error::bug("expected Int16Array"))?
                .value(row_idx);
            out.push(1);
            out.extend_from_slice(&i128::from(v).to_le_bytes());
        }
        DataType::Int32 => {
            let v = arr
                .as_any()
                .downcast_ref::<Int32Array>()
                .ok_or_else(|| Error::bug("expected Int32Array"))?
                .value(row_idx);
            out.push(1);
            out.extend_from_slice(&i128::from(v).to_le_bytes());
        }
        DataType::Int64 => {
            let v = arr
                .as_any()
                .downcast_ref::<Int64Array>()
                .ok_or_else(|| Error::bug("expected Int64Array"))?
                .value(row_idx);
            out.push(1);
            out.extend_from_slice(&i128::from(v).to_le_bytes());
        }
        DataType::UInt8 => {
            let v = arr
                .as_any()
                .downcast_ref::<UInt8Array>()
                .ok_or_else(|| Error::bug("expected UInt8Array"))?
                .value(row_idx);
            out.push(2);
            out.extend_from_slice(&u128::from(v).to_le_bytes());
        }
        DataType::UInt16 => {
            let v = arr
                .as_any()
                .downcast_ref::<UInt16Array>()
                .ok_or_else(|| Error::bug("expected UInt16Array"))?
                .value(row_idx);
            out.push(2);
            out.extend_from_slice(&u128::from(v).to_le_bytes());
        }
        DataType::UInt32 => {
            let v = arr
                .as_any()
                .downcast_ref::<UInt32Array>()
                .ok_or_else(|| Error::bug("expected UInt32Array"))?
                .value(row_idx);
            out.push(2);
            out.extend_from_slice(&u128::from(v).to_le_bytes());
        }
        DataType::UInt64 => {
            let v = arr
                .as_any()
                .downcast_ref::<UInt64Array>()
                .ok_or_else(|| Error::bug("expected UInt64Array"))?
                .value(row_idx);
            out.push(2);
            out.extend_from_slice(&u128::from(v).to_le_bytes());
        }
        DataType::Utf8 => {
            let s = arr
                .as_any()
                .downcast_ref::<StringArray>()
                .ok_or_else(|| Error::bug("expected StringArray"))?
                .value(row_idx)
                .as_bytes();
            let len =
                u32::try_from(s.len()).map_err(|_| Error::data("subset_key", "key too long"))?;
            out.push(3);
            out.extend_from_slice(&len.to_le_bytes());
            out.extend_from_slice(s);
        }
        DataType::LargeUtf8 => {
            let s = arr
                .as_any()
                .downcast_ref::<LargeStringArray>()
                .ok_or_else(|| Error::bug("expected LargeStringArray"))?
                .value(row_idx)
                .as_bytes();
            let len =
                u32::try_from(s.len()).map_err(|_| Error::data("subset_key", "key too long"))?;
            out.push(3);
            out.extend_from_slice(&len.to_le_bytes());
            out.extend_from_slice(s);
        }
        DataType::Binary => {
            let b = arr
                .as_any()
                .downcast_ref::<BinaryArray>()
                .ok_or_else(|| Error::bug("expected BinaryArray"))?
                .value(row_idx);
            let len =
                u32::try_from(b.len()).map_err(|_| Error::data("subset_key", "key too long"))?;
            out.push(4);
            out.extend_from_slice(&len.to_le_bytes());
            out.extend_from_slice(b);
        }
        DataType::LargeBinary => {
            let b = arr
                .as_any()
                .downcast_ref::<LargeBinaryArray>()
                .ok_or_else(|| Error::bug("expected LargeBinaryArray"))?
                .value(row_idx);
            let len =
                u32::try_from(b.len()).map_err(|_| Error::data("subset_key", "key too long"))?;
            out.push(4);
            out.extend_from_slice(&len.to_le_bytes());
            out.extend_from_slice(b);
        }
        DataType::FixedSizeBinary(_) => {
            let b = arr
                .as_any()
                .downcast_ref::<FixedSizeBinaryArray>()
                .ok_or_else(|| Error::bug("expected FixedSizeBinaryArray"))?
                .value(row_idx);
            let len =
                u32::try_from(b.len()).map_err(|_| Error::data("subset_key", "key too long"))?;
            out.push(4);
            out.extend_from_slice(&len.to_le_bytes());
            out.extend_from_slice(b);
        }
        DataType::Boolean => {
            let v = arr
                .as_any()
                .downcast_ref::<BooleanArray>()
                .ok_or_else(|| Error::bug("expected BooleanArray"))?
                .value(row_idx);
            out.push(5);
            out.push(u8::from(v));
        }
        DataType::Date32 => {
            let v = arr
                .as_any()
                .downcast_ref::<Date32Array>()
                .ok_or_else(|| Error::bug("expected Date32Array"))?
                .value(row_idx);
            out.push(6);
            out.extend_from_slice(&v.to_le_bytes());
        }
        DataType::Date64 => {
            let v = arr
                .as_any()
                .downcast_ref::<Date64Array>()
                .ok_or_else(|| Error::bug("expected Date64Array"))?
                .value(row_idx);
            out.push(7);
            out.extend_from_slice(&v.to_le_bytes());
        }
        DataType::Decimal128(_, _) => {
            let v = arr
                .as_any()
                .downcast_ref::<Decimal128Array>()
                .ok_or_else(|| Error::bug("expected Decimal128Array"))?
                .value(row_idx);
            out.push(8);
            out.extend_from_slice(&v.to_le_bytes());
        }
        DataType::Float32 => {
            let v = arr
                .as_any()
                .downcast_ref::<Float32Array>()
                .ok_or_else(|| Error::bug("expected Float32Array"))?
                .value(row_idx);
            out.push(9);
            out.extend_from_slice(&v.to_bits().to_le_bytes());
        }
        DataType::Float64 => {
            let v = arr
                .as_any()
                .downcast_ref::<Float64Array>()
                .ok_or_else(|| Error::bug("expected Float64Array"))?
                .value(row_idx);
            out.push(10);
            out.extend_from_slice(&v.to_bits().to_le_bytes());
        }
        DataType::Timestamp(unit, _) => {
            let v: i64 = match unit {
                TimeUnit::Second => arr
                    .as_any()
                    .downcast_ref::<TimestampSecondArray>()
                    .ok_or_else(|| Error::bug("expected TimestampSecondArray"))?
                    .value(row_idx),
                TimeUnit::Millisecond => arr
                    .as_any()
                    .downcast_ref::<TimestampMillisecondArray>()
                    .ok_or_else(|| Error::bug("expected TimestampMillisecondArray"))?
                    .value(row_idx),
                TimeUnit::Microsecond => arr
                    .as_any()
                    .downcast_ref::<TimestampMicrosecondArray>()
                    .ok_or_else(|| Error::bug("expected TimestampMicrosecondArray"))?
                    .value(row_idx),
                TimeUnit::Nanosecond => arr
                    .as_any()
                    .downcast_ref::<TimestampNanosecondArray>()
                    .ok_or_else(|| Error::bug("expected TimestampNanosecondArray"))?
                    .value(row_idx),
            };
            out.push(11);
            out.extend_from_slice(&v.to_le_bytes());
        }
        other => {
            return Err(Error::data(
                "subset_key",
                format!("unsupported key column Arrow data type: {other:?}"),
            ));
        }
    }
    Ok(())
}

fn resolve_col_indices(schema: &SchemaRef, columns: &[String]) -> unbak_core::Result<Vec<usize>> {
    let mut indices = Vec::with_capacity(columns.len());
    for name in columns {
        let idx = schema
            .index_of(name)
            .map_err(|_| Error::data("subset_key", format!("missing key column `{name}`")))?;
        indices.push(idx);
    }
    Ok(indices)
}

fn evaluate_exclusions(
    batch: &RecordBatch,
    exclude_predicates: &[RowPredicate],
) -> unbak_core::Result<Vec<bool>> {
    let n = batch.num_rows();
    let mut keep = vec![true; n];
    for pred in exclude_predicates {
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

fn export_kept_keys(
    batch: &RecordBatch,
    exports: &[KeySetExport],
    store: &KeptKeyStore,
) -> unbak_core::Result<()> {
    if batch.num_rows() == 0 || exports.is_empty() {
        return Ok(());
    }
    let schema = batch.schema();
    for export in exports {
        let indices = resolve_col_indices(&schema, &export.id.columns)?;
        let mut keys = Vec::with_capacity(batch.num_rows());
        for row_idx in 0..batch.num_rows() {
            if let Some(key) = encode_row_key(batch, &indices, row_idx)? {
                keys.push(key);
            }
        }
        store.insert_batch(&export.id, keys)?;
    }
    Ok(())
}

fn filter_batch_by_vec(batch: &RecordBatch, keep: &[bool]) -> unbak_core::Result<RecordBatch> {
    let mut builder = BooleanBuilder::with_capacity(keep.len());
    for &flag in keep {
        builder.append_value(flag);
    }
    let mask = builder.finish();
    filter_record_batch(batch, &mask).map_err(|err| Error::arrow("subset_filter", &err))
}

/// Deterministic root-table percentage sampling transform that records kept keys into
/// [`KeptKeyStore`] before downstream de-identification strips hidden helper columns.
pub struct RootSampleTransform {
    table: TableId,
    sample_percent: u8,
    seed_ref: String,
    key_columns: Vec<String>,
    root_predicate: Option<RowPredicate>,
    exclude_predicates: Vec<RowPredicate>,
    emit_key_sets: Vec<KeySetExport>,
    key_store: Arc<KeptKeyStore>,
}

impl RootSampleTransform {
    /// Construct a new [`RootSampleTransform`].
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        table: TableId,
        sample_percent: u8,
        seed_ref: String,
        key_columns: Vec<String>,
        root_predicate: Option<RowPredicate>,
        exclude_predicates: Vec<RowPredicate>,
        emit_key_sets: Vec<KeySetExport>,
        key_store: Arc<KeptKeyStore>,
    ) -> Self {
        Self {
            table,
            sample_percent,
            seed_ref,
            key_columns,
            root_predicate,
            exclude_predicates,
            emit_key_sets,
            key_store,
        }
    }

    fn row_in_sample(&self, key_bytes: &[u8]) -> bool {
        if self.sample_percent >= 100 {
            return true;
        }
        let mut hasher = Sha256::new();
        hasher.update(b"unbak-subset-v1\0");
        hasher.update(self.seed_ref.as_bytes());
        hasher.update(b"\0");
        hasher.update(self.table.to_string().as_bytes());
        hasher.update(b"\0");
        hasher.update(key_bytes);
        let digest = hasher.finalize();
        let mut prefix = [0_u8; 8];
        prefix.copy_from_slice(&digest[..8]);
        let bucket = u64::from_le_bytes(prefix) % 100;
        bucket < u64::from(self.sample_percent)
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
        let mut keep = evaluate_exclusions(&batch, &self.exclude_predicates)?;

        if let Some(ref pred) = self.root_predicate {
            let pred_mask = pred
                .evaluate_mask(&batch)
                .map_err(|err| Error::data("subset_root_predicate", err.to_string()))?;
            for (i, slot) in keep.iter_mut().enumerate() {
                if *slot && (pred_mask.is_null(i) || !pred_mask.value(i)) {
                    *slot = false;
                }
            }
        }

        if self.sample_percent < 100 {
            let schema = batch.schema();
            let key_indices = resolve_col_indices(&schema, &self.key_columns)?;
            for (row_idx, slot) in keep.iter_mut().enumerate() {
                if !*slot {
                    continue;
                }
                let encoded = encode_row_key(&batch, &key_indices, row_idx)?;
                let Some(key_bytes) = encoded else {
                    *slot = false;
                    continue;
                };
                if !self.row_in_sample(&key_bytes) {
                    *slot = false;
                }
            }
        }

        let filtered = if keep.iter().all(|&b| b) && keep.len() == n {
            batch
        } else {
            filter_batch_by_vec(&batch, &keep)?
        };

        export_kept_keys(&filtered, &self.emit_key_sets, &self.key_store)?;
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
    emit_key_sets: Vec<KeySetExport>,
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
            emit_key_sets,
            key_store,
        }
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
        let mut keep = evaluate_exclusions(&batch, &self.exclude_predicates)?;
        let schema = batch.schema();

        if !self.filters.is_empty() {
            let mut fk_keep = match self.combine_mode {
                FilterCombineMode::All => vec![true; n],
                FilterCombineMode::Any => vec![false; n],
            };

            for filter in &self.filters {
                let indices = resolve_col_indices(&schema, &filter.local_columns)?;
                let mut encoded_keys = Vec::with_capacity(n);
                for (row_idx, &kept) in keep.iter().enumerate() {
                    if kept {
                        encoded_keys.push(encode_row_key(&batch, &indices, row_idx)?);
                    } else {
                        encoded_keys.push(None);
                    }
                }
                let matches = self
                    .key_store
                    .contains_batch(&filter.referenced_key_set, &encoded_keys)?;
                for (slot, matched) in fk_keep.iter_mut().zip(matches) {
                    match self.combine_mode {
                        FilterCombineMode::All => *slot &= matched,
                        FilterCombineMode::Any => *slot |= matched,
                    }
                }
            }

            for (slot, fk_ok) in keep.iter_mut().zip(fk_keep) {
                *slot &= fk_ok;
            }
        }

        let filtered = if keep.iter().all(|&b| b) {
            batch
        } else {
            filter_batch_by_vec(&batch, &keep)?
        };

        export_kept_keys(&filtered, &self.emit_key_sets, &self.key_store)?;
        Ok(filtered)
    }
}

/// Execution report for one table within a multi-table [`CompiledPolicyPlan`] run.
#[derive(Debug, Clone)]
pub struct TableExecutionReport {
    /// Table identifier.
    pub table: TableId,
    /// Execution mode (`DeIdentify` or `Truncate`).
    pub mode: TableMode,
    /// Wave index in which this table executed.
    pub wave_index: usize,
    /// Sink commit metadata.
    pub commit_info: CommitInfo,
    /// Per-partition execution reports (empty for `Truncate` tables).
    pub partition_reports: Vec<PartitionExecutionReport>,
}

/// Execution report for a complete multi-table [`CompiledPolicyPlan`] run.
#[derive(Debug, Clone)]
pub struct MultiTableExecutionReport {
    /// Per-table execution reports keyed by [`TableId`].
    pub table_reports: BTreeMap<TableId, TableExecutionReport>,
    /// Ordered topological waves as executed.
    pub wave_order: Vec<Vec<TableId>>,
    /// Number of kept-key disk spills performed during the run.
    pub kept_key_spills: u64,
}

enum ValidatedWaveStep {
    Truncate {
        table: TableId,
        target_schema: TargetSchema,
    },
    DeIdentify {
        table: TableId,
        selection: Selection,
        target_schema: TargetSchema,
        transforms: Arc<Vec<Arc<dyn Transform>>>,
        emit_key_sets: Vec<KeySetId>,
    },
}

struct PreparedDeIdentifyTable {
    table: TableId,
    stage: StageHandle,
    transforms: Arc<Vec<Arc<dyn Transform>>>,
    emit_key_sets: Vec<KeySetId>,
    partitions: Vec<Partition>,
}

enum PrepareStepOutcome {
    Truncated(TableExecutionReport),
    DeIdentify {
        step_idx: usize,
        prepared: PreparedDeIdentifyTable,
    },
}

struct WaveTableContext {
    stage: StageHandle,
    transforms: Arc<Vec<Arc<dyn Transform>>>,
}

struct WavePartitionTask {
    table_idx: usize,
    partition: Partition,
}

fn validate_wave_steps(
    plan: &CompiledPolicyPlan,
    wave: &unbak_policy::ExecutionWave,
    table_transforms: &BTreeMap<TableId, Vec<Arc<dyn Transform>>>,
    key_store: &Arc<KeptKeyStore>,
) -> Result<Vec<ValidatedWaveStep>> {
    let mut validated = Vec::with_capacity(wave.tables.len());
    for step in &wave.tables {
        let table_plan = plan.tables.get(&step.table).ok_or_else(|| {
            WorkerError::InvalidConfig(format!(
                "compiled policy plan missing table `{}`",
                step.table
            ))
        })?;
        let output_schema = table_plan
            .output_schema()
            .map_err(|err| WorkerError::Core(Error::data("output_schema", err.to_string())))?;
        let target_schema = TargetSchema {
            table: step.table.clone(),
            arrow_schema: output_schema,
            primary_key: Vec::new(),
        };

        if step.mode == TableMode::Truncate {
            validated.push(ValidatedWaveStep::Truncate {
                table: step.table.clone(),
                target_schema,
            });
            continue;
        }

        let mut chain: Vec<Arc<dyn Transform>> = Vec::new();
        match &step.role {
            SubsetTableRole::Root {
                sample_percent,
                seed_ref,
                key_columns,
                root_predicate,
            } => {
                chain.push(Arc::new(RootSampleTransform::new(
                    step.table.clone(),
                    *sample_percent,
                    seed_ref.clone(),
                    key_columns.clone(),
                    root_predicate.clone(),
                    table_plan.exclude_predicates.clone(),
                    step.emit_key_sets.clone(),
                    Arc::clone(key_store),
                )));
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
            SubsetTableRole::Full | SubsetTableRole::Truncate => {}
        }

        if let Some(extra) = table_transforms.get(&step.table) {
            chain.extend(extra.iter().cloned());
        }

        verify_transform_chain_strips_hidden_columns(
            &step.table,
            table_plan,
            &target_schema.arrow_schema,
            &chain,
        )?;

        validated.push(ValidatedWaveStep::DeIdentify {
            table: step.table.clone(),
            selection: table_plan.selection.clone(),
            target_schema,
            transforms: Arc::new(chain),
            emit_key_sets: step.emit_key_sets.iter().map(|e| e.id.clone()).collect(),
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

#[allow(clippy::too_many_arguments)]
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
            loop {
                if task_ctx.is_cancelled() {
                    return Err(WorkerError::Core(Error::Cancelled));
                }
                let next_step = {
                    let mut guard = queue.lock().map_err(|_| {
                        WorkerError::TaskJoin("wave prepare queue lock poisoned".to_owned())
                    })?;
                    guard.pop_front()
                };
                let Some((step_idx, step)) = next_step else {
                    break;
                };

                match step {
                    ValidatedWaveStep::Truncate {
                        table,
                        target_schema,
                    } => {
                        let stage = sink.prepare(&task_ctx, &target_schema, write_mode).await?;
                        {
                            let mut guard = uncommitted_stages.lock().map_err(|_| {
                                WorkerError::TaskJoin("uncommitted stages lock poisoned".to_owned())
                            })?;
                            guard.insert(table.clone(), stage.clone());
                        }
                        if task_ctx.is_cancelled() {
                            return Err(WorkerError::Core(Error::Cancelled));
                        }
                        let commit_info = sink.commit(&task_ctx, stage, Vec::new()).await?;
                        {
                            let mut guard = uncommitted_stages.lock().map_err(|_| {
                                WorkerError::TaskJoin("uncommitted stages lock poisoned".to_owned())
                            })?;
                            guard.remove(&table);
                        }
                        outcomes.push(PrepareStepOutcome::Truncated(TableExecutionReport {
                            table,
                            mode: TableMode::Truncate,
                            wave_index,
                            commit_info,
                            partition_reports: Vec::new(),
                        }));
                    }
                    ValidatedWaveStep::DeIdentify {
                        table,
                        selection,
                        target_schema,
                        transforms,
                        emit_key_sets,
                    } => {
                        let read_plan = source.plan(&task_ctx, &selection).await?;
                        if task_ctx.is_cancelled() {
                            return Err(WorkerError::Core(Error::Cancelled));
                        }
                        let stage = sink.prepare(&task_ctx, &target_schema, write_mode).await?;
                        {
                            let mut guard = uncommitted_stages.lock().map_err(|_| {
                                WorkerError::TaskJoin("uncommitted stages lock poisoned".to_owned())
                            })?;
                            guard.insert(table.clone(), stage.clone());
                        }
                        if task_ctx.is_cancelled() {
                            return Err(WorkerError::Core(Error::Cancelled));
                        }
                        outcomes.push(PrepareStepOutcome::DeIdentify {
                            step_idx,
                            prepared: PreparedDeIdentifyTable {
                                table,
                                stage,
                                transforms,
                                emit_key_sets,
                                partitions: read_plan.partitions,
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
    while let Some(joined) = join_set.join_next().await {
        match joined {
            Ok(Ok(outcomes)) => {
                for outcome in outcomes {
                    match outcome {
                        PrepareStepOutcome::Truncated(report) => truncated_reports.push(report),
                        PrepareStepOutcome::DeIdentify { step_idx, prepared } => {
                            prepared_indexed.push((step_idx, prepared));
                        }
                    }
                }
            }
            Ok(Err(err)) => {
                cancel_and_abort_wave(ctx, wave_cancel, &mut join_set, sink, uncommitted_stages)
                    .await;
                return Err(err);
            }
            Err(join_err) => {
                cancel_and_abort_wave(ctx, wave_cancel, &mut join_set, sink, uncommitted_stages)
                    .await;
                return Err(WorkerError::TaskJoin(join_err.to_string()));
            }
        }
    }

    // Preserve canonical `wave.tables` order for downstream scheduling and reporting.
    prepared_indexed.sort_by_key(|(step_idx, _)| *step_idx);
    let prepared_tables = prepared_indexed
        .into_iter()
        .map(|(_, prepared)| prepared)
        .collect();
    Ok((truncated_reports, prepared_tables))
}

#[allow(clippy::too_many_arguments)]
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
            loop {
                if worker_ctx.is_cancelled() {
                    return Err(WorkerError::Core(Error::Cancelled));
                }
                let next_task = {
                    let mut guard = queue.lock().map_err(|_| {
                        WorkerError::TaskJoin("wave partition queue lock poisoned".to_owned())
                    })?;
                    guard.pop_front()
                };
                let Some(task) = next_task else {
                    break;
                };
                let WaveTableContext { stage, transforms } = &table_contexts[task.table_idx];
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
            }
            Ok(local_reports)
        });
    }

    while let Some(joined) = join_set.join_next().await {
        match joined {
            Ok(Ok(worker_reports)) => {
                for (table_idx, report) in worker_reports {
                    reports_by_table[table_idx].push(report);
                }
            }
            Ok(Err(err)) => {
                cancel_and_abort_wave(ctx, wave_cancel, &mut join_set, sink, uncommitted_stages)
                    .await;
                return Err(err);
            }
            Err(join_err) => {
                cancel_and_abort_wave(ctx, wave_cancel, &mut join_set, sink, uncommitted_stages)
                    .await;
                return Err(WorkerError::TaskJoin(join_err.to_string()));
            }
        }
    }

    for reports in &mut reports_by_table {
        reports.sort_by_key(|r| r.write.partition_id);
    }

    Ok(reports_by_table)
}

#[allow(clippy::too_many_arguments)]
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
) -> Result<(Vec<TableExecutionReport>, BTreeSet<KeySetId>)> {
    let mut exported_key_sets = BTreeSet::new();
    let mut commit_jobs = VecDeque::with_capacity(prepared_tables.len());
    for (table, partition_reports) in prepared_tables.into_iter().zip(reports_by_table) {
        exported_key_sets.extend(table.emit_key_sets);
        let writes: Vec<PartitionWrite> =
            partition_reports.iter().map(|r| r.write.clone()).collect();
        commit_jobs.push_back((table.table, table.stage, writes, partition_reports));
    }

    if commit_jobs.is_empty() {
        return Ok((Vec::new(), exported_key_sets));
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

        join_set.spawn(async move {
            let mut committed = Vec::new();
            loop {
                if task_ctx.is_cancelled() {
                    return Err(WorkerError::Core(Error::Cancelled));
                }
                let next_job = {
                    let mut guard = queue.lock().map_err(|_| {
                        WorkerError::TaskJoin("wave commit queue lock poisoned".to_owned())
                    })?;
                    guard.pop_front()
                };
                let Some((table, stage, writes, partition_reports)) = next_job else {
                    break;
                };
                let commit_info = sink.commit(&task_ctx, stage, writes).await?;
                {
                    let mut guard = uncommitted_stages.lock().map_err(|_| {
                        WorkerError::TaskJoin("uncommitted stages lock poisoned".to_owned())
                    })?;
                    guard.remove(&table);
                }
                committed.push(TableExecutionReport {
                    table,
                    mode: TableMode::DeIdentify,
                    wave_index,
                    commit_info,
                    partition_reports,
                });
            }
            Ok(committed)
        });
    }

    let mut committed_reports = Vec::new();
    while let Some(joined) = join_set.join_next().await {
        match joined {
            Ok(Ok(mut reports)) => committed_reports.append(&mut reports),
            Ok(Err(err)) => {
                cancel_and_abort_wave(ctx, wave_cancel, &mut join_set, sink, uncommitted_stages)
                    .await;
                return Err(err);
            }
            Err(join_err) => {
                cancel_and_abort_wave(ctx, wave_cancel, &mut join_set, sink, uncommitted_stages)
                    .await;
                return Err(WorkerError::TaskJoin(join_err.to_string()));
            }
        }
    }

    Ok((committed_reports, exported_key_sets))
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
            loop {
                if cancel.is_cancelled() {
                    return Err(WorkerError::Core(Error::Cancelled));
                }
                let next_key_set = {
                    let mut guard = queue.lock().map_err(|_| {
                        WorkerError::TaskJoin("wave seal queue lock poisoned".to_owned())
                    })?;
                    guard.pop_front()
                };
                let Some(key_set) = next_key_set else {
                    break;
                };
                store.seal_key_set(&key_set)?;
            }
            Ok(())
        });
    }

    while let Some(joined) = join_set.join_next().await {
        match joined {
            Ok(Ok(())) => {}
            Ok(Err(err)) => {
                cancel_and_abort_wave(ctx, wave_cancel, &mut join_set, sink, uncommitted_stages)
                    .await;
                return Err(err);
            }
            Err(join_err) => {
                cancel_and_abort_wave(ctx, wave_cancel, &mut join_set, sink, uncommitted_stages)
                    .await;
                return Err(WorkerError::Core(Error::transient(
                    "kept_key_seal_join",
                    format!("key-set sealing task failed: {join_err}"),
                )));
            }
        }
    }

    Ok(())
}

impl WorkerRunner {
    /// Execute a compiled multi-table [`CompiledPolicyPlan`] in topological wave order.
    ///
    /// - Tables in [`TableMode::Truncate`] skip `source.plan` and `source.read` entirely,
    ///   preparing the sink with the exact compiled Arrow output schema and committing zero rows.
    /// - Independent tables within each [`unbak_policy::ExecutionWave`] overlap planning, sink
    ///   preparation, truncate commits, partition execution, table commits, and key-set sealing
    ///   across a shared bounded pool of `worker_count` workers while preserving deterministic
    ///   `PartitionId` commit ordering (ADR 0010).
    /// - Root and dependent tables execute wave-by-wave, passing compact kept-key sets through a
    ///   memory-bounded, disk-spilling [`KeptKeyStore`].
    ///
    /// # Errors
    /// Returns [`WorkerError`] on configuration, source, transform, spill, or sink failure.
    #[allow(clippy::too_many_arguments)]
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
        if worker_count == 0 {
            return Err(WorkerError::InvalidConfig(
                "worker_count must be >= 1".to_owned(),
            ));
        }

        let key_store = Arc::new(KeptKeyStore::in_temp_dir(kept_key_memory_budget_bytes)?);
        let mut table_reports = BTreeMap::new();
        let mut wave_order = Vec::with_capacity(plan.waves.len());

        for wave in &plan.waves {
            if ctx.is_cancelled() {
                return Err(WorkerError::Core(Error::Cancelled));
            }

            let wave_tables: Vec<TableId> =
                wave.tables.iter().map(|step| step.table.clone()).collect();
            let validated_steps = validate_wave_steps(plan, wave, table_transforms, &key_store)?;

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

            let (committed_reports, exported_key_sets) = commit_wave_tables(
                ctx,
                &wave_ctx,
                &wave_cancel,
                wave.index,
                worker_count,
                &sink,
                prepared_tables,
                reports_by_table,
                &uncommitted_stages,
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

            wave_order.push(wave_tables);
        }

        let kept_key_spills = key_store.spill_count();
        Ok(MultiTableExecutionReport {
            table_reports,
            wave_order,
            kept_key_spills,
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
            store.insert_batch(&key_set, keys.clone()).expect("insert");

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
                    !raw.windows(10).any(|w| w == b"MRN-CANARY"),
                    "plaintext PK canary leaked into spill file {path:?}"
                );
                assert!(
                    !raw.windows(9).any(|w| w == b"987654321"),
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
            let matched = store
                .contains_batch(&key_set, &lookups)
                .expect("contains_batch");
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
            selection: Selection::new(table.clone(), proj),
            output_columns: vec![CompiledColumnPlan {
                name: "order_id".to_owned(),
                source_type: LogicalType::Int64,
                output_type: LogicalType::Int64,
                nullable: false,
                classification: ClassificationLabel::Public,
                rule: ColumnRule::Keep,
                entity_type: None,
                entity_key_column: None,
            }],
            hidden_columns: vec!["hidden_customer_id".to_owned()],
            exclude_predicates: vec![],
            conditional_rules: vec![],
            entity_binding: None,
            required_key_refs: std::collections::BTreeSet::new(),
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
                    spilled.fence_index.as_ref().map(Vec::len),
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

            store.insert_batch(&key_set, keys).expect("insert");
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
                !raw.windows(8).any(|w| w == b"MRN-SEAL"),
                "plaintext PK canary leaked into compacted spill file"
            );

            let mut lookups: Vec<Option<Vec<u8>>> = (0..20)
                .map(|i| Some(format!("MRN-SEAL-{i:06}").into_bytes()))
                .collect();
            lookups.push(Some(canary));
            lookups.push(Some(b"MRN-ABSENT-000000".to_vec()));
            lookups.push(None);

            let matched = store
                .contains_batch(&key_set, &lookups)
                .expect("contains_batch");
            let mut expected = vec![true; 21];
            expected.push(false);
            expected.push(false);
            assert_eq!(matched, expected);

            // Inserting into a sealed key set must return a clear bug error rather than silently
            // losing keys.
            let insert_err = store
                .insert_batch(&key_set, vec![b"MRN-LATE-000001".to_vec()])
                .expect_err("insert_batch after seal must fail");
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
            store.insert_batch(&key_set, keys).expect("insert");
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

            let matched = store
                .contains_batch(&key_set, &lookups)
                .expect("contains_batch");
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
            let rep_matched = store
                .contains_batch(&key_set, &repeated)
                .expect("repeated contains_batch");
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
            store.insert_batch(&key_set_a, keys_a).expect("insert a");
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
            store.insert_batch(&key_set_b, keys_b).expect("insert b");
            store.seal_key_set(&key_set_b).expect("seal b");
            assert!(budget.stats().in_use <= 64);

            let lookups_a: Vec<Option<Vec<u8>>> = (0..220)
                .map(|i| Some(format!("CUST-{i:06}").into_bytes()))
                .collect();
            let res_a = store
                .contains_batch(&key_set_a, &lookups_a)
                .expect("contains a");
            assert!(res_a[..200].iter().all(|&b| b));
            assert!(res_a[200..].iter().all(|&b| !b));

            let lookups_b: Vec<Option<Vec<u8>>> = (0..15)
                .map(|i| Some(format!("ORD-{i:06}").into_bytes()))
                .collect();
            let res_b = store
                .contains_batch(&key_set_b, &lookups_b)
                .expect("contains b");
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
        store.insert_batch(&key_set, keys).expect("insert");
        assert!(store.spill_count() > 0);

        let lookups: Arc<Vec<Option<Vec<u8>>>> = Arc::new(
            (0..1200)
                .map(|i| {
                    if i % 100 == 99 {
                        None
                    } else {
                        Some(format!("EVT-{i:06}").into_bytes())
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
                    .contains_batch(&key_set, &lookups)
                    .expect("unsealed contains_batch")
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
                    .contains_batch(&key_set, &lookups)
                    .expect("sealed contains_batch")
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
            let res = store
                .contains_batch(&empty_ks, &[Some(b"any".to_vec()), None])
                .expect("contains missing");
            assert_eq!(res, vec![false, false]);

            // Insert 2 keys (64B, no spill yet) into key_set_a and seal it while in-memory.
            let ks_a = KeySetId {
                source_table: TableId::new("dbo", "small_a"),
                columns: vec!["id".to_owned()],
            };
            store
                .insert_batch(&ks_a, vec![b"A-1".to_vec(), b"A-2".to_vec()])
                .expect("insert a");
            assert_eq!(store.spill_count(), 0);
            store.seal_key_set(&ks_a).expect("seal a");

            // Now insert into ks_b under the same 64B budget: must evict sealed ks_a to disk
            // rather than failing with BudgetExceeded.
            let ks_b = KeySetId {
                source_table: TableId::new("dbo", "small_b"),
                columns: vec!["id".to_owned()],
            };
            store
                .insert_batch(
                    &ks_b,
                    vec![b"B-1".to_vec(), b"B-2".to_vec(), b"B-3".to_vec()],
                )
                .expect("insert b");
            assert!(store.spill_count() > 0);
            assert!(budget.stats().in_use <= 64);

            assert_eq!(
                store
                    .contains_batch(
                        &ks_a,
                        &[
                            Some(b"A-1".to_vec()),
                            Some(b"A-2".to_vec()),
                            Some(b"A-3".to_vec())
                        ]
                    )
                    .expect("contains a"),
                vec![true, true, false]
            );
            assert_eq!(
                store
                    .contains_batch(
                        &ks_b,
                        &[
                            Some(b"B-1".to_vec()),
                            Some(b"B-3".to_vec()),
                            Some(b"B-9".to_vec())
                        ]
                    )
                    .expect("contains b"),
                vec![true, true, false]
            );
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
                store.insert_batch(ks, batch).expect("insert_batch");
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
                let hits = store.contains_batch(ks, &queries).expect("contains_batch");
                assert!(hits[..64].iter().all(|&b| b));
                assert!(!hits[64]);
                assert!(!hits[65]);
            }
        }
        assert_eq!(budget.stats().in_use, 0);
    }
}
