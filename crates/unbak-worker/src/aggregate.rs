//! [`ByteBudget`]-bounded, disk-spilling cross-table sum accumulator ([`AggregateStore`]) and
//! Arrow transforms ([`AggregateAccumulatingTransform`], [`AggregateInjectTransform`]) for
//! wave-based [`unbak_policy::ColumnRule::CrossTableSum`] execution.

use std::cmp::Reverse;
use std::collections::{BTreeMap, BinaryHeap};
use std::fmt;
use std::fs::{self, DirBuilder, File};
use std::io::{BufReader, BufWriter, Read, Write};
#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, RwLock};

use arrow_array::builder::{
    Decimal128Builder, Float32Builder, Float64Builder, Int8Builder, Int16Builder, Int32Builder,
    Int64Builder, UInt8Builder, UInt16Builder, UInt32Builder, UInt64Builder,
};
use arrow_array::{
    Array, ArrayRef, Decimal128Array, Float32Array, Float64Array, Int8Array, Int16Array,
    Int32Array, Int64Array, RecordBatch, UInt8Array, UInt16Array, UInt32Array, UInt64Array,
};
use arrow_schema::{DataType, SchemaRef};
use hmac::{Hmac, KeyInit, Mac};
use sha2::Sha256;
use unbak_core::{BudgetPermit, ByteBudget, Error, Transform};
use unbak_policy::{
    AggregateExport, AggregateId, AggregateImport, EmptyGroupFallback, RowPredicate,
};
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::error::{Result, WorkerError};
use crate::subset::{
    BatchKeyEncoder, BoundPredicateList, KeyDigest, PositionalFile, create_private_spill_file,
    evaluate_exclusions, filter_batch_by_vec, resolve_col_indices,
};

/// Default in-memory byte budget for [`AggregateStore`] before spilling sorted `(KeyDigest, sum)`
/// partitions to disk (16 MiB).
pub const DEFAULT_AGGREGATE_MEMORY_BUDGET: usize = 16 * 1024 * 1024;

/// Fixed byte size of one on-disk and budgeted in-memory aggregate record:
/// `[32 bytes KeyDigest][1 byte kind][1 byte scale][6 bytes padding][16 bytes payload][8 bytes count]`.
pub const AGGREGATE_ENTRY_BYTES: usize = 64;

const KEY_DIGEST_BYTES: usize = 32;
/// Page size in bytes for sparse fence-key indexing and coalesced positional reads (4 KiB).
const SPILL_PAGE_BYTES: usize = 4096;
/// Number of 64-byte aggregate records stored per 4 KiB page.
const ENTRIES_PER_PAGE: usize = SPILL_PAGE_BYTES / AGGREGATE_ENTRY_BYTES;
const MAX_MERGE_FAN_IN: usize = 256;
const AGGREGATE_HMAC_DOMAIN: &[u8] = b"unbak-aggregate-v1\0";
const MAX_DECIMAL128_SCALE: u8 = 38;

type HmacSha256 = Hmac<Sha256>;

/// Running partial or sealed sum for one parent key tuple.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum AggregateAccum {
    /// Exact scaled integer / `Decimal128` accumulator (`sum * 10^(-scale)`).
    Exact {
        /// Exact unscaled sum.
        sum: i128,
        /// Fixed-point decimal scale (`0` for integers, `s` for `Decimal128(_, s)`).
        scale: i8,
        /// Count of non-null child rows accumulated for this key.
        non_null_count: u64,
    },
    /// Floating-point accumulator for `Float32` / `Float64` child columns.
    Float {
        /// Running finite floating-point sum.
        sum: f64,
        /// Count of non-null child rows accumulated for this key.
        non_null_count: u64,
    },
}

impl AggregateAccum {
    fn checked_merge(self, rhs: Self, context: &'static str) -> unbak_core::Result<Self> {
        match (self, rhs) {
            (
                Self::Exact {
                    sum: a,
                    scale: sa,
                    non_null_count: ca,
                },
                Self::Exact {
                    sum: b,
                    scale: sb,
                    non_null_count: cb,
                },
            ) => {
                if sa != sb {
                    return Err(Error::data(
                        context,
                        format!("incompatible aggregate decimal scales ({sa} vs {sb})"),
                    ));
                }
                let sum = a
                    .checked_add(b)
                    .ok_or_else(|| Error::data(context, "cross-table sum integer overflow"))?;
                let non_null_count = ca.saturating_add(cb);
                Ok(Self::Exact {
                    sum,
                    scale: sa,
                    non_null_count,
                })
            }
            (
                Self::Float {
                    sum: a,
                    non_null_count: ca,
                },
                Self::Float {
                    sum: b,
                    non_null_count: cb,
                },
            ) => {
                let sum = a + b;
                if !sum.is_finite() {
                    return Err(Error::data(
                        context,
                        "cross-table sum floating-point overflow",
                    ));
                }
                Ok(Self::Float {
                    sum,
                    non_null_count: ca.saturating_add(cb),
                })
            }
            _ => Err(Error::data(
                context,
                "incompatible exact and floating-point aggregate accumulators",
            )),
        }
    }

    fn encode_record(digest: &KeyDigest, accum: Self) -> [u8; AGGREGATE_ENTRY_BYTES] {
        let mut buf = [0_u8; AGGREGATE_ENTRY_BYTES];
        buf[0..KEY_DIGEST_BYTES].copy_from_slice(digest);
        match accum {
            Self::Exact {
                sum,
                scale,
                non_null_count,
            } => {
                buf[32] = 0;
                buf[33] = scale.to_le_bytes()[0];
                buf[40..56].copy_from_slice(&sum.to_le_bytes());
                buf[56..64].copy_from_slice(&non_null_count.to_le_bytes());
            }
            Self::Float {
                sum,
                non_null_count,
            } => {
                buf[32] = 1;
                buf[40..48].copy_from_slice(&sum.to_le_bytes());
                buf[56..64].copy_from_slice(&non_null_count.to_le_bytes());
            }
        }
        buf
    }

    fn decode_record(buf: &[u8; AGGREGATE_ENTRY_BYTES]) -> std::io::Result<(KeyDigest, Self)> {
        let mut digest = [0_u8; KEY_DIGEST_BYTES];
        digest.copy_from_slice(&buf[0..KEY_DIGEST_BYTES]);
        let kind = buf[32];
        let count_bytes: [u8; 8] = buf[56..64]
            .try_into()
            .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidData, "count slice"))?;
        let non_null_count = u64::from_le_bytes(count_bytes);
        let accum = match kind {
            0 => {
                let scale = i8::from_le_bytes([buf[33]]);
                let sum_bytes: [u8; 16] = buf[40..56].try_into().map_err(|_| {
                    std::io::Error::new(std::io::ErrorKind::InvalidData, "sum slice")
                })?;
                Self::Exact {
                    sum: i128::from_le_bytes(sum_bytes),
                    scale,
                    non_null_count,
                }
            }
            1 => {
                let sum_bytes: [u8; 8] = buf[40..48].try_into().map_err(|_| {
                    std::io::Error::new(std::io::ErrorKind::InvalidData, "float sum slice")
                })?;
                Self::Float {
                    sum: f64::from_le_bytes(sum_bytes),
                    non_null_count,
                }
            }
            _ => {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "invalid aggregate spill record tag",
                ));
            }
        };
        Ok((digest, accum))
    }
}

#[derive(Default)]
struct MutableAggregateBucket {
    in_memory: BTreeMap<KeyDigest, AggregateAccum>,
    permit: Option<BudgetPermit>,
    spill_files: Vec<PathBuf>,
}

enum AggregateSpillAction {
    Mutable {
        path: PathBuf,
        entries: Vec<(KeyDigest, AggregateAccum)>,
        permit: Option<BudgetPermit>,
    },
    SealedInMemory {
        bucket_id: AggregateId,
        spill_path: PathBuf,
        sealed_ref: Arc<SealedAggregate>,
    },
    Direct {
        path: PathBuf,
        entries: Vec<(KeyDigest, AggregateAccum)>,
    },
}

enum SealedAggregate {
    InMemory {
        entries: Vec<(KeyDigest, AggregateAccum)>,
    },
    Spilled {
        file: PositionalFile,
        count: u64,
        _path: PathBuf,
        fence_index: Option<Vec<KeyDigest>>,
        page_reads: AtomicU64,
    },
}

enum AggregateBucketState {
    Mutable(MutableAggregateBucket),
    Sealed {
        sealed: Arc<SealedAggregate>,
        permit: Option<BudgetPermit>,
        spilling: bool,
    },
}

impl Default for AggregateBucketState {
    fn default() -> Self {
        Self::Mutable(MutableAggregateBucket::default())
    }
}

struct AggregateStoreInner {
    spill_count: u64,
    active_spills: usize,
    buckets: BTreeMap<AggregateId, AggregateBucketState>,
}

/// [`ByteBudget`]-bounded cross-table sum accumulator that hashes parent/child join keys with a
/// per-run random 256-bit HMAC-SHA256 key and spills sorted 64-byte `(KeyDigest, sum)` partitions
/// to a private owner-only temporary directory whenever memory pressure exceeds budget.
pub struct AggregateStore {
    base_mac: HmacSha256,
    spill_dir: PathBuf,
    budget: Arc<ByteBudget>,
    spill_seq: AtomicU64,
    inner: Mutex<AggregateStoreInner>,
    spill_done: Condvar,
}

impl fmt::Debug for AggregateStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AggregateStore")
            .field("base_mac", &"<redacted>")
            .field("spill_dir", &self.spill_dir)
            .field("budget", &self.budget)
            .field("spill_count", &self.spill_count())
            .finish()
    }
}

impl Drop for AggregateStore {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.spill_dir);
    }
}

impl AggregateStore {
    /// Create a new [`AggregateStore`] backed by `budget` and a fresh owner-only spill directory
    /// under `parent_dir`.
    ///
    /// # Errors
    /// Returns [`WorkerError::InvalidConfig`] if `budget.capacity() < AGGREGATE_ENTRY_BYTES`, or a
    /// transient core error if CSPRNG key generation or spill directory creation fails.
    pub fn with_budget(budget: Arc<ByteBudget>, parent_dir: PathBuf) -> Result<Self> {
        if budget.capacity() < AGGREGATE_ENTRY_BYTES {
            return Err(WorkerError::InvalidConfig(format!(
                "aggregate ByteBudget capacity must be at least {AGGREGATE_ENTRY_BYTES} bytes"
            )));
        }

        let mut hmac_key = Zeroizing::new([0_u8; KEY_DIGEST_BYTES]);
        getrandom::fill(hmac_key.as_mut()).map_err(|err| {
            WorkerError::Core(Error::transient(
                "aggregate_rng",
                format!("failed to generate per-run aggregate HMAC key: {err}"),
            ))
        })?;
        let mut base_mac = <HmacSha256 as KeyInit>::new_from_slice(&*hmac_key)
            .map_err(|_| WorkerError::Core(Error::bug("HMAC-SHA256 key initialization failed")))?;
        base_mac.update(AGGREGATE_HMAC_DOMAIN);
        drop(hmac_key);

        let spill_dir = parent_dir.join(format!("unbak-aggregates-{}", Uuid::new_v4()));
        let mut dir_builder = DirBuilder::new();
        dir_builder.recursive(true);
        #[cfg(unix)]
        {
            dir_builder.mode(0o700);
        }
        dir_builder.create(&spill_dir).map_err(|err| {
            WorkerError::Core(Error::transient(
                "aggregate_spill_dir",
                format!("failed to create aggregate spill directory: {err}"),
            ))
        })?;
        #[cfg(unix)]
        {
            fs::set_permissions(&spill_dir, fs::Permissions::from_mode(0o700)).map_err(|err| {
                let _ = fs::remove_dir_all(&spill_dir);
                WorkerError::Core(Error::transient(
                    "aggregate_spill_dir",
                    format!("failed to tighten aggregate spill directory permissions: {err}"),
                ))
            })?;
        }

        Ok(Self {
            base_mac,
            spill_dir,
            budget,
            spill_seq: AtomicU64::new(0),
            inner: Mutex::new(AggregateStoreInner {
                spill_count: 0,
                active_spills: 0,
                buckets: BTreeMap::new(),
            }),
            spill_done: Condvar::new(),
        })
    }

    /// Create a new [`AggregateStore`] bounded by `memory_budget_bytes` in `std::env::temp_dir()`.
    ///
    /// # Errors
    /// Returns [`WorkerError`] if `memory_budget_bytes < 64` or temp directory creation fails.
    pub fn in_temp_dir(memory_budget_bytes: usize) -> Result<Self> {
        let budget = Arc::new(ByteBudget::new(memory_budget_bytes).map_err(WorkerError::Core)?);
        Self::with_budget(budget, std::env::temp_dir())
    }

    /// Total number of sorted aggregate spill files written to disk during this run.
    #[must_use]
    pub fn spill_count(&self) -> u64 {
        self.inner.lock().map_or(0, |guard| guard.spill_count)
    }

    /// Total number of coalesced 4 KiB spill page reads issued for a sealed spilled aggregate.
    ///
    /// Returns `0` if `agg_id` is absent, still mutable, in memory, or unindexed.
    #[must_use]
    pub fn spilled_page_reads(&self, agg_id: &AggregateId) -> u64 {
        let Ok(guard) = self.inner.lock() else {
            return 0;
        };
        match guard.buckets.get(agg_id) {
            Some(AggregateBucketState::Sealed { sealed, .. }) => match sealed.as_ref() {
                SealedAggregate::Spilled { page_reads, .. } => page_reads.load(Ordering::Relaxed),
                SealedAggregate::InMemory { .. } => 0,
            },
            _ => 0,
        }
    }

    /// Underlying [`ByteBudget`] governing in-memory aggregate entries.
    #[must_use]
    pub fn budget(&self) -> &Arc<ByteBudget> {
        &self.budget
    }

    /// Compute the per-run keyed HMAC-SHA256 [`KeyDigest`] for an encoded key tuple.
    #[must_use]
    pub fn hash_key(&self, encoded_key: &[u8]) -> KeyDigest {
        let mut mac = self.base_mac.clone();
        mac.update(encoded_key);
        let out = mac.finalize().into_bytes();
        let mut digest = [0_u8; KEY_DIGEST_BYTES];
        digest.copy_from_slice(&out);
        digest
    }

    fn next_spill_path(&self, prefix: &str) -> PathBuf {
        let seq = self
            .spill_seq
            .fetch_add(1, Ordering::Relaxed)
            .saturating_add(1);
        self.spill_dir.join(format!("{prefix}-{seq:08}.agg"))
    }

    /// Insert pre-sorted, deduplicated `(KeyDigest, AggregateAccum)` entries into `agg_id`,
    /// spilling sorted runs to disk whenever [`ByteBudget`] reservations are full.
    ///
    /// # Errors
    /// Returns [`unbak_core::Error`] on lock poisoning, post-seal insertion, overflow, or spill I/O.
    #[cfg(not(feature = "test-support"))]
    pub(crate) fn insert_sorted_entries(
        &self,
        agg_id: &AggregateId,
        pending: Vec<(KeyDigest, AggregateAccum)>,
    ) -> unbak_core::Result<()> {
        self.insert_sorted_entries_inner(agg_id, pending)
    }

    /// Insert pre-sorted, deduplicated `(KeyDigest, AggregateAccum)` entries into `agg_id`,
    /// spilling sorted runs to disk whenever [`ByteBudget`] reservations are full.
    ///
    /// Exposed as `pub` only when the `test-support` feature is enabled.
    ///
    /// # Errors
    /// Returns [`unbak_core::Error`] on lock poisoning, post-seal insertion, overflow, or spill I/O.
    #[cfg(feature = "test-support")]
    pub fn insert_sorted_entries(
        &self,
        agg_id: &AggregateId,
        pending: Vec<(KeyDigest, AggregateAccum)>,
    ) -> unbak_core::Result<()> {
        self.insert_sorted_entries_inner(agg_id, pending)
    }

    fn insert_sorted_entries_inner(
        &self,
        agg_id: &AggregateId,
        mut pending: Vec<(KeyDigest, AggregateAccum)>,
    ) -> unbak_core::Result<()> {
        if pending.is_empty() {
            return Ok(());
        }
        debug_assert!(
            pending.windows(2).all(|w| w[0].0 < w[1].0),
            "insert_sorted_entries requires strictly ascending unique KeyDigest entries"
        );
        let max_entries_by_cap = (self.budget.capacity() / AGGREGATE_ENTRY_BYTES).max(1);
        let mut cursor = 0usize;

        while cursor < pending.len() {
            let spill_action: AggregateSpillAction = {
                let mut guard = self
                    .inner
                    .lock()
                    .map_err(|_| Error::bug("aggregate store lock poisoned"))?;

                if matches!(
                    guard.buckets.get(agg_id),
                    Some(AggregateBucketState::Sealed { .. })
                ) {
                    return Err(Error::bug(format!(
                        "cannot accumulate into already-sealed aggregate `{}.{}`",
                        agg_id.child_table, agg_id.child_column
                    )));
                }

                // 1. Merge any entries that already exist in-memory (zero extra budget needed).
                if let Some(AggregateBucketState::Mutable(bucket)) = guard.buckets.get_mut(agg_id)
                    && !bucket.in_memory.is_empty()
                {
                    let mut write = cursor;
                    for read in cursor..pending.len() {
                        let (digest, accum) = pending[read];
                        if let Some(existing) = bucket.in_memory.get_mut(&digest) {
                            *existing = existing.checked_merge(accum, "aggregate_accumulate")?;
                        } else {
                            pending[write] = (digest, accum);
                            write += 1;
                        }
                    }
                    pending.truncate(write);
                }

                if cursor >= pending.len() {
                    break;
                }

                // 2. Try to acquire ByteBudget for remaining new entries.
                let remaining = pending.len() - cursor;
                let available_entries = self.budget.available() / AGGREGATE_ENTRY_BYTES;
                if available_entries > 0 {
                    let take = remaining.min(available_entries).min(max_entries_by_cap);
                    let bytes = take.saturating_mul(AGGREGATE_ENTRY_BYTES);
                    if let Some(permit) = self.budget.try_acquire(bytes)? {
                        let entry = guard.buckets.entry(agg_id.clone()).or_default();
                        let AggregateBucketState::Mutable(bucket) = entry else {
                            drop(permit);
                            return Err(Error::bug("aggregate bucket unexpectedly sealed"));
                        };
                        for &(digest, accum) in &pending[cursor..cursor + take] {
                            bucket.in_memory.insert(digest, accum);
                        }
                        if let Some(existing_permit) = bucket.permit.as_mut() {
                            existing_permit.merge(permit)?;
                        } else {
                            bucket.permit = Some(permit);
                        }
                        cursor += take;
                        continue;
                    }
                }

                // 3. Budget is full: pick the largest mutable bucket to spill to disk.
                let victim_key = guard
                    .buckets
                    .iter()
                    .filter_map(|(id, state)| match state {
                        AggregateBucketState::Mutable(b) if !b.in_memory.is_empty() => {
                            Some((id.clone(), b.in_memory.len()))
                        }
                        _ => None,
                    })
                    .max_by_key(|(_, len)| *len)
                    .map(|(id, _)| id);

                if let Some(victim_id) = victim_key {
                    let spill_path = self.next_spill_path("run");
                    let Some(AggregateBucketState::Mutable(victim)) =
                        guard.buckets.get_mut(&victim_id)
                    else {
                        return Err(Error::bug("selected mutable spill bucket missing"));
                    };
                    let drained: Vec<(KeyDigest, AggregateAccum)> =
                        std::mem::take(&mut victim.in_memory).into_iter().collect();
                    let permit = victim.permit.take();
                    victim.spill_files.push(spill_path.clone());
                    guard.spill_count = guard.spill_count.saturating_add(1);
                    guard.active_spills = guard.active_spills.saturating_add(1);
                    AggregateSpillAction::Mutable {
                        path: spill_path,
                        entries: drained,
                        permit,
                    }
                } else if let Some((bucket_id, spill_path, sealed_ref)) =
                    self.try_detach_sealed_in_memory_victim(&mut guard)
                {
                    // 4. No mutable victim: evict the largest sealed in-memory bucket.
                    AggregateSpillAction::SealedInMemory {
                        bucket_id,
                        spill_path,
                        sealed_ref,
                    }
                } else if guard.active_spills > 0 {
                    // 5. Wait for an in-flight spill to release ByteBudget before direct spilling.
                    let _guard = self
                        .spill_done
                        .wait(guard)
                        .map_err(|_| Error::bug("aggregate store lock poisoned"))?;
                    continue;
                } else {
                    // 6. Final fallback: nothing reclaimable in memory; spill directly from `pending`.
                    let take = remaining.min(max_entries_by_cap);
                    let spill_path = self.next_spill_path("direct");
                    let chunk = pending[cursor..cursor + take].to_vec();
                    let entry = guard.buckets.entry(agg_id.clone()).or_default();
                    let AggregateBucketState::Mutable(bucket) = entry else {
                        return Err(Error::bug("aggregate bucket unexpectedly sealed"));
                    };
                    bucket.spill_files.push(spill_path.clone());
                    guard.spill_count = guard.spill_count.saturating_add(1);
                    cursor += take;
                    AggregateSpillAction::Direct {
                        path: spill_path,
                        entries: chunk,
                    }
                }
            };

            match spill_action {
                AggregateSpillAction::Mutable {
                    path,
                    entries,
                    permit,
                } => {
                    self.complete_mutable_spill(&path, &entries, permit)?;
                }
                AggregateSpillAction::SealedInMemory {
                    bucket_id,
                    spill_path,
                    sealed_ref,
                } => {
                    self.complete_sealed_spill(&bucket_id, spill_path, sealed_ref)?;
                }
                AggregateSpillAction::Direct { path, entries } => {
                    write_sorted_spill_file(&path, &entries)?;
                }
            }
        }

        Ok(())
    }

    fn try_detach_sealed_in_memory_victim(
        &self,
        inner: &mut AggregateStoreInner,
    ) -> Option<(AggregateId, PathBuf, Arc<SealedAggregate>)> {
        let victim_id = inner
            .buckets
            .iter()
            .filter_map(|(id, state)| match state {
                AggregateBucketState::Sealed {
                    sealed,
                    permit: Some(permit),
                    spilling: false,
                } if matches!(sealed.as_ref(), SealedAggregate::InMemory { .. }) => {
                    Some((id, permit.bytes()))
                }
                _ => None,
            })
            .max_by_key(|(_, bytes)| *bytes)
            .map(|(id, _)| id.clone())?;

        let spill_path = self.next_spill_path("sealed");
        let Some(AggregateBucketState::Sealed {
            sealed, spilling, ..
        }) = inner.buckets.get_mut(&victim_id)
        else {
            return None;
        };
        *spilling = true;
        let sealed_ref = Arc::clone(sealed);
        inner.active_spills = inner.active_spills.saturating_add(1);
        Some((victim_id, spill_path, sealed_ref))
    }

    fn complete_mutable_spill(
        &self,
        path: &Path,
        entries: &[(KeyDigest, AggregateAccum)],
        permit: Option<BudgetPermit>,
    ) -> unbak_core::Result<()> {
        let spill_guard = ActiveSpillGuard::new(self, None);
        // Rebind `permit` after `spill_guard` so unwinding drops `permit` (freeing ByteBudget)
        // before `spill_guard` decrements `active_spills` and wakes waiters.
        let permit = permit;
        let write_result = write_sorted_spill_file(path, entries);
        // Drop permit after spill write completes (or fails), freeing ByteBudget headroom.
        drop(permit);
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| Error::bug("aggregate store lock poisoned"))?;
        spill_guard.complete_with_guard(&mut guard);
        write_result
    }

    fn complete_sealed_spill(
        &self,
        bucket_id: &AggregateId,
        spill_path: PathBuf,
        sealed_ref: Arc<SealedAggregate>,
    ) -> unbak_core::Result<()> {
        let spill_guard = ActiveSpillGuard::new(self, Some(bucket_id));
        let spill_result: unbak_core::Result<(PositionalFile, u64)> = match sealed_ref.as_ref() {
            SealedAggregate::InMemory { entries } => {
                let count = u64::try_from(entries.len())
                    .map_err(|_| Error::bug("sealed aggregate entry count overflow"))?;
                if let Err(err) = write_sorted_spill_file(&spill_path, entries) {
                    let _ = fs::remove_file(&spill_path);
                    Err(err)
                } else {
                    match PositionalFile::open_read_only(&spill_path) {
                        Ok(file) => Ok((file, count)),
                        Err(err) => {
                            let _ = fs::remove_file(&spill_path);
                            Err(Error::transient(
                                "aggregate_seal_open",
                                format!("failed to open evicted sealed aggregate file: {err}"),
                            ))
                        }
                    }
                }
            }
            SealedAggregate::Spilled { .. } => {
                Err(Error::bug("expected in-memory sealed aggregate bucket"))
            }
        };

        let mut guard = self
            .inner
            .lock()
            .map_err(|_| Error::bug("aggregate store lock poisoned"))?;

        match spill_result {
            Ok((file, count)) => {
                let mut old_permit = None;
                let mut old_sealed = None;
                if let Some(AggregateBucketState::Sealed {
                    sealed,
                    permit,
                    spilling,
                }) = guard.buckets.get_mut(bucket_id)
                {
                    old_permit = permit.take();
                    let (fence_index, fence_permit) = match sealed_ref.as_ref() {
                        SealedAggregate::InMemory { entries } => retain_fence_index_from_permit(
                            &self.budget,
                            entries,
                            &mut old_permit,
                            AGGREGATE_ENTRY_BYTES,
                        ),
                        SealedAggregate::Spilled { .. } => (None, None),
                    };
                    let replacement = Arc::new(SealedAggregate::Spilled {
                        file,
                        count,
                        _path: spill_path,
                        fence_index,
                        page_reads: AtomicU64::new(0),
                    });
                    old_sealed = Some(std::mem::replace(sealed, replacement));
                    *permit = fence_permit;
                    *spilling = false;
                }
                guard.spill_count = guard.spill_count.saturating_add(1);
                drop(old_sealed);
                drop(sealed_ref);
                // Note: concurrent `lookup_digests` callers may still hold an `Arc<SealedAggregate>`
                // clone to the evicted `InMemory` entries until their in-flight lookup finishes,
                // creating a brief transient under-accounting window after `old_permit` is dropped.
                drop(old_permit);
                spill_guard.complete_with_guard(&mut guard);
                Ok(())
            }
            Err(err) => {
                if let Some(AggregateBucketState::Sealed { spilling, .. }) =
                    guard.buckets.get_mut(bucket_id)
                {
                    *spilling = false;
                }
                drop(sealed_ref);
                spill_guard.complete_with_guard(&mut guard);
                Err(err)
            }
        }
    }

    /// Seal `agg_id` after the child table wave finishes, combining any spilled runs via streaming
    /// k-way merge so parent table lookups are lock-free and exact.
    ///
    /// # Errors
    /// Returns [`unbak_core::Error`] on lock poisoning, checked overflow during merge, or I/O error.
    pub fn seal_aggregate(&self, agg_id: &AggregateId) -> unbak_core::Result<()> {
        let extracted = {
            let mut guard = self
                .inner
                .lock()
                .map_err(|_| Error::bug("aggregate store lock poisoned"))?;
            match guard.buckets.get(agg_id) {
                Some(AggregateBucketState::Sealed { .. }) => return Ok(()),
                None => {
                    guard.buckets.insert(
                        agg_id.clone(),
                        AggregateBucketState::Sealed {
                            sealed: Arc::new(SealedAggregate::InMemory {
                                entries: Vec::new(),
                            }),
                            permit: None,
                            spilling: false,
                        },
                    );
                    return Ok(());
                }
                Some(AggregateBucketState::Mutable(_)) => {
                    let Some(AggregateBucketState::Mutable(bucket)) = guard.buckets.remove(agg_id)
                    else {
                        return Err(Error::bug("mutable aggregate bucket missing during seal"));
                    };
                    bucket
                }
            }
        };

        let (sealed, sealed_permit) = if extracted.spill_files.is_empty() {
            let entries: Vec<(KeyDigest, AggregateAccum)> =
                extracted.in_memory.into_iter().collect();
            (
                Arc::new(SealedAggregate::InMemory { entries }),
                extracted.permit,
            )
        } else {
            let mut run_files = extracted.spill_files;
            if !extracted.in_memory.is_empty() {
                let tail_path = self.next_spill_path("tail");
                let entries: Vec<(KeyDigest, AggregateAccum)> =
                    extracted.in_memory.into_iter().collect();
                write_sorted_spill_file(&tail_path, &entries)?;
                drop(extracted.permit);
                run_files.push(tail_path);
            } else {
                drop(extracted.permit);
            }

            // Multi-pass k-way merge if run count exceeds MAX_MERGE_FAN_IN.
            while run_files.len() > MAX_MERGE_FAN_IN {
                let mut next_round = Vec::new();
                for chunk in run_files.chunks(MAX_MERGE_FAN_IN) {
                    let merged_path = self.next_spill_path("merge");
                    let (_count, _) = merge_sorted_spill_files(chunk, &merged_path, 0)?;
                    for old in chunk {
                        let _ = fs::remove_file(old);
                    }
                    next_round.push(merged_path);
                }
                run_files = next_round;
            }

            // Reclaim sealed in-memory permits if available budget is too small to build a fence
            // index for the newly sealed file.
            let entry_bytes_u64 = u64::try_from(AGGREGATE_ENTRY_BYTES).unwrap_or(64);
            let entries_per_page_u64 = u64::try_from(ENTRIES_PER_PAGE).unwrap_or(64);
            let upper_bound_entries: u64 = run_files
                .iter()
                .map(|path| {
                    fs::metadata(path)
                        .map(|meta| meta.len() / entry_bytes_u64)
                        .unwrap_or(0)
                })
                .fold(0_u64, u64::saturating_add);
            let max_possible_fence_keys =
                self.budget.capacity().saturating_sub(AGGREGATE_ENTRY_BYTES) / KEY_DIGEST_BYTES;
            let needed_fence_keys =
                usize::try_from(upper_bound_entries.div_ceil(entries_per_page_u64))
                    .unwrap_or(max_possible_fence_keys)
                    .min(max_possible_fence_keys);
            if needed_fence_keys > 0 {
                let needed_bytes = needed_fence_keys
                    .saturating_mul(KEY_DIGEST_BYTES)
                    .saturating_add(AGGREGATE_ENTRY_BYTES);
                while self.budget.available() < needed_bytes {
                    let victim = {
                        let mut guard = self
                            .inner
                            .lock()
                            .map_err(|_| Error::bug("aggregate store lock poisoned"))?;
                        if self.budget.available() >= needed_bytes {
                            break;
                        }
                        if let Some(victim) = self.try_detach_sealed_in_memory_victim(&mut guard) {
                            Some(victim)
                        } else if guard.active_spills > 0 {
                            let _guard = self
                                .spill_done
                                .wait(guard)
                                .map_err(|_| Error::bug("aggregate store lock poisoned"))?;
                            continue;
                        } else {
                            None
                        }
                    };
                    match victim {
                        Some((victim_id, spill_path, sealed_ref)) => {
                            self.complete_sealed_spill(&victim_id, spill_path, sealed_ref)?;
                        }
                        None => break,
                    }
                }
            }

            let final_path = self.next_spill_path("sealed");
            let max_fence_keys = self
                .budget
                .available()
                .saturating_sub(AGGREGATE_ENTRY_BYTES)
                / KEY_DIGEST_BYTES;
            let (count, captured_fence_keys) =
                merge_sorted_spill_files(&run_files, &final_path, max_fence_keys)?;
            for old in &run_files {
                let _ = fs::remove_file(old);
            }
            let file = PositionalFile::open_read_only(&final_path).map_err(|err| {
                Error::transient(
                    "aggregate_seal_open",
                    format!("failed to open sealed aggregate spill file: {err}"),
                )
            })?;
            let (fence_index, fence_permit) = match captured_fence_keys {
                Some(fence_keys) => {
                    if let Some(permit) =
                        try_acquire_fence_index_permit(&self.budget, fence_keys.len())?
                    {
                        (Some(fence_keys), Some(permit))
                    } else {
                        drop(fence_keys);
                        (None, None)
                    }
                }
                None => (None, None),
            };
            (
                Arc::new(SealedAggregate::Spilled {
                    file,
                    count,
                    _path: final_path,
                    fence_index,
                    page_reads: AtomicU64::new(0),
                }),
                fence_permit,
            )
        };

        let mut guard = self
            .inner
            .lock()
            .map_err(|_| Error::bug("aggregate store lock poisoned"))?;
        guard.buckets.insert(
            agg_id.clone(),
            AggregateBucketState::Sealed {
                sealed,
                permit: sealed_permit,
                spilling: false,
            },
        );
        Ok(())
    }

    /// Look up a batch of optional [`KeyDigest`]s against a sealed aggregate bucket.
    ///
    /// # Errors
    /// Returns [`unbak_core::Error`] if `agg_id` was not sealed or on spill read I/O failure.
    pub fn lookup_digests(
        &self,
        agg_id: &AggregateId,
        queries: &[Option<KeyDigest>],
    ) -> unbak_core::Result<Vec<Option<AggregateAccum>>> {
        let sealed = {
            let guard = self
                .inner
                .lock()
                .map_err(|_| Error::bug("aggregate store lock poisoned"))?;
            match guard.buckets.get(agg_id) {
                Some(AggregateBucketState::Sealed { sealed, .. }) => Arc::clone(sealed),
                _ => {
                    return Err(Error::bug(format!(
                        "aggregate `{}.{}` queried before being sealed",
                        agg_id.child_table, agg_id.child_column
                    )));
                }
            }
        };

        let mut out = vec![None; queries.len()];
        match sealed.as_ref() {
            SealedAggregate::InMemory { entries, .. } => {
                if entries.is_empty() {
                    return Ok(out);
                }
                for (row_idx, q) in queries.iter().enumerate() {
                    if let Some(digest) = q
                        && let Ok(pos) = entries.binary_search_by_key(digest, |(d, _)| *d)
                    {
                        out[row_idx] = Some(entries[pos].1);
                    }
                }
            }
            SealedAggregate::Spilled {
                file,
                count,
                fence_index,
                page_reads,
                ..
            } => {
                if *count == 0 {
                    return Ok(out);
                }
                let mut indexed: Vec<(KeyDigest, usize)> = queries
                    .iter()
                    .enumerate()
                    .filter_map(|(i, q)| q.map(|d| (d, i)))
                    .collect();
                if indexed.is_empty() {
                    return Ok(out);
                }
                indexed.sort_unstable_by_key(|(d, _)| *d);

                if let Some(fence_keys) = fence_index.as_deref() {
                    let view = SpilledAggregateView {
                        file,
                        count: *count,
                        page_reads,
                    };
                    let mut page_buf = [0_u8; SPILL_PAGE_BYTES];
                    let mut current_page: Option<usize> = None;
                    let mut page_candidates: Vec<PageCandidate> = Vec::new();

                    let mut i = 0usize;
                    while i < indexed.len() {
                        let target = indexed[i].0;
                        let mut end = i + 1;
                        while end < indexed.len() && indexed[end].0 == target {
                            end += 1;
                        }
                        let pos = fence_keys.partition_point(|k| k <= &target);
                        if pos == 0 {
                            i = end;
                            continue;
                        }
                        let page_idx = pos - 1;
                        if current_page != Some(page_idx) {
                            if let Some(prev_page) = current_page {
                                read_and_search_aggregate_page(
                                    &view,
                                    prev_page,
                                    &mut page_buf,
                                    &page_candidates,
                                    &indexed,
                                    &mut out,
                                )
                                .map_err(|err| {
                                    Error::transient(
                                        "aggregate_spill_read",
                                        format!("failed reading spilled aggregate file: {err}"),
                                    )
                                })?;
                                page_candidates.clear();
                            }
                            current_page = Some(page_idx);
                        }
                        page_candidates.push(PageCandidate {
                            target,
                            start: i,
                            end,
                        });
                        i = end;
                    }

                    if let Some(last_page) = current_page {
                        read_and_search_aggregate_page(
                            &view,
                            last_page,
                            &mut page_buf,
                            &page_candidates,
                            &indexed,
                            &mut out,
                        )
                        .map_err(|err| {
                            Error::transient(
                                "aggregate_spill_read",
                                format!("failed reading spilled aggregate file: {err}"),
                            )
                        })?;
                    }
                } else {
                    let mut lo: u64 = 0;
                    let mut i = 0usize;
                    while i < indexed.len() {
                        let target = indexed[i].0;
                        let mut end = i + 1;
                        while end < indexed.len() && indexed[end].0 == target {
                            end += 1;
                        }
                        let found =
                            positional_binary_search_aggregate(file, &mut lo, *count, &target)
                                .map_err(|err| {
                                    Error::transient(
                                        "aggregate_spill_read",
                                        format!("failed reading spilled aggregate file: {err}"),
                                    )
                                })?;
                        if let Some(accum) = found {
                            for &(_, row_idx) in &indexed[i..end] {
                                out[row_idx] = Some(accum);
                            }
                        }
                        i = end;
                    }
                }
            }
        }
        Ok(out)
    }
}

fn write_sorted_spill_file(
    path: &Path,
    entries: &[(KeyDigest, AggregateAccum)],
) -> unbak_core::Result<()> {
    let file = create_private_spill_file(path).map_err(|err| {
        Error::transient(
            "aggregate_spill_create",
            format!("failed to create aggregate spill file: {err}"),
        )
    })?;
    let mut writer = BufWriter::new(file);
    for &(digest, accum) in entries {
        let rec = AggregateAccum::encode_record(&digest, accum);
        writer.write_all(&rec).map_err(|err| {
            Error::transient(
                "aggregate_spill_write",
                format!("failed to write aggregate spill file: {err}"),
            )
        })?;
    }
    writer.flush().map_err(|err| {
        Error::transient(
            "aggregate_spill_flush",
            format!("failed to flush aggregate spill file: {err}"),
        )
    })?;
    Ok(())
}

fn read_next_record(
    reader: &mut BufReader<File>,
) -> std::io::Result<Option<(KeyDigest, AggregateAccum)>> {
    let mut buf = [0_u8; AGGREGATE_ENTRY_BYTES];
    match reader.read_exact(&mut buf) {
        Ok(()) => AggregateAccum::decode_record(&buf).map(Some),
        Err(err) if err.kind() == std::io::ErrorKind::UnexpectedEof => Ok(None),
        Err(err) => Err(err),
    }
}

/// RAII guard ensuring an in-flight spill always decrements `active_spills`, clears a sealed
/// bucket's `spilling` flag if needed, and notifies `spill_done` waiters even on panic unwind.
struct ActiveSpillGuard<'a> {
    store: &'a AggregateStore,
    sealed_bucket: Option<&'a AggregateId>,
    disarmed: bool,
}

impl<'a> ActiveSpillGuard<'a> {
    fn new(store: &'a AggregateStore, sealed_bucket: Option<&'a AggregateId>) -> Self {
        Self {
            store,
            sealed_bucket,
            disarmed: false,
        }
    }

    fn complete_with_guard(mut self, guard: &mut AggregateStoreInner) {
        self.disarmed = true;
        guard.active_spills = guard.active_spills.saturating_sub(1);
        self.store.spill_done.notify_all();
    }
}

impl Drop for ActiveSpillGuard<'_> {
    fn drop(&mut self) {
        if self.disarmed {
            return;
        }
        let mut guard = self
            .store
            .inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(bucket_id) = self.sealed_bucket
            && let Some(AggregateBucketState::Sealed { spilling, .. }) =
                guard.buckets.get_mut(bucket_id)
        {
            *spilling = false;
        }
        guard.active_spills = guard.active_spills.saturating_sub(1);
        self.store.spill_done.notify_all();
    }
}

fn retain_fence_index_from_permit(
    budget: &ByteBudget,
    entries: &[(KeyDigest, AggregateAccum)],
    held_permit: &mut Option<BudgetPermit>,
    min_headroom: usize,
) -> (Option<Vec<KeyDigest>>, Option<BudgetPermit>) {
    let fence_key_count = entries.len().div_ceil(ENTRIES_PER_PAGE);
    let Some(index_bytes) = fence_key_count.checked_mul(KEY_DIGEST_BYTES) else {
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
        Ok(fence_permit) => {
            let mut fence_keys = Vec::with_capacity(fence_key_count);
            fence_keys.extend(
                entries
                    .iter()
                    .step_by(ENTRIES_PER_PAGE)
                    .map(|(digest, _)| *digest),
            );
            (Some(fence_keys), Some(fence_permit))
        }
        Err(_) => (None, None),
    }
}

fn try_acquire_fence_index_permit(
    budget: &ByteBudget,
    num_pages: usize,
) -> unbak_core::Result<Option<BudgetPermit>> {
    let Some(index_bytes) = num_pages.checked_mul(KEY_DIGEST_BYTES) else {
        return Ok(None);
    };
    // Preserve at least one aggregate entry of headroom so downstream buckets/waves are not
    // starved by retained fence indexes.
    let max_index_bytes = budget.capacity().saturating_sub(AGGREGATE_ENTRY_BYTES);
    if index_bytes == 0
        || index_bytes > max_index_bytes
        || budget.available() < index_bytes.saturating_add(AGGREGATE_ENTRY_BYTES)
    {
        return Ok(None);
    }
    budget.try_acquire(index_bytes)
}

fn merge_sorted_spill_files(
    inputs: &[PathBuf],
    output_path: &Path,
    max_fence_keys: usize,
) -> unbak_core::Result<(u64, Option<Vec<KeyDigest>>)> {
    let mut readers: Vec<BufReader<File>> = Vec::with_capacity(inputs.len());
    let mut heap: BinaryHeap<Reverse<(KeyDigest, usize)>> = BinaryHeap::with_capacity(inputs.len());
    let mut current: Vec<Option<AggregateAccum>> = vec![None; inputs.len()];

    for (idx, path) in inputs.iter().enumerate() {
        let file = File::open(path).map_err(|err| {
            Error::transient(
                "aggregate_merge_open",
                format!("failed to open aggregate run for merge: {err}"),
            )
        })?;
        let mut reader = BufReader::new(file);
        if let Some((digest, accum)) = read_next_record(&mut reader).map_err(|err| {
            Error::transient(
                "aggregate_merge_read",
                format!("failed to read aggregate run: {err}"),
            )
        })? {
            current[idx] = Some(accum);
            heap.push(Reverse((digest, idx)));
        }
        readers.push(reader);
    }

    let out_file = create_private_spill_file(output_path).map_err(|err| {
        Error::transient(
            "aggregate_merge_create",
            format!("failed to create merged aggregate file: {err}"),
        )
    })?;
    let mut writer = BufWriter::new(out_file);
    let entries_per_page_u64 = u64::try_from(ENTRIES_PER_PAGE).unwrap_or(64);
    let mut collect_fence_keys = max_fence_keys > 0;
    let mut fence_keys: Vec<KeyDigest> = Vec::new();
    let mut count = 0_u64;

    while let Some(Reverse((digest, idx))) = heap.pop() {
        let Some(mut combined) = current[idx].take() else {
            return Err(Error::bug("missing current aggregate entry during merge"));
        };
        if let Some((next_digest, next_accum)) =
            read_next_record(&mut readers[idx]).map_err(|err| {
                Error::transient(
                    "aggregate_merge_read",
                    format!("failed to read next aggregate record: {err}"),
                )
            })?
        {
            current[idx] = Some(next_accum);
            heap.push(Reverse((next_digest, idx)));
        }

        // Combine all duplicate keys across runs.
        while let Some(&Reverse((peek_digest, _))) = heap.peek() {
            if peek_digest != digest {
                break;
            }
            let Some(Reverse((_, dup_idx))) = heap.pop() else {
                break;
            };
            let Some(dup_accum) = current[dup_idx].take() else {
                return Err(Error::bug("missing duplicate aggregate entry during merge"));
            };
            combined = combined.checked_merge(dup_accum, "aggregate_merge")?;
            if let Some((next_digest, next_accum)) = read_next_record(&mut readers[dup_idx])
                .map_err(|err| {
                    Error::transient(
                        "aggregate_merge_read",
                        format!("failed to read next aggregate record: {err}"),
                    )
                })?
            {
                current[dup_idx] = Some(next_accum);
                heap.push(Reverse((next_digest, dup_idx)));
            }
        }

        let rec = AggregateAccum::encode_record(&digest, combined);
        writer.write_all(&rec).map_err(|err| {
            Error::transient(
                "aggregate_merge_write",
                format!("failed to write merged aggregate record: {err}"),
            )
        })?;
        if collect_fence_keys && count.is_multiple_of(entries_per_page_u64) {
            if fence_keys.len() < max_fence_keys {
                fence_keys.push(digest);
            } else {
                fence_keys.clear();
                fence_keys.shrink_to_fit();
                collect_fence_keys = false;
            }
        }
        count = count.saturating_add(1);
    }

    writer.flush().map_err(|err| {
        Error::transient(
            "aggregate_merge_flush",
            format!("failed to flush merged aggregate file: {err}"),
        )
    })?;
    let captured_fence = if collect_fence_keys && !fence_keys.is_empty() {
        Some(fence_keys)
    } else {
        None
    };
    Ok((count, captured_fence))
}

struct SpilledAggregateView<'a> {
    file: &'a PositionalFile,
    count: u64,
    page_reads: &'a AtomicU64,
}

#[derive(Clone, Copy)]
struct PageCandidate {
    target: KeyDigest,
    start: usize,
    end: usize,
}

fn binary_search_aggregate_page(
    page_bytes: &[u8],
    lo: &mut usize,
    record_count: usize,
    target: &KeyDigest,
) -> std::io::Result<Option<AggregateAccum>> {
    let mut low = *lo;
    let mut hi = record_count;
    while low < hi {
        let mid = low.midpoint(hi);
        let start = mid.saturating_mul(AGGREGATE_ENTRY_BYTES);
        let key_end = start.saturating_add(KEY_DIGEST_BYTES);
        let Some(key_slice) = page_bytes.get(start..key_end) else {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "aggregate page key slice out of bounds",
            ));
        };
        match key_slice.cmp(target.as_slice()) {
            std::cmp::Ordering::Equal => {
                let rec_end = start.saturating_add(AGGREGATE_ENTRY_BYTES);
                let rec_slice = page_bytes.get(start..rec_end).ok_or_else(|| {
                    std::io::Error::new(
                        std::io::ErrorKind::InvalidData,
                        "aggregate page record slice out of bounds",
                    )
                })?;
                let rec_array: &[u8; AGGREGATE_ENTRY_BYTES] =
                    rec_slice.try_into().map_err(|_| {
                        std::io::Error::new(
                            std::io::ErrorKind::InvalidData,
                            "aggregate page record length mismatch",
                        )
                    })?;
                let (_, accum) = AggregateAccum::decode_record(rec_array)?;
                *lo = mid.saturating_add(1);
                return Ok(Some(accum));
            }
            std::cmp::Ordering::Less => low = mid + 1,
            std::cmp::Ordering::Greater => hi = mid,
        }
    }
    *lo = low;
    Ok(None)
}

fn read_and_search_aggregate_page(
    view: &SpilledAggregateView<'_>,
    page_idx: usize,
    page_buf: &mut [u8; SPILL_PAGE_BYTES],
    candidates: &[PageCandidate],
    indexed: &[(KeyDigest, usize)],
    out: &mut [Option<AggregateAccum>],
) -> std::io::Result<()> {
    if candidates.is_empty() {
        return Ok(());
    }
    let entries_per_page_u64 = u64::try_from(ENTRIES_PER_PAGE).unwrap_or(64);
    let entry_bytes_u64 = u64::try_from(AGGREGATE_ENTRY_BYTES).unwrap_or(64);

    let page_idx_u64 = u64::try_from(page_idx)
        .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidData, "page index overflow"))?;
    let page_start_record = page_idx_u64
        .checked_mul(entries_per_page_u64)
        .ok_or_else(|| {
            std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "page record offset overflow",
            )
        })?;
    let records_in_page_u64 = view
        .count
        .saturating_sub(page_start_record)
        .min(entries_per_page_u64);
    let records_in_page = usize::try_from(records_in_page_u64).unwrap_or(0);
    if records_in_page == 0 {
        return Ok(());
    }
    let bytes_to_read = records_in_page
        .checked_mul(AGGREGATE_ENTRY_BYTES)
        .ok_or_else(|| {
            std::io::Error::new(std::io::ErrorKind::InvalidData, "page byte length overflow")
        })?;
    let byte_offset = page_start_record
        .checked_mul(entry_bytes_u64)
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
    view.page_reads.fetch_add(1, Ordering::Relaxed);

    let mut page_lo = 0usize;
    for candidate in candidates {
        if let Some(accum) = binary_search_aggregate_page(
            page_slice,
            &mut page_lo,
            records_in_page,
            &candidate.target,
        )? {
            for &(_, row_idx) in &indexed[candidate.start..candidate.end] {
                out[row_idx] = Some(accum);
            }
        }
    }
    Ok(())
}

fn positional_binary_search_aggregate(
    file: &PositionalFile,
    lo: &mut u64,
    count: u64,
    target: &KeyDigest,
) -> std::io::Result<Option<AggregateAccum>> {
    if *lo >= count {
        return Ok(None);
    }
    let mut low: u64 = *lo;
    let mut hi: u64 = count;
    let mut buf = [0_u8; AGGREGATE_ENTRY_BYTES];
    let stride = u64::try_from(AGGREGATE_ENTRY_BYTES).unwrap_or(64);

    while low < hi {
        let mid = low.midpoint(hi);
        let byte_offset = mid.checked_mul(stride).ok_or_else(|| {
            std::io::Error::new(std::io::ErrorKind::InvalidData, "spill offset overflow")
        })?;
        file.read_exact_at(byte_offset, &mut buf)?;
        let key_slice = &buf[0..KEY_DIGEST_BYTES];
        match key_slice.cmp(target.as_slice()) {
            std::cmp::Ordering::Equal => {
                let (_, accum) = AggregateAccum::decode_record(&buf)?;
                *lo = mid.saturating_add(1);
                return Ok(Some(accum));
            }
            std::cmp::Ordering::Less => low = mid + 1,
            std::cmp::Ordering::Greater => hi = mid,
        }
    }
    *lo = low;
    Ok(None)
}

fn accumulate_sorted_arrow_column(
    sorted_rows: &[(KeyDigest, usize)],
    values: &dyn Array,
) -> unbak_core::Result<Vec<(KeyDigest, AggregateAccum)>> {
    let mut out = Vec::new();
    macro_rules! acc_int_sorted {
        ($arr_ty:ty) => {{
            let arr = values.as_any().downcast_ref::<$arr_ty>().ok_or_else(|| {
                Error::data("aggregate_accumulate", "unexpected integer array downcast")
            })?;
            let mut i = 0usize;
            while i < sorted_rows.len() {
                let digest = sorted_rows[i].0;
                let mut end = i + 1;
                while end < sorted_rows.len() && sorted_rows[end].0 == digest {
                    end += 1;
                }
                let mut sum = 0_i128;
                let mut non_null_count = 0_u64;
                for &(_, row) in &sorted_rows[i..end] {
                    if arr.is_null(row) {
                        continue;
                    }
                    sum = sum.checked_add(i128::from(arr.value(row))).ok_or_else(|| {
                        Error::data("aggregate_accumulate", "cross-table sum integer overflow")
                    })?;
                    non_null_count = non_null_count.saturating_add(1);
                }
                if non_null_count > 0 {
                    out.push((
                        digest,
                        AggregateAccum::Exact {
                            sum,
                            scale: 0,
                            non_null_count,
                        },
                    ));
                }
                i = end;
            }
        }};
    }

    macro_rules! acc_float_sorted {
        ($arr_ty:ty, $label:literal) => {{
            let arr = values.as_any().downcast_ref::<$arr_ty>().ok_or_else(|| {
                Error::data("aggregate_accumulate", concat!($label, " downcast failed"))
            })?;
            let mut i = 0usize;
            while i < sorted_rows.len() {
                let digest = sorted_rows[i].0;
                let mut end = i + 1;
                while end < sorted_rows.len() && sorted_rows[end].0 == digest {
                    end += 1;
                }
                let mut sum = 0.0_f64;
                let mut non_null_count = 0_u64;
                for &(_, row) in &sorted_rows[i..end] {
                    if arr.is_null(row) {
                        continue;
                    }
                    let v = f64::from(arr.value(row));
                    if !v.is_finite() {
                        return Err(Error::data(
                            "aggregate_accumulate",
                            "non-finite float in cross-table sum child column",
                        ));
                    }
                    if non_null_count == 0 {
                        sum = v;
                    } else {
                        sum += v;
                        if !sum.is_finite() {
                            return Err(Error::data(
                                "aggregate_accumulate",
                                "cross-table sum floating-point overflow",
                            ));
                        }
                    }
                    non_null_count = non_null_count.saturating_add(1);
                }
                if non_null_count > 0 {
                    out.push((
                        digest,
                        AggregateAccum::Float {
                            sum,
                            non_null_count,
                        },
                    ));
                }
                i = end;
            }
        }};
    }

    match values.data_type() {
        DataType::Int8 => acc_int_sorted!(Int8Array),
        DataType::Int16 => acc_int_sorted!(Int16Array),
        DataType::Int32 => acc_int_sorted!(Int32Array),
        DataType::Int64 => acc_int_sorted!(Int64Array),
        DataType::UInt8 => acc_int_sorted!(UInt8Array),
        DataType::UInt16 => acc_int_sorted!(UInt16Array),
        DataType::UInt32 => acc_int_sorted!(UInt32Array),
        DataType::UInt64 => acc_int_sorted!(UInt64Array),
        DataType::Float32 => acc_float_sorted!(Float32Array, "Float32"),
        DataType::Float64 => acc_float_sorted!(Float64Array, "Float64"),
        DataType::Decimal128(_, scale) => {
            accumulate_sorted_decimal128(sorted_rows, values, *scale, &mut out)?;
        }
        other => {
            return Err(Error::data(
                "aggregate_accumulate",
                format!("unsupported numeric child column type `{other:?}` for cross-table sum"),
            ));
        }
    }
    Ok(out)
}

fn accumulate_sorted_decimal128(
    sorted_rows: &[(KeyDigest, usize)],
    values: &dyn Array,
    scale: i8,
    out: &mut Vec<(KeyDigest, AggregateAccum)>,
) -> unbak_core::Result<()> {
    let arr = values
        .as_any()
        .downcast_ref::<Decimal128Array>()
        .ok_or_else(|| Error::data("aggregate_accumulate", "Decimal128 downcast failed"))?;
    let mut i = 0usize;
    while i < sorted_rows.len() {
        let digest = sorted_rows[i].0;
        let mut end = i + 1;
        while end < sorted_rows.len() && sorted_rows[end].0 == digest {
            end += 1;
        }
        let mut sum = 0_i128;
        let mut non_null_count = 0_u64;
        for &(_, row) in &sorted_rows[i..end] {
            if arr.is_null(row) {
                continue;
            }
            sum = sum.checked_add(arr.value(row)).ok_or_else(|| {
                Error::data("aggregate_accumulate", "cross-table sum integer overflow")
            })?;
            non_null_count = non_null_count.saturating_add(1);
        }
        if non_null_count > 0 {
            out.push((
                digest,
                AggregateAccum::Exact {
                    sum,
                    scale,
                    non_null_count,
                },
            ));
        }
        i = end;
    }
    Ok(())
}

struct ExportKeyGroup {
    child_key_columns: Vec<String>,
    exports: Vec<AggregateExport>,
}

fn group_exports(exports: Vec<AggregateExport>) -> Vec<ExportKeyGroup> {
    let mut groups: Vec<ExportKeyGroup> = Vec::new();
    let mut index_by_key: BTreeMap<Vec<String>, usize> = BTreeMap::new();
    for export in exports {
        if let Some(&idx) = index_by_key.get(&export.id.child_key_columns) {
            groups[idx].exports.push(export);
        } else {
            let idx = groups.len();
            let key_cols = export.id.child_key_columns.clone();
            index_by_key.insert(key_cols.clone(), idx);
            groups.push(ExportKeyGroup {
                child_key_columns: key_cols,
                exports: vec![export],
            });
        }
    }
    groups
}

/// Child-table transform wrapper that evaluates row exclusions, executes the child table's
/// de-identification chain, and accumulates masked numeric child values keyed by source FK tuples
/// into [`AggregateStore`].
pub struct AggregateAccumulatingTransform {
    exclude_predicates: Vec<RowPredicate>,
    exclude_cache: RwLock<Option<Arc<BoundPredicateList>>>,
    inner_chain: Vec<Arc<dyn Transform>>,
    export_groups: Vec<ExportKeyGroup>,
    store: Arc<AggregateStore>,
}

impl AggregateAccumulatingTransform {
    /// Wrap a child table's de-identification chain so post-mask numeric values are accumulated
    /// into `store` keyed by source foreign-key columns.
    #[must_use]
    pub fn new(
        exclude_predicates: Vec<RowPredicate>,
        inner_chain: Vec<Arc<dyn Transform>>,
        exports: Vec<AggregateExport>,
        store: Arc<AggregateStore>,
    ) -> Self {
        Self {
            exclude_predicates,
            exclude_cache: RwLock::new(None),
            inner_chain,
            export_groups: group_exports(exports),
            store,
        }
    }
}

impl Transform for AggregateAccumulatingTransform {
    fn name(&self) -> &'static str {
        "aggregate_accumulate"
    }

    fn output_schema(&self, input: &SchemaRef) -> unbak_core::Result<SchemaRef> {
        let mut schema = Arc::clone(input);
        for t in &self.inner_chain {
            schema = t.output_schema(&schema)?;
        }
        Ok(schema)
    }

    fn apply(&self, batch: RecordBatch) -> unbak_core::Result<RecordBatch> {
        // Apply row exclusions before inner transforms so `filtered` (carrying source FK columns)
        // and `out_batch` (carrying masked child values) align 1-to-1 by row index.
        let filtered = if self.exclude_predicates.is_empty() || batch.num_rows() == 0 {
            batch
        } else {
            let keep = evaluate_exclusions(&batch, &self.exclude_predicates, &self.exclude_cache)?;
            filter_batch_by_vec(&batch, &keep)?
        };

        let mut out_batch = filtered.clone();
        for t in &self.inner_chain {
            out_batch = t.apply(out_batch)?;
        }

        if out_batch.num_rows() != filtered.num_rows() {
            return Err(Error::bug(format!(
                "child transform changed row count during cross-table sum accumulation ({} -> {})",
                filtered.num_rows(),
                out_batch.num_rows()
            )));
        }

        let n = filtered.num_rows();
        let mut key_buf = Vec::new();
        let mut sorted_rows: Vec<(KeyDigest, usize)> = Vec::new();

        for group in &self.export_groups {
            let mut val_cols: Vec<(&AggregateId, &ArrayRef)> =
                Vec::with_capacity(group.exports.len());
            for export in &group.exports {
                let val_col = out_batch
                    .column_by_name(&export.id.child_column)
                    .ok_or_else(|| {
                        Error::data(
                            "aggregate_accumulate",
                            format!(
                                "masked child column `{}` missing from child output batch",
                                export.id.child_column
                            ),
                        )
                    })?;
                val_cols.push((&export.id, val_col));
            }

            if n == 0 {
                continue;
            }

            let key_indices = resolve_col_indices(filtered.schema_ref(), &group.child_key_columns)?;
            let encoder = BatchKeyEncoder::try_new(&filtered, &key_indices)?;

            sorted_rows.clear();
            if sorted_rows.capacity() < n {
                sorted_rows.reserve(n - sorted_rows.capacity());
            }
            for row in 0..n {
                if encoder.encode_row_into(row, &mut key_buf)? {
                    sorted_rows.push((self.store.hash_key(&key_buf), row));
                }
            }
            sorted_rows.sort_unstable();

            for (agg_id, val_col) in val_cols {
                let entries = accumulate_sorted_arrow_column(&sorted_rows, val_col.as_ref())?;
                if !entries.is_empty() {
                    self.store.insert_sorted_entries(agg_id, entries)?;
                }
            }
        }

        Ok(out_batch)
    }
}

struct ImportKeyGroup {
    parent_key_columns: Vec<String>,
    imports: Vec<AggregateImport>,
}

fn group_imports(imports: Vec<AggregateImport>) -> Vec<ImportKeyGroup> {
    let mut groups: Vec<ImportKeyGroup> = Vec::new();
    let mut index_by_key: BTreeMap<Vec<String>, usize> = BTreeMap::new();
    for import in imports {
        if let Some(&idx) = index_by_key.get(&import.parent_key_columns) {
            groups[idx].imports.push(import);
        } else {
            let idx = groups.len();
            let key_cols = import.parent_key_columns.clone();
            index_by_key.insert(key_cols.clone(), idx);
            groups.push(ImportKeyGroup {
                parent_key_columns: key_cols,
                imports: vec![import],
            });
        }
    }
    groups
}

struct CachedImportGroupPlan {
    key_indices: Vec<usize>,
    target_indices: Vec<usize>,
}

struct CachedInjectPlan {
    input_schema: SchemaRef,
    output_schema: SchemaRef,
    groups: Vec<CachedImportGroupPlan>,
}

/// Parent-table transform inserted immediately before `DeidTransform` that replaces each
/// [`unbak_policy::ColumnRule::CrossTableSum`] target column with the exact sealed sum from [`AggregateStore`],
/// keyed by source parent key columns.
pub struct AggregateInjectTransform {
    import_groups: Vec<ImportKeyGroup>,
    plan_cache: RwLock<Option<Arc<CachedInjectPlan>>>,
    store: Arc<AggregateStore>,
}

impl AggregateInjectTransform {
    /// Create a new [`AggregateInjectTransform`] injecting `imports` from `store`.
    #[must_use]
    pub fn new(imports: Vec<AggregateImport>, store: Arc<AggregateStore>) -> Self {
        Self {
            import_groups: group_imports(imports),
            plan_cache: RwLock::new(None),
            store,
        }
    }

    fn get_or_build_plan(&self, schema: &SchemaRef) -> unbak_core::Result<Arc<CachedInjectPlan>> {
        {
            let guard = self
                .plan_cache
                .read()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some(cached) = guard.as_ref()
                && (Arc::ptr_eq(&cached.input_schema, schema)
                    || cached.input_schema.as_ref() == schema.as_ref())
            {
                return Ok(Arc::clone(cached));
            }
        }

        let mut fields: Vec<arrow_schema::Field> =
            schema.fields().iter().map(|f| f.as_ref().clone()).collect();
        let mut groups = Vec::with_capacity(self.import_groups.len());

        for group in &self.import_groups {
            let mut target_indices = Vec::with_capacity(group.imports.len());
            for import in &group.imports {
                let target_idx = schema.index_of(&import.target_column).map_err(|_| {
                    Error::data(
                        "aggregate_inject",
                        format!(
                            "target column `{}` missing from parent batch",
                            import.target_column
                        ),
                    )
                })?;
                target_indices.push(target_idx);
                let mut meta = fields[target_idx].metadata().clone();
                meta.insert(
                    unbak_policy::AGGREGATE_INJECTED_METADATA_KEY.to_owned(),
                    "true".to_owned(),
                );
                fields[target_idx] = fields[target_idx].clone().with_metadata(meta);
            }
            let key_indices = resolve_col_indices(schema, &group.parent_key_columns)?;
            groups.push(CachedImportGroupPlan {
                key_indices,
                target_indices,
            });
        }

        let output_schema = Arc::new(arrow_schema::Schema::new_with_metadata(
            fields,
            schema.metadata().clone(),
        ));
        let plan = Arc::new(CachedInjectPlan {
            input_schema: Arc::clone(schema),
            output_schema,
            groups,
        });

        let mut guard = self
            .plan_cache
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        *guard = Some(Arc::clone(&plan));
        Ok(plan)
    }
}

impl Transform for AggregateInjectTransform {
    fn name(&self) -> &'static str {
        "aggregate_inject"
    }

    fn output_schema(&self, input: &SchemaRef) -> unbak_core::Result<SchemaRef> {
        Ok(Arc::clone(input))
    }

    fn apply(&self, batch: RecordBatch) -> unbak_core::Result<RecordBatch> {
        if batch.num_rows() == 0 || self.import_groups.is_empty() {
            return Ok(batch);
        }

        let schema = batch.schema();
        let plan = self.get_or_build_plan(&schema)?;
        let mut columns: Vec<ArrayRef> = batch.columns().to_vec();
        let mut key_buf = Vec::new();
        let mut queries: Vec<Option<KeyDigest>> = Vec::with_capacity(batch.num_rows());

        for (group, group_plan) in self.import_groups.iter().zip(&plan.groups) {
            let encoder = BatchKeyEncoder::try_new(&batch, &group_plan.key_indices)?;
            queries.clear();
            for row in 0..batch.num_rows() {
                if encoder.encode_row_into(row, &mut key_buf)? {
                    queries.push(Some(self.store.hash_key(&key_buf)));
                } else {
                    queries.push(None);
                }
            }

            for (import, &target_idx) in group.imports.iter().zip(&group_plan.target_indices) {
                let sums = self.store.lookup_digests(&import.id, &queries)?;
                let src_arr = &columns[target_idx];
                let replaced = build_injected_array(
                    &import.target_column,
                    src_arr.as_ref(),
                    &sums,
                    import.on_empty_group,
                    import.preserve_nulls,
                )?;
                columns[target_idx] = replaced;
            }
        }

        RecordBatch::try_new(Arc::clone(&plan.output_schema), columns)
            .map_err(|err| Error::arrow("aggregate_inject_batch", &err))
    }
}

fn fits_decimal128_precision(val: i128, precision: u8) -> bool {
    if precision == 0 || precision > MAX_DECIMAL128_SCALE {
        return false;
    }
    if precision == MAX_DECIMAL128_SCALE {
        return val.unsigned_abs() <= 99_999_999_999_999_999_999_999_999_999_999_999_999_u128;
    }
    val.unsigned_abs() < 10_u128.pow(u32::from(precision))
}

fn rescale_i128(val: i128, from_scale: i8, to_scale: i8) -> Option<i128> {
    if from_scale == to_scale {
        return Some(val);
    }
    let diff = i32::from(to_scale) - i32::from(from_scale);
    if diff > 0 {
        let exp = u32::try_from(diff).ok()?;
        let factor = 10_i128.checked_pow(exp)?;
        val.checked_mul(factor)
    } else {
        let exp = u32::try_from(-diff).ok()?;
        let divisor = 10_i128.checked_pow(exp)?;
        let quot = val.checked_div(divisor)?;
        let rem = val.checked_rem(divisor)?;
        if rem == 0 {
            return Some(quot);
        }
        let half = divisor.unsigned_abs() / 2 + (divisor.unsigned_abs() % 2);
        if rem.unsigned_abs() >= half {
            if val >= 0 {
                quot.checked_add(1)
            } else {
                quot.checked_sub(1)
            }
        } else {
            Some(quot)
        }
    }
}

#[expect(clippy::cast_precision_loss, clippy::cast_possible_truncation)]
fn accum_to_i128(accum: AggregateAccum, target_scale: i8, col: &str) -> unbak_core::Result<i128> {
    match accum {
        AggregateAccum::Exact { sum, scale, .. } => rescale_i128(sum, scale, target_scale)
            .ok_or_else(|| {
                Error::data(
                    "aggregate_inject",
                    format!("cross-table sum overflow on column `{col}`"),
                )
            }),
        AggregateAccum::Float { sum, .. } => {
            let scaled = if target_scale == 0 {
                sum.round()
            } else {
                (sum * 10_f64.powi(i32::from(target_scale))).round()
            };
            if !scaled.is_finite() || scaled < (i128::MIN as f64) || scaled >= (i128::MAX as f64) {
                return Err(Error::data(
                    "aggregate_inject",
                    format!("cross-table sum overflow on column `{col}`"),
                ));
            }
            Ok(scaled as i128)
        }
    }
}

#[expect(clippy::cast_precision_loss)]
fn accum_to_f64(accum: AggregateAccum, col: &str) -> unbak_core::Result<f64> {
    let v = match accum {
        AggregateAccum::Exact { sum, scale, .. } => {
            if scale == 0 {
                sum as f64
            } else {
                (sum as f64) / 10_f64.powi(i32::from(scale))
            }
        }
        AggregateAccum::Float { sum, .. } => sum,
    };
    if !v.is_finite() {
        return Err(Error::data(
            "aggregate_inject",
            format!("cross-table sum floating-point overflow on column `{col}`"),
        ));
    }
    Ok(v)
}

#[expect(clippy::too_many_lines)]
fn build_injected_array(
    column: &str,
    src_arr: &dyn Array,
    sums: &[Option<AggregateAccum>],
    on_empty_group: EmptyGroupFallback,
    preserve_nulls: bool,
) -> unbak_core::Result<ArrayRef> {
    let n = src_arr.len();
    let overflow = || {
        Error::data(
            "aggregate_inject",
            format!("cross-table sum overflow on column `{column}`"),
        )
    };

    macro_rules! build_int {
        ($builder_ty:ty, $prim_ty:ty) => {{
            let mut builder = <$builder_ty>::with_capacity(n);
            for (i, sum_opt) in sums.iter().enumerate() {
                if preserve_nulls && src_arr.is_null(i) {
                    builder.append_null();
                    continue;
                }
                match sum_opt {
                    Some(accum) if matches!(
                        accum,
                        AggregateAccum::Exact { non_null_count, .. }
                        | AggregateAccum::Float { non_null_count, .. }
                        if *non_null_count > 0
                    ) => {
                        let raw = accum_to_i128(*accum, 0, column)?;
                        let typed = <$prim_ty>::try_from(raw).map_err(|_| overflow())?;
                        builder.append_value(typed);
                    }
                    _ => match on_empty_group {
                        EmptyGroupFallback::Zero => builder.append_value(0),
                        EmptyGroupFallback::Null => builder.append_null(),
                    },
                }
            }
            Ok(Arc::new(builder.finish()))
        }};
    }

    match src_arr.data_type() {
        DataType::Int8 => build_int!(Int8Builder, i8),
        DataType::Int16 => build_int!(Int16Builder, i16),
        DataType::Int32 => build_int!(Int32Builder, i32),
        DataType::Int64 => build_int!(Int64Builder, i64),
        DataType::UInt8 => build_int!(UInt8Builder, u8),
        DataType::UInt16 => build_int!(UInt16Builder, u16),
        DataType::UInt32 => build_int!(UInt32Builder, u32),
        DataType::UInt64 => build_int!(UInt64Builder, u64),
        DataType::Float32 => {
            let mut builder = Float32Builder::with_capacity(n);
            for (i, sum_opt) in sums.iter().enumerate() {
                if preserve_nulls && src_arr.is_null(i) {
                    builder.append_null();
                    continue;
                }
                match sum_opt {
                    Some(accum) => {
                        let v = accum_to_f64(*accum, column)?;
                        #[expect(clippy::cast_possible_truncation)]
                        let narrowed = v as f32;
                        if !narrowed.is_finite() {
                            return Err(overflow());
                        }
                        builder.append_value(narrowed);
                    }
                    None => match on_empty_group {
                        EmptyGroupFallback::Zero => builder.append_value(0.0),
                        EmptyGroupFallback::Null => builder.append_null(),
                    },
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        DataType::Float64 => {
            let mut builder = Float64Builder::with_capacity(n);
            for (i, sum_opt) in sums.iter().enumerate() {
                if preserve_nulls && src_arr.is_null(i) {
                    builder.append_null();
                    continue;
                }
                match sum_opt {
                    Some(accum) => builder.append_value(accum_to_f64(*accum, column)?),
                    None => match on_empty_group {
                        EmptyGroupFallback::Zero => builder.append_value(0.0),
                        EmptyGroupFallback::Null => builder.append_null(),
                    },
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        DataType::Decimal128(precision, scale) => {
            let precision = *precision;
            let scale = *scale;
            let mut builder = Decimal128Builder::with_capacity(n);
            for (i, sum_opt) in sums.iter().enumerate() {
                if preserve_nulls && src_arr.is_null(i) {
                    builder.append_null();
                    continue;
                }
                match sum_opt {
                    Some(accum) => {
                        let raw = accum_to_i128(*accum, scale, column)?;
                        if !fits_decimal128_precision(raw, precision) {
                            return Err(overflow());
                        }
                        builder.append_value(raw);
                    }
                    None => match on_empty_group {
                        EmptyGroupFallback::Zero => builder.append_value(0),
                        EmptyGroupFallback::Null => builder.append_null(),
                    },
                }
            }
            let arr = builder
                .finish()
                .with_precision_and_scale(precision, scale)
                .map_err(|err| Error::arrow("aggregate_inject_decimal128", &err))?;
            Ok(Arc::new(arr))
        }
        other => Err(Error::data(
            "aggregate_inject",
            format!("unsupported target column type `{other:?}` for cross-table sum"),
        )),
    }
}

#[cfg(test)]
mod tests {
    use arrow_schema::{Field, Schema};
    use unbak_core::TableId;

    use super::*;

    fn test_agg_id() -> AggregateId {
        AggregateId {
            child_table: TableId::new("dbo", "transactions"),
            child_key_columns: vec!["customer_id".to_owned()],
            child_column: "amount".to_owned(),
        }
    }

    #[test]
    fn aggregate_store_spills_under_tight_byte_budget_and_merges_exact_sums() {
        // Tiny budget: only 4 entries (256 bytes) fit in RAM at once!
        let store = Arc::new(AggregateStore::in_temp_dir(4 * AGGREGATE_ENTRY_BYTES).unwrap());
        let agg_id = test_agg_id();
        let transform = AggregateAccumulatingTransform::new(
            Vec::new(),
            Vec::new(),
            vec![AggregateExport { id: agg_id.clone() }],
            Arc::clone(&store),
        );

        let schema = Arc::new(Schema::new(vec![
            Field::new("customer_id", DataType::Int64, false),
            Field::new("amount", DataType::Decimal128(18, 2), true),
        ]));

        // Insert 3 batches across 20 customers (forcing multiple disk spills and duplicate-key
        // merges across spilled runs).
        for round in 0..3_i128 {
            let ids: Vec<i64> = (1..=20).collect();
            let amounts: Vec<Option<i128>> = (1..=20)
                .map(|c| Some(i128::from(c) * 100 + round * 10))
                .collect();
            let batch = RecordBatch::try_new(
                Arc::clone(&schema),
                vec![
                    Arc::new(Int64Array::from(ids)),
                    Arc::new(
                        Decimal128Array::from(amounts)
                            .with_precision_and_scale(18, 2)
                            .unwrap(),
                    ),
                ],
            )
            .unwrap();
            let out = transform.apply(batch).unwrap();
            assert_eq!(out.num_rows(), 20);
        }

        assert!(
            store.spill_count() > 0,
            "expected ByteBudget pressure to spill sorted aggregate runs to disk"
        );
        store.seal_aggregate(&agg_id).unwrap();

        // Verify exact merged sums for all 20 customers + 1 missing customer.
        let lookup_schema = Arc::new(Schema::new(vec![Field::new(
            "customer_id",
            DataType::Int64,
            false,
        )]));
        let lookup_ids: Vec<i64> = (1..=21).collect();
        let lookup_batch =
            RecordBatch::try_new(lookup_schema, vec![Arc::new(Int64Array::from(lookup_ids))])
                .unwrap();
        let encoder = BatchKeyEncoder::try_new(&lookup_batch, &[0]).unwrap();
        let mut key_buf = Vec::new();
        let mut queries = Vec::new();
        for row in 0..21 {
            encoder.encode_row_into(row, &mut key_buf).unwrap();
            queries.push(Some(store.hash_key(&key_buf)));
        }

        let results = store.lookup_digests(&agg_id, &queries).unwrap();
        for c in 1..=20_i128 {
            let expected = (c * 100) + (c * 100 + 10) + (c * 100 + 20);
            assert_eq!(
                results[(c - 1) as usize],
                Some(AggregateAccum::Exact {
                    sum: expected,
                    scale: 2,
                    non_null_count: 3,
                })
            );
        }
        assert_eq!(results[20], None);
    }

    fn inspect_spilled_bucket(
        store: &AggregateStore,
        agg_id: &AggregateId,
    ) -> (u64, Option<Vec<KeyDigest>>, bool, u64) {
        let guard = store.inner.lock().unwrap();
        let Some(AggregateBucketState::Sealed { sealed, permit, .. }) = guard.buckets.get(agg_id)
        else {
            panic!("expected sealed bucket");
        };
        let SealedAggregate::Spilled {
            count,
            fence_index,
            page_reads,
            ..
        } = sealed.as_ref()
        else {
            panic!("expected spilled sealed aggregate");
        };
        (
            *count,
            fence_index.clone(),
            permit.is_some(),
            page_reads.load(Ordering::Relaxed),
        )
    }

    fn decrement_digest(mut digest: KeyDigest) -> Option<KeyDigest> {
        for byte in digest.iter_mut().rev() {
            if *byte > 0 {
                *byte -= 1;
                return Some(digest);
            }
            *byte = 0xFF;
        }
        None
    }

    #[test]
    fn spilled_multi_page_fence_index_coalesces_reads_handles_duplicates_and_partial_tail_page() {
        // 2048-byte budget: 32 entries fit in RAM at once, forcing spills for 200 keys while
        // leaving ample room for 4 sparse fence keys (128 bytes + 64 bytes headroom).
        let store = AggregateStore::in_temp_dir(32 * AGGREGATE_ENTRY_BYTES).unwrap();
        let agg_id = test_agg_id();

        let mut expected_by_digest: BTreeMap<KeyDigest, AggregateAccum> = BTreeMap::new();
        for round in 0..2_i128 {
            let mut local = BTreeMap::new();
            for c in 1..=200_i128 {
                let digest = store.hash_key(format!("cust-{c:04}").as_bytes());
                let accum = AggregateAccum::Exact {
                    sum: c * 10 + round,
                    scale: 0,
                    non_null_count: 1,
                };
                local.insert(digest, accum);
                expected_by_digest
                    .entry(digest)
                    .and_modify(|e| *e = e.checked_merge(accum, "test").unwrap())
                    .or_insert(accum);
            }
            store
                .insert_sorted_entries(&agg_id, local.into_iter().collect())
                .unwrap();
        }

        assert!(store.spill_count() > 0);
        store.seal_aggregate(&agg_id).unwrap();

        let (count, fence_keys_opt, has_permit, initial_reads) =
            inspect_spilled_bucket(&store, &agg_id);
        assert_eq!(count, 200);
        let fence_keys = fence_keys_opt.expect("expected sparse fence index to be retained");
        // 200 entries / 64 per page = 3 full pages + 1 partial tail page of 8 entries.
        assert_eq!(fence_keys.len(), 4);
        assert!(has_permit, "expected ByteBudget permit for fence index");
        assert_eq!(initial_reads, 0);
        assert_eq!(store.spilled_page_reads(&agg_id), 0);

        // Build an unsorted query batch with every key duplicated, NULLs, and missing keys.
        let mut queries: Vec<Option<KeyDigest>> = Vec::new();
        let mut expected_out: Vec<Option<AggregateAccum>> = Vec::new();
        for (digest, accum) in expected_by_digest.iter().rev() {
            queries.push(Some(*digest));
            expected_out.push(Some(*accum));
            queries.push(Some(*digest));
            expected_out.push(Some(*accum));
        }
        queries.push(None);
        expected_out.push(None);
        for missing in 0..5 {
            queries.push(Some(
                store.hash_key(format!("missing-{missing:04}").as_bytes()),
            ));
            expected_out.push(None);
        }

        let results = store.lookup_digests(&agg_id, &queries).unwrap();
        assert_eq!(results, expected_out);
        let reads_after_full = store.spilled_page_reads(&agg_id);
        assert!(
            reads_after_full <= 4,
            "page_reads ({reads_after_full}) must never exceed unique touched pages (4)"
        );
        assert_eq!(reads_after_full, 4);

        // Query only keys strictly smaller than fence_keys[0] -> partition_point == 0 -> 0 reads.
        if let Some(smaller) = decrement_digest(fence_keys[0]) {
            let before = store.spilled_page_reads(&agg_id);
            let res = store
                .lookup_digests(&agg_id, &[Some(smaller), Some(smaller), None])
                .unwrap();
            assert_eq!(res, vec![None, None, None]);
            assert_eq!(
                store.spilled_page_reads(&agg_id),
                before,
                "queries smaller than first fence key must issue zero page reads"
            );
        }

        // Query only keys from a single page (page 1) with duplicates -> exactly 1 page read.
        let sorted_digests: Vec<KeyDigest> = expected_by_digest.keys().copied().collect();
        let page1_queries = vec![
            Some(sorted_digests[ENTRIES_PER_PAGE + 5]),
            Some(sorted_digests[ENTRIES_PER_PAGE + 1]),
            Some(sorted_digests[ENTRIES_PER_PAGE + 5]),
            Some(sorted_digests[ENTRIES_PER_PAGE + 63]),
        ];
        let before_single_page = store.spilled_page_reads(&agg_id);
        let single_page_res = store.lookup_digests(&agg_id, &page1_queries).unwrap();
        assert_eq!(
            single_page_res,
            vec![
                Some(expected_by_digest[&sorted_digests[ENTRIES_PER_PAGE + 5]]),
                Some(expected_by_digest[&sorted_digests[ENTRIES_PER_PAGE + 1]]),
                Some(expected_by_digest[&sorted_digests[ENTRIES_PER_PAGE + 5]]),
                Some(expected_by_digest[&sorted_digests[ENTRIES_PER_PAGE + 63]]),
            ]
        );
        assert_eq!(
            store.spilled_page_reads(&agg_id) - before_single_page,
            1,
            "multiple unique & duplicate queries in one page must coalesce to 1 page read"
        );
    }

    #[test]
    fn spilled_fence_key_exact_hits_decode_full_payload_and_partial_tail_page() {
        let store = AggregateStore::in_temp_dir(16 * AGGREGATE_ENTRY_BYTES).unwrap();
        let agg_id = test_agg_id();

        // 135 entries: 2 full 64-entry pages + 1 partial tail page of 7 entries.
        let mut expected_by_digest: BTreeMap<KeyDigest, AggregateAccum> = BTreeMap::new();
        for c in 1..=135_i128 {
            let digest = store.hash_key(format!("fk-{c:04}").as_bytes());
            let accum = AggregateAccum::Exact {
                sum: c * 1000,
                scale: 2,
                non_null_count: u64::try_from(c).unwrap(),
            };
            expected_by_digest.insert(digest, accum);
        }
        store
            .insert_sorted_entries(
                &agg_id,
                expected_by_digest.iter().map(|(&k, &v)| (k, v)).collect(),
            )
            .unwrap();
        assert!(store.spill_count() > 0);
        store.seal_aggregate(&agg_id).unwrap();

        let (count, fence_keys_opt, has_permit, _) = inspect_spilled_bucket(&store, &agg_id);
        assert_eq!(count, 135);
        assert!(has_permit);
        let fence_keys = fence_keys_opt.expect("expected 3 fence keys");
        assert_eq!(fence_keys.len(), 3);

        let sorted_digests: Vec<KeyDigest> = expected_by_digest.keys().copied().collect();
        let last_tail_key = sorted_digests[134];
        assert_eq!(fence_keys[0], sorted_digests[0]);
        assert_eq!(fence_keys[1], sorted_digests[ENTRIES_PER_PAGE]);
        assert_eq!(fence_keys[2], sorted_digests[ENTRIES_PER_PAGE * 2]);

        // Query every fence key (with duplicates) plus the final record in the partial tail page.
        let queries = vec![
            Some(fence_keys[2]),
            Some(last_tail_key),
            Some(fence_keys[0]),
            Some(fence_keys[1]),
            Some(fence_keys[0]),
        ];
        let results = store.lookup_digests(&agg_id, &queries).unwrap();
        assert_eq!(
            results,
            vec![
                Some(expected_by_digest[&fence_keys[2]]),
                Some(expected_by_digest[&last_tail_key]),
                Some(expected_by_digest[&fence_keys[0]]),
                Some(expected_by_digest[&fence_keys[1]]),
                Some(expected_by_digest[&fence_keys[0]]),
            ]
        );
        assert_eq!(
            store.spilled_page_reads(&agg_id),
            3,
            "exact fence-key hits and tail-page lookup must read each touched page exactly once"
        );
    }

    #[test]
    fn spilled_budget_exhausted_fallback_uses_monotonic_binary_search() {
        // Minimum possible budget (64 bytes = 1 entry): headroom leaves 0 bytes for fence keys.
        let store = AggregateStore::in_temp_dir(AGGREGATE_ENTRY_BYTES).unwrap();
        let agg_id = test_agg_id();

        let mut expected_by_digest: BTreeMap<KeyDigest, AggregateAccum> = BTreeMap::new();
        for c in 1..=150_i128 {
            let digest = store.hash_key(format!("tiny-{c:04}").as_bytes());
            expected_by_digest.insert(
                digest,
                AggregateAccum::Exact {
                    sum: c * 7,
                    scale: 0,
                    non_null_count: 1,
                },
            );
        }
        store
            .insert_sorted_entries(
                &agg_id,
                expected_by_digest.iter().map(|(&k, &v)| (k, v)).collect(),
            )
            .unwrap();
        assert!(store.spill_count() > 0);

        // seal_aggregate must succeed cleanly without a fence index.
        store.seal_aggregate(&agg_id).unwrap();
        let (count, fence_keys_opt, has_permit, page_reads) =
            inspect_spilled_bucket(&store, &agg_id);
        assert_eq!(count, 150);
        assert!(
            fence_keys_opt.is_none(),
            "fence index must be omitted when ByteBudget cannot fit it with headroom"
        );
        assert!(!has_permit);
        assert_eq!(page_reads, 0);

        // Verify exact lookup parity across hits, duplicates, misses, and boundary digests.
        let mut queries: Vec<Option<KeyDigest>> = Vec::new();
        let mut expected_out: Vec<Option<AggregateAccum>> = Vec::new();
        queries.push(Some([0_u8; KEY_DIGEST_BYTES]));
        expected_out.push(None);
        for (digest, accum) in expected_by_digest.iter().rev() {
            queries.push(Some(*digest));
            expected_out.push(Some(*accum));
            queries.push(Some(*digest));
            expected_out.push(Some(*accum));
        }
        queries.push(None);
        expected_out.push(None);
        queries.push(Some([0xFF_u8; KEY_DIGEST_BYTES]));
        expected_out.push(None);

        let results = store.lookup_digests(&agg_id, &queries).unwrap();
        assert_eq!(results, expected_out);
        assert_eq!(store.spilled_page_reads(&agg_id), 0);
    }

    #[test]
    fn merge_empty_spill_file_returns_zero_count_and_no_fence_index() {
        let store = AggregateStore::in_temp_dir(16 * AGGREGATE_ENTRY_BYTES).unwrap();
        let empty_run = store.next_spill_path("empty-run");
        write_sorted_spill_file(&empty_run, &[]).unwrap();
        let merged = store.next_spill_path("empty-merged");
        let (count, fence) = merge_sorted_spill_files(&[empty_run], &merged, 16).unwrap();
        assert_eq!(count, 0);
        assert!(fence.is_none());
    }

    fn make_agg_id(child_column: &str, key_cols: &[&str]) -> AggregateId {
        AggregateId {
            child_table: TableId::new("dbo", "order_lines"),
            child_column: child_column.to_owned(),
            child_key_columns: key_cols.iter().map(|s| (*s).to_owned()).collect(),
        }
    }

    #[test]
    fn grouped_multi_column_exports_and_imports_handle_mixed_keys_nulls_and_fallbacks() {
        let store = Arc::new(AggregateStore::in_temp_dir(1024 * 1024).unwrap());

        // Two exports share `["customer_id"]`; a third export uses a distinct composite key
        // `["tenant_id", "customer_id"]`.
        let agg_subtotal = make_agg_id("subtotal", &["customer_id"]);
        let agg_tax = make_agg_id("tax", &["customer_id"]);
        let agg_fee = make_agg_id("fee", &["tenant_id", "customer_id"]);

        let acc_transform = AggregateAccumulatingTransform::new(
            Vec::new(),
            Vec::new(),
            vec![
                AggregateExport {
                    id: agg_subtotal.clone(),
                },
                AggregateExport {
                    id: agg_fee.clone(),
                },
                AggregateExport {
                    id: agg_tax.clone(),
                },
            ],
            Arc::clone(&store),
        );
        assert_eq!(acc_transform.export_groups.len(), 2);
        assert_eq!(acc_transform.export_groups[0].exports.len(), 2);
        assert_eq!(acc_transform.export_groups[1].exports.len(), 1);

        let child_schema = Arc::new(Schema::new(vec![
            Field::new("tenant_id", DataType::Int64, true),
            Field::new("customer_id", DataType::Int64, true),
            Field::new("subtotal", DataType::Int64, true),
            Field::new("tax", DataType::Decimal128(18, 2), true),
            Field::new("fee", DataType::Float64, true),
        ]));

        // Row breakdown:
        // 0: (t=1, c=10) -> subtotal=100, tax=NULL, fee=2.5   (partial null: tax all-null for c=10!)
        // 1: (t=1, c=10) -> subtotal=50,  tax=NULL, fee=1.5   (still tax=NULL for c=10)
        // 2: (t=1, c=20) -> subtotal=200, tax=15.00, fee=NULL (partial null: fee all-null for (1,20))
        // 3: (t=2, c=20) -> subtotal=30,  tax=2.50,  fee=4.0  (same c=20, different tenant t=2)
        // 4: (t=NULL, c=10) -> subtotal=10, tax=NULL, fee=99.0 (null tenant skips fee, keeps c=10)
        // 5: (t=1, c=NULL) -> subtotal=999, tax=99.99, fee=99.0 (null customer_id skips all)
        let child_batch = RecordBatch::try_new(
            child_schema,
            vec![
                Arc::new(Int64Array::from(vec![
                    Some(1),
                    Some(1),
                    Some(1),
                    Some(2),
                    None,
                    Some(1),
                ])),
                Arc::new(Int64Array::from(vec![
                    Some(10),
                    Some(10),
                    Some(20),
                    Some(20),
                    Some(10),
                    None,
                ])),
                Arc::new(Int64Array::from(vec![
                    Some(100),
                    Some(50),
                    Some(200),
                    Some(30),
                    Some(10),
                    Some(999),
                ])),
                Arc::new(
                    Decimal128Array::from(vec![
                        None,
                        None,
                        Some(1500),
                        Some(250),
                        None,
                        Some(9999),
                    ])
                    .with_precision_and_scale(18, 2)
                    .unwrap(),
                ),
                Arc::new(Float64Array::from(vec![
                    Some(2.5),
                    Some(1.5),
                    None,
                    Some(4.0),
                    Some(99.0),
                    Some(99.0),
                ])),
            ],
        )
        .unwrap();

        let _ = acc_transform.apply(child_batch).unwrap();
        store.seal_aggregate(&agg_subtotal).unwrap();
        store.seal_aggregate(&agg_tax).unwrap();
        store.seal_aggregate(&agg_fee).unwrap();

        // Inject into parent with mixed EmptyGroupFallback and preserve_nulls settings.
        let inject_transform = AggregateInjectTransform::new(
            vec![
                AggregateImport {
                    id: agg_subtotal,
                    parent_key_columns: vec!["customer_id".to_owned()],
                    target_column: "total_subtotal".to_owned(),
                    on_empty_group: EmptyGroupFallback::Zero,
                    preserve_nulls: true,
                },
                AggregateImport {
                    id: agg_fee,
                    parent_key_columns: vec!["tenant_id".to_owned(), "customer_id".to_owned()],
                    target_column: "total_fee".to_owned(),
                    on_empty_group: EmptyGroupFallback::Null,
                    preserve_nulls: false,
                },
                AggregateImport {
                    id: agg_tax,
                    parent_key_columns: vec!["customer_id".to_owned()],
                    target_column: "total_tax".to_owned(),
                    on_empty_group: EmptyGroupFallback::Null,
                    preserve_nulls: false,
                },
            ],
            Arc::clone(&store),
        );
        assert_eq!(inject_transform.import_groups.len(), 2);
        assert_eq!(inject_transform.import_groups[0].imports.len(), 2);
        assert_eq!(inject_transform.import_groups[1].imports.len(), 1);

        let parent_schema = Arc::new(Schema::new(vec![
            Field::new("tenant_id", DataType::Int64, true),
            Field::new("customer_id", DataType::Int64, true),
            Field::new("total_subtotal", DataType::Int64, true),
            Field::new("total_tax", DataType::Decimal128(18, 2), true),
            Field::new("total_fee", DataType::Float64, true),
        ]));

        // Parent rows:
        // 0: (t=1, c=10), orig subtotal=0 -> subtotal=160, tax=NULL (all child taxes were NULL -> no 0-count entry!), fee=4.0
        // 1: (t=1, c=20), orig subtotal=NULL (preserve_nulls=true -> stays NULL), tax=17.50, fee=NULL (all child fees for (1,20) NULL)
        // 2: (t=2, c=20), orig subtotal=1 -> subtotal=230, tax=17.50, fee=4.0
        // 3: (t=1, c=99), orig subtotal=5 -> empty group: subtotal=0 (Zero), tax=NULL (Null), fee=NULL (Null)
        // 4: (t=1, c=NULL), orig subtotal=5 -> null key: subtotal=0 (Zero), tax=NULL, fee=NULL
        let parent_batch = RecordBatch::try_new(
            parent_schema,
            vec![
                Arc::new(Int64Array::from(vec![
                    Some(1),
                    Some(1),
                    Some(2),
                    Some(1),
                    Some(1),
                ])),
                Arc::new(Int64Array::from(vec![
                    Some(10),
                    Some(20),
                    Some(20),
                    Some(99),
                    None,
                ])),
                Arc::new(Int64Array::from(vec![
                    Some(0),
                    None,
                    Some(1),
                    Some(5),
                    Some(5),
                ])),
                Arc::new(
                    Decimal128Array::from(vec![Some(0), None, Some(0), Some(0), Some(0)])
                        .with_precision_and_scale(18, 2)
                        .unwrap(),
                ),
                Arc::new(Float64Array::from(vec![
                    Some(0.0),
                    None,
                    Some(0.0),
                    Some(0.0),
                    Some(0.0),
                ])),
            ],
        )
        .unwrap();

        let out = inject_transform.apply(parent_batch).unwrap();

        let subtotals = out.column(2).as_any().downcast_ref::<Int64Array>().unwrap();
        assert_eq!(subtotals.value(0), 160);
        assert!(subtotals.is_null(1), "preserve_nulls=true must keep NULL");
        assert_eq!(subtotals.value(2), 230);
        assert_eq!(subtotals.value(3), 0, "EmptyGroupFallback::Zero");
        assert_eq!(
            subtotals.value(4),
            0,
            "null key -> EmptyGroupFallback::Zero"
        );

        let taxes = out
            .column(3)
            .as_any()
            .downcast_ref::<Decimal128Array>()
            .unwrap();
        assert!(
            taxes.is_null(0),
            "c=10 had only NULL tax rows; must not emit 0-count entry"
        );
        assert_eq!(taxes.value(1), 1750);
        assert_eq!(taxes.value(2), 1750);
        assert!(taxes.is_null(3));
        assert!(taxes.is_null(4));

        let fees = out
            .column(4)
            .as_any()
            .downcast_ref::<Float64Array>()
            .unwrap();
        assert!((fees.value(0) - 4.0).abs() < 1e-9);
        assert!(
            fees.is_null(1),
            "(1,20) had only NULL fee rows; must not emit 0-count entry"
        );
        assert!((fees.value(2) - 4.0).abs() < 1e-9);
        assert!(fees.is_null(3));
        assert!(fees.is_null(4));

        // Verify metadata is attached only to injected target columns.
        let out_schema = out.schema();
        assert!(
            !out_schema
                .field(0)
                .metadata()
                .contains_key(unbak_policy::AGGREGATE_INJECTED_METADATA_KEY)
        );
        for idx in [2, 3, 4] {
            assert_eq!(
                out_schema
                    .field(idx)
                    .metadata()
                    .get(unbak_policy::AGGREGATE_INJECTED_METADATA_KEY)
                    .map(String::as_str),
                Some("true")
            );
        }
    }

    #[test]
    fn aggregate_inject_caches_output_schema_and_rebuilds_on_schema_change() {
        let store = Arc::new(AggregateStore::in_temp_dir(1024 * 1024).unwrap());
        let agg_a = make_agg_id("a", &["id"]);
        let agg_b = make_agg_id("b", &["id"]);

        let child_schema = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int64, false),
            Field::new("a", DataType::Int64, false),
            Field::new("b", DataType::Int64, false),
        ]));
        let child_batch = RecordBatch::try_new(
            child_schema,
            vec![
                Arc::new(Int64Array::from(vec![1, 1, 2])),
                Arc::new(Int64Array::from(vec![10, 20, 5])),
                Arc::new(Int64Array::from(vec![1, 2, 3])),
            ],
        )
        .unwrap();
        let acc = AggregateAccumulatingTransform::new(
            Vec::new(),
            Vec::new(),
            vec![
                AggregateExport { id: agg_a.clone() },
                AggregateExport { id: agg_b.clone() },
            ],
            Arc::clone(&store),
        );
        let _ = acc.apply(child_batch).unwrap();
        store.seal_aggregate(&agg_a).unwrap();
        store.seal_aggregate(&agg_b).unwrap();

        let inject = AggregateInjectTransform::new(
            vec![
                AggregateImport {
                    id: agg_a,
                    parent_key_columns: vec!["id".to_owned()],
                    target_column: "sum_a".to_owned(),
                    on_empty_group: EmptyGroupFallback::Zero,
                    preserve_nulls: false,
                },
                AggregateImport {
                    id: agg_b,
                    parent_key_columns: vec!["id".to_owned()],
                    target_column: "sum_b".to_owned(),
                    on_empty_group: EmptyGroupFallback::Zero,
                    preserve_nulls: false,
                },
            ],
            Arc::clone(&store),
        );

        let schema_v1 = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int64, false),
            Field::new("sum_a", DataType::Int64, false),
            Field::new("sum_b", DataType::Int64, false),
        ]));
        let batch1 = RecordBatch::try_new(
            Arc::clone(&schema_v1),
            vec![
                Arc::new(Int64Array::from(vec![1, 2])),
                Arc::new(Int64Array::from(vec![0, 0])),
                Arc::new(Int64Array::from(vec![0, 0])),
            ],
        )
        .unwrap();
        let batch2 = RecordBatch::try_new(
            Arc::clone(&schema_v1),
            vec![
                Arc::new(Int64Array::from(vec![2, 3])),
                Arc::new(Int64Array::from(vec![0, 0])),
                Arc::new(Int64Array::from(vec![0, 0])),
            ],
        )
        .unwrap();
        // Structurally identical schema in a fresh Arc should also reuse the cached output schema.
        let schema_v1_clone = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int64, false),
            Field::new("sum_a", DataType::Int64, false),
            Field::new("sum_b", DataType::Int64, false),
        ]));
        let batch3 = RecordBatch::try_new(
            schema_v1_clone,
            vec![
                Arc::new(Int64Array::from(vec![1])),
                Arc::new(Int64Array::from(vec![0])),
                Arc::new(Int64Array::from(vec![0])),
            ],
        )
        .unwrap();

        let out1 = inject.apply(batch1).unwrap();
        let out2 = inject.apply(batch2).unwrap();
        let out3 = inject.apply(batch3).unwrap();

        assert!(
            Arc::ptr_eq(&out1.schema(), &out2.schema()),
            "consecutive batches with the same SchemaRef must reuse cached output SchemaRef"
        );
        assert!(
            Arc::ptr_eq(&out1.schema(), &out3.schema()),
            "structurally equal SchemaRef must reuse cached output SchemaRef"
        );

        // Now send a batch with a different schema (reordered columns + extra column).
        let schema_v2 = Arc::new(Schema::new(vec![
            Field::new("extra", DataType::Int64, false),
            Field::new("sum_b", DataType::Int64, false),
            Field::new("id", DataType::Int64, false),
            Field::new("sum_a", DataType::Int64, false),
        ]));
        let batch4 = RecordBatch::try_new(
            Arc::clone(&schema_v2),
            vec![
                Arc::new(Int64Array::from(vec![7, 8])),
                Arc::new(Int64Array::from(vec![0, 0])),
                Arc::new(Int64Array::from(vec![1, 2])),
                Arc::new(Int64Array::from(vec![0, 0])),
            ],
        )
        .unwrap();
        let batch5 = RecordBatch::try_new(
            schema_v2,
            vec![
                Arc::new(Int64Array::from(vec![9])),
                Arc::new(Int64Array::from(vec![0])),
                Arc::new(Int64Array::from(vec![1])),
                Arc::new(Int64Array::from(vec![0])),
            ],
        )
        .unwrap();

        let out4 = inject.apply(batch4).unwrap();
        let out5 = inject.apply(batch5).unwrap();
        assert!(
            !Arc::ptr_eq(&out1.schema(), &out4.schema()),
            "different input schema must rebuild cached output SchemaRef"
        );
        assert!(
            Arc::ptr_eq(&out4.schema(), &out5.schema()),
            "subsequent batch with new schema must reuse refreshed output SchemaRef"
        );
        assert_eq!(
            out4.column(1)
                .as_any()
                .downcast_ref::<Int64Array>()
                .unwrap()
                .values(),
            &[3, 3]
        );
        assert_eq!(
            out4.column(3)
                .as_any()
                .downcast_ref::<Int64Array>()
                .unwrap()
                .values(),
            &[30, 5]
        );
    }

    #[test]
    fn two_wave_tight_budget_evicts_sealed_in_memory_and_avoids_direct_spill_amplification() {
        // Budget fits 80 entries (5120 bytes) total across all waves.
        let store = AggregateStore::in_temp_dir(80 * AGGREGATE_ENTRY_BYTES).unwrap();
        let agg_wave1 = AggregateId {
            child_table: TableId::new("dbo", "wave1_items"),
            child_key_columns: vec!["parent_id".to_owned()],
            child_column: "amount".to_owned(),
        };
        let agg_wave2 = AggregateId {
            child_table: TableId::new("dbo", "wave2_items"),
            child_key_columns: vec!["parent_id".to_owned()],
            child_column: "amount".to_owned(),
        };

        // Wave 1 fills 100% of ByteBudget (80 entries across 2 pages) and seals in memory.
        let mut wave1_expected: BTreeMap<KeyDigest, AggregateAccum> = BTreeMap::new();
        for c in 1..=80_i128 {
            let digest = store.hash_key(format!("w1-{c:04}").as_bytes());
            wave1_expected.insert(
                digest,
                AggregateAccum::Exact {
                    sum: c * 10,
                    scale: 0,
                    non_null_count: 1,
                },
            );
        }
        store
            .insert_sorted_entries(
                &agg_wave1,
                wave1_expected.iter().map(|(&k, &v)| (k, v)).collect(),
            )
            .unwrap();
        assert_eq!(store.spill_count(), 0);
        store.seal_aggregate(&agg_wave1).unwrap();
        assert_eq!(store.budget().available(), 0);

        // Wave 2 sends 20 batches with the same 70 keys. Evicting wave 1 frees 79 entries of
        // headroom (80 entries minus 2 fence keys = 5056 bytes), so all 20 batches merge in
        // memory with only 1 spill total (wave 1's eviction) instead of 20 direct spill files.
        let mut wave2_expected: BTreeMap<KeyDigest, AggregateAccum> = BTreeMap::new();
        for round in 0..20_i128 {
            let mut batch: BTreeMap<KeyDigest, AggregateAccum> = BTreeMap::new();
            for c in 1..=70_i128 {
                let digest = store.hash_key(format!("w2-{c:04}").as_bytes());
                let accum = AggregateAccum::Exact {
                    sum: c + round,
                    scale: 0,
                    non_null_count: 1,
                };
                batch.insert(digest, accum);
                wave2_expected
                    .entry(digest)
                    .and_modify(|e| *e = e.checked_merge(accum, "test").unwrap())
                    .or_insert(accum);
            }
            store
                .insert_sorted_entries(&agg_wave2, batch.into_iter().collect())
                .unwrap();
        }
        assert_eq!(
            store.spill_count(),
            1,
            "wave 2 must merge repeated batches in memory after evicting wave 1"
        );

        // Add 80 more distinct keys to wave 2 (total 150 keys across 3 pages) so wave 2 also
        // spills and seals to disk with a fence index.
        let mut extra_batch: BTreeMap<KeyDigest, AggregateAccum> = BTreeMap::new();
        for c in 71..=150_i128 {
            let digest = store.hash_key(format!("w2-{c:04}").as_bytes());
            let accum = AggregateAccum::Exact {
                sum: c * 5,
                scale: 0,
                non_null_count: 1,
            };
            extra_batch.insert(digest, accum);
            wave2_expected.insert(digest, accum);
        }
        store
            .insert_sorted_entries(&agg_wave2, extra_batch.into_iter().collect())
            .unwrap();
        assert!(
            store.spill_count() <= 3,
            "expected bounded spill count without direct-spill amplification, got {}",
            store.spill_count()
        );
        store.seal_aggregate(&agg_wave2).unwrap();

        // Both buckets must be spilled with retained sparse fence indexes and permits.
        let (w1_count, w1_fence, w1_permit, _) = inspect_spilled_bucket(&store, &agg_wave1);
        assert_eq!(w1_count, 80);
        assert_eq!(w1_fence.expect("wave 1 fence index").len(), 2);
        assert!(w1_permit);

        let (w2_count, w2_fence, w2_permit, _) = inspect_spilled_bucket(&store, &agg_wave2);
        assert_eq!(w2_count, 150);
        assert_eq!(w2_fence.expect("wave 2 fence index").len(), 3);
        assert!(w2_permit);

        // Verify exact sums and indexed page reads for both waves.
        let w1_queries: Vec<Option<KeyDigest>> =
            wave1_expected.keys().rev().copied().map(Some).collect();
        let w1_expected_out: Vec<Option<AggregateAccum>> =
            wave1_expected.values().rev().copied().map(Some).collect();
        assert_eq!(
            store.lookup_digests(&agg_wave1, &w1_queries).unwrap(),
            w1_expected_out
        );
        assert_eq!(store.spilled_page_reads(&agg_wave1), 2);

        let w2_queries: Vec<Option<KeyDigest>> =
            wave2_expected.keys().rev().copied().map(Some).collect();
        let w2_expected_out: Vec<Option<AggregateAccum>> =
            wave2_expected.values().rev().copied().map(Some).collect();
        assert_eq!(
            store.lookup_digests(&agg_wave2, &w2_queries).unwrap(),
            w2_expected_out
        );
        assert_eq!(store.spilled_page_reads(&agg_wave2), 3);
    }

    #[test]
    fn seal_aggregate_reclaims_sealed_in_memory_permit_for_fence_index() {
        // 16 entries (1024 bytes): wave 1 holds 15 entries (960 bytes), leaving 1 entry (64 bytes)
        // of headroom so wave 2 spills its mutable bucket without evicting wave 1 during insert.
        let store = AggregateStore::in_temp_dir(16 * AGGREGATE_ENTRY_BYTES).unwrap();
        let agg_wave1 = AggregateId {
            child_table: TableId::new("dbo", "wave1_small"),
            child_key_columns: vec!["parent_id".to_owned()],
            child_column: "amount".to_owned(),
        };
        let agg_wave2 = AggregateId {
            child_table: TableId::new("dbo", "wave2_large"),
            child_key_columns: vec!["parent_id".to_owned()],
            child_column: "amount".to_owned(),
        };

        let mut wave1_expected: BTreeMap<KeyDigest, AggregateAccum> = BTreeMap::new();
        for c in 1..=15_i128 {
            let digest = store.hash_key(format!("s1-{c:04}").as_bytes());
            wave1_expected.insert(
                digest,
                AggregateAccum::Exact {
                    sum: c * 3,
                    scale: 0,
                    non_null_count: 1,
                },
            );
        }
        store
            .insert_sorted_entries(
                &agg_wave1,
                wave1_expected.iter().map(|(&k, &v)| (k, v)).collect(),
            )
            .unwrap();
        store.seal_aggregate(&agg_wave1).unwrap();
        assert_eq!(store.budget().available(), AGGREGATE_ENTRY_BYTES);

        // Wave 2 inserts 130 entries (3 pages -> needs 3*32 + 64 = 160 bytes for fence + headroom).
        let mut wave2_expected: BTreeMap<KeyDigest, AggregateAccum> = BTreeMap::new();
        for c in 1..=130_i128 {
            let digest = store.hash_key(format!("s2-{c:04}").as_bytes());
            wave2_expected.insert(
                digest,
                AggregateAccum::Exact {
                    sum: c * 7,
                    scale: 0,
                    non_null_count: 1,
                },
            );
        }
        store
            .insert_sorted_entries(
                &agg_wave2,
                wave2_expected.iter().map(|(&k, &v)| (k, v)).collect(),
            )
            .unwrap();

        // seal_aggregate must evict wave 1 to reclaim enough headroom for wave 2's fence index.
        store.seal_aggregate(&agg_wave2).unwrap();

        let (w1_count, w1_fence, w1_permit, _) = inspect_spilled_bucket(&store, &agg_wave1);
        assert_eq!(w1_count, 15);
        assert_eq!(w1_fence.expect("wave 1 fence index").len(), 1);
        assert!(w1_permit);

        let (w2_count, w2_fence, w2_permit, _) = inspect_spilled_bucket(&store, &agg_wave2);
        assert_eq!(w2_count, 130);
        assert_eq!(w2_fence.expect("wave 2 fence index").len(), 3);
        assert!(w2_permit);

        let w2_queries: Vec<Option<KeyDigest>> = wave2_expected.keys().copied().map(Some).collect();
        let w2_out: Vec<Option<AggregateAccum>> =
            wave2_expected.values().copied().map(Some).collect();
        assert_eq!(
            store.lookup_digests(&agg_wave2, &w2_queries).unwrap(),
            w2_out
        );
        assert_eq!(store.spilled_page_reads(&agg_wave2), 3);
    }

    #[test]
    fn sealed_spill_write_failure_preserves_in_memory_bucket_and_clears_spilling_state() {
        let store = AggregateStore::in_temp_dir(10 * AGGREGATE_ENTRY_BYTES).unwrap();
        let agg_id = test_agg_id();

        let mut expected: BTreeMap<KeyDigest, AggregateAccum> = BTreeMap::new();
        for c in 1..=10_i128 {
            let digest = store.hash_key(format!("err-{c:04}").as_bytes());
            expected.insert(
                digest,
                AggregateAccum::Exact {
                    sum: c * 11,
                    scale: 0,
                    non_null_count: 1,
                },
            );
        }
        store
            .insert_sorted_entries(&agg_id, expected.iter().map(|(&k, &v)| (k, v)).collect())
            .unwrap();
        store.seal_aggregate(&agg_id).unwrap();

        let (victim_id, _good_path, sealed_ref) = {
            let mut guard = store.inner.lock().unwrap();
            store
                .try_detach_sealed_in_memory_victim(&mut guard)
                .expect("expected sealed in-memory victim")
        };
        assert_eq!(victim_id, agg_id);

        let invalid_path = store.spill_dir.join("missing_subdir").join("fail.agg");
        let err = store.complete_sealed_spill(&victim_id, invalid_path, sealed_ref);
        assert!(
            err.is_err(),
            "expected I/O error for missing parent directory"
        );

        // Verify spilling flag and active_spills reset, and InMemory data + permit stayed intact.
        {
            let guard = store.inner.lock().unwrap();
            assert_eq!(guard.active_spills, 0);
            let Some(AggregateBucketState::Sealed {
                sealed,
                permit,
                spilling,
            }) = guard.buckets.get(&agg_id)
            else {
                panic!("expected sealed bucket");
            };
            assert!(!spilling);
            assert!(permit.is_some());
            assert!(matches!(sealed.as_ref(), SealedAggregate::InMemory { .. }));
        }

        let queries: Vec<Option<KeyDigest>> = expected.keys().copied().map(Some).collect();
        let expected_out: Vec<Option<AggregateAccum>> =
            expected.values().copied().map(Some).collect();
        assert_eq!(
            store.lookup_digests(&agg_id, &queries).unwrap(),
            expected_out
        );
    }

    #[test]
    fn concurrent_lookup_digests_during_sealed_eviction_returns_exact_sums() {
        let store = Arc::new(AggregateStore::in_temp_dir(80 * AGGREGATE_ENTRY_BYTES).unwrap());
        let agg_wave1 = AggregateId {
            child_table: TableId::new("dbo", "conc_wave1"),
            child_key_columns: vec!["parent_id".to_owned()],
            child_column: "amount".to_owned(),
        };
        let agg_wave2 = AggregateId {
            child_table: TableId::new("dbo", "conc_wave2"),
            child_key_columns: vec!["parent_id".to_owned()],
            child_column: "amount".to_owned(),
        };

        let mut wave1_expected: BTreeMap<KeyDigest, AggregateAccum> = BTreeMap::new();
        for c in 1..=80_i128 {
            let digest = store.hash_key(format!("cw1-{c:04}").as_bytes());
            wave1_expected.insert(
                digest,
                AggregateAccum::Exact {
                    sum: c * 17,
                    scale: 0,
                    non_null_count: 1,
                },
            );
        }
        store
            .insert_sorted_entries(
                &agg_wave1,
                wave1_expected.iter().map(|(&k, &v)| (k, v)).collect(),
            )
            .unwrap();
        store.seal_aggregate(&agg_wave1).unwrap();

        let queries = Arc::new(wave1_expected.keys().copied().map(Some).collect::<Vec<_>>());
        let expected_out = Arc::new(
            wave1_expected
                .values()
                .copied()
                .map(Some)
                .collect::<Vec<_>>(),
        );

        let mut handles = Vec::new();
        for _ in 0..4 {
            let store_clone = Arc::clone(&store);
            let agg_clone = agg_wave1.clone();
            let q_clone = Arc::clone(&queries);
            let e_clone = Arc::clone(&expected_out);
            handles.push(std::thread::spawn(move || {
                for _ in 0..25 {
                    let actual = store_clone.lookup_digests(&agg_clone, &q_clone).unwrap();
                    assert_eq!(actual, *e_clone);
                }
            }));
        }

        // Concurrently trigger wave 2 insertions that evict wave 1 from memory to disk.
        let mut wave2_entries: BTreeMap<KeyDigest, AggregateAccum> = BTreeMap::new();
        for c in 1..=60_i128 {
            let digest = store.hash_key(format!("cw2-{c:04}").as_bytes());
            wave2_entries.insert(
                digest,
                AggregateAccum::Exact {
                    sum: c * 23,
                    scale: 0,
                    non_null_count: 1,
                },
            );
        }
        store
            .insert_sorted_entries(&agg_wave2, wave2_entries.into_iter().collect())
            .unwrap();
        store.seal_aggregate(&agg_wave2).unwrap();

        for handle in handles {
            handle.join().unwrap();
        }

        let (w1_count, w1_fence, w1_permit, _) = inspect_spilled_bucket(&store, &agg_wave1);
        assert_eq!(w1_count, 80);
        assert_eq!(w1_fence.expect("wave 1 fence index").len(), 2);
        assert!(w1_permit);
    }

    #[test]
    fn retain_fence_index_from_permit_checks_headroom_before_allocating() {
        // Capacity = 1 entry (64 bytes), min_headroom = 64 bytes => max_index_bytes = 0.
        // Projected fence index (1 key = 32 bytes) must be rejected without splitting the permit.
        let tight_budget = ByteBudget::new(AGGREGATE_ENTRY_BYTES).unwrap();
        let mut tight_permit = tight_budget.try_acquire(AGGREGATE_ENTRY_BYTES).unwrap();
        let entries = vec![(
            [1_u8; KEY_DIGEST_BYTES],
            AggregateAccum::Exact {
                sum: 1,
                scale: 0,
                non_null_count: 1,
            },
        )];
        let (fence, fence_permit) = retain_fence_index_from_permit(
            &tight_budget,
            &entries,
            &mut tight_permit,
            AGGREGATE_ENTRY_BYTES,
        );
        assert!(fence.is_none());
        assert!(fence_permit.is_none());
        assert_eq!(
            tight_permit.as_ref().map(BudgetPermit::bytes),
            Some(AGGREGATE_ENTRY_BYTES)
        );

        // With 2 entries of capacity (128 bytes), 1 fence key (32 bytes) + 64 bytes headroom fits.
        let roomy_budget = ByteBudget::new(2 * AGGREGATE_ENTRY_BYTES).unwrap();
        let mut roomy_permit = roomy_budget.try_acquire(2 * AGGREGATE_ENTRY_BYTES).unwrap();
        let (fence, fence_permit) = retain_fence_index_from_permit(
            &roomy_budget,
            &entries,
            &mut roomy_permit,
            AGGREGATE_ENTRY_BYTES,
        );
        assert_eq!(fence, Some(vec![[1_u8; KEY_DIGEST_BYTES]]));
        assert_eq!(
            fence_permit.as_ref().map(BudgetPermit::bytes),
            Some(KEY_DIGEST_BYTES)
        );
        assert_eq!(
            roomy_permit.as_ref().map(BudgetPermit::bytes),
            Some(2 * AGGREGATE_ENTRY_BYTES - KEY_DIGEST_BYTES)
        );
    }

    #[test]
    fn active_spill_guard_drop_on_panic_clears_state_and_wakes_waiters() {
        let store = Arc::new(AggregateStore::in_temp_dir(10 * AGGREGATE_ENTRY_BYTES).unwrap());
        let agg_id = test_agg_id();

        let entries = vec![(
            store.hash_key(b"panic-key"),
            AggregateAccum::Exact {
                sum: 42,
                scale: 0,
                non_null_count: 1,
            },
        )];
        store.insert_sorted_entries(&agg_id, entries).unwrap();
        store.seal_aggregate(&agg_id).unwrap();

        let (victim_id, _path, _sealed_ref) = {
            let mut guard = store.inner.lock().unwrap();
            store
                .try_detach_sealed_in_memory_victim(&mut guard)
                .expect("expected sealed in-memory victim")
        };

        let waiter_store = Arc::clone(&store);
        let (ready_tx, ready_rx) = std::sync::mpsc::channel();
        let waiter = std::thread::spawn(move || {
            let mut guard = waiter_store.inner.lock().unwrap();
            ready_tx.send(()).unwrap();
            while guard.active_spills > 0 {
                guard = waiter_store.spill_done.wait(guard).unwrap();
            }
        });
        ready_rx.recv().unwrap();

        let panic_result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _spill_guard = ActiveSpillGuard::new(&store, Some(&victim_id));
            panic!("simulated spill panic");
        }));
        assert!(panic_result.is_err());

        // Waiter must wake up promptly instead of deadlocking.
        waiter.join().unwrap();

        let guard = store.inner.lock().unwrap();
        assert_eq!(guard.active_spills, 0);
        let Some(AggregateBucketState::Sealed { spilling, .. }) = guard.buckets.get(&agg_id) else {
            panic!("expected sealed bucket");
        };
        assert!(!spilling);
    }
}
