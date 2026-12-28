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
use std::sync::{Arc, Mutex, RwLock};

use arrow_array::builder::{
    Decimal128Builder, Float32Builder, Float64Builder, Int8Builder, Int16Builder, Int32Builder,
    Int64Builder, UInt8Builder, UInt16Builder, UInt32Builder, UInt64Builder,
};
use arrow_array::{
    Array, ArrayRef, Decimal128Array, Float32Array, Float64Array, Int8Array, Int16Array,
    Int32Array, Int64Array, RecordBatch, UInt8Array, UInt16Array, UInt32Array, UInt64Array,
};
use arrow_schema::{DataType, Field, Schema, SchemaRef};
use hmac::{Hmac, KeyInit, Mac};
use sha2::Sha256;
use unbak_core::{BudgetPermit, ByteBudget, Error, Transform};
use unbak_policy::{
    AggregateExport, AggregateId, AggregateImport, CROSS_TABLE_SUM_INJECTED_METADATA_KEY,
    EmptyGroupFallback, RowPredicate,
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
                let sum = f64::from_le_bytes(sum_bytes);
                if !sum.is_finite() {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::InvalidData,
                        "non-finite float sum in aggregate spill record",
                    ));
                }
                Self::Float {
                    sum,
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

type PendingSpill = (
    AggregateId,
    PathBuf,
    Vec<(KeyDigest, AggregateAccum)>,
    Option<BudgetPermit>,
);

enum SealedAggregate {
    InMemory {
        entries: Vec<(KeyDigest, AggregateAccum)>,
        _permit: Option<BudgetPermit>,
    },
    Spilled {
        file: PositionalFile,
        count: u64,
        _path: PathBuf,
    },
}

enum AggregateBucketState {
    Mutable(MutableAggregateBucket),
    Sealed(Arc<SealedAggregate>),
}

impl Default for AggregateBucketState {
    fn default() -> Self {
        Self::Mutable(MutableAggregateBucket::default())
    }
}

struct AggregateStoreInner {
    spill_count: u64,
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
                buckets: BTreeMap::new(),
            }),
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

    /// Accumulate a batch of `(child_key_columns, masked_values)` into `agg_id`.
    ///
    /// Pre-aggregates per batch before acquiring the store mutex, reserves exact
    /// [`AGGREGATE_ENTRY_BYTES`] permits from [`ByteBudget`] for new keys, and spills sorted runs
    /// to disk whenever memory pressure exceeds budget.
    ///
    /// # Errors
    /// Returns [`unbak_core::Error`] on type mismatch, checked overflow, post-seal accumulation,
    /// or spill I/O failure.
    pub fn accumulate_batch(
        &self,
        agg_id: &AggregateId,
        key_batch: &RecordBatch,
        key_columns: &[String],
        values: &dyn Array,
    ) -> unbak_core::Result<()> {
        let n = key_batch.num_rows();
        if n == 0 {
            return Ok(());
        }
        if values.len() != n {
            return Err(Error::data(
                "aggregate_accumulate",
                format!(
                    "child value array length ({}) does not match key batch rows ({n})",
                    values.len()
                ),
            ));
        }

        let key_indices = resolve_col_indices(key_batch.schema_ref(), key_columns)?;
        let encoder = BatchKeyEncoder::try_new(key_batch, &key_indices)?;
        let mut key_buf = Vec::new();
        let mut local: BTreeMap<KeyDigest, AggregateAccum> = BTreeMap::new();

        accumulate_arrow_column(
            &encoder,
            values,
            &mut key_buf,
            |buf| self.hash_key(buf),
            &mut local,
        )?;

        if local.is_empty() {
            return Ok(());
        }

        self.insert_local_map(agg_id, local)
    }

    /// Insert a pre-aggregated map of `(KeyDigest, AggregateAccum)` entries into `agg_id`,
    /// spilling sorted runs to disk whenever [`ByteBudget`] reservations are full.
    ///
    /// # Errors
    /// Returns [`unbak_core::Error`] on lock poisoning, post-seal insertion, overflow, or spill I/O.
    pub fn insert_local_map(
        &self,
        agg_id: &AggregateId,
        local: BTreeMap<KeyDigest, AggregateAccum>,
    ) -> unbak_core::Result<()> {
        if local.is_empty() {
            return Ok(());
        }
        let max_entries_by_cap = (self.budget.capacity() / AGGREGATE_ENTRY_BYTES).max(1);
        let mut pending: Vec<(KeyDigest, AggregateAccum)> = local.into_iter().collect();
        let mut cursor = 0usize;

        while cursor < pending.len() {
            let mut to_spill: Option<PendingSpill> = None;
            {
                let mut guard = self
                    .inner
                    .lock()
                    .map_err(|_| Error::bug("aggregate store lock poisoned"))?;

                if matches!(
                    guard.buckets.get(agg_id),
                    Some(AggregateBucketState::Sealed(_))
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
                    if let Some(AggregateBucketState::Mutable(victim)) =
                        guard.buckets.get_mut(&victim_id)
                    {
                        let drained: Vec<(KeyDigest, AggregateAccum)> =
                            std::mem::take(&mut victim.in_memory).into_iter().collect();
                        let permit = victim.permit.take();
                        to_spill = Some((victim_id, spill_path, drained, permit));
                    }
                } else {
                    // Nothing in-memory to spill; spill a chunk directly from `pending`.
                    let take = remaining.min(max_entries_by_cap);
                    let spill_path = self.next_spill_path("direct");
                    let chunk = pending[cursor..cursor + take].to_vec();
                    let entry = guard.buckets.entry(agg_id.clone()).or_default();
                    let AggregateBucketState::Mutable(_) = entry else {
                        return Err(Error::bug("aggregate bucket unexpectedly sealed"));
                    };
                    cursor += take;
                    to_spill = Some((agg_id.clone(), spill_path, chunk, None));
                }
            }

            if let Some((target_id, path, entries, permit)) = to_spill {
                write_sorted_spill_file(&path, &entries)?;
                {
                    let mut guard = self
                        .inner
                        .lock()
                        .map_err(|_| Error::bug("aggregate store lock poisoned"))?;
                    let entry = guard.buckets.entry(target_id).or_default();
                    let AggregateBucketState::Mutable(bucket) = entry else {
                        return Err(Error::bug("aggregate bucket unexpectedly sealed"));
                    };
                    bucket.spill_files.push(path);
                    guard.spill_count = guard.spill_count.saturating_add(1);
                }
                // Drop permit only after spill write completes, freeing ByteBudget headroom.
                drop(permit);
            }
        }

        Ok(())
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
            match guard.buckets.remove(agg_id) {
                None => {
                    guard.buckets.insert(
                        agg_id.clone(),
                        AggregateBucketState::Sealed(Arc::new(SealedAggregate::InMemory {
                            entries: Vec::new(),
                            _permit: None,
                        })),
                    );
                    return Ok(());
                }
                Some(AggregateBucketState::Sealed(s)) => {
                    guard
                        .buckets
                        .insert(agg_id.clone(), AggregateBucketState::Sealed(s));
                    return Ok(());
                }
                Some(AggregateBucketState::Mutable(bucket)) => bucket,
            }
        };

        let sealed = if extracted.spill_files.is_empty() {
            let entries: Vec<(KeyDigest, AggregateAccum)> =
                extracted.in_memory.into_iter().collect();
            Arc::new(SealedAggregate::InMemory {
                entries,
                _permit: extracted.permit,
            })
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
                    let _count = merge_sorted_spill_files(chunk, &merged_path)?;
                    for old in chunk {
                        let _ = fs::remove_file(old);
                    }
                    next_round.push(merged_path);
                }
                run_files = next_round;
            }

            let final_path = self.next_spill_path("sealed");
            let count = merge_sorted_spill_files(&run_files, &final_path)?;
            for old in &run_files {
                let _ = fs::remove_file(old);
            }
            let file = PositionalFile::open_read_only(&final_path).map_err(|err| {
                Error::transient(
                    "aggregate_seal_open",
                    format!("failed to open sealed aggregate spill file: {err}"),
                )
            })?;
            Arc::new(SealedAggregate::Spilled {
                file,
                count,
                _path: final_path,
            })
        };

        let mut guard = self
            .inner
            .lock()
            .map_err(|_| Error::bug("aggregate store lock poisoned"))?;
        guard
            .buckets
            .insert(agg_id.clone(), AggregateBucketState::Sealed(sealed));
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
                Some(AggregateBucketState::Sealed(s)) => Arc::clone(s),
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
            SealedAggregate::Spilled { file, count, .. } => {
                if *count == 0 {
                    return Ok(out);
                }
                let mut indexed: Vec<(KeyDigest, usize)> = queries
                    .iter()
                    .enumerate()
                    .filter_map(|(i, q)| q.map(|d| (d, i)))
                    .collect();
                indexed.sort_unstable_by_key(|(d, _)| *d);

                let mut i = 0usize;
                while i < indexed.len() {
                    let target = indexed[i].0;
                    let mut end = i + 1;
                    while end < indexed.len() && indexed[end].0 == target {
                        end += 1;
                    }
                    let found = positional_binary_search_aggregate(file, *count, &target).map_err(
                        |err| {
                            Error::transient(
                                "aggregate_spill_read",
                                format!("failed reading spilled aggregate file: {err}"),
                            )
                        },
                    )?;
                    if let Some(accum) = found {
                        for &(_, row_idx) in &indexed[i..end] {
                            out[row_idx] = Some(accum);
                        }
                    }
                    i = end;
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

fn merge_sorted_spill_files(inputs: &[PathBuf], output_path: &Path) -> unbak_core::Result<u64> {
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
        count = count.saturating_add(1);
    }

    writer.flush().map_err(|err| {
        Error::transient(
            "aggregate_merge_flush",
            format!("failed to flush merged aggregate file: {err}"),
        )
    })?;
    Ok(count)
}

fn positional_binary_search_aggregate(
    file: &PositionalFile,
    count: u64,
    target: &KeyDigest,
) -> std::io::Result<Option<AggregateAccum>> {
    if count == 0 {
        return Ok(None);
    }
    let mut lo: u64 = 0;
    let mut hi: u64 = count;
    let mut buf = [0_u8; AGGREGATE_ENTRY_BYTES];
    let stride = u64::try_from(AGGREGATE_ENTRY_BYTES).unwrap_or(64);

    while lo < hi {
        let mid = lo + (hi - lo) / 2;
        let byte_offset = mid.checked_mul(stride).ok_or_else(|| {
            std::io::Error::new(std::io::ErrorKind::InvalidData, "spill offset overflow")
        })?;
        file.read_exact_at(byte_offset, &mut buf)?;
        let key_slice = &buf[0..KEY_DIGEST_BYTES];
        match key_slice.cmp(target.as_slice()) {
            std::cmp::Ordering::Equal => {
                let (_, accum) = AggregateAccum::decode_record(&buf)?;
                return Ok(Some(accum));
            }
            std::cmp::Ordering::Less => lo = mid + 1,
            std::cmp::Ordering::Greater => hi = mid,
        }
    }
    Ok(None)
}

fn accumulate_arrow_column<F>(
    encoder: &BatchKeyEncoder<'_>,
    values: &dyn Array,
    key_buf: &mut Vec<u8>,
    hash_fn: F,
    local: &mut BTreeMap<KeyDigest, AggregateAccum>,
) -> unbak_core::Result<()>
where
    F: Fn(&[u8]) -> KeyDigest,
{
    let n = values.len();
    macro_rules! acc_int {
        ($arr_ty:ty) => {{
            let arr = values.as_any().downcast_ref::<$arr_ty>().ok_or_else(|| {
                Error::data("aggregate_accumulate", "unexpected integer array downcast")
            })?;
            for row in 0..n {
                if arr.is_null(row) || !encoder.encode_row_into(row, key_buf)? {
                    continue;
                }
                let digest = hash_fn(key_buf);
                let val = AggregateAccum::Exact {
                    sum: i128::from(arr.value(row)),
                    scale: 0,
                    non_null_count: 1,
                };
                match local.get_mut(&digest) {
                    Some(existing) => {
                        *existing = existing.checked_merge(val, "aggregate_accumulate")?;
                    }
                    None => {
                        local.insert(digest, val);
                    }
                }
            }
        }};
    }

    match values.data_type() {
        DataType::Int8 => acc_int!(Int8Array),
        DataType::Int16 => acc_int!(Int16Array),
        DataType::Int32 => acc_int!(Int32Array),
        DataType::Int64 => acc_int!(Int64Array),
        DataType::UInt8 => acc_int!(UInt8Array),
        DataType::UInt16 => acc_int!(UInt16Array),
        DataType::UInt32 => acc_int!(UInt32Array),
        DataType::UInt64 => acc_int!(UInt64Array),
        DataType::Float32 => {
            let arr = values
                .as_any()
                .downcast_ref::<Float32Array>()
                .ok_or_else(|| Error::data("aggregate_accumulate", "Float32 downcast failed"))?;
            for row in 0..n {
                if arr.is_null(row) || !encoder.encode_row_into(row, key_buf)? {
                    continue;
                }
                let v = f64::from(arr.value(row));
                if !v.is_finite() {
                    return Err(Error::data(
                        "aggregate_accumulate",
                        "non-finite float in cross-table sum child column",
                    ));
                }
                let digest = hash_fn(key_buf);
                let val = AggregateAccum::Float {
                    sum: v,
                    non_null_count: 1,
                };
                match local.get_mut(&digest) {
                    Some(existing) => {
                        *existing = existing.checked_merge(val, "aggregate_accumulate")?;
                    }
                    None => {
                        local.insert(digest, val);
                    }
                }
            }
        }
        DataType::Float64 => {
            let arr = values
                .as_any()
                .downcast_ref::<Float64Array>()
                .ok_or_else(|| Error::data("aggregate_accumulate", "Float64 downcast failed"))?;
            for row in 0..n {
                if arr.is_null(row) || !encoder.encode_row_into(row, key_buf)? {
                    continue;
                }
                let v = arr.value(row);
                if !v.is_finite() {
                    return Err(Error::data(
                        "aggregate_accumulate",
                        "non-finite float in cross-table sum child column",
                    ));
                }
                let digest = hash_fn(key_buf);
                let val = AggregateAccum::Float {
                    sum: v,
                    non_null_count: 1,
                };
                match local.get_mut(&digest) {
                    Some(existing) => {
                        *existing = existing.checked_merge(val, "aggregate_accumulate")?;
                    }
                    None => {
                        local.insert(digest, val);
                    }
                }
            }
        }
        DataType::Decimal128(_, scale) => {
            let scale = *scale;
            let arr = values
                .as_any()
                .downcast_ref::<Decimal128Array>()
                .ok_or_else(|| Error::data("aggregate_accumulate", "Decimal128 downcast failed"))?;
            for row in 0..n {
                if arr.is_null(row) || !encoder.encode_row_into(row, key_buf)? {
                    continue;
                }
                let digest = hash_fn(key_buf);
                let val = AggregateAccum::Exact {
                    sum: arr.value(row),
                    scale,
                    non_null_count: 1,
                };
                match local.get_mut(&digest) {
                    Some(existing) => {
                        *existing = existing.checked_merge(val, "aggregate_accumulate")?;
                    }
                    None => {
                        local.insert(digest, val);
                    }
                }
            }
        }
        other => {
            return Err(Error::data(
                "aggregate_accumulate",
                format!("unsupported numeric child column type `{other:?}` for cross-table sum"),
            ));
        }
    }
    Ok(())
}

/// Child-table transform wrapper that evaluates row exclusions, executes the child table's
/// de-identification chain, and accumulates masked numeric child values keyed by source FK tuples
/// into [`AggregateStore`].
pub struct AggregateAccumulatingTransform {
    exclude_predicates: Vec<RowPredicate>,
    exclude_cache: RwLock<Option<Arc<BoundPredicateList>>>,
    inner_chain: Vec<Arc<dyn Transform>>,
    exports: Vec<AggregateExport>,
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
            exports,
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

        for export in &self.exports {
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
            self.store.accumulate_batch(
                &export.id,
                &filtered,
                &export.id.child_key_columns,
                val_col.as_ref(),
            )?;
        }

        Ok(out_batch)
    }
}

/// Parent-table transform inserted immediately before [`DeidTransform`] that replaces each
/// [`ColumnRule::CrossTableSum`] target column with the exact sealed sum from [`AggregateStore`],
/// keyed by source parent key columns.
pub struct AggregateInjectTransform {
    imports: Vec<AggregateImport>,
    store: Arc<AggregateStore>,
}

impl AggregateInjectTransform {
    /// Create a new [`AggregateInjectTransform`] injecting `imports` from `store`.
    #[must_use]
    pub fn new(imports: Vec<AggregateImport>, store: Arc<AggregateStore>) -> Self {
        Self { imports, store }
    }

    fn mark_injected_schema(&self, input: &SchemaRef) -> SchemaRef {
        if self.imports.is_empty() {
            return Arc::clone(input);
        }
        let fields: Vec<Arc<Field>> = input
            .fields()
            .iter()
            .map(|field| {
                if self
                    .imports
                    .iter()
                    .any(|import| import.target_column == field.name().as_str())
                {
                    let mut meta = field.metadata().clone();
                    meta.insert(
                        CROSS_TABLE_SUM_INJECTED_METADATA_KEY.to_owned(),
                        "true".to_owned(),
                    );
                    Arc::new((**field).clone().with_metadata(meta))
                } else {
                    Arc::clone(field)
                }
            })
            .collect();
        Arc::new(Schema::new_with_metadata(fields, input.metadata().clone()))
    }
}

impl Transform for AggregateInjectTransform {
    fn name(&self) -> &'static str {
        "aggregate_inject"
    }

    fn output_schema(&self, input: &SchemaRef) -> unbak_core::Result<SchemaRef> {
        Ok(self.mark_injected_schema(input))
    }

    fn apply(&self, batch: RecordBatch) -> unbak_core::Result<RecordBatch> {
        if self.imports.is_empty() {
            return Ok(batch);
        }

        let schema = batch.schema();
        let marked_schema = self.mark_injected_schema(&schema);
        if batch.num_rows() == 0 {
            return RecordBatch::try_new(marked_schema, batch.columns().to_vec())
                .map_err(|err| Error::arrow("aggregate_inject_batch", &err));
        }

        let mut columns: Vec<ArrayRef> = batch.columns().to_vec();
        let mut key_buf = Vec::new();

        for import in &self.imports {
            let target_idx = schema.index_of(&import.target_column).map_err(|_| {
                Error::data(
                    "aggregate_inject",
                    format!(
                        "target column `{}` missing from parent batch",
                        import.target_column
                    ),
                )
            })?;
            let key_indices = resolve_col_indices(&schema, &import.parent_key_columns)?;
            let encoder = BatchKeyEncoder::try_new(&batch, &key_indices)?;

            let mut queries = Vec::with_capacity(batch.num_rows());
            for row in 0..batch.num_rows() {
                if encoder.encode_row_into(row, &mut key_buf)? {
                    queries.push(Some(self.store.hash_key(&key_buf)));
                } else {
                    queries.push(None);
                }
            }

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

        RecordBatch::try_new(marked_schema, columns)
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
        let store = AggregateStore::in_temp_dir(4 * AGGREGATE_ENTRY_BYTES).unwrap();
        let agg_id = test_agg_id();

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
            store
                .accumulate_batch(
                    &agg_id,
                    &batch,
                    &["customer_id".to_owned()],
                    batch.column(1).as_ref(),
                )
                .unwrap();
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

    #[test]
    fn decode_record_rejects_non_finite_float_sums() {
        let digest = [0xAB_u8; KEY_DIGEST_BYTES];
        for bad in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
            let encoded = AggregateAccum::encode_record(
                &digest,
                AggregateAccum::Float {
                    sum: bad,
                    non_null_count: 1,
                },
            );
            let err = AggregateAccum::decode_record(&encoded).unwrap_err();
            assert_eq!(err.kind(), std::io::ErrorKind::InvalidData);
        }
    }
}
