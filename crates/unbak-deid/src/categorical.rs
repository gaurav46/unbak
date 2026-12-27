//! Two-pass frequency-preserving categorical resampling (`categorical`) and single-pass weighted
//! custom categorical sampling (`custom_categorical`).
//!
//! - [`CategoricalProfiler`] / [`CategoricalProfile`]: profiles distinct string value frequencies
//!   across one or more Arrow batches while enforcing a configurable `max_categories` cardinality
//!   cap (protecting memory on high-cardinality columns such as raw IDs), then resamples rows from
//!   the observed distribution while preserving `NULL` cells verbatim.
//! - [`WeightedCategoryTable`]: compiles an ordered list of [`CustomCategoryValue`] entries with
//!   optional positive integer weights into a cumulative-weight lookup table for O(log K) sampling.
//! - When `consistent == true`, sampling derives unbiased draws from domain-separated HMAC-SHA256
//!   entity seeds ([`DOMAIN_CATEGORICAL`] / [`DOMAIN_CUSTOM_CATEGORICAL`]). When `consistent == false`,
//!   sampling lazily seeds a zeroized counter-mode HMAC-SHA256 CSPRNG stream from OS entropy
//!   (`getrandom::fill`) and draws unbiased values via rejection sampling.

use std::collections::HashMap;
use std::fmt::{self, Write as _};
use std::mem::size_of;
use std::sync::Arc;

use arrow_array::builder::GenericStringBuilder;
use arrow_array::{Array, ArrayRef, GenericStringArray, OffsetSizeTrait};
use arrow_cast::display::{ArrayFormatter, FormatOptions};
use arrow_schema::DataType;
use unbak_core::{BudgetPermit, ByteBudget, SecretBytes};
use unbak_policy::{
    CustomCategoryValue, DEFAULT_MAX_CATEGORICAL_PARTITIONS, EntityType, validate_custom_categories,
};
use zeroize::Zeroizing;

use crate::csprng::CsprngStream;
use crate::downcast;
use crate::entity::{
    DOMAIN_CATEGORICAL, DOMAIN_CATEGORICAL_REF, DOMAIN_CUSTOM_CATEGORICAL,
    DOMAIN_CUSTOM_CATEGORICAL_REF, ENTITY_KEY_ABSENT_TAG, ENTITY_KEY_PRESENT_TAG, EntityKeyColumn,
    FramedHmacPrefix,
};
use crate::error::{DeidError, Result};

const PARTITION_VALUE_NULL_TAG: u8 = 0;
const PARTITION_VALUE_PRESENT_TAG: u8 = 1;

/// Default combined distinct `(partition, value)` entry cap across all partitions in a
/// [`CategoricalProfiler`], preventing `max_partitions × max_categories` memory amplification.
pub const DEFAULT_MAX_CATEGORICAL_TOTAL_ENTRIES: usize = 100_000;

enum PartitionKeyColumn<'a> {
    Utf8(&'a GenericStringArray<i32>),
    LargeUtf8(&'a GenericStringArray<i64>),
    Formatted {
        array: &'a dyn Array,
        formatter: ArrayFormatter<'a>,
    },
}

impl<'a> PartitionKeyColumn<'a> {
    fn new(array: &'a dyn Array) -> Result<Self> {
        match array.data_type() {
            DataType::Utf8 => {
                if let Some(arr) = array.as_any().downcast_ref::<GenericStringArray<i32>>() {
                    return Ok(Self::Utf8(arr));
                }
            }
            DataType::LargeUtf8 => {
                if let Some(arr) = array.as_any().downcast_ref::<GenericStringArray<i64>>() {
                    return Ok(Self::LargeUtf8(arr));
                }
            }
            _ => {}
        }
        let formatter = ArrayFormatter::try_new(array, &FormatOptions::default())
            .map_err(|err| DeidError::arrow("categorical_partition_formatter", &err))?;
        Ok(Self::Formatted { array, formatter })
    }

    fn append_row_to_key(&self, row: usize, buf: &mut Vec<u8>, scratch: &mut String) -> Result<()> {
        match self {
            Self::Utf8(arr) => {
                if arr.is_null(row) {
                    buf.push(PARTITION_VALUE_NULL_TAG);
                } else {
                    append_framed_bytes(buf, arr.value(row).as_bytes())?;
                }
            }
            Self::LargeUtf8(arr) => {
                if arr.is_null(row) {
                    buf.push(PARTITION_VALUE_NULL_TAG);
                } else {
                    append_framed_bytes(buf, arr.value(row).as_bytes())?;
                }
            }
            Self::Formatted { array, formatter } => {
                if array.is_null(row) {
                    buf.push(PARTITION_VALUE_NULL_TAG);
                } else {
                    scratch.clear();
                    write!(scratch, "{}", formatter.value(row)).map_err(|_| DeidError::Arrow {
                        context: "categorical_partition_format_row",
                        kind: "format",
                    })?;
                    append_framed_bytes(buf, scratch.as_bytes())?;
                }
            }
        }
        Ok(())
    }
}

fn checked_framed_len(len: usize) -> Result<u32> {
    u32::try_from(len).map_err(|_| DeidError::Arrow {
        context: "categorical_partition_key_length",
        kind: "length_overflow",
    })
}

fn append_framed_bytes(buf: &mut Vec<u8>, bytes: &[u8]) -> Result<()> {
    let len = checked_framed_len(bytes.len())?;
    buf.push(PARTITION_VALUE_PRESENT_TAG);
    buf.extend_from_slice(&len.to_be_bytes());
    buf.extend_from_slice(bytes);
    Ok(())
}

fn encode_partition_key_into(
    cols: &[PartitionKeyColumn<'_>],
    row: usize,
    buf: &mut Vec<u8>,
    scratch: &mut String,
) -> Result<()> {
    buf.clear();
    for col in cols {
        col.append_row_to_key(row, buf, scratch)?;
    }
    Ok(())
}

/// Summary statistics for a finalized [`CategoricalProfile`]'s observed partition groups.
///
/// Contains only counts (never raw partition key values or cell values).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct CategoricalPartitionStats {
    /// Number of distinct observed partition tuples.
    pub observed_partitions: usize,
    /// Row count of the largest observed partition group.
    pub largest_group_size: u64,
    /// Row count of the smallest observed partition group.
    pub smallest_group_size: u64,
}

#[derive(Clone, Default)]
struct PartitionAccumulator {
    row_count: u64,
    counts: HashMap<String, u64>,
}

/// Bounded per-column frequency accumulator for Pass 1 of [`unbak_policy::ColumnRule::Categorical`].
///
/// Tracks distinct UTF-8 string counts up to `max_categories` per partition, up to
/// `max_partitions` distinct partition tuples, and up to `max_total_entries` combined
/// `(partition, value)` entries across all partitions (plus optional [`ByteBudget`] accounting).
/// Fails cleanly with [`DeidError::CategoricalCardinalityExceeded`],
/// [`DeidError::CategoricalPartitionLimitExceeded`], or [`DeidError::Core`] (`BudgetExceeded`)
/// without leaking any cell values if limits are exceeded.
pub struct CategoricalProfiler {
    max_categories: usize,
    max_partitions: usize,
    max_total_entries: usize,
    total_distinct_entries: usize,
    partitions: HashMap<Vec<u8>, PartitionAccumulator>,
    budget: Option<Arc<ByteBudget>>,
    budget_permit: Option<BudgetPermit>,
}

impl fmt::Debug for CategoricalProfiler {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CategoricalProfiler")
            .field("max_categories", &self.max_categories)
            .field("max_partitions", &self.max_partitions)
            .field("max_total_entries", &self.max_total_entries)
            .field("partition_count", &self.partitions.len())
            .field("distinct_count", &self.total_distinct_entries)
            .field(
                "reserved_bytes",
                &self.budget_permit.as_ref().map_or(0, BudgetPermit::bytes),
            )
            .finish_non_exhaustive()
    }
}

impl CategoricalProfiler {
    /// Create a new unpartitioned profiler enforcing a maximum of `max_categories` distinct
    /// non-null values.
    #[must_use]
    pub fn new(max_categories: usize) -> Self {
        Self::new_partitioned(max_categories, DEFAULT_MAX_CATEGORICAL_PARTITIONS)
    }

    /// Create a new partitioned profiler enforcing at most `max_partitions` distinct partition
    /// tuples, at most `max_categories` distinct non-null values per partition, and at most
    /// `max_categories.max(DEFAULT_MAX_CATEGORICAL_TOTAL_ENTRIES)` combined distinct entries
    /// across all partitions.
    #[must_use]
    pub fn new_partitioned(max_categories: usize, max_partitions: usize) -> Self {
        Self {
            max_categories,
            max_partitions,
            max_total_entries: max_categories.max(DEFAULT_MAX_CATEGORICAL_TOTAL_ENTRIES),
            total_distinct_entries: 0,
            partitions: HashMap::new(),
            budget: None,
            budget_permit: None,
        }
    }

    /// Override the combined distinct `(partition, value)` entry cap across all partitions.
    #[must_use]
    pub const fn with_max_total_entries(mut self, max_total_entries: usize) -> Self {
        self.max_total_entries = max_total_entries;
        self
    }

    /// Attach a [`ByteBudget`] so partition keys and distinct category strings reserve bytes
    /// before insertion and hold the permit through the finalized [`CategoricalProfile`].
    #[must_use]
    pub fn with_budget(mut self, budget: Arc<ByteBudget>) -> Self {
        self.budget = Some(budget);
        self
    }

    fn reserve_bytes(&mut self, bytes: usize) -> Result<()> {
        let Some(budget) = self.budget.as_ref() else {
            return Ok(());
        };
        if bytes == 0 {
            return Ok(());
        }
        let Some(permit) = budget.try_acquire(bytes)? else {
            return Err(DeidError::Core(unbak_core::Error::BudgetExceeded {
                requested: bytes,
                capacity: budget.capacity(),
            }));
        };
        if let Some(existing) = self.budget_permit.as_mut() {
            existing.merge(permit)?;
        } else {
            self.budget_permit = Some(permit);
        }
        Ok(())
    }

    /// Observe all rows in an Arrow `Utf8` or `LargeUtf8` array (unpartitioned).
    ///
    /// # Errors
    /// Returns [`DeidError::UnsupportedType`] for non-UTF-8 arrays, or
    /// [`DeidError::CategoricalCardinalityExceeded`] when observing a new distinct value would
    /// exceed `max_categories`.
    pub fn observe_array(&mut self, column: &str, array: &dyn Array) -> Result<()> {
        self.observe_array_with_partitions(column, array, &[])
    }

    /// Observe all rows in an Arrow `Utf8` or `LargeUtf8` array partitioned by `partition_arrays`.
    ///
    /// # Errors
    /// Returns [`DeidError::UnsupportedType`] for non-UTF-8 target arrays,
    /// [`DeidError::LengthMismatch`] if any partition array length differs from `array.len()`,
    /// [`DeidError::CategoricalPartitionLimitExceeded`] when distinct partition tuples exceed
    /// `max_partitions`, or [`DeidError::CategoricalCardinalityExceeded`] when distinct values in
    /// a partition exceed `max_categories`.
    pub fn observe_array_with_partitions(
        &mut self,
        column: &str,
        array: &dyn Array,
        partition_arrays: &[&dyn Array],
    ) -> Result<()> {
        for part_arr in partition_arrays {
            if part_arr.len() != array.len() {
                return Err(DeidError::LengthMismatch {
                    column: column.to_owned(),
                    expected: array.len(),
                    actual: part_arr.len(),
                });
            }
        }
        match array.data_type() {
            DataType::Utf8 => {
                let arr = downcast::<GenericStringArray<i32>>(array, column, "categorical")?;
                self.observe_string_array(column, arr, partition_arrays)
            }
            DataType::LargeUtf8 => {
                let arr = downcast::<GenericStringArray<i64>>(array, column, "categorical")?;
                self.observe_string_array(column, arr, partition_arrays)
            }
            other => Err(DeidError::UnsupportedType {
                column: column.to_owned(),
                operation: "categorical",
                data_type: format!("{other:?}"),
            }),
        }
    }

    fn observe_row_into_partition(
        &mut self,
        column: &str,
        key: &[u8],
        val: Option<&str>,
    ) -> Result<()> {
        let needs_insert = {
            let Some(bucket) = self.partitions.get_mut(key) else {
                return Ok(());
            };
            bucket.row_count = bucket.row_count.saturating_add(1);
            match val {
                None => false,
                Some(v) => {
                    if let Some(count) = bucket.counts.get_mut(v) {
                        *count = count.saturating_add(1);
                        false
                    } else {
                        if bucket.counts.len() >= self.max_categories {
                            return Err(DeidError::CategoricalCardinalityExceeded {
                                column: column.to_owned(),
                                max_categories: self.max_categories,
                            });
                        }
                        true
                    }
                }
            }
        };
        if needs_insert && let Some(v) = val {
            if self.total_distinct_entries >= self.max_total_entries {
                return Err(DeidError::CategoricalCardinalityExceeded {
                    column: column.to_owned(),
                    max_categories: self.max_total_entries,
                });
            }
            let entry_bytes = v
                .len()
                .saturating_add(size_of::<String>())
                .saturating_add(size_of::<u64>());
            self.reserve_bytes(entry_bytes)?;
            if let Some(bucket) = self.partitions.get_mut(key) {
                bucket.counts.insert(v.to_owned(), 1);
                self.total_distinct_entries = self.total_distinct_entries.saturating_add(1);
            }
        }
        Ok(())
    }

    fn observe_string_array<O: OffsetSizeTrait>(
        &mut self,
        column: &str,
        arr: &GenericStringArray<O>,
        partition_arrays: &[&dyn Array],
    ) -> Result<()> {
        if partition_arrays.is_empty() {
            if arr.is_empty() {
                return Ok(());
            }
            if !self.partitions.contains_key(&[][..]) {
                self.reserve_bytes(
                    size_of::<Vec<u8>>().saturating_add(size_of::<PartitionAccumulator>()),
                )?;
                self.partitions
                    .insert(Vec::new(), PartitionAccumulator::default());
            }
            for i in 0..arr.len() {
                let val = (!arr.is_null(i)).then(|| arr.value(i));
                self.observe_row_into_partition(column, &[], val)?;
            }
            return Ok(());
        }

        let key_cols: Vec<PartitionKeyColumn<'_>> = partition_arrays
            .iter()
            .map(|a| PartitionKeyColumn::new(*a))
            .collect::<Result<Vec<_>>>()?;
        let mut key_buf = Vec::new();
        let mut scratch = String::new();

        for i in 0..arr.len() {
            encode_partition_key_into(&key_cols, i, &mut key_buf, &mut scratch)?;
            if !self.partitions.contains_key(key_buf.as_slice()) {
                if self.partitions.len() >= self.max_partitions {
                    return Err(DeidError::CategoricalPartitionLimitExceeded {
                        column: column.to_owned(),
                        max_partitions: self.max_partitions,
                    });
                }
                let part_bytes = key_buf
                    .len()
                    .saturating_add(size_of::<Vec<u8>>())
                    .saturating_add(size_of::<PartitionAccumulator>());
                self.reserve_bytes(part_bytes)?;
                self.partitions
                    .insert(key_buf.clone(), PartitionAccumulator::default());
            }
            let val = (!arr.is_null(i)).then(|| arr.value(i));
            self.observe_row_into_partition(column, key_buf.as_slice(), val)?;
        }
        Ok(())
    }

    /// Finalize accumulated counts into an immutable [`CategoricalProfile`] for Pass 2 resampling.
    #[must_use]
    pub fn finish(self) -> CategoricalProfile {
        let observed_partitions = self.partitions.len();
        let mut largest_group_size: u64 = 0;
        let mut smallest_group_size: u64 = u64::MAX;
        let mut finalized = HashMap::with_capacity(observed_partitions);

        for (part_key, acc) in self.partitions {
            largest_group_size = largest_group_size.max(acc.row_count);
            smallest_group_size = smallest_group_size.min(acc.row_count);

            let mut entries: Vec<(String, u64)> = acc
                .counts
                .into_iter()
                .filter(|&(_, count)| count > 0)
                .collect();
            entries.sort_unstable_by(|(a, _), (b, _)| a.cmp(b));
            let mut values = Vec::with_capacity(entries.len());
            let mut cumulative_weights = Vec::with_capacity(entries.len());
            let mut running: u64 = 0;
            for (val, count) in entries {
                running = running.saturating_add(count);
                values.push(val);
                cumulative_weights.push(running);
            }
            finalized.insert(
                part_key,
                SinglePartitionProfile {
                    values,
                    cumulative_weights,
                    total_weight: running,
                },
            );
        }

        if observed_partitions == 0 {
            smallest_group_size = 0;
        }

        CategoricalProfile {
            partitions: finalized,
            stats: CategoricalPartitionStats {
                observed_partitions,
                largest_group_size,
                smallest_group_size,
            },
            _budget_permit: self.budget_permit.map(Arc::new),
        }
    }
}

#[derive(Clone, PartialEq, Eq)]
struct SinglePartitionProfile {
    values: Vec<String>,
    cumulative_weights: Vec<u64>,
    total_weight: u64,
}

impl SinglePartitionProfile {
    #[must_use]
    fn pick(&self, draw: u64) -> Option<&str> {
        if self.total_weight == 0 || self.values.is_empty() {
            return None;
        }
        let idx = self.cumulative_weights.partition_point(|&cw| cw <= draw);
        self.values
            .get(idx)
            .or_else(|| self.values.last())
            .map(String::as_str)
    }
}

/// Immutable frequency distribution profile produced by [`CategoricalProfiler::finish`].
///
/// Entries within each partition are canonically ordered by UTF-8 value so identical source
/// distributions always yield identical cumulative-weight lookup tables regardless of batch
/// arrival order.
#[derive(Clone)]
pub struct CategoricalProfile {
    partitions: HashMap<Vec<u8>, SinglePartitionProfile>,
    stats: CategoricalPartitionStats,
    _budget_permit: Option<Arc<BudgetPermit>>,
}

impl PartialEq for CategoricalProfile {
    fn eq(&self, other: &Self) -> bool {
        self.partitions == other.partitions && self.stats == other.stats
    }
}

impl Eq for CategoricalProfile {}

impl fmt::Debug for CategoricalProfile {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let distinct_count: usize = self.partitions.values().map(|p| p.values.len()).sum();
        let total_weight: u64 = self.partitions.values().map(|p| p.total_weight).sum();
        f.debug_struct("CategoricalProfile")
            .field("partition_count", &self.partitions.len())
            .field("distinct_count", &distinct_count)
            .field("total_weight", &total_weight)
            .finish_non_exhaustive()
    }
}

impl CategoricalProfile {
    /// Total non-null rows profiled in the unpartitioned (global) distribution.
    #[must_use]
    pub fn total_weight(&self) -> u64 {
        self.partitions.get(&[][..]).map_or(0, |p| p.total_weight)
    }

    /// Select a category from the unpartitioned distribution given an unbiased draw in
    /// `0..self.total_weight()`.
    #[must_use]
    pub fn pick(&self, draw: u64) -> Option<&str> {
        self.pick_for_partition(&[], draw)
    }

    /// Total non-null rows profiled for a specific canonical partition key.
    #[must_use]
    pub fn partition_total_weight(&self, partition_key: &[u8]) -> u64 {
        self.partitions
            .get(partition_key)
            .map_or(0, |p| p.total_weight)
    }

    /// Select a category for a specific canonical partition key given an unbiased draw in
    /// `0..self.partition_total_weight(partition_key)`.
    #[must_use]
    pub fn pick_for_partition(&self, partition_key: &[u8], draw: u64) -> Option<&str> {
        self.partitions.get(partition_key)?.pick(draw)
    }

    /// Return partition group summary statistics (counts only, never raw partition key values).
    #[must_use]
    pub const fn partition_stats(&self) -> CategoricalPartitionStats {
        self.stats
    }
}

/// Compiled cumulative-weight lookup table for [`unbak_policy::ColumnRule::CustomCategorical`].
#[derive(Clone, PartialEq, Eq)]
pub struct WeightedCategoryTable {
    values: Vec<String>,
    cumulative_weights: Vec<u64>,
    total_weight: u64,
}

impl fmt::Debug for WeightedCategoryTable {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WeightedCategoryTable")
            .field("category_count", &self.values.len())
            .field("total_weight", &self.total_weight)
            .finish_non_exhaustive()
    }
}

impl WeightedCategoryTable {
    /// Compile an ordered list of [`CustomCategoryValue`] entries into a lookup table.
    ///
    /// # Errors
    /// Returns [`DeidError::Policy`] if the list is empty, exceeds bounds, or contains a zero weight.
    pub fn from_entries(
        table_name: &str,
        column: &str,
        entries: &[CustomCategoryValue],
    ) -> Result<Self> {
        let total_weight = validate_custom_categories(entries).map_err(|reason| {
            unbak_policy::PolicyError::InvalidRule {
                table: table_name.to_owned(),
                column: column.to_owned(),
                reason,
            }
        })?;
        let mut values = Vec::with_capacity(entries.len());
        let mut cumulative_weights = Vec::with_capacity(entries.len());
        let mut running: u64 = 0;
        for entry in entries {
            let w = u64::from(entry.weight.unwrap_or(1));
            running = running.saturating_add(w);
            values.push(entry.value.clone());
            cumulative_weights.push(running);
        }
        Ok(Self {
            values,
            cumulative_weights,
            total_weight,
        })
    }

    /// Total sum of weights across all custom categories (guaranteed `>= 1`).
    #[must_use]
    pub const fn total_weight(&self) -> u64 {
        self.total_weight
    }

    /// Select a category given an unbiased draw in `0..self.total_weight`.
    #[must_use]
    pub fn pick(&self, draw: u64) -> &str {
        let idx = self.cumulative_weights.partition_point(|&cw| cw <= draw);
        self.values
            .get(idx)
            .or_else(|| self.values.last())
            .map_or("", String::as_str)
    }
}

fn sample_uniform_u64(
    rng: &mut CsprngStream,
    total_weight: u64,
    column: &str,
    operation: &'static str,
) -> Result<u64> {
    if total_weight <= 1 {
        return Ok(0);
    }
    let limit = u64::MAX - (u64::MAX % total_weight);
    loop {
        let v = rng.next_u64(column, operation)?;
        if v < limit {
            return Ok(v % total_weight);
        }
    }
}

/// Derive an unbiased draw in `0..total_weight` from a 32-byte HMAC-SHA256 digest.
#[must_use]
fn uniform_u64_from_seed(seed: &[u8; 32], total_weight: u64) -> u64 {
    if total_weight <= 1 {
        return 0;
    }
    let limit = u64::MAX - (u64::MAX % total_weight);
    for chunk in seed.as_chunks::<8>().0 {
        let v = u64::from_be_bytes(*chunk);
        if v < limit {
            return v % total_weight;
        }
    }
    let fallback = u64::from_be_bytes([
        seed[0], seed[1], seed[2], seed[3], seed[4], seed[5], seed[6], seed[7],
    ]);
    fallback % total_weight
}

/// Precompiled HMAC-SHA256 prefix and absent-key seed for keyed `ColumnRule::Categorical` and
/// `ColumnRule::CustomCategorical` rules.
///
/// Built once per column/conditional rule in `DeidTransform::from_plan` and reused across all
/// streaming Arrow batches. Underlying HMAC state zeroizes on drop via `hmac/zeroize`, `absent_seed`
/// is wrapped in [`Zeroizing`], and `Debug` is redacted.
pub(crate) struct CompiledCategoricalPrefixes {
    present_prefix: FramedHmacPrefix,
    absent_seed: Zeroizing<[u8; 32]>,
}

impl fmt::Debug for CompiledCategoricalPrefixes {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("CompiledCategoricalPrefixes(<redacted>)")
    }
}

impl CompiledCategoricalPrefixes {
    #[must_use]
    pub(crate) fn compile(
        column: &str,
        domain: &[u8],
        entity_type: &EntityType,
        key: &SecretBytes,
    ) -> Self {
        let entity_tag = entity_type.domain_tag().as_bytes();
        let col_bytes = column.as_bytes();
        let prefix = FramedHmacPrefix::new(key, domain).with_part(entity_tag);
        let present_prefix = prefix.with_part(ENTITY_KEY_PRESENT_TAG);
        let absent_seed = Zeroizing::new(prefix.finalize_with(&[ENTITY_KEY_ABSENT_TAG, col_bytes]));
        Self {
            present_prefix,
            absent_seed,
        }
    }

    #[must_use]
    pub(crate) fn compile_categorical(
        column: &str,
        entity_type: &EntityType,
        key: &SecretBytes,
        use_ref_domain: bool,
    ) -> Self {
        let domain = if use_ref_domain {
            DOMAIN_CATEGORICAL_REF
        } else {
            DOMAIN_CATEGORICAL
        };
        Self::compile(column, domain, entity_type, key)
    }

    #[must_use]
    pub(crate) fn compile_custom_categorical(
        column: &str,
        entity_type: &EntityType,
        key: &SecretBytes,
        use_ref_domain: bool,
    ) -> Self {
        let domain = if use_ref_domain {
            DOMAIN_CUSTOM_CATEGORICAL_REF
        } else {
            DOMAIN_CUSTOM_CATEGORICAL
        };
        Self::compile(column, domain, entity_type, key)
    }
}

/// Resample an Arrow `Utf8` or `LargeUtf8` array from a finalized [`CategoricalProfile`],
/// preserving `NULL` cells verbatim.
///
/// # Errors
/// Returns [`DeidError::UnsupportedType`] for non-UTF-8 columns, [`DeidError::LengthMismatch`] if
/// `entity_keys` length mismatches `array.len()`, or [`DeidError::RngFailed`] if the OS CSPRNG
/// fails in unkeyed mode.
#[expect(clippy::too_many_arguments)]
pub(crate) fn categorical_array_with_profile(
    column: &str,
    array: &dyn Array,
    profile: &CategoricalProfile,
    partition_arrays: &[&dyn Array],
    entity_type: &EntityType,
    entity_keys: Option<&EntityKeyColumn<'_>>,
    row_indices: Option<&[usize]>,
    key: Option<&SecretBytes>,
    precompiled: Option<&CompiledCategoricalPrefixes>,
    rng: &mut CsprngStream,
    use_ref_domain: bool,
) -> Result<ArrayRef> {
    let domain = if use_ref_domain {
        DOMAIN_CATEGORICAL_REF
    } else {
        DOMAIN_CATEGORICAL
    };
    if partition_arrays.is_empty() {
        return resample_categorical_array(
            column,
            "categorical",
            domain,
            array,
            profile.total_weight(),
            |draw| profile.pick(draw).unwrap_or(""),
            entity_type,
            entity_keys,
            row_indices,
            key,
            precompiled,
            rng,
        );
    }
    if row_indices.is_none() {
        if let Some(keys) = entity_keys {
            keys.validate_len(column, array.len(), None)?;
        }
        for part_arr in partition_arrays {
            if part_arr.len() != array.len() {
                return Err(DeidError::LengthMismatch {
                    column: column.to_owned(),
                    expected: array.len(),
                    actual: part_arr.len(),
                });
            }
        }
    }
    let key_cols: Vec<PartitionKeyColumn<'_>> = partition_arrays
        .iter()
        .map(|a| PartitionKeyColumn::new(*a))
        .collect::<Result<Vec<_>>>()?;
    match array.data_type() {
        DataType::Utf8 => {
            let arr = downcast::<GenericStringArray<i32>>(array, column, "categorical")?;
            let out = resample_partitioned_string_array::<i32>(
                column,
                domain,
                arr,
                profile,
                &key_cols,
                entity_type,
                entity_keys,
                row_indices,
                key,
                precompiled,
                rng,
            )?;
            Ok(Arc::new(out))
        }
        DataType::LargeUtf8 => {
            let arr = downcast::<GenericStringArray<i64>>(array, column, "categorical")?;
            let out = resample_partitioned_string_array::<i64>(
                column,
                domain,
                arr,
                profile,
                &key_cols,
                entity_type,
                entity_keys,
                row_indices,
                key,
                precompiled,
                rng,
            )?;
            Ok(Arc::new(out))
        }
        other => Err(DeidError::UnsupportedType {
            column: column.to_owned(),
            operation: "categorical",
            data_type: format!("{other:?}"),
        }),
    }
}

/// Apply single-pass weighted sampling from a [`WeightedCategoryTable`] to an Arrow `Utf8` or
/// `LargeUtf8` array, preserving `NULL` cells verbatim.
///
/// # Errors
/// Returns [`DeidError::UnsupportedType`] for non-UTF-8 columns, [`DeidError::LengthMismatch`] if
/// `entity_keys` length mismatches `array.len()`, or [`DeidError::RngFailed`] if the OS CSPRNG
/// fails in unkeyed mode.
#[expect(clippy::too_many_arguments)]
pub(crate) fn custom_categorical_array_with_table(
    column: &str,
    array: &dyn Array,
    table: &WeightedCategoryTable,
    entity_type: &EntityType,
    entity_keys: Option<&EntityKeyColumn<'_>>,
    row_indices: Option<&[usize]>,
    key: Option<&SecretBytes>,
    precompiled: Option<&CompiledCategoricalPrefixes>,
    rng: &mut CsprngStream,
    use_ref_domain: bool,
) -> Result<ArrayRef> {
    let domain = if use_ref_domain {
        DOMAIN_CUSTOM_CATEGORICAL_REF
    } else {
        DOMAIN_CUSTOM_CATEGORICAL
    };
    resample_categorical_array(
        column,
        "custom_categorical",
        domain,
        array,
        table.total_weight(),
        |draw| table.pick(draw),
        entity_type,
        entity_keys,
        row_indices,
        key,
        precompiled,
        rng,
    )
}

#[expect(clippy::too_many_arguments)]
fn resample_categorical_array<'a, F>(
    column: &str,
    operation: &'static str,
    domain: &[u8],
    array: &dyn Array,
    total_weight: u64,
    pick_fn: F,
    entity_type: &EntityType,
    entity_keys: Option<&EntityKeyColumn<'_>>,
    row_indices: Option<&[usize]>,
    key: Option<&SecretBytes>,
    precompiled: Option<&CompiledCategoricalPrefixes>,
    rng: &mut CsprngStream,
) -> Result<ArrayRef>
where
    F: Fn(u64) -> &'a str,
{
    if row_indices.is_none()
        && let Some(keys) = entity_keys
    {
        keys.validate_len(column, array.len(), None)?;
    }
    match array.data_type() {
        DataType::Utf8 => {
            let arr = downcast::<GenericStringArray<i32>>(array, column, operation)?;
            let out = resample_string_array::<i32, _>(
                column,
                operation,
                domain,
                arr,
                total_weight,
                pick_fn,
                entity_type,
                entity_keys,
                row_indices,
                key,
                precompiled,
                rng,
            )?;
            Ok(Arc::new(out))
        }
        DataType::LargeUtf8 => {
            let arr = downcast::<GenericStringArray<i64>>(array, column, operation)?;
            let out = resample_string_array::<i64, _>(
                column,
                operation,
                domain,
                arr,
                total_weight,
                pick_fn,
                entity_type,
                entity_keys,
                row_indices,
                key,
                precompiled,
                rng,
            )?;
            Ok(Arc::new(out))
        }
        other => Err(DeidError::UnsupportedType {
            column: column.to_owned(),
            operation,
            data_type: format!("{other:?}"),
        }),
    }
}

/// Transform a `Utf8` or `LargeUtf8` array using a pre-computed [`CategoricalProfile`].
///
/// # Errors
/// Returns [`DeidError::UnsupportedType`] or [`DeidError::RngFailed`].
pub fn categorical_array(
    column: &str,
    array: &dyn Array,
    profile: &CategoricalProfile,
    entity_type: &EntityType,
    entity_keys: Option<&[Option<unbak_core::Sensitive<String>>]>,
    key: Option<&SecretBytes>,
) -> Result<ArrayRef> {
    categorical_array_partitioned(column, array, profile, &[], entity_type, entity_keys, key)
}

/// Transform a `Utf8` or `LargeUtf8` array using a pre-computed partitioned [`CategoricalProfile`]
/// and sibling partition arrays.
///
/// # Errors
/// Returns [`DeidError::UnsupportedType`], [`DeidError::LengthMismatch`], or
/// [`DeidError::RngFailed`].
pub fn categorical_array_partitioned(
    column: &str,
    array: &dyn Array,
    profile: &CategoricalProfile,
    partition_arrays: &[&dyn Array],
    entity_type: &EntityType,
    entity_keys: Option<&[Option<unbak_core::Sensitive<String>>]>,
    key: Option<&SecretBytes>,
) -> Result<ArrayRef> {
    let ek_col = entity_keys.map(EntityKeyColumn::from_slice);
    let mut rng = CsprngStream::default();
    categorical_array_with_profile(
        column,
        array,
        profile,
        partition_arrays,
        entity_type,
        ek_col.as_ref(),
        None,
        key,
        None,
        &mut rng,
        false,
    )
}

/// Apply single-pass weighted sampling from `entries` to an Arrow `Utf8` or `LargeUtf8` array.
///
/// # Errors
/// Returns [`DeidError::Policy`] for invalid category entries, [`DeidError::UnsupportedType`] for
/// non-UTF-8 columns, or [`DeidError::RngFailed`] if the OS CSPRNG fails in unkeyed mode.
pub fn custom_categorical_array(
    column: &str,
    array: &dyn Array,
    entries: &[CustomCategoryValue],
    entity_type: &EntityType,
    entity_keys: Option<&[Option<unbak_core::Sensitive<String>>]>,
    key: Option<&SecretBytes>,
) -> Result<ArrayRef> {
    let table = WeightedCategoryTable::from_entries("<standalone>", column, entries)?;
    let ek_col = entity_keys.map(EntityKeyColumn::from_slice);
    let mut rng = CsprngStream::default();
    custom_categorical_array_with_table(
        column,
        array,
        &table,
        entity_type,
        ek_col.as_ref(),
        None,
        key,
        None,
        &mut rng,
        false,
    )
}

#[expect(clippy::too_many_arguments)]
fn resample_string_array<'a, O, F>(
    column: &str,
    operation: &'static str,
    domain: &[u8],
    arr: &GenericStringArray<O>,
    total_weight: u64,
    pick_fn: F,
    entity_type: &EntityType,
    entity_keys: Option<&EntityKeyColumn<'_>>,
    row_indices: Option<&[usize]>,
    key: Option<&SecretBytes>,
    precompiled: Option<&CompiledCategoricalPrefixes>,
    rng: &mut CsprngStream,
) -> Result<GenericStringArray<O>>
where
    O: OffsetSizeTrait,
    F: Fn(u64) -> &'a str,
{
    let len = arr.len();
    let mut builder = GenericStringBuilder::<O>::with_capacity(len, arr.value_data().len());

    if total_weight == 0 {
        for _ in 0..len {
            builder.append_null();
        }
        return Ok(builder.finish());
    }

    if let Some(secret) = key {
        let col_bytes = column.as_bytes();
        let owned_prefixes;
        let prefixes = if let Some(compiled) = precompiled {
            compiled
        } else {
            owned_prefixes =
                CompiledCategoricalPrefixes::compile(column, domain, entity_type, secret);
            &owned_prefixes
        };

        for i in 0..len {
            if arr.is_null(i) {
                builder.append_null();
                continue;
            }
            let seed = if let Some(keys) = entity_keys {
                let row_idx = row_indices.map_or(i, |idxs| idxs[i]);
                match keys.get(row_idx) {
                    Some(ekey) => prefixes
                        .present_prefix
                        .finalize_with(&[ekey.as_bytes(), col_bytes]),
                    None => *prefixes.absent_seed,
                }
            } else {
                prefixes
                    .present_prefix
                    .finalize_with(&[arr.value(i).as_bytes(), col_bytes])
            };
            let draw = uniform_u64_from_seed(&seed, total_weight);
            builder.append_value(pick_fn(draw));
        }
    } else {
        for i in 0..len {
            if arr.is_null(i) {
                builder.append_null();
                continue;
            }
            let draw = sample_uniform_u64(rng, total_weight, column, operation)?;
            builder.append_value(pick_fn(draw));
        }
    }

    Ok(builder.finish())
}

#[expect(clippy::too_many_arguments)]
fn resample_partitioned_string_array<O: OffsetSizeTrait>(
    column: &str,
    domain: &[u8],
    arr: &GenericStringArray<O>,
    profile: &CategoricalProfile,
    key_cols: &[PartitionKeyColumn<'_>],
    entity_type: &EntityType,
    entity_keys: Option<&EntityKeyColumn<'_>>,
    row_indices: Option<&[usize]>,
    key: Option<&SecretBytes>,
    precompiled: Option<&CompiledCategoricalPrefixes>,
    rng: &mut CsprngStream,
) -> Result<GenericStringArray<O>> {
    let len = arr.len();
    let mut builder = GenericStringBuilder::<O>::with_capacity(len, arr.value_data().len());
    let mut key_buf = Vec::new();
    let mut scratch = String::new();

    if let Some(secret) = key {
        let col_bytes = column.as_bytes();
        let owned_prefixes;
        let prefixes = if let Some(compiled) = precompiled {
            compiled
        } else {
            owned_prefixes =
                CompiledCategoricalPrefixes::compile(column, domain, entity_type, secret);
            &owned_prefixes
        };

        for i in 0..len {
            if arr.is_null(i) {
                builder.append_null();
                continue;
            }
            let row_idx = row_indices.map_or(i, |idxs| idxs[i]);
            encode_partition_key_into(key_cols, row_idx, &mut key_buf, &mut scratch)?;
            let Some(part) = profile.partitions.get(key_buf.as_slice()) else {
                builder.append_null();
                continue;
            };
            if part.total_weight == 0 {
                builder.append_null();
                continue;
            }
            let seed = if let Some(keys) = entity_keys {
                match keys.get(row_idx) {
                    Some(ekey) => prefixes
                        .present_prefix
                        .finalize_with(&[ekey.as_bytes(), col_bytes]),
                    None => *prefixes.absent_seed,
                }
            } else {
                prefixes
                    .present_prefix
                    .finalize_with(&[arr.value(i).as_bytes(), col_bytes])
            };
            let draw = uniform_u64_from_seed(&seed, part.total_weight);
            if let Some(val) = part.pick(draw) {
                builder.append_value(val);
            } else {
                builder.append_null();
            }
        }
    } else {
        for i in 0..len {
            if arr.is_null(i) {
                builder.append_null();
                continue;
            }
            let row_idx = row_indices.map_or(i, |idxs| idxs[i]);
            encode_partition_key_into(key_cols, row_idx, &mut key_buf, &mut scratch)?;
            let Some(part) = profile.partitions.get(key_buf.as_slice()) else {
                builder.append_null();
                continue;
            };
            if part.total_weight == 0 {
                builder.append_null();
                continue;
            }
            let draw = sample_uniform_u64(rng, part.total_weight, column, "categorical")?;
            if let Some(val) = part.pick(draw) {
                builder.append_value(val);
            } else {
                builder.append_null();
            }
        }
    }

    Ok(builder.finish())
}

/// Sample a single custom categorical string for a leaf sub-rule (`json_mask`, `xml_mask`, or
/// `regex_mask`).
///
/// # Errors
/// Returns [`DeidError::RngFailed`] if the OS CSPRNG fails in unkeyed mode.
pub(crate) fn sample_custom_categorical_leaf<'a>(
    column: &str,
    raw_value: &str,
    table: &'a WeightedCategoryTable,
    consistent_prefix: Option<&FramedHmacPrefix>,
    entity_key: Option<&str>,
    scope_bytes: &[u8],
    rng: &mut CsprngStream,
) -> Result<&'a str> {
    let draw = if let Some(prefix) = consistent_prefix {
        let seed = match entity_key {
            Some(ekey) => {
                prefix.finalize_with(&[ENTITY_KEY_PRESENT_TAG, ekey.as_bytes(), scope_bytes])
            }
            None => {
                prefix.finalize_with(&[ENTITY_KEY_PRESENT_TAG, raw_value.as_bytes(), scope_bytes])
            }
        };
        uniform_u64_from_seed(&seed, table.total_weight())
    } else {
        sample_uniform_u64(rng, table.total_weight(), column, "custom_categorical")?
    };
    Ok(table.pick(draw))
}

#[cfg(test)]
mod tests {
    use super::*;
    use arrow_array::{Array, Int64Array, LargeStringArray, RecordBatch, StringArray};
    use arrow_schema::{DataType, Field, Schema};
    use std::collections::{BTreeMap, HashMap};
    use std::sync::Arc;
    use unbak_core::{ColumnMeta, SecretBytes, Sensitive, TableId, TableMeta, Transform};
    use unbak_keys::{EnvelopeKeyProvider, FileKekProvider};
    use unbak_policy::{
        ClassificationLabel, ColumnPolicy, ColumnRule, CustomCategoryValue, EntityBinding,
        EntityType, EnvironmentTag, PolicyCompiler, PolicySpec, PolicyState, TableMode,
        TablePolicy,
    };
    use unbak_types::{LogicalType, NativeType};

    use crate::DeidTransform;

    fn test_secret() -> SecretBytes {
        SecretBytes::new(vec![0x5a; 32])
    }

    fn make_batch(ids: &[i64], vals: &[Option<&str>]) -> RecordBatch {
        let schema = Arc::new(Schema::new(vec![
            Field::new("patient_id", DataType::Int64, false),
            Field::new("plan_tier", DataType::Utf8, true),
        ]));
        RecordBatch::try_new(
            schema,
            vec![
                Arc::new(Int64Array::from(ids.to_vec())),
                Arc::new(StringArray::from(vals.to_vec())),
            ],
        )
        .expect("record batch")
    }

    #[tokio::test]
    #[expect(clippy::too_many_lines)]
    async fn two_pass_categorical_preserves_frequencies_nulls_and_consistency() {
        let table_id = TableId::new("dbo", "Patients");
        let meta = TableMeta {
            id: table_id.clone(),
            columns: vec![
                ColumnMeta {
                    name: "patient_id".into(),
                    ordinal: 0,
                    native_type: NativeType::new("bigint"),
                    logical_type: LogicalType::Int64,
                    nullable: false,
                    is_primary_key: true,
                },
                ColumnMeta {
                    name: "plan_tier".into(),
                    ordinal: 1,
                    native_type: NativeType::new("nvarchar"),
                    logical_type: LogicalType::Utf8,
                    nullable: true,
                    is_primary_key: false,
                },
            ],
            primary_key: vec!["patient_id".into()],
            foreign_keys: vec![],
            estimated_rows: None,
            estimated_bytes: None,
        };
        let policy = PolicySpec {
            subsetting: None,
            id: "cat-test".into(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::LowerEnv,
            tables: vec![TablePolicy {
                table: table_id.clone(),
                mode: TableMode::default(),
                columns: vec![
                    ColumnPolicy::new("patient_id", ColumnRule::Keep),
                    ColumnPolicy::new(
                        "plan_tier",
                        ColumnRule::Categorical {
                            consistent: true,
                            key_ref: Some("cat_key".into()),
                            max_categories: None,
                            consistent_with: None,
                            partition_by: Vec::new(),
                            max_partitions: None,
                        },
                    ),
                ],
                row_rules: vec![],
                entity_binding: Some(EntityBinding {
                    table: table_id,
                    primary_entity: EntityType::Patient,
                    key_column: "patient_id".into(),
                    link_entity: None,
                }),
                extra_entity_keys: BTreeMap::new(),
            }],
        };
        let classifications = BTreeMap::from([
            ("patient_id".to_owned(), ClassificationLabel::Public),
            ("plan_tier".to_owned(), ClassificationLabel::PhiQuasi),
        ]);

        let compiled = PolicyCompiler::compile(&policy, &meta, &classifications).expect("compile");
        let mut keks = BTreeMap::new();
        keks.insert("kek-unit".to_owned(), vec![0x44_u8; 32]);
        let kek = Arc::new(FileKekProvider::from_map("kek-unit", keks).expect("kek"));
        let key_store = EnvelopeKeyProvider::new(kek);
        key_store
            .wrap_and_store("cat_key", "categorical", &[0x33_u8; 32])
            .await
            .expect("wrap key");

        let mut xform = DeidTransform::from_plan(compiled, &key_store)
            .await
            .expect("from_plan");
        assert!(xform.needs_categorical_profiling());

        // Build 2 batches of 500 rows each: 70% Gold, 20% Silver, 10% Bronze, plus 100 NULLs.
        let mut ids1 = Vec::new();
        let mut vals1 = Vec::new();
        let mut ids2 = Vec::new();
        let mut vals2 = Vec::new();
        for i in 0..500_i64 {
            ids1.push(i);
            vals1.push(if i % 10 == 0 {
                None
            } else if i % 10 < 7 {
                Some("Gold")
            } else if i % 10 < 9 {
                Some("Silver")
            } else {
                Some("Bronze")
            });
            // Repeat some patient_ids in batch 2 to verify entity consistency across batches.
            ids2.push(if i < 50 { i } else { i + 500 });
            vals2.push(if i % 10 == 0 {
                None
            } else if i % 10 < 7 {
                Some("Gold")
            } else if i % 10 < 9 {
                Some("Silver")
            } else {
                Some("Bronze")
            });
        }
        let b1 = make_batch(&ids1, &vals1);
        let b2 = make_batch(&ids2, &vals2);

        // Pass 1: profile both batches.
        xform.profile_batch(&b1).expect("profile b1");
        xform.profile_batch(&b2).expect("profile b2");
        xform.finalize_categorical_profiles();

        // Pass 2: transform both batches.
        let out1 = xform.apply(b1).expect("apply b1");
        let out2 = xform.apply(b2).expect("apply b2");

        let col1 = out1
            .column(1)
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("utf8");
        let col2 = out2
            .column(1)
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("utf8");

        let mut counts: HashMap<&str, usize> = HashMap::new();
        let mut nulls = 0_usize;
        for col in [col1, col2] {
            for i in 0..col.len() {
                if col.is_null(i) {
                    nulls += 1;
                } else {
                    *counts.entry(col.value(i)).or_default() += 1;
                }
            }
        }
        assert_eq!(nulls, 100, "exact NULL count must be preserved");
        let gold = *counts.get("Gold").unwrap_or(&0);
        let silver = *counts.get("Silver").unwrap_or(&0);
        let bronze = *counts.get("Bronze").unwrap_or(&0);
        assert_eq!(gold + silver + bronze, 900);
        assert!(gold > silver && silver > bronze, "counts={counts:?}");

        // Entity consistency: rows 1..50 (non-null) have identical patient_id in b1 and b2.
        for i in 1..50 {
            if !col1.is_null(i) && !col2.is_null(i) {
                assert_eq!(col1.value(i), col2.value(i));
            }
        }
    }

    #[test]
    fn categorical_profiler_enforces_max_categories_without_leaking_values() {
        let mut profiler = CategoricalProfiler::new(2);
        let arr = StringArray::from(vec![
            Some("SECRET_CANARY_ALPHA"),
            Some("SECRET_CANARY_BETA"),
            Some("SECRET_CANARY_GAMMA"),
        ]);
        let err = profiler
            .observe_array("plan_tier", &arr)
            .expect_err("must exceed max_categories");
        assert!(matches!(
            err,
            DeidError::CategoricalCardinalityExceeded {
                max_categories: 2,
                ..
            }
        ));
        let msg = err.to_string();
        assert!(
            !msg.contains("SECRET_CANARY"),
            "error leaked cell value: {msg}"
        );
    }

    #[test]
    fn custom_categorical_weighted_sampling_and_consistency() {
        let values = vec![
            CustomCategoryValue {
                value: "Gold".into(),
                weight: Some(70),
            },
            CustomCategoryValue {
                value: "Silver".into(),
                weight: Some(20),
            },
            CustomCategoryValue {
                value: "Bronze".into(),
                weight: Some(10),
            },
        ];
        let table = WeightedCategoryTable::from_entries("dbo.Patients", "plan_tier", &values)
            .expect("table");
        let key = test_secret();

        let input: Vec<Option<&str>> = (0..1000)
            .map(|i| if i % 20 == 0 { None } else { Some("orig") })
            .collect();
        let arr: ArrayRef = Arc::new(LargeStringArray::from(input));
        let ekeys: Vec<Option<Sensitive<String>>> = (0..1000)
            .map(|i| Some(Sensitive::new(format!("E{}", i % 250))))
            .collect();

        let mut rng = CsprngStream::default();
        let out = custom_categorical_array_with_table(
            "plan_tier",
            &arr,
            &table,
            &EntityType::Patient,
            Some(&EntityKeyColumn::from_slice(&ekeys)),
            None,
            Some(&key),
            None,
            &mut rng,
            false,
        )
        .expect("custom categorical");

        let out_arr = out
            .as_any()
            .downcast_ref::<LargeStringArray>()
            .expect("LargeUtf8 preserved");

        let mut counts: HashMap<&str, usize> = HashMap::new();
        let mut nulls = 0_usize;
        for i in 0..out_arr.len() {
            if out_arr.is_null(i) {
                nulls += 1;
            } else {
                *counts.entry(out_arr.value(i)).or_default() += 1;
            }
        }
        assert_eq!(nulls, 50);
        let gold = *counts.get("Gold").unwrap_or(&0);
        let silver = *counts.get("Silver").unwrap_or(&0);
        let bronze = *counts.get("Bronze").unwrap_or(&0);
        assert_eq!(gold + silver + bronze, 950);
        assert!(gold > silver && silver > bronze, "counts={counts:?}");

        // Entity E1 appears at row 1 and row 251 -> must produce identical output.
        assert_eq!(out_arr.value(1), out_arr.value(251));
    }

    #[test]
    fn categorical_profiler_finish_canonical_utf8_order_regardless_of_arrival_order() {
        let mut p1 = CategoricalProfiler::new(16);
        p1.observe_array(
            "tier",
            &StringArray::from(vec![
                Some("Zulu"),
                Some("Alpha"),
                None,
                Some("Mike"),
                Some("Alpha"),
                Some("Bravo"),
                Some("Zulu"),
                Some("Zulu"),
            ]),
        )
        .expect("observe p1");

        let mut p2 = CategoricalProfiler::new(16);
        p2.observe_array(
            "tier",
            &StringArray::from(vec![Some("Bravo"), Some("Zulu"), None, Some("Alpha")]),
        )
        .expect("observe p2 batch 1");
        p2.observe_array(
            "tier",
            &StringArray::from(vec![
                Some("Zulu"),
                Some("Mike"),
                Some("Alpha"),
                Some("Zulu"),
            ]),
        )
        .expect("observe p2 batch 2");

        let prof1 = p1.finish();
        let prof2 = p2.finish();
        assert_eq!(prof1, prof2);
        let global = prof1.partitions.get(&[][..]).expect("global partition");
        assert_eq!(global.values, vec!["Alpha", "Bravo", "Mike", "Zulu"]);
        assert_eq!(global.cumulative_weights, vec![2, 3, 4, 7]);
        assert_eq!(prof1.total_weight(), 7);
    }

    #[test]
    fn sample_uniform_u64_lazy_seeding_single_seed_and_zeroize() {
        use zeroize::Zeroize;

        let mut stream = CsprngStream::default();
        assert!(!stream.is_seeded());
        assert_eq!(stream.seed_count(), 0);

        // `total_weight <= 1` skips OS RNG seeding.
        assert_eq!(
            sample_uniform_u64(&mut stream, 0, "tier", "categorical").expect("weight 0"),
            0
        );
        assert_eq!(
            sample_uniform_u64(&mut stream, 1, "tier", "categorical").expect("weight 1"),
            0
        );
        assert!(!stream.is_seeded());
        assert_eq!(stream.seed_count(), 0);

        // 500 draws should seed once and advance counter across many 32-byte blocks.
        for _ in 0..500 {
            let draw = sample_uniform_u64(&mut stream, 100, "tier", "categorical").expect("draw");
            assert!(draw < 100);
        }
        assert!(stream.is_seeded());
        assert_eq!(stream.seed_count(), 1);
        assert!(stream.counter() >= 125);

        // Zeroize clears HMAC state and buffer; subsequent draw lazily reseeds.
        stream.zeroize();
        assert!(!stream.is_seeded());
        assert_eq!(stream.counter(), 0);

        let _ = sample_uniform_u64(&mut stream, 10, "tier", "categorical")
            .expect("reseed after zeroize");
        assert!(stream.is_seeded());
        assert_eq!(stream.seed_count(), 2);
        assert_eq!(stream.counter(), 1);
    }

    #[test]
    fn unkeyed_columnar_categorical_and_custom_categorical_reuse_single_seed() {
        let input: Vec<Option<&str>> = (0..256)
            .map(|i| if i % 16 == 0 { None } else { Some("orig") })
            .collect();
        let arr: ArrayRef = Arc::new(StringArray::from(input));

        let mut profiler = CategoricalProfiler::new(8);
        profiler
            .observe_array(
                "tier",
                &StringArray::from(vec![Some("Gold"), Some("Silver"), Some("Bronze")]),
            )
            .expect("observe");
        let profile = profiler.finish();

        let table = WeightedCategoryTable::from_entries(
            "dbo.Patients",
            "tier",
            &[
                CustomCategoryValue {
                    value: "A".into(),
                    weight: Some(3),
                },
                CustomCategoryValue {
                    value: "B".into(),
                    weight: Some(7),
                },
            ],
        )
        .expect("table");

        let mut rng = CsprngStream::default();
        let _ = categorical_array_with_profile(
            "tier",
            &arr,
            &profile,
            &[],
            &EntityType::Patient,
            None,
            None,
            None,
            None,
            &mut rng,
            false,
        )
        .expect("unkeyed categorical");
        assert_eq!(rng.seed_count(), 1);

        let _ = custom_categorical_array_with_table(
            "tier",
            &arr,
            &table,
            &EntityType::Patient,
            None,
            None,
            None,
            None,
            &mut rng,
            false,
        )
        .expect("unkeyed custom_categorical");
        assert_eq!(
            rng.seed_count(),
            1,
            "reusing one stream across both columns must only seed once"
        );
    }

    #[test]
    fn partitioned_categorical_separates_groups_and_preserves_nulls() {
        let diag: ArrayRef = Arc::new(StringArray::from(vec![
            Some("I10"),
            Some("I20"),
            None,
            Some("I10"),
            Some("C50"),
            Some("C51"),
            Some("C50"),
            None,
        ]));
        let dept: ArrayRef = Arc::new(StringArray::from(vec![
            Some("Cardiology"),
            Some("Cardiology"),
            Some("Cardiology"),
            Some("Cardiology"),
            Some("Oncology"),
            Some("Oncology"),
            Some("Oncology"),
            None,
        ]));
        let keys: Vec<&dyn Array> = vec![dept.as_ref()];

        let mut profiler = CategoricalProfiler::new_partitioned(64, 16);
        profiler
            .observe_array_with_partitions("diagnosis_code", diag.as_ref(), &keys)
            .expect("observe");
        let profile = profiler.finish();
        assert_eq!(profile.partition_stats().observed_partitions, 3);

        let out = categorical_array_partitioned(
            "diagnosis_code",
            &diag,
            &profile,
            &keys,
            &EntityType::Patient,
            None,
            None,
        )
        .expect("partitioned categorical");
        let out_str = out
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("StringArray");

        assert_eq!(out_str.len(), 8);
        // NULL inputs remain NULL.
        assert!(out_str.is_null(2));
        assert!(out_str.is_null(7));
        // Cardiology rows only receive Cardiology diagnoses.
        for idx in [0usize, 1, 3] {
            let val = out_str.value(idx);
            assert!(
                val == "I10" || val == "I20",
                "Cardiology row {idx} got non-Cardiology value {val}"
            );
        }
        // Oncology rows only receive Oncology diagnoses.
        for idx in [4usize, 5, 6] {
            let val = out_str.value(idx);
            assert!(
                val == "C50" || val == "C51",
                "Oncology row {idx} got non-Oncology value {val}"
            );
        }
    }

    #[test]
    fn partitioned_key_encoding_prevents_delimiter_collisions_and_distinguishes_nulls() {
        let target: ArrayRef = Arc::new(StringArray::from(vec![
            Some("V1"),
            Some("V2"),
            Some("V3"),
            Some("V4"),
        ]));
        let p1: ArrayRef = Arc::new(StringArray::from(vec![
            Some("a|b"),
            Some("a"),
            None,
            Some(""),
        ]));
        let p2: ArrayRef = Arc::new(StringArray::from(vec![
            Some("c"),
            Some("b|c"),
            Some("x"),
            Some("x"),
        ]));

        let mut profiler = CategoricalProfiler::new_partitioned(64, 16);
        profiler
            .observe_array_with_partitions("target", target.as_ref(), &[p1.as_ref(), p2.as_ref()])
            .expect("observe");
        let profile = profiler.finish();
        let stats = profile.partition_stats();
        // All 4 tuples are distinct: ("a|b","c"), ("a","b|c"), (NULL,"x"), ("","x").
        assert_eq!(stats.observed_partitions, 4);
        assert_eq!(stats.largest_group_size, 1);
        assert_eq!(stats.smallest_group_size, 1);
    }

    #[test]
    fn partitioned_profiler_enforces_max_partitions_with_scrubbed_error() {
        let target: ArrayRef = Arc::new(StringArray::from(vec![
            Some("DX_SECRET_1"),
            Some("DX_SECRET_2"),
            Some("DX_SECRET_3"),
        ]));
        let dept: ArrayRef = Arc::new(StringArray::from(vec![
            Some("SENSITIVE_DEPT_A"),
            Some("SENSITIVE_DEPT_B"),
            Some("SENSITIVE_DEPT_C"),
        ]));

        let mut profiler = CategoricalProfiler::new_partitioned(64, 2);
        let err = profiler
            .observe_array_with_partitions("diagnosis_code", target.as_ref(), &[dept.as_ref()])
            .expect_err("must reject 3rd partition when max_partitions = 2");

        assert!(
            matches!(
                err,
                DeidError::CategoricalPartitionLimitExceeded {
                    ref column,
                    max_partitions: 2,
                } if column == "diagnosis_code"
            ),
            "unexpected error: {err:?}"
        );
        let rendered = err.to_string();
        assert!(!rendered.contains("SENSITIVE_DEPT"));
        assert!(!rendered.contains("DX_SECRET"));
    }

    #[test]
    fn checked_framed_len_rejects_u32_overflow() {
        assert_eq!(checked_framed_len(0).expect("0 fits in u32"), 0);
        assert_eq!(
            checked_framed_len(usize::try_from(u32::MAX).expect("u32 fits in usize"))
                .expect("u32::MAX fits"),
            u32::MAX
        );
        if usize::BITS > 32 {
            let overflow = usize::try_from(u32::MAX).expect("u32 fits") + 1;
            let err = checked_framed_len(overflow).expect_err("must reject > u32::MAX");
            assert!(matches!(
                err,
                DeidError::Arrow {
                    context: "categorical_partition_key_length",
                    kind: "length_overflow",
                }
            ));
        }
    }

    #[test]
    fn partitioned_profiler_enforces_combined_total_entry_cap() {
        let target: ArrayRef = Arc::new(StringArray::from(vec![
            Some("V1"),
            Some("V2"),
            Some("V3"),
            Some("V4"),
        ]));
        let dept: ArrayRef = Arc::new(StringArray::from(vec![
            Some("D1"),
            Some("D1"),
            Some("D2"),
            Some("D2"),
        ]));

        // Per-partition cap is 10, max_partitions is 10, but combined total cap is 3.
        let mut profiler = CategoricalProfiler::new_partitioned(10, 10).with_max_total_entries(3);
        let err = profiler
            .observe_array_with_partitions("diagnosis_code", target.as_ref(), &[dept.as_ref()])
            .expect_err("4th total entry across partitions must fail when max_total_entries = 3");
        assert!(matches!(
            err,
            DeidError::CategoricalCardinalityExceeded {
                ref column,
                max_categories: 3,
            } if column == "diagnosis_code"
        ));
    }

    #[test]
    fn partitioned_profiler_accounts_for_byte_budget_and_releases_on_drop() {
        let target: ArrayRef = Arc::new(StringArray::from(vec![
            Some("DX_ALPHA"),
            Some("DX_BETA"),
            Some("DX_GAMMA"),
        ]));
        let dept: ArrayRef = Arc::new(StringArray::from(vec![
            Some("CARDIO"),
            Some("ONCO"),
            Some("NEURO"),
        ]));

        // Tiny budget must fail cleanly with BudgetExceeded.
        let tiny = Arc::new(ByteBudget::new(32).expect("tiny budget"));
        let mut tiny_profiler = CategoricalProfiler::new_partitioned(16, 16).with_budget(tiny);
        let err = tiny_profiler
            .observe_array_with_partitions("diagnosis_code", target.as_ref(), &[dept.as_ref()])
            .expect_err("tiny budget must fail");
        assert!(matches!(
            err,
            DeidError::Core(unbak_core::Error::BudgetExceeded { .. })
        ));

        // Generous budget reserves bytes through finish() and releases 100% on drop.
        let budget = Arc::new(ByteBudget::new(64 * 1024).expect("64 KiB budget"));
        let mut profiler =
            CategoricalProfiler::new_partitioned(16, 16).with_budget(Arc::clone(&budget));
        profiler
            .observe_array_with_partitions("diagnosis_code", target.as_ref(), &[dept.as_ref()])
            .expect("observe within budget");
        let in_use_before_finish = budget.stats().in_use;
        assert!(
            in_use_before_finish > 0,
            "profiler must reserve bytes from ByteBudget"
        );
        let profile = profiler.finish();
        assert_eq!(
            budget.stats().in_use,
            in_use_before_finish,
            "finalized profile must retain ByteBudget permit until dropped"
        );
        drop(profile);
        assert_eq!(
            budget.stats().in_use,
            0,
            "dropping finalized profile must release all ByteBudget permits"
        );
    }
}
