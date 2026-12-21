//! Spillable kept-key store, deterministic FK-graph subsetting transforms, and topological
//! wave execution for multi-table [`CompiledPolicyPlan`] runs.

use std::collections::{BTreeMap, HashSet};
use std::fs::{self, File};
use std::io::{BufWriter, Read, Seek, SeekFrom, Write};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use arrow_array::builder::BooleanBuilder;
use arrow_array::{
    Array, BinaryArray, BooleanArray, Date32Array, Date64Array, Decimal128Array,
    FixedSizeBinaryArray, Float32Array, Float64Array, Int8Array, Int16Array, Int32Array,
    Int64Array, LargeBinaryArray, LargeStringArray, RecordBatch, StringArray,
    TimestampMicrosecondArray, TimestampMillisecondArray, TimestampNanosecondArray,
    TimestampSecondArray, UInt8Array, UInt16Array, UInt32Array, UInt64Array,
};
use arrow_schema::{DataType, SchemaRef, TimeUnit};
use arrow_select::filter::filter_record_batch;
use sha2::{Digest, Sha256};
use unbak_core::{
    CommitInfo, Ctx, Error, Sink, Source, TableId, TargetSchema, Transform, WriteMode,
};
use unbak_policy::{
    CompiledPolicyPlan, ForeignKeyFilter, KeySetExport, KeySetId, RowPredicate, SubsetTableRole,
    TableMode,
};
use uuid::Uuid;

use crate::error::{Result, WorkerError};
use crate::lineage::PartitionExecutionReport;
use crate::runner::WorkerRunner;

/// Default in-memory byte budget for [`KeptKeyStore`] before spilling sorted key chunks to disk
/// (16 MiB).
pub const DEFAULT_KEPT_KEY_MEMORY_BUDGET: usize = 16 * 1024 * 1024;

/// On-disk sorted key chunk with an appended offset table enabling O(log N) binary search
/// without loading keys back into RAM.
#[derive(Debug)]
struct SpillChunk {
    path: PathBuf,
    count: u64,
    index_offset: u64,
}

impl SpillChunk {
    fn write_sorted(path: PathBuf, keys: &mut [Vec<u8>]) -> std::io::Result<Self> {
        keys.sort();
        let file = File::create(&path)?;
        let mut writer = BufWriter::new(file);
        let mut offsets = Vec::with_capacity(keys.len());
        let mut pos: u64 = 0;

        for key in keys.iter() {
            offsets.push(pos);
            let len_u32 = u32::try_from(key.len())
                .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidData, "key too big"))?;
            writer.write_all(&len_u32.to_le_bytes())?;
            writer.write_all(key)?;
            pos = pos.saturating_add(4).saturating_add(u64::from(len_u32));
        }

        let index_offset = pos;
        for off in &offsets {
            writer.write_all(&off.to_le_bytes())?;
        }
        writer.flush()?;

        Ok(Self {
            path,
            count: u64::try_from(keys.len()).unwrap_or(0),
            index_offset,
        })
    }

    fn contains(&self, target: &[u8]) -> std::io::Result<bool> {
        if self.count == 0 {
            return Ok(false);
        }
        let mut file = File::open(&self.path)?;
        let mut lo: u64 = 0;
        let mut hi: u64 = self.count;
        let mut off_buf = [0_u8; 8];
        let mut len_buf = [0_u8; 4];
        let mut key_buf = Vec::new();

        while lo < hi {
            let mid = lo + (hi - lo) / 2;
            let idx_pos = self.index_offset.saturating_add(mid.saturating_mul(8));
            file.seek(SeekFrom::Start(idx_pos))?;
            file.read_exact(&mut off_buf)?;
            let key_offset = u64::from_le_bytes(off_buf);

            file.seek(SeekFrom::Start(key_offset))?;
            file.read_exact(&mut len_buf)?;
            let key_len = usize::try_from(u32::from_le_bytes(len_buf)).unwrap_or(0);
            key_buf.resize(key_len, 0);
            file.read_exact(&mut key_buf)?;

            match key_buf.as_slice().cmp(target) {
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
    in_memory: HashSet<Vec<u8>>,
    in_memory_bytes: usize,
    spilled: Vec<SpillChunk>,
}

#[derive(Debug)]
struct KeptKeyStoreInner {
    memory_budget_bytes: usize,
    total_memory_bytes: usize,
    spill_dir: PathBuf,
    spill_seq: u64,
    spill_count: u64,
    buckets: BTreeMap<KeySetId, KeySetBucket>,
}

/// Memory-bounded kept-key store that spills sorted key chunks to local temporary disk when
/// accumulated key sets exceed `memory_budget_bytes`.
#[derive(Debug)]
pub struct KeptKeyStore {
    inner: Mutex<KeptKeyStoreInner>,
}

impl KeptKeyStore {
    /// Create a new [`KeptKeyStore`] bounded by `memory_budget_bytes` using a fresh temporary
    /// spill directory under `parent_dir`.
    ///
    /// # Errors
    /// Returns [`WorkerError::InvalidConfig`] if `memory_budget_bytes == 0` or directory creation
    /// fails.
    pub fn new(memory_budget_bytes: usize, parent_dir: PathBuf) -> Result<Self> {
        if memory_budget_bytes == 0 {
            return Err(WorkerError::InvalidConfig(
                "kept-key memory_budget_bytes must be positive".to_owned(),
            ));
        }
        let spill_dir = parent_dir.join(format!("unbak-kept-keys-{}", Uuid::new_v4()));
        fs::create_dir_all(&spill_dir).map_err(|err| {
            WorkerError::Core(Error::transient(
                "kept_key_spill_dir",
                format!("failed to create spill directory: {err}"),
            ))
        })?;
        Ok(Self {
            inner: Mutex::new(KeptKeyStoreInner {
                memory_budget_bytes,
                total_memory_bytes: 0,
                spill_dir,
                spill_seq: 0,
                spill_count: 0,
                buckets: BTreeMap::new(),
            }),
        })
    }

    /// Create a new [`KeptKeyStore`] backed by `std::env::temp_dir()`.
    ///
    /// # Errors
    /// Returns [`WorkerError`] if `memory_budget_bytes == 0` or temp directory creation fails.
    pub fn in_temp_dir(memory_budget_bytes: usize) -> Result<Self> {
        Self::new(memory_budget_bytes, std::env::temp_dir())
    }

    /// Insert a batch of encoded keys into `key_set`, spilling to disk if needed to stay within
    /// `memory_budget_bytes`.
    ///
    /// # Errors
    /// Returns [`unbak_core::Error`] on lock poisoning or spill I/O failure.
    pub fn insert_batch(&self, key_set: &KeySetId, keys: Vec<Vec<u8>>) -> unbak_core::Result<()> {
        if keys.is_empty() {
            return Ok(());
        }
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| Error::bug("kept-key store lock poisoned"))?;
        for key in keys {
            let key_cost = key.len().saturating_add(std::mem::size_of::<Vec<u8>>());
            let already_present = guard
                .buckets
                .get(key_set)
                .is_some_and(|b| b.in_memory.contains(&key));
            if already_present {
                continue;
            }
            if guard.total_memory_bytes.saturating_add(key_cost) > guard.memory_budget_bytes
                && guard.total_memory_bytes > 0
            {
                spill_largest_bucket(&mut guard)?;
            }
            let bucket = guard.buckets.entry(key_set.clone()).or_default();
            if bucket.in_memory.insert(key) {
                bucket.in_memory_bytes = bucket.in_memory_bytes.saturating_add(key_cost);
                guard.total_memory_bytes = guard.total_memory_bytes.saturating_add(key_cost);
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
            if bucket.in_memory.contains(key) {
                results.push(true);
                continue;
            }
            let mut found = false;
            for chunk in &bucket.spilled {
                if chunk.contains(key).map_err(|err| {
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

    /// Path to the temporary directory holding spilled key chunks.
    pub fn spill_dir(&self) -> Option<PathBuf> {
        self.inner.lock().ok().map(|g| g.spill_dir.clone())
    }
}

impl Drop for KeptKeyStore {
    fn drop(&mut self) {
        if let Ok(guard) = self.inner.lock() {
            let _ = fs::remove_dir_all(&guard.spill_dir);
        }
    }
}

fn spill_largest_bucket(inner: &mut KeptKeyStoreInner) -> unbak_core::Result<()> {
    let target_key = inner
        .buckets
        .iter()
        .max_by_key(|(_, b)| b.in_memory_bytes)
        .filter(|(_, b)| !b.in_memory.is_empty())
        .map(|(k, _)| k.clone());

    let Some(bucket_id) = target_key else {
        return Ok(());
    };

    inner.spill_seq = inner.spill_seq.saturating_add(1);
    let spill_path = inner
        .spill_dir
        .join(format!("chunk-{:06}.bin", inner.spill_seq));

    let bucket = inner
        .buckets
        .get_mut(&bucket_id)
        .ok_or_else(|| Error::bug("selected spill bucket missing"))?;
    let mut keys: Vec<Vec<u8>> = bucket.in_memory.drain().collect();
    let freed = bucket.in_memory_bytes;
    bucket.in_memory_bytes = 0;

    let chunk = SpillChunk::write_sorted(spill_path, &mut keys).map_err(|err| {
        Error::transient(
            "kept_key_spill_write",
            format!("failed to spill kept-key chunk: {err}"),
        )
    })?;
    bucket.spilled.push(chunk);
    inner.total_memory_bytes = inner.total_memory_bytes.saturating_sub(freed);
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

                let read_plan = source.plan(ctx, &table_plan.selection).await?;
                let stage = sink.prepare(ctx, &target_schema, write_mode).await?;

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
