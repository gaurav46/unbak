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
use std::sync::Arc;

use arrow_array::builder::GenericStringBuilder;
use arrow_array::{Array, ArrayRef, GenericStringArray, OffsetSizeTrait};
use arrow_cast::display::{ArrayFormatter, FormatOptions};
use arrow_schema::DataType;
use unbak_core::SecretBytes;
use unbak_policy::{
    CustomCategoryValue, DEFAULT_MAX_CATEGORICAL_PARTITIONS, EntityType, validate_custom_categories,
};
use zeroize::Zeroizing;

use crate::csprng::CsprngStream;
use crate::downcast;
use crate::entity::{
    DOMAIN_CATEGORICAL, DOMAIN_CATEGORICAL_DP, DOMAIN_CATEGORICAL_REF, DOMAIN_CUSTOM_CATEGORICAL,
    DOMAIN_CUSTOM_CATEGORICAL_REF, ENTITY_KEY_ABSENT_TAG, ENTITY_KEY_PRESENT_TAG, EntityKeyColumn,
    FramedHmacPrefix,
};
use crate::error::{DeidError, Result};

const PARTITION_VALUE_NULL_TAG: u8 = 0;
const PARTITION_VALUE_PRESENT_TAG: u8 = 1;

/// Maximum number of distinct keys memoized per batch in consistent categorical resampling.
///
/// Prevents unbounded memory growth on high-cardinality columns while capturing repeated
/// categories or entity keys within a batch.
const MAX_BATCH_CATEGORICAL_CACHE_ENTRIES: usize = 4_096;

#[cfg(test)]
std::thread_local! {
    static CATEGORICAL_HMAC_FINALIZATIONS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
fn reset_categorical_hmac_finalizations() {
    CATEGORICAL_HMAC_FINALIZATIONS.with(|count| count.set(0));
}

#[cfg(test)]
fn categorical_hmac_finalizations() -> usize {
    CATEGORICAL_HMAC_FINALIZATIONS.with(std::cell::Cell::get)
}

#[inline]
fn finalize_categorical_hmac(
    prefix: &FramedHmacPrefix,
    key_bytes: &[u8],
    col_bytes: &[u8],
) -> [u8; 32] {
    #[cfg(test)]
    CATEGORICAL_HMAC_FINALIZATIONS.with(|count| count.set(count.get().saturating_add(1)));
    prefix.finalize_with(&[key_bytes, col_bytes])
}

pub(crate) enum PartitionKeyColumn<'a> {
    Utf8(&'a GenericStringArray<i32>),
    LargeUtf8(&'a GenericStringArray<i64>),
    Formatted {
        array: &'a dyn Array,
        formatter: ArrayFormatter<'a>,
    },
}

impl<'a> PartitionKeyColumn<'a> {
    pub(crate) fn new(array: &'a dyn Array) -> Result<Self> {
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

fn append_framed_bytes(buf: &mut Vec<u8>, bytes: &[u8]) -> Result<()> {
    let len = u32::try_from(bytes.len()).map_err(|_| {
        DeidError::Core(unbak_core::Error::data(
            "categorical_partition_key",
            "partition key component exceeds 4 GiB framing limit",
        ))
    })?;
    buf.push(PARTITION_VALUE_PRESENT_TAG);
    buf.extend_from_slice(&len.to_be_bytes());
    buf.extend_from_slice(bytes);
    Ok(())
}

pub(crate) fn encode_partition_key_into(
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

/// Batch-level pre-encoded framed partition keys stored in one flat byte buffer with per-row
/// offsets, enabling reuse across multiple categorical columns and conditional slices sharing the
/// same `partition_by` columns.
#[derive(Clone)]
pub(crate) struct EncodedPartitionKeys {
    bytes: Vec<u8>,
    offsets: Vec<usize>,
}

impl std::fmt::Debug for EncodedPartitionKeys {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("EncodedPartitionKeys")
            .field("row_count", &self.len())
            .field("byte_len", &self.bytes.len())
            .finish_non_exhaustive()
    }
}

impl EncodedPartitionKeys {
    /// Encode all `num_rows` rows of `partition_arrays` using the exact same framing as
    /// [`encode_partition_key_into`].
    ///
    /// # Errors
    /// Returns [`DeidError::LengthMismatch`] if any partition array length differs from `num_rows`,
    /// or [`DeidError::Arrow`] / [`DeidError::Core`] if formatting or framing fails.
    pub(crate) fn encode(
        column: &str,
        partition_arrays: &[&dyn Array],
        num_rows: usize,
    ) -> Result<Self> {
        for part_arr in partition_arrays {
            if part_arr.len() != num_rows {
                return Err(DeidError::LengthMismatch {
                    column: column.to_owned(),
                    expected: num_rows,
                    actual: part_arr.len(),
                });
            }
        }
        let key_cols: Vec<PartitionKeyColumn<'_>> = partition_arrays
            .iter()
            .map(|a| PartitionKeyColumn::new(*a))
            .collect::<Result<Vec<_>>>()?;
        let mut bytes =
            Vec::with_capacity(num_rows.saturating_mul(partition_arrays.len().saturating_mul(8)));
        let mut offsets = Vec::with_capacity(num_rows.saturating_add(1));
        offsets.push(0);
        let mut scratch = String::new();
        for row in 0..num_rows {
            for col in &key_cols {
                col.append_row_to_key(row, &mut bytes, &mut scratch)?;
            }
            offsets.push(bytes.len());
        }
        Ok(Self { bytes, offsets })
    }

    #[must_use]
    pub(crate) fn len(&self) -> usize {
        self.offsets.len().saturating_sub(1)
    }

    #[must_use]
    pub(crate) fn row_key(&self, row: usize) -> &[u8] {
        let start = self.offsets[row];
        let end = self.offsets[row + 1];
        &self.bytes[start..end]
    }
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

/// Default failure probability `delta` used to calibrate the unknown-domain Laplace thresholding
/// floor (`tau = 1 + (1 / epsilon) * ln(1 / (2 * delta))`) for `(epsilon, delta)`-DP categorical
/// release.
pub const DEFAULT_CATEGORICAL_DP_DELTA: f64 = 1e-5;

/// Summary statistics for differentially private [`CategoricalProfile`] release.
///
/// Contains only post-noise / public values (never exact pre-noise category counts, raw category
/// strings, or cell values) so exposing these statistics is pure post-processing of the DP
/// mechanism and leaks zero additional privacy budget.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct CategoricalDpStats {
    /// Distinct categories surviving post-noise DP thresholding across all partitions.
    pub surviving_categories: usize,
    /// Effective calibrated threshold (`ceil(max(min_category_count, tau_dp))`) applied to noisy
    /// counts.
    pub effective_threshold: usize,
}

/// Differential privacy parameters applied when finalizing a [`CategoricalProfiler`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CategoricalDpConfig {
    /// Privacy budget `epsilon` (`scale = 1.0 / epsilon`, must be finite and strictly positive).
    pub epsilon: f64,
    /// Configured minimum count floor per partition. The effective threshold applied to noisy
    /// counts is `max(min_category_count, 1 + (1 / epsilon) * ln(1 / (2 * delta)))`.
    pub min_category_count: usize,
}

/// Compute the calibrated unknown-domain `(epsilon, delta)`-DP threshold applied to noisy category
/// counts: `max(min_category_count, 1 + (1 / epsilon) * ln(1 / (2 * delta)))`.
#[must_use]
#[expect(clippy::cast_precision_loss)]
pub fn calibrated_dp_threshold(epsilon: f64, min_category_count: usize) -> f64 {
    let scale = 1.0 / epsilon;
    let unknown_domain_floor = 1.0 + scale * (1.0 / (2.0 * DEFAULT_CATEGORICAL_DP_DELTA)).ln();
    (min_category_count as f64).max(unknown_domain_floor)
}

/// Draw a Laplace(0, `scale`) sample from a uniform 64-bit integer using the top 53 bits of
/// IEEE 754 precision, avoiding endpoints `±0.5` so `ln(1 - 2|u|)` is always finite.
///
/// Note: uses standard inverse-CDF IEEE-754 floating-point arithmetic, which is subject to the
/// Mironov (2012) LSB rounding caveat on adversarial floating-point inspection.
#[expect(clippy::cast_precision_loss)]
fn sample_laplace_from_u64(bits: u64, scale: f64) -> f64 {
    let top53 = bits >> 11;
    let p = (top53 as f64 + 0.5) / ((1_u64 << 53) as f64);
    let u = p - 0.5;
    -scale * u.signum() * (1.0 - 2.0 * u.abs()).ln()
}

/// Convert a surviving noisy category count (`noisy >= effective_threshold >= 1.0`) to a positive
/// `u64` sampling weight.
#[expect(
    clippy::cast_precision_loss,
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss
)]
fn noisy_count_to_weight(noisy: f64) -> u64 {
    if !noisy.is_finite() || noisy <= 0.0 {
        return 0;
    }
    let rounded = noisy.round();
    if rounded <= 0.0 {
        0
    } else if rounded >= u64::MAX as f64 {
        u64::MAX
    } else {
        rounded as u64
    }
}

#[derive(Clone, Default)]
struct PartitionAccumulator {
    row_count: u64,
    counts: HashMap<String, u64>,
}

/// Bounded per-column frequency accumulator for Pass 1 of [`unbak_policy::ColumnRule::Categorical`].
///
/// Tracks distinct UTF-8 string counts up to `max_categories` (and distinct partition tuples up to
/// `max_partitions` when partitioned) and fails cleanly with
/// [`DeidError::CategoricalCardinalityExceeded`] or [`DeidError::CategoricalPartitionLimitExceeded`]
/// (without leaking any cell values) if limits are exceeded.
#[derive(Clone)]
pub struct CategoricalProfiler {
    max_categories: usize,
    max_partitions: usize,
    partitions: HashMap<Vec<u8>, PartitionAccumulator>,
}

impl fmt::Debug for CategoricalProfiler {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let distinct_count: usize = self.partitions.values().map(|p| p.counts.len()).sum();
        f.debug_struct("CategoricalProfiler")
            .field("max_categories", &self.max_categories)
            .field("max_partitions", &self.max_partitions)
            .field("partition_count", &self.partitions.len())
            .field("distinct_count", &distinct_count)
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
    /// tuples and at most `max_categories` distinct non-null values per partition.
    #[must_use]
    pub fn new_partitioned(max_categories: usize, max_partitions: usize) -> Self {
        Self {
            max_categories,
            max_partitions,
            partitions: HashMap::new(),
        }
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

    /// Observe all rows in an Arrow `Utf8` or `LargeUtf8` array using pre-encoded partition keys.
    ///
    /// # Errors
    /// Returns [`DeidError::UnsupportedType`] for non-UTF-8 target arrays,
    /// [`DeidError::LengthMismatch`] if `encoded_partitions.len()` differs from `array.len()`,
    /// [`DeidError::CategoricalPartitionLimitExceeded`] when distinct partition tuples exceed
    /// `max_partitions`, or [`DeidError::CategoricalCardinalityExceeded`] when distinct values in
    /// a partition exceed `max_categories`.
    pub(crate) fn observe_array_with_encoded_partitions(
        &mut self,
        column: &str,
        array: &dyn Array,
        encoded_partitions: &EncodedPartitionKeys,
    ) -> Result<()> {
        if encoded_partitions.len() != array.len() {
            return Err(DeidError::LengthMismatch {
                column: column.to_owned(),
                expected: array.len(),
                actual: encoded_partitions.len(),
            });
        }
        match array.data_type() {
            DataType::Utf8 => {
                let arr = downcast::<GenericStringArray<i32>>(array, column, "categorical")?;
                self.observe_string_array_with_encoded_partitions(column, arr, encoded_partitions)
            }
            DataType::LargeUtf8 => {
                let arr = downcast::<GenericStringArray<i64>>(array, column, "categorical")?;
                self.observe_string_array_with_encoded_partitions(column, arr, encoded_partitions)
            }
            other => Err(DeidError::UnsupportedType {
                column: column.to_owned(),
                operation: "categorical",
                data_type: format!("{other:?}"),
            }),
        }
    }

    #[inline]
    fn observe_partitioned_row(
        &mut self,
        column: &str,
        key_slice: &[u8],
        value: Option<&str>,
    ) -> Result<()> {
        let bucket = if let Some(bucket) = self.partitions.get_mut(key_slice) {
            bucket
        } else {
            if self.partitions.len() >= self.max_partitions {
                return Err(DeidError::CategoricalPartitionLimitExceeded {
                    column: column.to_owned(),
                    max_partitions: self.max_partitions,
                });
            }
            self.partitions.entry(key_slice.to_vec()).or_default()
        };
        bucket.row_count = bucket.row_count.saturating_add(1);
        let Some(val) = value else {
            return Ok(());
        };
        if let Some(count) = bucket.counts.get_mut(val) {
            *count = count.saturating_add(1);
        } else {
            if bucket.counts.len() >= self.max_categories {
                return Err(DeidError::CategoricalCardinalityExceeded {
                    column: column.to_owned(),
                    max_categories: self.max_categories,
                });
            }
            bucket.counts.insert(val.to_owned(), 1);
        }
        Ok(())
    }

    fn observe_string_array_with_encoded_partitions<O: OffsetSizeTrait>(
        &mut self,
        column: &str,
        arr: &GenericStringArray<O>,
        encoded_partitions: &EncodedPartitionKeys,
    ) -> Result<()> {
        for i in 0..arr.len() {
            let val = (!arr.is_null(i)).then(|| arr.value(i));
            self.observe_partitioned_row(column, encoded_partitions.row_key(i), val)?;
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
            let bucket = self.partitions.entry(Vec::new()).or_default();
            for i in 0..arr.len() {
                bucket.row_count = bucket.row_count.saturating_add(1);
                if arr.is_null(i) {
                    continue;
                }
                let val = arr.value(i);
                if let Some(count) = bucket.counts.get_mut(val) {
                    *count = count.saturating_add(1);
                } else {
                    if bucket.counts.len() >= self.max_categories {
                        return Err(DeidError::CategoricalCardinalityExceeded {
                            column: column.to_owned(),
                            max_categories: self.max_categories,
                        });
                    }
                    bucket.counts.insert(val.to_owned(), 1);
                }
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
            let val = (!arr.is_null(i)).then(|| arr.value(i));
            self.observe_partitioned_row(column, key_buf.as_slice(), val)?;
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
            dp_stats: None,
        }
    }

    /// Finalize accumulated counts into a differentially private [`CategoricalProfile`]:
    ///
    /// - Validates `config.epsilon.is_finite() && config.epsilon > 0.0` (with finite `1.0 / epsilon`).
    /// - Adds calibrated Laplace noise (`scale = 1.0 / config.epsilon`) to each observed category
    ///   count *before* thresholding (row-level L1 sensitivity `Δ = 1`; entity-level privacy when
    ///   an entity contributes multiple rows requires scaling `epsilon` accordingly).
    /// - Thresholds on the noisy count against the calibrated unknown-domain threshold
    ///   `max(config.min_category_count, 1 + (1 / epsilon) * ln(1 / (2 * delta)))`
    ///   (`delta = DEFAULT_CATEGORICAL_DP_DELTA`), dropping any category below the threshold.
    /// - Uses a domain-separated HMAC-SHA256 seed (`DOMAIN_CATEGORICAL_DP`) when `key` is `Some`
    ///   (`consistent == true`), or a zeroized OS-seeded `CsprngStream` when `key` is `None`.
    /// - If every category in a partition falls below the noisy threshold, the partition's
    ///   `total_weight` is `0` so Pass 2 resampling emits `NULL` instead of verbatim rare strings.
    /// - Records only post-noise [`CategoricalDpStats`] (`surviving_categories` and public
    ///   `effective_threshold`), avoiding any pre-noise histogram count leakage.
    ///
    /// # Errors
    /// Returns [`DeidError::Policy`] if `config.epsilon` is non-finite, non-positive, or produces
    /// a non-finite Laplace scale, or [`DeidError::RngFailed`] if the OS CSPRNG fails in unkeyed
    /// mode.
    #[expect(
        clippy::cast_precision_loss,
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss
    )]
    pub fn finish_with_dp(
        self,
        column: &str,
        config: CategoricalDpConfig,
        entity_type: Option<&EntityType>,
        key: Option<&SecretBytes>,
    ) -> Result<CategoricalProfile> {
        let scale = 1.0 / config.epsilon;
        if !config.epsilon.is_finite() || config.epsilon <= 0.0 || !scale.is_finite() {
            return Err(DeidError::Policy(unbak_policy::PolicyError::InvalidRule {
                table: String::new(),
                column: column.to_owned(),
                reason: "differential privacy epsilon must be a finite positive number".to_owned(),
            }));
        }

        let effective_threshold_f64 =
            calibrated_dp_threshold(config.epsilon, config.min_category_count);
        let effective_threshold_ceil = effective_threshold_f64.ceil();
        let effective_threshold = if !effective_threshold_ceil.is_finite()
            || effective_threshold_ceil >= usize::MAX as f64
        {
            usize::MAX
        } else if effective_threshold_ceil <= 1.0 {
            1
        } else {
            effective_threshold_ceil as usize
        };

        let observed_partitions = self.partitions.len();
        let mut largest_group_size: u64 = 0;
        let mut smallest_group_size: u64 = u64::MAX;
        let mut finalized = HashMap::with_capacity(observed_partitions);
        let mut surviving_categories: usize = 0;

        let hmac_prefix = key.map(|secret| {
            let entity_tag = entity_type.map_or("default", EntityType::domain_tag);
            FramedHmacPrefix::new(secret, DOMAIN_CATEGORICAL_DP)
                .with_part(entity_tag.as_bytes())
                .with_part(column.as_bytes())
        });
        let mut rng = CsprngStream::default();

        // Sort partitions canonically so noise draws are independent of HashMap iteration order.
        let mut part_entries: Vec<(Vec<u8>, PartitionAccumulator)> =
            self.partitions.into_iter().collect();
        part_entries.sort_unstable_by(|(a, _), (b, _)| a.cmp(b));

        for (part_key, acc) in part_entries {
            largest_group_size = largest_group_size.max(acc.row_count);
            smallest_group_size = smallest_group_size.min(acc.row_count);

            let mut entries: Vec<(String, u64)> = acc
                .counts
                .into_iter()
                .filter(|&(_, count)| count > 0)
                .collect();
            entries.sort_unstable_by(|(a, _), (b, _)| a.cmp(b));

            let mut values = Vec::new();
            let mut cumulative_weights = Vec::new();
            let mut running: u64 = 0;

            for (val, count) in entries {
                let bits = if let Some(prefix) = &hmac_prefix {
                    let digest = Zeroizing::new(
                        prefix.finalize_with(&[part_key.as_slice(), val.as_bytes()]),
                    );
                    u64::from_be_bytes([
                        digest[0], digest[1], digest[2], digest[3], digest[4], digest[5],
                        digest[6], digest[7],
                    ])
                } else {
                    rng.next_u64(column, "categorical_dp")?
                };
                let laplace = sample_laplace_from_u64(bits, scale);
                let noisy_count = (count as f64) + laplace;
                if !noisy_count.is_finite() || noisy_count < effective_threshold_f64 {
                    continue;
                }
                let noisy_weight = noisy_count_to_weight(noisy_count);
                if noisy_weight == 0 {
                    continue;
                }
                surviving_categories = surviving_categories.saturating_add(1);
                running = running.saturating_add(noisy_weight);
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

        Ok(CategoricalProfile {
            partitions: finalized,
            stats: CategoricalPartitionStats {
                observed_partitions,
                largest_group_size,
                smallest_group_size,
            },
            dp_stats: Some(CategoricalDpStats {
                surviving_categories,
                effective_threshold,
            }),
        })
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
#[derive(Clone, PartialEq, Eq)]
pub struct CategoricalProfile {
    partitions: HashMap<Vec<u8>, SinglePartitionProfile>,
    stats: CategoricalPartitionStats,
    dp_stats: Option<CategoricalDpStats>,
}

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

    /// Return differential privacy suppression summary statistics when this profile was finalized
    /// with [`CategoricalProfiler::finish_with_dp`], or `None` for exact frequency profiling.
    #[must_use]
    pub const fn dp_stats(&self) -> Option<CategoricalDpStats> {
        self.dp_stats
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
    let (chunks, _) = seed.as_chunks::<8>();
    for chunk in chunks {
        let v = u64::from_be_bytes(*chunk);
        if v < limit {
            return v % total_weight;
        }
    }
    let fallback = u64::from_be_bytes(chunks[0]);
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

    #[must_use]
    #[expect(clippy::inline_always)]
    #[inline(always)]
    #[cfg(test)]
    fn derive_seed(
        &self,
        entity_keys: Option<&EntityKeyColumn<'_>>,
        row_indices: Option<&[usize]>,
        row_idx: usize,
        raw_value: &str,
        col_bytes: &[u8],
    ) -> [u8; 32] {
        if let Some(keys) = entity_keys {
            let key_row = row_indices.map_or(row_idx, |idxs| idxs[row_idx]);
            match keys.get(key_row) {
                Some(ekey) => self
                    .present_prefix
                    .finalize_with(&[ekey.as_bytes(), col_bytes]),
                None => *self.absent_seed,
            }
        } else {
            self.present_prefix
                .finalize_with(&[raw_value.as_bytes(), col_bytes])
        }
    }
}

enum ResolvedCategoricalPrefixes<'a> {
    Borrowed(&'a CompiledCategoricalPrefixes),
    Owned(CompiledCategoricalPrefixes),
}

impl fmt::Debug for ResolvedCategoricalPrefixes<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("ResolvedCategoricalPrefixes(<redacted>)")
    }
}

impl<'a> ResolvedCategoricalPrefixes<'a> {
    #[must_use]
    fn resolve(
        precompiled: Option<&'a CompiledCategoricalPrefixes>,
        column: &str,
        domain: &[u8],
        entity_type: &EntityType,
        key: &SecretBytes,
    ) -> Self {
        match precompiled {
            Some(compiled) => Self::Borrowed(compiled),
            None => Self::Owned(CompiledCategoricalPrefixes::compile(
                column,
                domain,
                entity_type,
                key,
            )),
        }
    }

    #[must_use]
    fn as_compiled(&self) -> &CompiledCategoricalPrefixes {
        match self {
            Self::Borrowed(prefixes) => prefixes,
            Self::Owned(prefixes) => prefixes,
        }
    }
}

fn validate_categorical_lengths(
    column: &str,
    array_len: usize,
    partition_arrays: &[&dyn Array],
    encoded_partitions: Option<&EncodedPartitionKeys>,
    entity_keys: Option<&EntityKeyColumn<'_>>,
    row_indices: Option<&[usize]>,
) -> Result<()> {
    if let Some(indices) = row_indices {
        if let Some(encoded) = encoded_partitions
            && let Some(&max_idx) = indices.iter().max()
            && max_idx >= encoded.len()
        {
            return Err(DeidError::LengthMismatch {
                column: column.to_owned(),
                expected: max_idx.saturating_add(1),
                actual: encoded.len(),
            });
        }
        return Ok(());
    }
    if let Some(keys) = entity_keys {
        keys.validate_len(column, array_len, None)?;
    }
    if let Some(encoded) = encoded_partitions {
        if encoded.len() != array_len {
            return Err(DeidError::LengthMismatch {
                column: column.to_owned(),
                expected: array_len,
                actual: encoded.len(),
            });
        }
    } else {
        for part_arr in partition_arrays {
            if part_arr.len() != array_len {
                return Err(DeidError::LengthMismatch {
                    column: column.to_owned(),
                    expected: array_len,
                    actual: part_arr.len(),
                });
            }
        }
    }
    Ok(())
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
    encoded_partitions: Option<&EncodedPartitionKeys>,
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
    if partition_arrays.is_empty() && encoded_partitions.is_none() {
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
    validate_categorical_lengths(
        column,
        array.len(),
        partition_arrays,
        encoded_partitions,
        entity_keys,
        row_indices,
    )?;
    let key_cols: Vec<PartitionKeyColumn<'_>> = if encoded_partitions.is_some() {
        Vec::new()
    } else {
        partition_arrays
            .iter()
            .map(|a| PartitionKeyColumn::new(*a))
            .collect::<Result<Vec<_>>>()?
    };
    match array.data_type() {
        DataType::Utf8 => {
            let arr = downcast::<GenericStringArray<i32>>(array, column, "categorical")?;
            let out = resample_partitioned_string_array::<i32>(
                column,
                domain,
                arr,
                profile,
                &key_cols,
                encoded_partitions,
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
                encoded_partitions,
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
        None,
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

fn resample_string_loop<'a, O, P, D>(
    arr: &GenericStringArray<O>,
    pick_fn: P,
    mut next_draw: D,
) -> Result<GenericStringArray<O>>
where
    O: OffsetSizeTrait,
    P: Fn(u64) -> &'a str,
    D: FnMut(usize) -> Result<u64>,
{
    let len = arr.len();
    let mut builder = GenericStringBuilder::<O>::with_capacity(len, arr.value_data().len());

    for i in 0..len {
        if arr.is_null(i) {
            builder.append_null();
            continue;
        }
        let draw = next_draw(i)?;
        builder.append_value(pick_fn(draw));
    }

    Ok(builder.finish())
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
    if total_weight == 0 {
        let mut builder = GenericStringBuilder::<O>::with_capacity(len, 0);
        for _ in 0..len {
            builder.append_null();
        }
        return Ok(builder.finish());
    }

    if let Some(secret) = key {
        let col_bytes = column.as_bytes();
        let resolved =
            ResolvedCategoricalPrefixes::resolve(precompiled, column, domain, entity_type, secret);
        let prefixes = resolved.as_compiled();
        let mut builder = GenericStringBuilder::<O>::with_capacity(len, arr.value_data().len());
        let mut cache: HashMap<&str, &'a str> = HashMap::new();
        let mut absent_value: Option<&'a str> = None;

        for i in 0..len {
            if arr.is_null(i) {
                builder.append_null();
                continue;
            }
            let input_key = if let Some(keys) = entity_keys {
                let row_idx = row_indices.map_or(i, |idxs| idxs[i]);
                keys.get(row_idx)
            } else {
                Some(arr.value(i))
            };
            let picked = match input_key {
                Some(lookup_key) => {
                    if let Some(&cached) = cache.get(lookup_key) {
                        cached
                    } else {
                        let seed = finalize_categorical_hmac(
                            &prefixes.present_prefix,
                            lookup_key.as_bytes(),
                            col_bytes,
                        );
                        let draw = uniform_u64_from_seed(&seed, total_weight);
                        let val = pick_fn(draw);
                        if cache.len() < MAX_BATCH_CATEGORICAL_CACHE_ENTRIES {
                            cache.insert(lookup_key, val);
                        }
                        val
                    }
                }
                None => *absent_value.get_or_insert_with(|| {
                    let draw = uniform_u64_from_seed(&prefixes.absent_seed, total_weight);
                    pick_fn(draw)
                }),
            };
            builder.append_value(picked);
        }
        Ok(builder.finish())
    } else {
        resample_string_loop(arr, pick_fn, |_i| {
            sample_uniform_u64(rng, total_weight, column, operation)
        })
    }
}

fn resample_partitioned_loop<O, F>(
    arr: &GenericStringArray<O>,
    profile: &CategoricalProfile,
    key_cols: &[PartitionKeyColumn<'_>],
    encoded_partitions: Option<&EncodedPartitionKeys>,
    row_indices: Option<&[usize]>,
    mut next_draw: F,
) -> Result<GenericStringArray<O>>
where
    O: OffsetSizeTrait,
    F: FnMut(usize, usize, u64) -> Result<u64>,
{
    let len = arr.len();
    let mut builder = GenericStringBuilder::<O>::with_capacity(len, arr.value_data().len());
    let mut key_buf = Vec::new();
    let mut scratch = String::new();

    for i in 0..len {
        if arr.is_null(i) {
            builder.append_null();
            continue;
        }
        let row_idx = row_indices.map_or(i, |idxs| idxs[i]);
        let key_slice = if let Some(encoded) = encoded_partitions {
            encoded.row_key(row_idx)
        } else {
            encode_partition_key_into(key_cols, row_idx, &mut key_buf, &mut scratch)?;
            key_buf.as_slice()
        };
        let Some(part) = profile.partitions.get(key_slice) else {
            builder.append_null();
            continue;
        };
        if part.total_weight == 0 {
            builder.append_null();
            continue;
        }
        let draw = next_draw(i, row_idx, part.total_weight)?;
        if let Some(val) = part.pick(draw) {
            builder.append_value(val);
        } else {
            builder.append_null();
        }
    }

    Ok(builder.finish())
}

#[expect(clippy::too_many_arguments)]
fn resample_partitioned_consistent_encoded<O: OffsetSizeTrait>(
    col_bytes: &[u8],
    arr: &GenericStringArray<O>,
    profile: &CategoricalProfile,
    encoded: &EncodedPartitionKeys,
    entity_keys: Option<&EntityKeyColumn<'_>>,
    row_indices: Option<&[usize]>,
    prefixes: &CompiledCategoricalPrefixes,
    builder: &mut GenericStringBuilder<O>,
) {
    let mut cache: HashMap<(&[u8], Option<&str>), Option<&str>> = HashMap::new();

    for i in 0..arr.len() {
        if arr.is_null(i) {
            builder.append_null();
            continue;
        }
        let row_idx = row_indices.map_or(i, |idxs| idxs[i]);
        let part_key = encoded.row_key(row_idx);
        let input_key = if let Some(keys) = entity_keys {
            keys.get(row_idx)
        } else {
            Some(arr.value(i))
        };
        let resolved = if let Some(&cached) = cache.get(&(part_key, input_key)) {
            cached
        } else {
            let computed = match profile.partitions.get(part_key) {
                Some(part) if part.total_weight > 0 => {
                    let seed = match input_key {
                        Some(lookup_key) => finalize_categorical_hmac(
                            &prefixes.present_prefix,
                            lookup_key.as_bytes(),
                            col_bytes,
                        ),
                        None => *prefixes.absent_seed,
                    };
                    let draw = uniform_u64_from_seed(&seed, part.total_weight);
                    part.pick(draw)
                }
                _ => None,
            };
            if cache.len() < MAX_BATCH_CATEGORICAL_CACHE_ENTRIES {
                cache.insert((part_key, input_key), computed);
            }
            computed
        };
        if let Some(val) = resolved {
            builder.append_value(val);
        } else {
            builder.append_null();
        }
    }
}

#[expect(clippy::too_many_arguments)]
fn resample_partitioned_consistent_direct<O: OffsetSizeTrait>(
    col_bytes: &[u8],
    arr: &GenericStringArray<O>,
    profile: &CategoricalProfile,
    key_cols: &[PartitionKeyColumn<'_>],
    entity_keys: Option<&EntityKeyColumn<'_>>,
    row_indices: Option<&[usize]>,
    prefixes: &CompiledCategoricalPrefixes,
    key_buf: &mut Vec<u8>,
    scratch: &mut String,
    builder: &mut GenericStringBuilder<O>,
) -> Result<()> {
    let mut seed_cache: HashMap<&str, Zeroizing<[u8; 32]>> = HashMap::new();

    for i in 0..arr.len() {
        if arr.is_null(i) {
            builder.append_null();
            continue;
        }
        let row_idx = row_indices.map_or(i, |idxs| idxs[i]);
        encode_partition_key_into(key_cols, row_idx, key_buf, scratch)?;
        let key_slice = key_buf.as_slice();
        let Some(part) = profile.partitions.get(key_slice) else {
            builder.append_null();
            continue;
        };
        if part.total_weight == 0 {
            builder.append_null();
            continue;
        }
        let input_key = if let Some(keys) = entity_keys {
            keys.get(row_idx)
        } else {
            Some(arr.value(i))
        };
        let seed = match input_key {
            Some(lookup_key) => {
                if let Some(cached) = seed_cache.get(lookup_key) {
                    **cached
                } else {
                    let computed = finalize_categorical_hmac(
                        &prefixes.present_prefix,
                        lookup_key.as_bytes(),
                        col_bytes,
                    );
                    if seed_cache.len() < MAX_BATCH_CATEGORICAL_CACHE_ENTRIES {
                        seed_cache.insert(lookup_key, Zeroizing::new(computed));
                    }
                    computed
                }
            }
            None => *prefixes.absent_seed,
        };
        let draw = uniform_u64_from_seed(&seed, part.total_weight);
        if let Some(val) = part.pick(draw) {
            builder.append_value(val);
        } else {
            builder.append_null();
        }
    }
    Ok(())
}

#[expect(clippy::too_many_arguments)]
fn resample_partitioned_string_array<O: OffsetSizeTrait>(
    column: &str,
    domain: &[u8],
    arr: &GenericStringArray<O>,
    profile: &CategoricalProfile,
    key_cols: &[PartitionKeyColumn<'_>],
    encoded_partitions: Option<&EncodedPartitionKeys>,
    entity_type: &EntityType,
    entity_keys: Option<&EntityKeyColumn<'_>>,
    row_indices: Option<&[usize]>,
    key: Option<&SecretBytes>,
    precompiled: Option<&CompiledCategoricalPrefixes>,
    rng: &mut CsprngStream,
) -> Result<GenericStringArray<O>> {
    if let Some(secret) = key {
        let col_bytes = column.as_bytes();
        let resolved =
            ResolvedCategoricalPrefixes::resolve(precompiled, column, domain, entity_type, secret);
        let prefixes = resolved.as_compiled();
        let mut builder =
            GenericStringBuilder::<O>::with_capacity(arr.len(), arr.value_data().len());

        if let Some(encoded) = encoded_partitions {
            resample_partitioned_consistent_encoded(
                col_bytes,
                arr,
                profile,
                encoded,
                entity_keys,
                row_indices,
                prefixes,
                &mut builder,
            );
        } else {
            let mut key_buf = Vec::new();
            let mut scratch = String::new();
            resample_partitioned_consistent_direct(
                col_bytes,
                arr,
                profile,
                key_cols,
                entity_keys,
                row_indices,
                prefixes,
                &mut key_buf,
                &mut scratch,
                &mut builder,
            )?;
        }
        Ok(builder.finish())
    } else {
        resample_partitioned_loop(
            arr,
            profile,
            key_cols,
            encoded_partitions,
            row_indices,
            |_i, _row_idx, total_weight| {
                sample_uniform_u64(rng, total_weight, column, "categorical")
            },
        )
    }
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
                            differential_privacy: false,
                            dp_epsilon: None,
                            dp_min_category_count: None,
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
                incremental: None,
            }],
            virtual_foreign_keys: Vec::new(),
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
        xform
            .finalize_categorical_profiles()
            .expect("finalize categorical profiles");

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
            None,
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
    fn dp_suppresses_rare_categories_and_never_emits_them() {
        let mut values: Vec<Option<&str>> = Vec::new();
        for _ in 0..80 {
            values.push(Some("COMMON_A"));
        }
        for _ in 0..60 {
            values.push(Some("COMMON_B"));
        }
        for _ in 0..2 {
            values.push(Some("RARE_2"));
        }
        values.push(Some("UNIQUE_RARE"));
        values.push(None);

        let arr = StringArray::from(values);
        let mut profiler = CategoricalProfiler::new(64);
        profiler
            .observe_array("diagnosis_category", &arr)
            .expect("observe");
        let profile = profiler
            .finish_with_dp(
                "diagnosis_category",
                CategoricalDpConfig {
                    epsilon: 1.0,
                    min_category_count: 15,
                },
                Some(&EntityType::Patient),
                None,
            )
            .expect("finish_with_dp");

        let dp_stats = profile.dp_stats().expect("dp_stats must be populated");
        assert_eq!(dp_stats.surviving_categories, 2);
        assert_eq!(dp_stats.effective_threshold, 15);

        let out = categorical_array(
            "diagnosis_category",
            &arr,
            &profile,
            &EntityType::Patient,
            None,
            None,
        )
        .expect("categorical_array");
        let out_str = out
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("StringArray");

        assert!(out_str.is_null(out_str.len() - 1), "NULL must stay NULL");
        for i in 0..(out_str.len() - 1) {
            if !out_str.is_null(i) {
                let v = out_str.value(i);
                assert_ne!(v, "RARE_2", "rare category below noisy threshold leaked");
                assert_ne!(v, "UNIQUE_RARE", "unique rare category leaked");
                assert!(v == "COMMON_A" || v == "COMMON_B", "unexpected value: {v}");
            }
        }
    }

    #[test]
    fn dp_all_suppressed_partition_emits_null() {
        let diag: ArrayRef = Arc::new(StringArray::from(vec![
            Some("RARE_X"),
            Some("RARE_Y"),
            Some("RARE_Z"),
        ]));
        let dept: ArrayRef = Arc::new(StringArray::from(vec![
            Some("ICU"),
            Some("ICU"),
            Some("ICU"),
        ]));

        let mut profiler = CategoricalProfiler::new_partitioned(64, 16);
        profiler
            .observe_array_with_partitions("diagnosis_category", diag.as_ref(), &[dept.as_ref()])
            .expect("observe");
        let profile = profiler
            .finish_with_dp(
                "diagnosis_category",
                CategoricalDpConfig {
                    epsilon: 1.0,
                    min_category_count: 15,
                },
                Some(&EntityType::Patient),
                None,
            )
            .expect("finish_with_dp");

        let dp_stats = profile.dp_stats().expect("dp_stats");
        assert_eq!(dp_stats.surviving_categories, 0);
        assert_eq!(dp_stats.effective_threshold, 15);

        let out = categorical_array_partitioned(
            "diagnosis_category",
            diag.as_ref(),
            &profile,
            &[dept.as_ref()],
            &EntityType::Patient,
            None,
            None,
        )
        .expect("resample");
        let out_str = out
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("StringArray");
        for i in 0..out_str.len() {
            assert!(
                out_str.is_null(i),
                "all-suppressed partition row {i} must emit NULL"
            );
        }
    }

    #[test]
    fn dp_rejects_invalid_epsilon() {
        for bad_epsilon in [0.0, -1.0, f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
            let arr = StringArray::from(vec![Some("A"); 30]);
            let mut profiler = CategoricalProfiler::new(64);
            profiler.observe_array("dx", &arr).expect("observe");
            let err = profiler
                .finish_with_dp(
                    "dx",
                    CategoricalDpConfig {
                        epsilon: bad_epsilon,
                        min_category_count: 15,
                    },
                    Some(&EntityType::Patient),
                    None,
                )
                .expect_err("invalid epsilon must return Err");
            assert!(
                matches!(err, DeidError::Policy(_)),
                "expected DeidError::Policy for epsilon={bad_epsilon}, got {err:?}"
            );
        }
    }

    #[test]
    fn dp_noise_applied_before_thresholding_and_calibrates_unknown_domain_floor() {
        // With epsilon=0.5 and delta=1e-5, calibrated floor is 1 + 2*ln(50_000) ≈ 22.64 > 15.
        let threshold = calibrated_dp_threshold(0.5, 15);
        assert!(
            threshold > 22.0 && threshold < 23.0,
            "threshold={threshold}"
        );

        // Boundary count=14 with threshold=15 and epsilon=1.0: noise-first thresholding must
        // sometimes survive (noisy >= 15) and sometimes suppress (noisy < 15) across distinct keys,
        // proving we do not drop on exact raw count < min_count before adding noise.
        let arr = StringArray::from(vec![Some("BOUNDARY_14"); 14]);
        let cfg = CategoricalDpConfig {
            epsilon: 1.0,
            min_category_count: 15,
        };
        let mut survived = 0usize;
        let mut suppressed = 0usize;
        for seed_byte in 0u8..48 {
            let key = SecretBytes::new(vec![seed_byte; 32]);
            let mut profiler = CategoricalProfiler::new(64);
            profiler.observe_array("dx", &arr).expect("observe");
            let profile = profiler
                .finish_with_dp("dx", cfg, Some(&EntityType::Patient), Some(&key))
                .expect("finish_with_dp");
            if profile.dp_stats().expect("dp_stats").surviving_categories > 0 {
                survived += 1;
            } else {
                suppressed += 1;
            }
        }
        assert!(
            survived > 0 && suppressed > 0,
            "expected noisy boundary thresholding to both survive and suppress across keys (survived={survived}, suppressed={suppressed})"
        );
    }

    #[test]
    fn dp_consistent_keyed_mode_is_deterministic() {
        let mut values = Vec::new();
        for _ in 0..30 {
            values.push(Some("CAT_ALPHA"));
        }
        for _ in 0..25 {
            values.push(Some("CAT_BETA"));
        }
        for _ in 0..5 {
            values.push(Some("CAT_RARE"));
        }
        let arr = StringArray::from(values);
        let key = SecretBytes::new(vec![0x42; 32]);
        let cfg = CategoricalDpConfig {
            epsilon: 0.5,
            min_category_count: 15,
        };

        let run_once = || {
            let mut profiler = CategoricalProfiler::new(64);
            profiler.observe_array("dx", &arr).expect("observe");
            let profile = profiler
                .finish_with_dp("dx", cfg, Some(&EntityType::Patient), Some(&key))
                .expect("finish_with_dp");
            let out =
                categorical_array("dx", &arr, &profile, &EntityType::Patient, None, Some(&key))
                    .expect("resample");
            (profile, out)
        };

        let (p1, out1) = run_once();
        let (p2, out2) = run_once();
        assert_eq!(p1, p2, "keyed DP profile weights must be deterministic");
        assert_eq!(
            out1.as_ref(),
            out2.as_ref(),
            "keyed DP resampled outputs must be deterministic"
        );
    }

    #[test]
    #[expect(clippy::too_many_lines)]
    fn encoded_partition_keys_match_direct_path_across_types_nulls_and_row_indices() {
        let target: ArrayRef = Arc::new(StringArray::from(vec![
            Some("I10"),
            Some("I20"),
            None,
            Some("C50"),
            Some("C51"),
            None,
        ]));
        let target_large: ArrayRef = Arc::new(LargeStringArray::from(vec![
            Some("I10"),
            Some("I20"),
            None,
            Some("C50"),
            Some("C51"),
            None,
        ]));
        let p_utf8: ArrayRef = Arc::new(StringArray::from(vec![
            Some("Cardio"),
            Some("Cardio"),
            Some("Cardio"),
            Some("Onc"),
            Some("Onc"),
            None,
        ]));
        let p_large: ArrayRef = Arc::new(LargeStringArray::from(vec![
            Some("East"),
            Some("East"),
            Some("East"),
            Some("West"),
            Some("West"),
            Some("West"),
        ]));
        let p_int: ArrayRef = Arc::new(Int64Array::from(vec![
            Some(1),
            Some(1),
            Some(1),
            Some(2),
            Some(2),
            None,
        ]));
        let part_refs: Vec<&dyn Array> = vec![p_utf8.as_ref(), p_large.as_ref(), p_int.as_ref()];
        let encoded =
            EncodedPartitionKeys::encode("diagnosis_code", &part_refs, target.len()).expect("enc");

        // Compare Pass 1 profiles for both Utf8 and LargeUtf8.
        for arr in [&target, &target_large] {
            let mut direct_prof = CategoricalProfiler::new_partitioned(64, 16);
            direct_prof
                .observe_array_with_partitions("diagnosis_code", arr.as_ref(), &part_refs)
                .expect("direct observe");
            let direct_profile = direct_prof.finish();

            let mut encoded_prof = CategoricalProfiler::new_partitioned(64, 16);
            encoded_prof
                .observe_array_with_encoded_partitions("diagnosis_code", arr.as_ref(), &encoded)
                .expect("encoded observe");
            let encoded_profile = encoded_prof.finish();

            assert_eq!(direct_profile, encoded_profile);
            assert_eq!(direct_profile.partition_stats().observed_partitions, 3);

            // Compare deterministic keyed Pass 2 resampling across both paths.
            let secret = test_secret();
            let direct_out = categorical_array_partitioned(
                "diagnosis_code",
                arr.as_ref(),
                &direct_profile,
                &part_refs,
                &EntityType::Patient,
                None,
                Some(&secret),
            )
            .expect("direct resample");

            let mut rng = CsprngStream::default();
            let encoded_out = categorical_array_with_profile(
                "diagnosis_code",
                arr.as_ref(),
                &encoded_profile,
                &[],
                Some(&encoded),
                &EntityType::Patient,
                None,
                None,
                Some(&secret),
                None,
                &mut rng,
                false,
            )
            .expect("encoded resample");

            assert_eq!(direct_out.as_ref(), encoded_out.as_ref());
            assert!(encoded_out.is_null(2));
            assert!(encoded_out.is_null(5));
        }

        // Verify row_indices slicing with EncodedPartitionKeys matches full-batch rows.
        let mut prof = CategoricalProfiler::new_partitioned(64, 16);
        prof.observe_array_with_encoded_partitions("diagnosis_code", target.as_ref(), &encoded)
            .expect("observe");
        let profile = prof.finish();
        let secret = test_secret();
        let full_out = categorical_array_partitioned(
            "diagnosis_code",
            target.as_ref(),
            &profile,
            &part_refs,
            &EntityType::Patient,
            None,
            Some(&secret),
        )
        .expect("full out");
        let full_str = full_out
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("StringArray");

        let slice_arr: ArrayRef = Arc::new(StringArray::from(vec![Some("C50"), None, Some("I20")]));
        let row_indices = [3_usize, 5, 1];
        let mut rng = CsprngStream::default();
        let sliced_out = categorical_array_with_profile(
            "diagnosis_code",
            slice_arr.as_ref(),
            &profile,
            &[],
            Some(&encoded),
            &EntityType::Patient,
            None,
            Some(&row_indices),
            Some(&secret),
            None,
            &mut rng,
            false,
        )
        .expect("sliced out");
        let sliced_str = sliced_out
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("StringArray");

        assert_eq!(sliced_str.value(0), full_str.value(3));
        assert!(sliced_str.is_null(1));
        assert_eq!(sliced_str.value(2), full_str.value(1));
    }

    #[test]
    fn encoded_partition_keys_enforce_partition_and_cardinality_limits() {
        // 1. Partition limit exceeded.
        let target_parts: ArrayRef = Arc::new(StringArray::from(vec![
            Some("DX_1"),
            Some("DX_2"),
            Some("DX_3"),
        ]));
        let dept: ArrayRef = Arc::new(StringArray::from(vec![
            Some("DEPT_A"),
            Some("DEPT_B"),
            Some("DEPT_C"),
        ]));
        let encoded_parts =
            EncodedPartitionKeys::encode("diagnosis_code", &[dept.as_ref()], target_parts.len())
                .expect("encode");

        let mut direct_part_prof = CategoricalProfiler::new_partitioned(64, 2);
        let direct_part_err = direct_part_prof
            .observe_array_with_partitions(
                "diagnosis_code",
                target_parts.as_ref(),
                &[dept.as_ref()],
            )
            .expect_err("direct must reject 3rd partition");

        let mut encoded_part_prof = CategoricalProfiler::new_partitioned(64, 2);
        let encoded_part_err = encoded_part_prof
            .observe_array_with_encoded_partitions(
                "diagnosis_code",
                target_parts.as_ref(),
                &encoded_parts,
            )
            .expect_err("encoded must reject 3rd partition");

        for err in [direct_part_err, encoded_part_err] {
            assert!(matches!(
                err,
                DeidError::CategoricalPartitionLimitExceeded {
                    ref column,
                    max_partitions: 2,
                } if column == "diagnosis_code"
            ));
        }

        // 2. Cardinality limit exceeded within a single partition.
        let target_cards: ArrayRef = Arc::new(StringArray::from(vec![
            Some("VAL_1"),
            Some("VAL_2"),
            Some("VAL_3"),
        ]));
        let same_dept: ArrayRef = Arc::new(StringArray::from(vec![
            Some("DEPT_A"),
            Some("DEPT_A"),
            Some("DEPT_A"),
        ]));
        let encoded_cards = EncodedPartitionKeys::encode(
            "diagnosis_code",
            &[same_dept.as_ref()],
            target_cards.len(),
        )
        .expect("encode");

        let mut direct_card_prof = CategoricalProfiler::new_partitioned(2, 16);
        let direct_card_err = direct_card_prof
            .observe_array_with_partitions(
                "diagnosis_code",
                target_cards.as_ref(),
                &[same_dept.as_ref()],
            )
            .expect_err("direct must reject 3rd category");

        let mut encoded_card_prof = CategoricalProfiler::new_partitioned(2, 16);
        let encoded_card_err = encoded_card_prof
            .observe_array_with_encoded_partitions(
                "diagnosis_code",
                target_cards.as_ref(),
                &encoded_cards,
            )
            .expect_err("encoded must reject 3rd category");

        for err in [direct_card_err, encoded_card_err] {
            assert!(matches!(
                err,
                DeidError::CategoricalCardinalityExceeded {
                    ref column,
                    max_categories: 2,
                } if column == "diagnosis_code"
            ));
        }
    }

    #[test]
    fn resolved_prefixes_debug_is_redacted_and_derive_seed_is_lazy_on_row_indices() {
        let key = test_secret();
        let entity_type = EntityType::custom("patient").expect("valid entity type");
        let compiled =
            CompiledCategoricalPrefixes::compile("status", DOMAIN_CATEGORICAL, &entity_type, &key);

        let borrowed = ResolvedCategoricalPrefixes::resolve(
            Some(&compiled),
            "status",
            DOMAIN_CATEGORICAL,
            &entity_type,
            &key,
        );
        let owned = ResolvedCategoricalPrefixes::resolve(
            None,
            "status",
            DOMAIN_CATEGORICAL,
            &entity_type,
            &key,
        );

        assert_eq!(
            format!("{borrowed:?}"),
            "ResolvedCategoricalPrefixes(<redacted>)"
        );
        assert_eq!(
            format!("{owned:?}"),
            "ResolvedCategoricalPrefixes(<redacted>)"
        );

        // When entity_keys is None, derive_seed must not index row_indices (even if empty).
        let empty_indices: &[usize] = &[];
        let seed_borrowed =
            borrowed
                .as_compiled()
                .derive_seed(None, Some(empty_indices), 5, "ACTIVE", b"status");
        let seed_owned = owned
            .as_compiled()
            .derive_seed(None, None, 0, "ACTIVE", b"status");
        assert_eq!(seed_borrowed, seed_owned);
    }

    fn expected_uncached_pick<'a>(
        column: &str,
        domain: &[u8],
        entity_type: &EntityType,
        secret: &SecretBytes,
        total_weight: u64,
        pick_fn: impl Fn(u64) -> &'a str,
        lookup_key: Option<&str>,
    ) -> &'a str {
        let prefixes = CompiledCategoricalPrefixes::compile(column, domain, entity_type, secret);
        let seed = match lookup_key {
            Some(k) => prefixes
                .present_prefix
                .finalize_with(&[k.as_bytes(), column.as_bytes()]),
            None => *prefixes.absent_seed,
        };
        let draw = uniform_u64_from_seed(&seed, total_weight);
        pick_fn(draw)
    }

    #[test]
    #[expect(clippy::too_many_lines)]
    fn consistent_categorical_batch_cache_matches_uncached_and_deduplicates_hmac() {
        let secret = test_secret();
        let vals: Vec<Option<&str>> = (0..64)
            .map(|i| match i % 4 {
                0 => Some("ALPHA"),
                1 => Some("BETA"),
                2 => Some("GAMMA"),
                _ => None,
            })
            .collect();

        let utf8_arr: ArrayRef = Arc::new(StringArray::from(vals.clone()));
        let large_arr: ArrayRef = Arc::new(LargeStringArray::from(vals.clone()));

        let mut profiler = CategoricalProfiler::new(16);
        profiler
            .observe_array("plan_tier", utf8_arr.as_ref())
            .expect("observe");
        let profile = profiler.finish();

        let table = WeightedCategoryTable::from_entries(
            "dbo.t",
            "plan_tier",
            &[
                CustomCategoryValue {
                    value: "TIER_1".to_owned(),
                    weight: Some(5),
                },
                CustomCategoryValue {
                    value: "TIER_2".to_owned(),
                    weight: Some(3),
                },
                CustomCategoryValue {
                    value: "TIER_3".to_owned(),
                    weight: Some(2),
                },
            ],
        )
        .expect("table");

        for (label, arr) in [("Utf8", &utf8_arr), ("LargeUtf8", &large_arr)] {
            reset_categorical_hmac_finalizations();
            let mut rng = CsprngStream::default();
            let cat_out = categorical_array_with_profile(
                "plan_tier",
                arr.as_ref(),
                &profile,
                &[],
                None,
                &EntityType::Patient,
                None,
                None,
                Some(&secret),
                None,
                &mut rng,
                false,
            )
            .expect("categorical resample");
            assert_eq!(
                categorical_hmac_finalizations(),
                3,
                "{label} categorical should finalize HMAC once per distinct value"
            );

            reset_categorical_hmac_finalizations();
            let custom_out = custom_categorical_array_with_table(
                "plan_tier",
                arr.as_ref(),
                &table,
                &EntityType::Patient,
                None,
                None,
                Some(&secret),
                None,
                &mut rng,
                false,
            )
            .expect("custom categorical resample");
            assert_eq!(
                categorical_hmac_finalizations(),
                3,
                "{label} custom_categorical should finalize HMAC once per distinct value"
            );

            for (i, raw) in vals.iter().enumerate() {
                match raw {
                    None => {
                        assert!(cat_out.is_null(i), "{label} cat null at {i}");
                        assert!(custom_out.is_null(i), "{label} custom null at {i}");
                    }
                    Some(v) => {
                        let exp_cat = expected_uncached_pick(
                            "plan_tier",
                            DOMAIN_CATEGORICAL,
                            &EntityType::Patient,
                            &secret,
                            profile.total_weight(),
                            |d| profile.pick(d).unwrap_or(""),
                            Some(v),
                        );
                        let exp_custom = expected_uncached_pick(
                            "plan_tier",
                            DOMAIN_CUSTOM_CATEGORICAL,
                            &EntityType::Patient,
                            &secret,
                            table.total_weight(),
                            |d| table.pick(d),
                            Some(v),
                        );
                        if label == "Utf8" {
                            let s = cat_out
                                .as_any()
                                .downcast_ref::<StringArray>()
                                .expect("StringArray");
                            let cs = custom_out
                                .as_any()
                                .downcast_ref::<StringArray>()
                                .expect("StringArray");
                            assert_eq!(s.value(i), exp_cat);
                            assert_eq!(cs.value(i), exp_custom);
                        } else {
                            let s = cat_out
                                .as_any()
                                .downcast_ref::<LargeStringArray>()
                                .expect("LargeStringArray");
                            let cs = custom_out
                                .as_any()
                                .downcast_ref::<LargeStringArray>()
                                .expect("LargeStringArray");
                            assert_eq!(s.value(i), exp_cat);
                            assert_eq!(cs.value(i), exp_custom);
                        }
                    }
                }
            }
        }
    }

    #[test]
    #[expect(clippy::too_many_lines)]
    fn consistent_categorical_batch_cache_entity_keys_null_keys_and_row_indices() {
        let secret = test_secret();
        let table = WeightedCategoryTable::from_entries(
            "dbo.t",
            "plan_tier",
            &[
                CustomCategoryValue {
                    value: "GOLD".to_owned(),
                    weight: Some(4),
                },
                CustomCategoryValue {
                    value: "SILVER".to_owned(),
                    weight: Some(4),
                },
                CustomCategoryValue {
                    value: "BRONZE".to_owned(),
                    weight: Some(2),
                },
            ],
        )
        .expect("table");

        let ekeys = vec![
            Some(Sensitive::new("P-1".to_owned())),
            Some(Sensitive::new("P-2".to_owned())),
            None,
            Some(Sensitive::new("P-1".to_owned())),
            None,
            Some(Sensitive::new("P-2".to_owned())),
            Some(Sensitive::new("P-3".to_owned())),
            None,
        ];
        let ek_col = EntityKeyColumn::from_slice(&ekeys);
        let vals = vec![
            Some("v0"),
            Some("v1"),
            Some("v2"),
            None, // NULL target cell must not trigger HMAC
            Some("v4"),
            Some("v5"),
            Some("v6"),
            Some("v7"),
        ];
        let arr: ArrayRef = Arc::new(StringArray::from(vals.clone()));

        reset_categorical_hmac_finalizations();
        let mut rng = CsprngStream::default();
        let out = custom_categorical_array_with_table(
            "plan_tier",
            arr.as_ref(),
            &table,
            &EntityType::Patient,
            Some(&ek_col),
            None,
            Some(&secret),
            None,
            &mut rng,
            false,
        )
        .expect("resample");
        // Distinct present entity keys on non-null rows: P-1, P-2, P-3 -> 3 finalizations.
        assert_eq!(categorical_hmac_finalizations(), 3);

        let out_str = out
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("StringArray");
        for i in 0..vals.len() {
            if vals[i].is_none() {
                assert!(out_str.is_null(i));
            } else {
                let lookup = ekeys[i].as_ref().map(|s| s.expose_secret().as_str());
                let exp = expected_uncached_pick(
                    "plan_tier",
                    DOMAIN_CUSTOM_CATEGORICAL,
                    &EntityType::Patient,
                    &secret,
                    table.total_weight(),
                    |d| table.pick(d),
                    lookup,
                );
                assert_eq!(out_str.value(i), exp, "mismatch at row {i}");
            }
        }

        // All-null entity keys should perform zero present_prefix HMAC finalizations.
        let all_null_ekeys: Vec<Option<Sensitive<String>>> = (0..16).map(|_| None).collect();
        let all_null_col = EntityKeyColumn::from_slice(&all_null_ekeys);
        let non_null_arr: ArrayRef = Arc::new(StringArray::from(vec![Some("x"); 16]));
        reset_categorical_hmac_finalizations();
        let absent_out = custom_categorical_array_with_table(
            "plan_tier",
            non_null_arr.as_ref(),
            &table,
            &EntityType::Patient,
            Some(&all_null_col),
            None,
            Some(&secret),
            None,
            &mut rng,
            false,
        )
        .expect("absent resample");
        assert_eq!(categorical_hmac_finalizations(), 0);
        let absent_str = absent_out
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("StringArray");
        let exp_absent = expected_uncached_pick(
            "plan_tier",
            DOMAIN_CUSTOM_CATEGORICAL,
            &EntityType::Patient,
            &secret,
            table.total_weight(),
            |d| table.pick(d),
            None,
        );
        for i in 0..16 {
            assert_eq!(absent_str.value(i), exp_absent);
        }

        // row_indices slicing with repeated entity keys and null entity keys.
        let slice_arr: ArrayRef = Arc::new(LargeStringArray::from(vec![
            Some("a"),
            Some("b"),
            Some("c"),
            Some("d"),
            Some("e"),
        ]));
        let row_indices = [0_usize, 2, 3, 4, 5]; // keys: P-1, None, P-1, None, P-2
        reset_categorical_hmac_finalizations();
        let sliced = custom_categorical_array_with_table(
            "plan_tier",
            slice_arr.as_ref(),
            &table,
            &EntityType::Patient,
            Some(&ek_col),
            Some(&row_indices),
            Some(&secret),
            None,
            &mut rng,
            false,
        )
        .expect("sliced resample");
        assert_eq!(categorical_hmac_finalizations(), 2); // P-1, P-2
        let sliced_str = sliced
            .as_any()
            .downcast_ref::<LargeStringArray>()
            .expect("LargeStringArray");
        assert_eq!(sliced_str.value(0), out_str.value(0));
        assert_eq!(sliced_str.value(1), out_str.value(2));
        assert_eq!(sliced_str.value(2), out_str.value(0));
        assert_eq!(sliced_str.value(3), out_str.value(4));
        assert_eq!(sliced_str.value(4), out_str.value(5));
    }

    #[test]
    #[expect(clippy::too_many_lines)]
    fn consistent_partitioned_categorical_batch_cache_encoded_and_unencoded() {
        let secret = test_secret();
        let profile_target: ArrayRef = Arc::new(StringArray::from(vec![
            Some("DX_A"),
            Some("DX_B"),
            Some("DX_C"),
            Some("DX_X"),
            Some("DX_Y"),
        ]));
        let profile_dept: ArrayRef = Arc::new(StringArray::from(vec![
            Some("CARD"),
            Some("CARD"),
            Some("CARD"),
            Some("ONC"),
            Some("ONC"),
        ]));
        let mut profiler = CategoricalProfiler::new_partitioned(16, 16);
        profiler
            .observe_array_with_partitions("dx", profile_target.as_ref(), &[profile_dept.as_ref()])
            .expect("profile");
        let profile = profiler.finish();

        // Batch with repeated partitions, repeated keys, null entity keys, NULL cells,
        // and an unseen partition ("UNSEEN") that must yield NULL without HMAC.
        let batch_vals = vec![
            Some("V1"),
            Some("V1"),
            Some("V1"),
            Some("V2"),
            Some("V1"),
            None,
            Some("V1"),
            Some("V2"),
        ];
        let batch_depts = vec![
            Some("CARD"),
            Some("CARD"),
            Some("ONC"),
            Some("ONC"),
            Some("UNSEEN"),
            Some("CARD"),
            Some("CARD"),
            Some("ONC"),
        ];
        let batch_ekeys = vec![
            Some(Sensitive::new("E1".to_owned())),
            Some(Sensitive::new("E1".to_owned())),
            Some(Sensitive::new("E1".to_owned())),
            None,
            Some(Sensitive::new("E_UNSEEN".to_owned())),
            Some(Sensitive::new("E_NULL_CELL".to_owned())),
            None,
            None,
        ];
        let ek_col = EntityKeyColumn::from_slice(&batch_ekeys);

        let target_utf8: ArrayRef = Arc::new(StringArray::from(batch_vals.clone()));
        let target_large: ArrayRef = Arc::new(LargeStringArray::from(batch_vals));
        let dept_arr: ArrayRef = Arc::new(StringArray::from(batch_depts));
        let encoded = EncodedPartitionKeys::encode("dx", &[dept_arr.as_ref()], target_utf8.len())
            .expect("encode");

        for (label, target) in [("Utf8", &target_utf8), ("LargeUtf8", &target_large)] {
            // 1. Value-keyed (entity_keys = None)
            reset_categorical_hmac_finalizations();
            let mut rng = CsprngStream::default();
            let encoded_val_out = categorical_array_with_profile(
                "dx",
                target.as_ref(),
                &profile,
                &[],
                Some(&encoded),
                &EntityType::Patient,
                None,
                None,
                Some(&secret),
                None,
                &mut rng,
                false,
            )
            .expect("encoded value-keyed");
            // Distinct (partition, value) in known partitions:
            // (CARD, V1), (ONC, V1), (ONC, V2) -> 3 finalizations.
            assert_eq!(
                categorical_hmac_finalizations(),
                3,
                "{label} encoded value-keyed finalizations"
            );

            reset_categorical_hmac_finalizations();
            let direct_val_out = categorical_array_with_profile(
                "dx",
                target.as_ref(),
                &profile,
                &[dept_arr.as_ref()],
                None,
                &EntityType::Patient,
                None,
                None,
                Some(&secret),
                None,
                &mut rng,
                false,
            )
            .expect("direct value-keyed");
            // Distinct present values in known partitions: V1, V2 -> 2 seed finalizations.
            assert_eq!(
                categorical_hmac_finalizations(),
                2,
                "{label} direct value-keyed finalizations"
            );
            assert_eq!(encoded_val_out.as_ref(), direct_val_out.as_ref());
            assert!(encoded_val_out.is_null(4), "unseen partition -> null");
            assert!(encoded_val_out.is_null(5), "null cell -> null");

            // 2. Entity-keyed (with repeated keys + null entity keys + unseen partition)
            reset_categorical_hmac_finalizations();
            let encoded_ek_out = categorical_array_with_profile(
                "dx",
                target.as_ref(),
                &profile,
                &[],
                Some(&encoded),
                &EntityType::Patient,
                Some(&ek_col),
                None,
                Some(&secret),
                None,
                &mut rng,
                false,
            )
            .expect("encoded entity-keyed");
            // Distinct (partition, present_key) in known partitions:
            // (CARD, E1), (ONC, E1) -> 2 finalizations. None keys & UNSEEN partition use 0.
            assert_eq!(
                categorical_hmac_finalizations(),
                2,
                "{label} encoded entity-keyed finalizations"
            );

            reset_categorical_hmac_finalizations();
            let direct_ek_out = categorical_array_with_profile(
                "dx",
                target.as_ref(),
                &profile,
                &[dept_arr.as_ref()],
                None,
                &EntityType::Patient,
                Some(&ek_col),
                None,
                Some(&secret),
                None,
                &mut rng,
                false,
            )
            .expect("direct entity-keyed");
            // Distinct present entity key in known partitions: E1 -> 1 seed finalization.
            assert_eq!(
                categorical_hmac_finalizations(),
                1,
                "{label} direct entity-keyed finalizations"
            );
            assert_eq!(encoded_ek_out.as_ref(), direct_ek_out.as_ref());
            assert!(encoded_ek_out.is_null(4));
            assert!(encoded_ek_out.is_null(5));
        }

        // 3. row_indices slicing with encoded partitions + entity keys
        let slice_arr: ArrayRef = Arc::new(StringArray::from(vec![
            Some("a"),
            Some("b"),
            Some("c"),
            Some("d"),
        ]));
        let row_indices = [0_usize, 1, 3, 7]; // (CARD, E1), (CARD, E1), (ONC, None), (ONC, None)
        reset_categorical_hmac_finalizations();
        let mut rng = CsprngStream::default();
        let sliced = categorical_array_with_profile(
            "dx",
            slice_arr.as_ref(),
            &profile,
            &[],
            Some(&encoded),
            &EntityType::Patient,
            Some(&ek_col),
            Some(&row_indices),
            Some(&secret),
            None,
            &mut rng,
            false,
        )
        .expect("sliced partitioned");
        assert_eq!(categorical_hmac_finalizations(), 1); // only (CARD, E1)
        let sliced_str = sliced
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("StringArray");
        assert_eq!(sliced_str.value(0), sliced_str.value(1));
        assert_eq!(sliced_str.value(2), sliced_str.value(3));
    }

    #[test]
    fn consistent_categorical_batch_cache_enforces_entry_cap() {
        let secret = test_secret();
        let table = WeightedCategoryTable::from_entries(
            "dbo.t",
            "high_card",
            &[
                CustomCategoryValue {
                    value: "A".to_owned(),
                    weight: Some(1),
                },
                CustomCategoryValue {
                    value: "B".to_owned(),
                    weight: Some(1),
                },
                CustomCategoryValue {
                    value: "C".to_owned(),
                    weight: Some(1),
                },
            ],
        )
        .expect("table");

        let distinct = MAX_BATCH_CATEGORICAL_CACHE_ENTRIES + 8;
        let mut values: Vec<String> = (0..distinct).map(|i| format!("unique_{i:05}")).collect();
        // Repeat an entry that fit inside the cap (hit) and one past the cap (miss).
        values.push(values[0].clone());
        values.push(values[distinct - 1].clone());

        let arr: ArrayRef = Arc::new(StringArray::from(values.clone()));
        reset_categorical_hmac_finalizations();
        let mut rng = CsprngStream::default();
        let out = custom_categorical_array_with_table(
            "high_card",
            arr.as_ref(),
            &table,
            &EntityType::Patient,
            None,
            None,
            Some(&secret),
            None,
            &mut rng,
            false,
        )
        .expect("high-card resample");

        // All `distinct` initial values finalize once; repeat of values[0] hits cache;
        // repeat of values[distinct - 1] was not cached due to cap so it finalizes again.
        assert_eq!(categorical_hmac_finalizations(), distinct + 1);

        let out_str = out
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("StringArray");
        assert_eq!(out_str.value(0), out_str.value(distinct));
        assert_eq!(out_str.value(distinct - 1), out_str.value(distinct + 1));
    }
}
