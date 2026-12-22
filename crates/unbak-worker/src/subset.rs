//! Spillable kept-key store, deterministic FK-graph subsetting transforms, and topological
//! wave execution for multi-table [`CompiledPolicyPlan`] runs.

use std::collections::{BTreeMap, HashSet};
use std::fmt;
use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io::{BufWriter, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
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
use unbak_core::{
    BudgetPermit, ByteBudget, CommitInfo, Ctx, Error, Sink, Source, TableId, TargetSchema,
    Transform, WriteMode,
};
use unbak_policy::{
    CompiledPolicyPlan, CompiledTablePlan, ForeignKeyFilter, KeySetExport, KeySetId, RowPredicate,
    SubsetTableRole, TableMode,
};
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::error::{Result, WorkerError};
use crate::lineage::PartitionExecutionReport;
use crate::runner::WorkerRunner;

/// Default in-memory byte budget for [`KeptKeyStore`] before spilling sorted key chunks to disk
/// (16 MiB).
pub const DEFAULT_KEPT_KEY_MEMORY_BUDGET: usize = 16 * 1024 * 1024;

/// Fixed byte width of each per-run keyed HMAC-SHA256 digest stored in memory and spilled to disk
/// by [`KeptKeyStore`] (ADR 0008: no plaintext PK/FK values ever touch disk).
pub const KEY_DIGEST_BYTES: usize = 32;

type KeyDigest = [u8; KEY_DIGEST_BYTES];
type HmacSha256 = Hmac<Sha256>;

/// On-disk sorted, deduplicated fixed-width 32-byte keyed-digest chunk enabling O(log N) binary
/// search without loading digests back into RAM or persisting plaintext PK/FK values (ADR 0008).
#[derive(Debug)]
struct SpillChunk {
    path: PathBuf,
    count: u64,
}

impl SpillChunk {
    fn write_sorted(path: PathBuf, digests: &mut Vec<KeyDigest>) -> std::io::Result<Self> {
        digests.sort_unstable();
        digests.dedup();

        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let file = opts.open(&path)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&path, fs::Permissions::from_mode(0o600))?;
        }

        let mut writer = BufWriter::new(file);
        for digest in digests.iter() {
            writer.write_all(digest)?;
        }
        writer.flush()?;

        Ok(Self {
            path,
            count: u64::try_from(digests.len()).unwrap_or(0),
        })
    }

    fn contains(&self, target: &KeyDigest) -> std::io::Result<bool> {
        if self.count == 0 {
            return Ok(false);
        }
        let mut file = File::open(&self.path)?;
        let mut lo: u64 = 0;
        let mut hi: u64 = self.count;
        let mut buf = [0_u8; KEY_DIGEST_BYTES];
        let stride = u64::try_from(KEY_DIGEST_BYTES).unwrap_or(32);

        while lo < hi {
            let mid = lo + (hi - lo) / 2;
            let pos = mid.checked_mul(stride).ok_or_else(|| {
                std::io::Error::new(std::io::ErrorKind::InvalidData, "offset overflow")
            })?;
            file.seek(SeekFrom::Start(pos))?;
            file.read_exact(&mut buf)?;

            match buf.cmp(target) {
                std::cmp::Ordering::Equal => return Ok(true),
                std::cmp::Ordering::Less => lo = mid + 1,
                std::cmp::Ordering::Greater => hi = mid,
            }
        }
        Ok(false)
    }
}

#[derive(Debug, Default)]
struct KeySetBucket {
    in_memory: HashSet<KeyDigest>,
    permit: Option<BudgetPermit>,
    spilled: Vec<SpillChunk>,
}

impl KeySetBucket {
    fn in_memory_bytes(&self) -> usize {
        self.permit.as_ref().map_or(0, BudgetPermit::bytes)
    }
}

#[derive(Debug)]
struct KeptKeyStoreInner {
    spill_seq: u64,
    spill_count: u64,
    buckets: BTreeMap<KeySetId, KeySetBucket>,
}

/// Memory-bounded kept-key store backed by [`ByteBudget`] that stores and spills only sorted,
/// deduplicated 32-byte per-run HMAC-SHA256 keyed digests (never plaintext PK/FK values, per
/// ADR 0008).
pub struct KeptKeyStore {
    hmac_key: Zeroizing<[u8; KEY_DIGEST_BYTES]>,
    budget: ByteBudget,
    spill_dir: PathBuf,
    inner: Mutex<KeptKeyStoreInner>,
}

impl fmt::Debug for KeptKeyStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("KeptKeyStore")
            .field("hmac_key", &"[REDACTED]")
            .field("budget", &self.budget)
            .field("spill_dir", &self.spill_dir)
            .field("spill_count", &self.spill_count())
            .finish()
    }
}

impl KeptKeyStore {
    /// Create a new [`KeptKeyStore`] bounded by `budget` using a fresh `0700` temporary spill
    /// directory under `parent_dir` and a fresh per-run random 256-bit HMAC-SHA256 key.
    ///
    /// # Errors
    /// Returns [`WorkerError::InvalidConfig`] if `budget.capacity() < KEY_DIGEST_BYTES`, or
    /// [`WorkerError::Core`] if CSPRNG key generation or spill directory creation fails.
    pub fn with_budget(budget: ByteBudget, parent_dir: PathBuf) -> Result<Self> {
        if budget.capacity() < KEY_DIGEST_BYTES {
            return Err(WorkerError::InvalidConfig(format!(
                "kept-key budget capacity ({}) must be at least {KEY_DIGEST_BYTES} bytes",
                budget.capacity()
            )));
        }

        let mut raw_key = [0_u8; KEY_DIGEST_BYTES];
        getrandom::fill(&mut raw_key).map_err(|err| {
            WorkerError::Core(Error::transient(
                "kept_key_csprng",
                format!("failed to generate per-run HMAC key: {err}"),
            ))
        })?;
        let hmac_key = Zeroizing::new(raw_key);

        fs::create_dir_all(&parent_dir).map_err(|err| {
            WorkerError::Core(Error::transient(
                "kept_key_spill_dir",
                format!("failed to create spill parent directory: {err}"),
            ))
        })?;
        let spill_dir = parent_dir.join(format!("unbak-kept-keys-{}", Uuid::new_v4()));
        let mut dir_builder = DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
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
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&spill_dir, fs::Permissions::from_mode(0o700)).map_err(|err| {
                let _ = fs::remove_dir_all(&spill_dir);
                WorkerError::Core(Error::transient(
                    "kept_key_spill_dir",
                    format!("failed to set 0700 permissions on spill directory: {err}"),
                ))
            })?;
        }

        Ok(Self {
            hmac_key,
            budget,
            spill_dir,
            inner: Mutex::new(KeptKeyStoreInner {
                spill_seq: 0,
                spill_count: 0,
                buckets: BTreeMap::new(),
            }),
        })
    }

    /// Create a new [`KeptKeyStore`] with a dedicated [`ByteBudget`] of `memory_budget_bytes`
    /// using a fresh `0700` temporary spill directory under `parent_dir`.
    ///
    /// # Errors
    /// Returns [`WorkerError::InvalidConfig`] if `memory_budget_bytes < KEY_DIGEST_BYTES` or
    /// budget/directory initialization fails.
    pub fn new(memory_budget_bytes: usize, parent_dir: PathBuf) -> Result<Self> {
        if memory_budget_bytes < KEY_DIGEST_BYTES {
            return Err(WorkerError::InvalidConfig(format!(
                "kept-key memory_budget_bytes ({memory_budget_bytes}) must be at least {KEY_DIGEST_BYTES} bytes"
            )));
        }
        let budget = ByteBudget::new(memory_budget_bytes)?;
        Self::with_budget(budget, parent_dir)
    }

    /// Create a new [`KeptKeyStore`] backed by `std::env::temp_dir()`.
    ///
    /// # Errors
    /// Returns [`WorkerError`] if `memory_budget_bytes < KEY_DIGEST_BYTES` or initialization fails.
    pub fn in_temp_dir(memory_budget_bytes: usize) -> Result<Self> {
        Self::new(memory_budget_bytes, std::env::temp_dir())
    }

    fn digest_key(&self, key_bytes: &[u8]) -> unbak_core::Result<KeyDigest> {
        let mut mac = HmacSha256::new_from_slice(&*self.hmac_key)
            .map_err(|_| Error::bug("HMAC-SHA256 accepts any key length"))?;
        mac.update(key_bytes);
        let tag = mac.finalize().into_bytes();
        let mut digest = [0_u8; KEY_DIGEST_BYTES];
        digest.copy_from_slice(&tag);
        Ok(digest)
    }

    /// Insert a batch of encoded keys into `key_set`, hashing each key with the per-run HMAC key
    /// and acquiring a [`KEY_DIGEST_BYTES`] [`BudgetPermit`] per unique digest (spilling the
    /// largest bucket to disk on budget exhaustion).
    ///
    /// # Errors
    /// Returns [`unbak_core::Error`] on lock poisoning, budget exhaustion/closure, or spill I/O
    /// failure.
    pub fn insert_batch(&self, key_set: &KeySetId, keys: Vec<Vec<u8>>) -> unbak_core::Result<()> {
        if keys.is_empty() {
            return Ok(());
        }
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| Error::bug("kept-key store lock poisoned"))?;
        for key in keys {
            let digest = self.digest_key(&key)?;
            let already_present = guard
                .buckets
                .get(key_set)
                .is_some_and(|b| b.in_memory.contains(&digest));
            if already_present {
                continue;
            }

            let permit = match self.budget.try_acquire(KEY_DIGEST_BYTES)? {
                Some(permit) => permit,
                None => {
                    spill_largest_bucket(&mut guard, &self.spill_dir)?;
                    self.budget
                        .try_acquire(KEY_DIGEST_BYTES)?
                        .ok_or(Error::BudgetExceeded {
                            requested: KEY_DIGEST_BYTES,
                            capacity: self.budget.capacity(),
                        })?
                }
            };

            let bucket = guard.buckets.entry(key_set.clone()).or_default();
            if bucket.in_memory.insert(digest) {
                match bucket.permit.as_mut() {
                    Some(existing) => existing.merge(permit)?,
                    None => bucket.permit = Some(permit),
                }
            }
        }
        Ok(())
    }

    /// Check membership for a batch of optional encoded keys against `key_set`.
    ///
    /// Entries with `None` (SQL NULL key columns) evaluate to `false`.
    ///
    /// # Errors
    /// Returns [`unbak_core::Error`] on lock poisoning or spill I/O failure.
    pub fn contains_batch(
        &self,
        key_set: &KeySetId,
        keys: &[Option<Vec<u8>>],
    ) -> unbak_core::Result<Vec<bool>> {
        let guard = self
            .inner
            .lock()
            .map_err(|_| Error::bug("kept-key store lock poisoned"))?;
        let Some(bucket) = guard.buckets.get(key_set) else {
            return Ok(vec![false; keys.len()]);
        };
        let mut results = Vec::with_capacity(keys.len());
        for opt_key in keys {
            let Some(key) = opt_key.as_deref() else {
                results.push(false);
                continue;
            };
            let digest = self.digest_key(key)?;
            if bucket.in_memory.contains(&digest) {
                results.push(true);
                continue;
            }
            let mut found = false;
            for chunk in &bucket.spilled {
                if chunk.contains(&digest).map_err(|err| {
                    Error::transient("kept_key_spill_read", format!("spill lookup failed: {err}"))
                })? {
                    found = true;
                    break;
                }
            }
            results.push(found);
        }
        Ok(results)
    }

    /// Number of disk spill chunks written so far (useful for observability and testing).
    pub fn spill_count(&self) -> u64 {
        self.inner.lock().map(|g| g.spill_count).unwrap_or(0)
    }

    /// Path to the temporary directory holding spilled keyed-digest chunks.
    pub fn spill_dir(&self) -> &Path {
        &self.spill_dir
    }

    /// Reference to the [`ByteBudget`] governing in-memory kept-key digests.
    pub fn budget(&self) -> &ByteBudget {
        &self.budget
    }
}

impl Drop for KeptKeyStore {
    fn drop(&mut self) {
        // Unconditionally clean up spill directory even if the inner mutex was poisoned.
        let _ = fs::remove_dir_all(&self.spill_dir);
    }
}

fn spill_largest_bucket(inner: &mut KeptKeyStoreInner, spill_dir: &Path) -> unbak_core::Result<()> {
    let target_key = inner
        .buckets
        .iter()
        .max_by_key(|(_, b)| b.in_memory_bytes())
        .filter(|(_, b)| !b.in_memory.is_empty())
        .map(|(k, _)| k.clone());

    let Some(bucket_id) = target_key else {
        return Ok(());
    };

    inner.spill_seq = inner.spill_seq.saturating_add(1);
    let spill_path = spill_dir.join(format!("chunk-{:06}.bin", inner.spill_seq));

    let bucket = inner
        .buckets
        .get_mut(&bucket_id)
        .ok_or_else(|| Error::bug("selected spill bucket missing"))?;
    let mut digests: Vec<KeyDigest> = bucket.in_memory.drain().collect();

    let chunk = SpillChunk::write_sorted(spill_path, &mut digests).map_err(|err| {
        Error::transient(
            "kept_key_spill_write",
            format!("failed to spill kept-key chunk: {err}"),
        )
    })?;
    bucket.spilled.push(chunk);
    // Drop the bucket's ByteBudget permit after spilling so bytes are immediately released.
    let _ = bucket.permit.take();
    inner.spill_count = inner.spill_count.saturating_add(1);
    Ok(())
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

impl WorkerRunner {
    /// Execute a compiled multi-table [`CompiledPolicyPlan`] in topological wave order.
    ///
    /// - Tables in [`TableMode::Truncate`] skip `source.plan` and `source.read` entirely,
    ///   preparing the sink with the exact compiled Arrow output schema and committing zero rows.
    /// - Root and dependent tables execute wave-by-wave, passing compact kept-key sets through a
    ///   memory-bounded, disk-spilling [`KeptKeyStore`] while preserving deterministic
    ///   `PartitionId` commit ordering via [`Self::run_coordinated_pool`].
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
        let key_store = Arc::new(KeptKeyStore::in_temp_dir(kept_key_memory_budget_bytes)?);
        let mut table_reports = BTreeMap::new();
        let mut wave_order = Vec::with_capacity(plan.waves.len());

        for wave in &plan.waves {
            if ctx.is_cancelled() {
                return Err(WorkerError::Core(Error::Cancelled));
            }
            let mut wave_tables = Vec::with_capacity(wave.tables.len());

            for step in &wave.tables {
                let table_plan = plan.tables.get(&step.table).ok_or_else(|| {
                    WorkerError::InvalidConfig(format!(
                        "compiled policy plan missing table `{}`",
                        step.table
                    ))
                })?;
                let output_schema = table_plan.output_schema().map_err(|err| {
                    WorkerError::Core(Error::data("output_schema", err.to_string()))
                })?;
                let target_schema = TargetSchema {
                    table: step.table.clone(),
                    arrow_schema: output_schema,
                    primary_key: Vec::new(),
                };

                if step.mode == TableMode::Truncate {
                    let stage = sink.prepare(ctx, &target_schema, write_mode).await?;
                    let commit_info = sink.commit(ctx, stage, Vec::new()).await?;
                    table_reports.insert(
                        step.table.clone(),
                        TableExecutionReport {
                            table: step.table.clone(),
                            mode: TableMode::Truncate,
                            wave_index: wave.index,
                            commit_info,
                            partition_reports: Vec::new(),
                        },
                    );
                    wave_tables.push(step.table.clone());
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
                            Arc::clone(&key_store),
                        )));
                    }
                    SubsetTableRole::Downstream { parent_filters } => {
                        chain.push(Arc::new(ForeignKeyFilterTransform::new(
                            parent_filters.clone(),
                            FilterCombineMode::All,
                            table_plan.exclude_predicates.clone(),
                            step.emit_key_sets.clone(),
                            Arc::clone(&key_store),
                        )));
                    }
                    SubsetTableRole::UpstreamLookup { child_filters } => {
                        chain.push(Arc::new(ForeignKeyFilterTransform::new(
                            child_filters.clone(),
                            FilterCombineMode::Any,
                            table_plan.exclude_predicates.clone(),
                            step.emit_key_sets.clone(),
                            Arc::clone(&key_store),
                        )));
                    }
                    SubsetTableRole::Full | SubsetTableRole::Truncate => {}
                }

                if let Some(extra) = table_transforms.get(&step.table) {
                    chain.extend(extra.iter().cloned());
                }

                // ADR 0006 fail-closed guard: verify that hidden helper columns and any unapproved
                // columns are stripped by the transform chain *before* touching source or sink.
                verify_transform_chain_strips_hidden_columns(&step.table, table_plan, &chain)?;

                let read_plan = source.plan(ctx, &table_plan.selection).await?;
                let stage = sink.prepare(ctx, &target_schema, write_mode).await?;

                let (commit_info, partition_reports) = Self::run_coordinated_pool(
                    ctx,
                    worker_count,
                    per_worker_budget_bytes,
                    Arc::clone(&source),
                    Arc::new(chain),
                    Arc::clone(&sink),
                    stage,
                    read_plan.partitions,
                )
                .await?;

                table_reports.insert(
                    step.table.clone(),
                    TableExecutionReport {
                        table: step.table.clone(),
                        mode: TableMode::DeIdentify,
                        wave_index: wave.index,
                        commit_info,
                        partition_reports,
                    },
                );
                wave_tables.push(step.table.clone());
            }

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

/// Fail-closed ADR 0006 guard verifying that `chain` strips all hidden helper columns and emits
/// only policy-approved output columns before `source.plan` or `sink.prepare` is invoked.
fn verify_transform_chain_strips_hidden_columns(
    table: &TableId,
    table_plan: &CompiledTablePlan,
    chain: &[Arc<dyn Transform>],
) -> Result<()> {
    let expected_output = table_plan
        .output_schema()
        .map_err(|err| WorkerError::Core(Error::data("output_schema", err.to_string())))?;

    let output_fields_by_name: BTreeMap<&str, &Field> = expected_output
        .fields()
        .iter()
        .map(|f| (f.name().as_str(), f.as_ref()))
        .collect();

    let input_fields: Vec<Field> = table_plan
        .selection
        .projection
        .columns()
        .iter()
        .map(|col_name| {
            if let Some(field) = output_fields_by_name.get(col_name.as_str()) {
                (*field).clone()
            } else {
                Field::new(col_name, DataType::Binary, true)
            }
        })
        .collect();
    let mut current_schema: SchemaRef = Arc::new(Schema::new(input_fields));

    for transform in chain {
        current_schema = transform.output_schema(&current_schema)?;
    }

    let hidden_set: HashSet<&str> = table_plan
        .hidden_columns
        .iter()
        .map(String::as_str)
        .collect();
    let approved_set: HashSet<&str> = expected_output
        .fields()
        .iter()
        .map(|f| f.name().as_str())
        .collect();

    for field in current_schema.fields() {
        let name = field.name().as_str();
        if hidden_set.contains(name) {
            return Err(WorkerError::InvalidConfig(format!(
                "transform chain for table `{table}` violates ADR 0006: hidden helper column `{name}` survives to sink output"
            )));
        }
        if !approved_set.contains(name) {
            return Err(WorkerError::InvalidConfig(format!(
                "transform chain for table `{table}` violates ADR 0006: unapproved column `{name}` survives to sink output"
            )));
        }
    }

    Ok(())
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use std::collections::BTreeSet;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use async_trait::async_trait;
    use tokio_util::sync::CancellationToken;
    use unbak_core::{
        Catalog, ColumnMeta, Partition, PartitionSpec, PartitionWrite, Projection, ReadMode,
        ReadPlan, RunId, SampleRequest, Selection, SendableBatchStream, SourceCaps, StageHandle,
        TableMeta, TypeMapper,
    };
    use unbak_policy::{
        ClassificationLabel, ColumnRule, CompiledColumnPlan, EnvironmentTag, ExecutionWave,
        TableExecutionStep,
    };
    use unbak_types::{LogicalType, NativeType, TypeError};

    use super::*;

    fn key_set(table: &str, col: &str) -> KeySetId {
        KeySetId {
            source_table: TableId::new("dbo", table),
            columns: vec![col.to_owned()],
        }
    }

    #[test]
    fn kept_key_store_spills_keyed_hmac_digests_without_plaintext_canary() {
        // Budget of 64 bytes holds 2 digests; inserting 10 unique keys forces multiple spills.
        let store = KeptKeyStore::in_temp_dir(KEY_DIGEST_BYTES * 2).expect("store");
        let ks = key_set("patients", "mrn");
        let canary = b"CANARY-SENSITIVE-PK-9988776655";
        let mut keys: Vec<Vec<u8>> = (0_u32..10)
            .map(|i| format!("{}-{i}", std::str::from_utf8(canary).expect("utf8")).into_bytes())
            .collect();
        // Add duplicates to verify deduplication in-memory and on disk.
        keys.push(keys[0].clone());
        keys.push(keys[5].clone());

        store.insert_batch(&ks, keys.clone()).expect("insert");
        assert!(store.spill_count() > 0, "expected disk spills");

        // Verify exact membership across both spilled chunks and in-memory bucket.
        let mut probes: Vec<Option<Vec<u8>>> = keys.iter().take(10).cloned().map(Some).collect();
        probes.push(Some(b"CANARY-ABSENT-KEY".to_vec()));
        probes.push(None);
        let hits = store.contains_batch(&ks, &probes).expect("contains");
        assert_eq!(hits[..10], vec![true; 10]);
        assert!(!hits[10]);
        assert!(!hits[11]);

        // Verify spill directory & files contain NO plaintext canary bytes and enforce 0700/0600.
        let spill_dir = store.spill_dir();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let dir_mode = fs::metadata(spill_dir)
                .expect("dir meta")
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(dir_mode, 0o700, "spill dir must have 0700 permissions");
        }

        let mut file_count = 0_usize;
        for entry in fs::read_dir(spill_dir).expect("read_dir") {
            let entry = entry.expect("entry");
            let path = entry.path();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let file_mode =
                    fs::metadata(&path).expect("file meta").permissions().mode() & 0o777;
                assert_eq!(file_mode, 0o600, "spill file must have 0600 permissions");
            }
            let raw = fs::read(&path).expect("read spill file");
            assert_eq!(
                raw.len() % KEY_DIGEST_BYTES,
                0,
                "spill file must consist of fixed-width 32-byte digests"
            );
            assert!(
                !raw.windows(canary.len()).any(|w| w == canary),
                "plaintext PK/FK canary MUST NEVER appear in spill files"
            );
            file_count += 1;
        }
        assert!(file_count > 0, "expected at least one spill file on disk");
    }

    #[test]
    fn kept_key_store_enforces_byte_budget_bounds_and_releases_on_spill_and_drop() {
        let budget = ByteBudget::new(KEY_DIGEST_BYTES * 3).expect("budget");
        let store = KeptKeyStore::with_budget(budget.clone(), std::env::temp_dir()).expect("store");
        let ks = key_set("orders", "order_id");

        let debug_str = format!("{store:?}");
        assert!(
            debug_str.contains("[REDACTED]"),
            "Debug must redact hmac_key"
        );

        let keys: Vec<Vec<u8>> = (0_u32..12)
            .map(|i| format!("order-{i}").into_bytes())
            .collect();
        store.insert_batch(&ks, keys).expect("insert");

        let stats = budget.stats();
        assert!(
            stats.peak_in_use <= budget.capacity(),
            "ByteBudget peak {} exceeded capacity {}",
            stats.peak_in_use,
            budget.capacity()
        );
        assert!(
            stats.in_use <= budget.capacity(),
            "ByteBudget in_use {} exceeded capacity {}",
            stats.in_use,
            budget.capacity()
        );
        assert!(store.spill_count() > 0);

        drop(store);
        assert_eq!(
            budget.stats().in_use,
            0,
            "dropping KeptKeyStore must release all ByteBudget permits"
        );
    }

    #[test]
    fn kept_key_store_drop_removes_spill_dir_even_when_mutex_poisoned() {
        let store = Arc::new(KeptKeyStore::in_temp_dir(KEY_DIGEST_BYTES * 2).expect("store"));
        let spill_dir = store.spill_dir().to_path_buf();
        assert!(
            spill_dir.exists(),
            "spill_dir must exist while store is alive"
        );

        // Poison the inner mutex on a separate thread.
        let store_clone = Arc::clone(&store);
        let handle = std::thread::spawn(move || {
            let _guard = store_clone.inner.lock().expect("lock");
            panic!("intentional poison");
        });
        assert!(handle.join().is_err());

        drop(store);
        assert!(
            !spill_dir.exists(),
            "Drop must remove spill_dir even when internal mutex is poisoned"
        );
    }

    struct StripToSchemaTransform {
        schema: SchemaRef,
    }

    impl Transform for StripToSchemaTransform {
        fn name(&self) -> &'static str {
            "strip_to_schema"
        }

        fn output_schema(&self, _input: &SchemaRef) -> unbak_core::Result<SchemaRef> {
            Ok(Arc::clone(&self.schema))
        }

        fn apply(&self, batch: RecordBatch) -> unbak_core::Result<RecordBatch> {
            Ok(batch)
        }
    }

    fn plan_with_hidden_column() -> CompiledTablePlan {
        let table = TableId::new("dbo", "orders");
        CompiledTablePlan {
            policy_id: "pol-1".to_owned(),
            policy_version: 1,
            environment: EnvironmentTag::LowerEnv,
            table: table.clone(),
            mode: TableMode::DeIdentify,
            selection: Selection {
                table,
                projection: Projection::new(vec!["order_id".to_owned(), "customer_id".to_owned()])
                    .expect("projection"),
                row_predicate: None,
            },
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
            hidden_columns: vec!["customer_id".to_owned()],
            exclude_predicates: Vec::new(),
            conditional_rules: Vec::new(),
            entity_binding: None,
            required_key_refs: BTreeSet::new(),
        }
    }

    #[test]
    fn verify_transform_chain_strips_hidden_columns_fail_closed() {
        let plan = plan_with_hidden_column();
        let table = plan.table.clone();

        // Empty chain leaves hidden `customer_id` intact -> MUST fail closed.
        let err = verify_transform_chain_strips_hidden_columns(&table, &plan, &[])
            .expect_err("empty chain must be rejected when hidden column exists");
        assert!(err.to_string().contains("customer_id"));

        // Transform emitting an unapproved column -> MUST fail closed.
        let rogue_schema = Arc::new(Schema::new(vec![
            Field::new("order_id", DataType::Int64, false),
            Field::new("secret_unapproved", DataType::Utf8, true),
        ]));
        let rogue: Vec<Arc<dyn Transform>> = vec![Arc::new(StripToSchemaTransform {
            schema: rogue_schema,
        })];
        let err = verify_transform_chain_strips_hidden_columns(&table, &plan, &rogue)
            .expect_err("unapproved column must be rejected");
        assert!(err.to_string().contains("secret_unapproved"));

        // Transform stripping down to exact approved output schema -> MUST pass.
        let approved_schema = plan.output_schema().expect("output_schema");
        let valid: Vec<Arc<dyn Transform>> = vec![Arc::new(StripToSchemaTransform {
            schema: approved_schema,
        })];
        verify_transform_chain_strips_hidden_columns(&table, &plan, &valid)
            .expect("valid stripping chain must pass");
    }

    struct CountingFailSource {
        plan_calls: Arc<AtomicUsize>,
    }

    #[async_trait]
    impl Source for CountingFailSource {
        fn kind(&self) -> &'static str {
            "counting-fail"
        }

        fn capabilities(&self) -> SourceCaps {
            SourceCaps::default()
        }

        async fn discover(&self, _ctx: &Ctx) -> unbak_core::Result<Catalog> {
            Ok(Catalog {
                source_kind: "counting-fail".to_owned(),
                database_name: None,
                snapshot_id: None,
                tables: vec![TableMeta {
                    id: TableId::new("dbo", "orders"),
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
                            name: "customer_id".to_owned(),
                            ordinal: 1,
                            native_type: NativeType::new("bigint"),
                            logical_type: LogicalType::Int64,
                            nullable: false,
                            is_primary_key: false,
                        },
                    ],
                    primary_key: vec!["order_id".to_owned()],
                    foreign_keys: Vec::new(),
                    estimated_rows: Some(1),
                    estimated_bytes: None,
                }],
            })
        }

        async fn sample(
            &self,
            _ctx: &Ctx,
            _req: SampleRequest,
        ) -> unbak_core::Result<SendableBatchStream> {
            Err(Error::bug("sample not expected"))
        }

        async fn plan(&self, _ctx: &Ctx, sel: &Selection) -> unbak_core::Result<ReadPlan> {
            self.plan_calls.fetch_add(1, Ordering::SeqCst);
            Ok(ReadPlan {
                mode: ReadMode::Selective,
                partitions: vec![Partition::new(
                    self.kind(),
                    sel.clone(),
                    PartitionSpec::Range {
                        ordinal: 0,
                        start_offset: 0,
                        end_offset: 1,
                    },
                    None,
                )],
                estimated_bytes: None,
                estimated_rows: Some(1),
                warnings: Vec::new(),
            })
        }

        async fn read(
            &self,
            _ctx: &Ctx,
            _part: &Partition,
        ) -> unbak_core::Result<SendableBatchStream> {
            Err(Error::bug("read not expected"))
        }
    }

    #[derive(Default)]
    struct DummyMapper;

    impl TypeMapper for DummyMapper {
        fn kind(&self) -> &'static str {
            "counting-fail-sink"
        }

        fn to_sink_ddl(
            &self,
            _logical: &LogicalType,
            _nullable: bool,
        ) -> std::result::Result<String, TypeError> {
            Ok("TEXT".to_owned())
        }
    }

    struct CountingFailSink {
        mapper: DummyMapper,
        prepare_calls: Arc<AtomicUsize>,
    }

    #[async_trait]
    impl Sink for CountingFailSink {
        fn kind(&self) -> &'static str {
            "counting-fail-sink"
        }

        fn type_mapper(&self) -> &dyn TypeMapper {
            &self.mapper
        }

        async fn prepare(
            &self,
            _ctx: &Ctx,
            schema: &TargetSchema,
            mode: WriteMode,
        ) -> unbak_core::Result<StageHandle> {
            self.prepare_calls.fetch_add(1, Ordering::SeqCst);
            Ok(StageHandle {
                stage_id: "stage-0".to_owned(),
                target_table: schema.table.clone(),
                mode,
            })
        }

        async fn write(
            &self,
            _ctx: &Ctx,
            _handle: &StageHandle,
            _part: &Partition,
            _batches: SendableBatchStream,
        ) -> unbak_core::Result<PartitionWrite> {
            Err(Error::bug("write not expected"))
        }

        async fn commit(
            &self,
            _ctx: &Ctx,
            _handle: StageHandle,
            _writes: Vec<PartitionWrite>,
        ) -> unbak_core::Result<CommitInfo> {
            Err(Error::bug("commit not expected"))
        }

        async fn abort(&self, _ctx: &Ctx, _handle: StageHandle) -> unbak_core::Result<()> {
            Ok(())
        }
    }

    #[tokio::test]
    async fn run_policy_plan_rejects_unstripped_hidden_columns_before_source_or_sink() {
        let table_plan = plan_with_hidden_column();
        let table_id = table_plan.table.clone();
        let mut tables = BTreeMap::new();
        tables.insert(table_id.clone(), table_plan);
        let compiled = CompiledPolicyPlan {
            policy_id: "pol-1".to_owned(),
            policy_version: 1,
            environment: EnvironmentTag::LowerEnv,
            tables,
            waves: vec![ExecutionWave {
                index: 0,
                tables: vec![TableExecutionStep {
                    table: table_id,
                    mode: TableMode::DeIdentify,
                    role: SubsetTableRole::Full,
                    emit_key_sets: Vec::new(),
                }],
            }],
        };

        let plan_calls = Arc::new(AtomicUsize::new(0));
        let prepare_calls = Arc::new(AtomicUsize::new(0));
        let source = Arc::new(CountingFailSource {
            plan_calls: Arc::clone(&plan_calls),
        });
        let sink = Arc::new(CountingFailSink {
            mapper: DummyMapper,
            prepare_calls: Arc::clone(&prepare_calls),
        });
        let ctx = Ctx::new(
            RunId::new("run-hidden-guard"),
            Arc::new(ByteBudget::new(1024 * 1024).expect("budget")),
            CancellationToken::new(),
        );

        let err = WorkerRunner::run_policy_plan(
            &ctx,
            1,
            1024 * 1024,
            DEFAULT_KEPT_KEY_MEMORY_BUDGET,
            source,
            sink,
            &compiled,
            WriteMode::Raw,
            &BTreeMap::new(),
        )
        .await
        .expect_err("run_policy_plan must fail closed when hidden column is not stripped");

        assert!(err.to_string().contains("customer_id"));
        assert_eq!(
            plan_calls.load(Ordering::SeqCst),
            0,
            "source.plan must NOT be called before ADR 0006 transform chain check passes"
        );
        assert_eq!(
            prepare_calls.load(Ordering::SeqCst),
            0,
            "sink.prepare must NOT be called before ADR 0006 transform chain check passes"
        );
    }

    #[test]
    fn kept_key_store_rejects_budget_smaller_than_single_digest() {
        let err = KeptKeyStore::in_temp_dir(KEY_DIGEST_BYTES - 1)
            .expect_err("budget smaller than KEY_DIGEST_BYTES must fail");
        assert!(matches!(err, WorkerError::InvalidConfig(_)));
    }
}
