//! Two-pass empirical event timestamp synthesis (`event_timestamps`) with linked multi-column
//! sequences and sibling-column partitioning.
//!
//! - Pass 1 ([`EventTimestampsProfiler`]): observes temporal columns (`Date32`,
//!   `TimestampMicrosecond`, `TimestampNanosecond`) in `sequence_order` across one or more Arrow
//!   batches while enforcing `max_partitions` and bounded O(bins) histograms per partition and
//!   stage (`DEFAULT_EVENT_TIMESTAMP_BINS` bins).
//! - Pass 2 ([`event_timestamps_sequence_arrays`]): synthesizes ordered timestamps
//!   (`stage[i] <= stage[i+1]`) by drawing a root timestamp from the partition's empirical start
//!   histogram and adding freshly sampled non-negative inter-stage durations, breaking exact
//!   source `b - a` intervals while preserving each column's Arrow temporal type and timezone.

use std::cmp::Reverse;
use std::collections::{BinaryHeap, HashMap};
use std::fmt;
use std::sync::Arc;

use arrow_array::builder::{Date32Builder, PrimitiveBuilder};
use arrow_array::types::{TimestampMicrosecondType, TimestampNanosecondType};
use arrow_array::{Array, ArrayRef, Date32Array, PrimitiveArray};
use arrow_schema::{DataType, TimeUnit};
use unbak_core::{BudgetPermit, ByteBudget, SecretBytes, Sensitive};
use unbak_policy::{DEFAULT_EVENT_TIMESTAMP_BINS, DEFAULT_MAX_CATEGORICAL_PARTITIONS, EntityType};
use zeroize::Zeroizing;

/// Default maximum total histogram bins allocated across all partitions and stages of a single
/// [`EventTimestampsProfiler`] (`65_536 * 48 B ≈ 3.1 MiB` of bin storage).
pub const DEFAULT_MAX_EVENT_TIMESTAMP_TOTAL_BINS: usize = 65_536;

/// Default [`ByteBudget`] capacity (`16 MiB`) bounding Pass 1 [`EventTimestampsProfiler`] state
/// when no external worker budget is supplied.
pub const DEFAULT_EVENT_TIMESTAMP_PROFILER_BUDGET_BYTES: usize = 16 * 1024 * 1024;

#[expect(
    clippy::expect_used,
    reason = "DEFAULT_EVENT_TIMESTAMP_PROFILER_BUDGET_BYTES (16 MiB) is strictly below MAX_BUDGET_CAPACITY (u32::MAX)"
)]
pub(crate) fn default_profiler_budget() -> ByteBudget {
    ByteBudget::new(DEFAULT_EVENT_TIMESTAMP_PROFILER_BUDGET_BYTES)
        .expect("default event timestamps profiler budget fits in u32::MAX")
}

use crate::categorical::{EncodedPartitionKeys, PartitionKeyColumn, encode_partition_key_into};
use crate::csprng::CsprngStream;
use crate::date_shift::NANOS_PER_DAY;
use crate::downcast;
use crate::entity::{
    DOMAIN_EVENT_TIMESTAMPS, DOMAIN_EVENT_TIMESTAMPS_REF, ENTITY_KEY_ABSENT_TAG,
    ENTITY_KEY_PRESENT_TAG, EntityKeyColumn, FramedHmacPrefix,
};
use crate::error::{DeidError, Result};

const NANOS_PER_MICRO: i128 = 1_000;
const NANOS_PER_DAY_I128: i128 = NANOS_PER_DAY as i128;

/// Fallback root timestamp (`2025-01-01T00:00:00Z` in nanoseconds since Unix epoch) used only when
/// Pass 1 observed zero non-null values.
const DEFAULT_FALLBACK_ROOT_NS: i128 = 1_735_689_600_000_000_000;

/// Arrow temporal representation preserved verbatim from input to output.
#[derive(Debug, Clone, PartialEq, Eq)]
enum TemporalKind {
    Date32,
    TimestampMicrosecond(Option<Arc<str>>),
    TimestampNanosecond(Option<Arc<str>>),
}

impl TemporalKind {
    fn from_data_type(column: &str, data_type: &DataType) -> Result<Self> {
        match data_type {
            DataType::Date32 => Ok(Self::Date32),
            DataType::Timestamp(TimeUnit::Microsecond, tz) => {
                Ok(Self::TimestampMicrosecond(tz.clone()))
            }
            DataType::Timestamp(TimeUnit::Nanosecond, tz) => {
                Ok(Self::TimestampNanosecond(tz.clone()))
            }
            other => Err(DeidError::UnsupportedType {
                column: column.to_owned(),
                operation: "event_timestamps",
                data_type: format!("{other:?}"),
            }),
        }
    }

    const fn step_ns(&self) -> i128 {
        match self {
            Self::Date32 => NANOS_PER_DAY_I128,
            Self::TimestampMicrosecond(_) => NANOS_PER_MICRO,
            Self::TimestampNanosecond(_) => 1,
        }
    }
}

/// Zero-allocation typed reader over a temporal Arrow column used in Pass 1 profiling.
enum TemporalColumn<'a> {
    Date32(&'a Date32Array),
    TimestampMicrosecond(&'a PrimitiveArray<TimestampMicrosecondType>),
    TimestampNanosecond(&'a PrimitiveArray<TimestampNanosecondType>),
}

impl<'a> TemporalColumn<'a> {
    fn new(column: &str, array: &'a dyn Array) -> Result<Self> {
        match array.data_type() {
            DataType::Date32 => Ok(Self::Date32(downcast::<Date32Array>(
                array,
                column,
                "event_timestamps",
            )?)),
            DataType::Timestamp(TimeUnit::Microsecond, _) => {
                Ok(Self::TimestampMicrosecond(downcast::<
                    PrimitiveArray<TimestampMicrosecondType>,
                >(
                    array,
                    column,
                    "event_timestamps",
                )?))
            }
            DataType::Timestamp(TimeUnit::Nanosecond, _) => {
                Ok(Self::TimestampNanosecond(downcast::<
                    PrimitiveArray<TimestampNanosecondType>,
                >(
                    array,
                    column,
                    "event_timestamps",
                )?))
            }
            other => Err(DeidError::UnsupportedType {
                column: column.to_owned(),
                operation: "event_timestamps",
                data_type: format!("{other:?}"),
            }),
        }
    }

    #[inline]
    fn get_ns(&self, row: usize) -> Option<i128> {
        match self {
            Self::Date32(arr) => {
                (!arr.is_null(row)).then(|| i128::from(arr.value(row)) * NANOS_PER_DAY_I128)
            }
            Self::TimestampMicrosecond(arr) => {
                (!arr.is_null(row)).then(|| i128::from(arr.value(row)) * NANOS_PER_MICRO)
            }
            Self::TimestampNanosecond(arr) => {
                (!arr.is_null(row)).then(|| i128::from(arr.value(row)))
            }
        }
    }
}

/// Direct Arrow builder writing synthesized nanosecond timestamps without an intermediate `Vec`.
enum TemporalBuilder {
    Date32(Date32Builder),
    TimestampMicrosecond(PrimitiveBuilder<TimestampMicrosecondType>),
    TimestampNanosecond(PrimitiveBuilder<TimestampNanosecondType>),
}

impl TemporalBuilder {
    fn with_capacity(kind: &TemporalKind, capacity: usize) -> Self {
        match kind {
            TemporalKind::Date32 => Self::Date32(Date32Builder::with_capacity(capacity)),
            TemporalKind::TimestampMicrosecond(tz) => Self::TimestampMicrosecond(
                PrimitiveBuilder::<TimestampMicrosecondType>::with_capacity(capacity)
                    .with_timezone_opt(tz.clone()),
            ),
            TemporalKind::TimestampNanosecond(tz) => Self::TimestampNanosecond(
                PrimitiveBuilder::<TimestampNanosecondType>::with_capacity(capacity)
                    .with_timezone_opt(tz.clone()),
            ),
        }
    }

    #[inline]
    fn append_null(&mut self) {
        match self {
            Self::Date32(builder) => builder.append_null(),
            Self::TimestampMicrosecond(builder) => builder.append_null(),
            Self::TimestampNanosecond(builder) => builder.append_null(),
        }
    }

    #[inline]
    fn append_ns(&mut self, column: &str, ns: i128) -> Result<()> {
        match self {
            Self::Date32(builder) => {
                let days_i128 = ns.div_euclid(NANOS_PER_DAY_I128);
                let days = i32::try_from(days_i128).map_err(|_| DeidError::DateOverflow {
                    column: column.to_owned(),
                })?;
                builder.append_value(days);
                Ok(())
            }
            Self::TimestampMicrosecond(builder) => {
                let micros_i128 = ns.div_euclid(NANOS_PER_MICRO);
                let micros = i64::try_from(micros_i128).map_err(|_| DeidError::DateOverflow {
                    column: column.to_owned(),
                })?;
                builder.append_value(micros);
                Ok(())
            }
            Self::TimestampNanosecond(builder) => {
                let nanos = i64::try_from(ns).map_err(|_| DeidError::DateOverflow {
                    column: column.to_owned(),
                })?;
                builder.append_value(nanos);
                Ok(())
            }
        }
    }

    fn finish(self) -> ArrayRef {
        match self {
            Self::Date32(mut builder) => Arc::new(builder.finish()),
            Self::TimestampMicrosecond(mut builder) => Arc::new(builder.finish()),
            Self::TimestampNanosecond(mut builder) => Arc::new(builder.finish()),
        }
    }
}

/// Single sorted bin inside a [`BoundedHistogram`].
///
/// `cumulative_count` occupies the 8 bytes of trailing alignment padding after `count`, keeping
/// `size_of::<HistogramBin>() == 48` bytes while enabling `O(log B)` binary-search sampling.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct HistogramBin {
    min: i128,
    max: i128,
    count: u64,
    cumulative_count: u64,
}

const _: () = assert!(std::mem::size_of::<HistogramBin>() == 48);

/// Min-heap entry `(gap, combined_weight, left_idx, left_ver, right_ver)` for pair compression.
type MergeHeapEntry = Reverse<(i128, u64, usize, u32, u32)>;

/// Reusable scratch buffers for `O(B log B)` amortized batch compression in [`BoundedHistogram`].
#[derive(Default)]
struct HistogramMergeScratch {
    merged: Vec<HistogramBin>,
    prev: Vec<usize>,
    next: Vec<usize>,
    version: Vec<u32>,
    heap: BinaryHeap<MergeHeapEntry>,
}

/// Fixed-capacity online bin-merging histogram over `i128` nanosecond timestamps or durations.
///
/// Memory is strictly bounded to `O(max_bins)` regardless of stream length, with zero prior
/// knowledge of min/max range required.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BoundedHistogram {
    max_bins: usize,
    bins: Vec<HistogramBin>,
    pending: Vec<i128>,
    total_count: u64,
    prefix_valid: bool,
}

enum HistogramAllocKind {
    NewBin,
    PendingBuffer(usize),
}

impl BoundedHistogram {
    /// Create a new bounded histogram holding at most `max_bins` bins (clamped to `>= 1`).
    #[must_use]
    pub fn new(max_bins: usize) -> Self {
        let cap = max_bins.max(1);
        Self {
            max_bins: cap,
            bins: Vec::new(),
            pending: Vec::new(),
            total_count: 0,
            prefix_valid: false,
        }
    }

    /// Total number of observed values.
    #[must_use]
    pub const fn total_count(&self) -> u64 {
        self.total_count
    }

    /// Number of currently allocated bins (always `<= max_bins`).
    #[must_use]
    pub fn bin_count(&self) -> usize {
        self.bins.len()
    }

    /// Observe a single `i128` nanosecond value in streaming Pass 1.
    pub fn observe(&mut self, value: i128) {
        let mut scratch = HistogramMergeScratch::default();
        let _ = self.observe_with_budget(value, &mut scratch, |_| Ok(()));
    }

    /// Single-binary-search observation that invokes `on_alloc` only when a new bin slot will
    /// be allocated (`bins.len() < max_bins`) or when a saturated histogram allocates its
    /// bounded pending merge buffer.
    fn observe_with_budget<F>(
        &mut self,
        value: i128,
        scratch: &mut HistogramMergeScratch,
        on_alloc: F,
    ) -> Result<()>
    where
        F: FnOnce(HistogramAllocKind) -> Result<()>,
    {
        if self.bins.len() >= self.max_bins {
            let out_of_range = self.bins.last().is_some_and(|last| value > last.max)
                || self.bins.first().is_some_and(|first| value < first.min);
            if !out_of_range {
                let idx = self.bins.partition_point(|bin| bin.max < value);
                if let Some(bin) = self.bins.get_mut(idx)
                    && bin.min <= value
                {
                    bin.count = bin.count.saturating_add(1);
                    self.total_count = self.total_count.saturating_add(1);
                    self.prefix_valid = false;
                    return Ok(());
                }
            }

            if self.max_bins == 1 {
                if let Some(bin) = self.bins.first_mut() {
                    bin.min = bin.min.min(value);
                    bin.max = bin.max.max(value);
                    bin.count = bin.count.saturating_add(1);
                }
                self.total_count = self.total_count.saturating_add(1);
                self.prefix_valid = false;
                return Ok(());
            }

            let pending_cap = self.max_bins;
            if self.pending.capacity() == 0 {
                let pending_bytes = pending_cap.saturating_mul(std::mem::size_of::<i128>());
                on_alloc(HistogramAllocKind::PendingBuffer(pending_bytes))?;
                self.pending.reserve_exact(pending_cap);
            }
            self.total_count = self.total_count.saturating_add(1);
            self.prefix_valid = false;
            self.pending.push(value);
            if self.pending.len() >= pending_cap {
                self.flush_pending_with_scratch(scratch);
            }
            return Ok(());
        }

        let idx = self.bins.partition_point(|bin| bin.max < value);
        if let Some(bin) = self.bins.get_mut(idx)
            && bin.min <= value
        {
            bin.count = bin.count.saturating_add(1);
            self.total_count = self.total_count.saturating_add(1);
            self.prefix_valid = false;
            return Ok(());
        }

        on_alloc(HistogramAllocKind::NewBin)?;
        self.total_count = self.total_count.saturating_add(1);
        self.prefix_valid = false;
        self.bins.insert(
            idx,
            HistogramBin {
                min: value,
                max: value,
                count: 1,
                cumulative_count: 0,
            },
        );
        Ok(())
    }

    /// Flush buffered pending values into `self.bins` and compress back to `<= max_bins` using
    /// gap-bounded linear coalescing followed by min-heap pair compression for any remaining
    /// excess bins.
    fn flush_pending_with_scratch(&mut self, scratch: &mut HistogramMergeScratch) {
        if self.pending.is_empty() {
            return;
        }
        self.merge_pending_into_scratch(scratch);
        let m = scratch.merged.len();
        if m <= self.max_bins {
            self.bins.clear();
            self.bins.extend_from_slice(&scratch.merged);
            return;
        }
        if m - self.max_bins <= 8 {
            compress_scratch_bins_direct(&mut scratch.merged, self.max_bins);
            self.bins.clear();
            self.bins.extend_from_slice(&scratch.merged);
            return;
        }
        compress_scratch_bins_with_heap(scratch, self.max_bins, &mut self.bins);
    }

    fn merge_pending_into_scratch(&mut self, scratch: &mut HistogramMergeScratch) {
        self.pending.sort_unstable();
        scratch.merged.clear();

        let target_weight = (self.total_count / (self.max_bins as u64)).max(1);
        let max_coalesce_gap = match (self.bins.first(), self.bins.last()) {
            (Some(first), Some(last)) => {
                last.max.saturating_sub(first.min) / i128::try_from(self.max_bins).unwrap_or(1)
            }
            _ => 0,
        };

        let mut bin_idx = 0usize;
        let mut pend_idx = 0usize;
        while bin_idx < self.bins.len() || pend_idx < self.pending.len() {
            if pend_idx < self.pending.len()
                && (bin_idx == self.bins.len() || self.pending[pend_idx] < self.bins[bin_idx].min)
            {
                let upper_bound = self.bins.get(bin_idx).map(|b| b.min);
                let min_v = self.pending[pend_idx];
                let mut max_v = min_v;
                let mut count = 1u64;
                pend_idx += 1;
                while pend_idx < self.pending.len() {
                    let next_v = self.pending[pend_idx];
                    if upper_bound.is_some_and(|ub| next_v >= ub) {
                        break;
                    }
                    if next_v == max_v {
                        count = count.saturating_add(1);
                        pend_idx += 1;
                    } else if count < target_weight
                        && next_v.saturating_sub(max_v) <= max_coalesce_gap
                    {
                        max_v = next_v;
                        count = count.saturating_add(1);
                        pend_idx += 1;
                    } else {
                        break;
                    }
                }
                scratch.merged.push(HistogramBin {
                    min: min_v,
                    max: max_v,
                    count,
                    cumulative_count: 0,
                });
            } else {
                let mut bin = self.bins[bin_idx];
                bin_idx += 1;
                while pend_idx < self.pending.len() && self.pending[pend_idx] <= bin.max {
                    bin.count = bin.count.saturating_add(1);
                    pend_idx += 1;
                }
                scratch.merged.push(bin);
            }
        }
        self.pending.clear();
    }

    /// Flush any pending observations, release pending buffer capacity, and precompute cumulative
    /// bin weights so [`Self::sample`] executes in `O(log B)` via binary search.
    fn finalize_with_scratch(&mut self, scratch: &mut HistogramMergeScratch) {
        self.flush_pending_with_scratch(scratch);
        self.pending = Vec::new();
        let mut cumulative = 0u64;
        for bin in &mut self.bins {
            cumulative = cumulative.saturating_add(bin.count);
            bin.cumulative_count = cumulative;
        }
        self.prefix_valid = true;
    }

    /// Sample a value from the histogram using two independent uniform `u64` draws (`u_bin` for
    /// weighted bin selection, `u_offset` for uniform intra-bin interpolation quantized to
    /// `step_ns`).
    #[must_use]
    pub fn sample(&self, u_bin: u64, u_offset: u64, step_ns: i128) -> Option<i128> {
        if self.total_count == 0 {
            return None;
        }
        if !self.pending.is_empty() {
            let mut materialized = self.clone();
            let mut scratch = HistogramMergeScratch::default();
            materialized.finalize_with_scratch(&mut scratch);
            return materialized.sample(u_bin, u_offset, step_ns);
        }
        if self.bins.is_empty() {
            return None;
        }
        let target = scale_u64_to_range(u_bin, self.total_count);
        let chosen = if self.prefix_valid {
            let idx = self
                .bins
                .partition_point(|bin| bin.cumulative_count <= target);
            self.bins[idx.min(self.bins.len() - 1)]
        } else {
            let mut cumulative = 0u64;
            let mut found = self.bins[self.bins.len() - 1];
            for &bin in &self.bins {
                cumulative = cumulative.saturating_add(bin.count);
                if target < cumulative {
                    found = bin;
                    break;
                }
            }
            found
        };

        let step = step_ns.max(1);
        let span = chosen.max.saturating_sub(chosen.min) / step;
        if span <= 0 {
            return Some(chosen.min);
        }
        let offset_steps = scale_u64_to_i128_inclusive(u_offset, span);
        Some(chosen.min.saturating_add(offset_steps.saturating_mul(step)))
    }
}

/// Direct in-place closest-pair compression when only a few excess bins remain.
fn compress_scratch_bins_direct(merged: &mut Vec<HistogramBin>, max_bins: usize) {
    while merged.len() > max_bins {
        let mut best_idx = 0usize;
        let mut best_gap = i128::MAX;
        let mut best_weight = u64::MAX;
        for i in 0..(merged.len() - 1) {
            let gap = merged[i + 1].min.saturating_sub(merged[i].max);
            let weight = merged[i].count.saturating_add(merged[i + 1].count);
            if gap < best_gap || (gap == best_gap && weight < best_weight) {
                best_gap = gap;
                best_weight = weight;
                best_idx = i;
            }
        }
        let right = merged.remove(best_idx + 1);
        let left = &mut merged[best_idx];
        left.max = right.max;
        left.count = left.count.saturating_add(right.count);
    }
}

/// Min-heap doubly-linked pair compression from `scratch.merged.len()` down to `max_bins`.
fn compress_scratch_bins_with_heap(
    scratch: &mut HistogramMergeScratch,
    max_bins: usize,
    out_bins: &mut Vec<HistogramBin>,
) {
    let m = scratch.merged.len();
    scratch.prev.clear();
    scratch.next.clear();
    scratch.version.clear();
    scratch.heap.clear();
    for i in 0..m {
        scratch.prev.push(if i == 0 { usize::MAX } else { i - 1 });
        scratch
            .next
            .push(if i + 1 == m { usize::MAX } else { i + 1 });
        scratch.version.push(0);
    }
    for i in 0..(m - 1) {
        let gap = scratch.merged[i + 1]
            .min
            .saturating_sub(scratch.merged[i].max);
        let weight = scratch.merged[i]
            .count
            .saturating_add(scratch.merged[i + 1].count);
        scratch.heap.push(Reverse((gap, weight, i, 0, 0)));
    }

    let mut alive = m;
    while alive > max_bins {
        let Some(Reverse((_, _, left, left_ver, right_ver))) = scratch.heap.pop() else {
            break;
        };
        if scratch.version[left] != left_ver {
            continue;
        }
        let right = scratch.next[left];
        if right == usize::MAX || scratch.version[right] != right_ver {
            continue;
        }

        let right_bin = scratch.merged[right];
        scratch.merged[left].max = right_bin.max;
        scratch.merged[left].count = scratch.merged[left].count.saturating_add(right_bin.count);
        scratch.version[right] = u32::MAX;
        scratch.version[left] = scratch.version[left].saturating_add(1);
        let new_ver = scratch.version[left];

        let after = scratch.next[right];
        scratch.next[left] = after;
        if after != usize::MAX {
            scratch.prev[after] = left;
        }
        alive -= 1;

        let before = scratch.prev[left];
        if before != usize::MAX {
            let gap = scratch.merged[left]
                .min
                .saturating_sub(scratch.merged[before].max);
            let weight = scratch.merged[before]
                .count
                .saturating_add(scratch.merged[left].count);
            scratch.heap.push(Reverse((
                gap,
                weight,
                before,
                scratch.version[before],
                new_ver,
            )));
        }
        if after != usize::MAX {
            let gap = scratch.merged[after]
                .min
                .saturating_sub(scratch.merged[left].max);
            let weight = scratch.merged[left]
                .count
                .saturating_add(scratch.merged[after].count);
            scratch.heap.push(Reverse((
                gap,
                weight,
                left,
                new_ver,
                scratch.version[after],
            )));
        }
    }

    out_bins.clear();
    let mut cur = 0usize;
    while cur != usize::MAX {
        out_bins.push(scratch.merged[cur]);
        cur = scratch.next[cur];
    }
}

/// Map a uniform `u64` into `[0, bound)` using 128-bit fixed-point scaling.
#[inline]
fn scale_u64_to_range(u: u64, bound: u64) -> u64 {
    ((u128::from(u) * u128::from(bound)) >> 64) as u64
}

/// Map a uniform `u64` into `[0, max_inclusive]` where `max_inclusive >= 0`.
#[inline]
fn scale_u64_to_i128_inclusive(u: u64, max_inclusive: i128) -> i128 {
    let Ok(span_u128) = u128::try_from(max_inclusive) else {
        return 0;
    };
    let Some(bound) = span_u128.checked_add(1) else {
        return max_inclusive;
    };
    // `u` is 64-bit, so `(u * bound) >> 64` fits cleanly when we split `bound` into high/low 64-bit
    // words to avoid u128 overflow on multi-century nanosecond spans.
    let lo = bound & 0xFFFF_FFFF_FFFF_FFFF;
    let hi = bound >> 64;
    let prod_lo = (u128::from(u) * lo) >> 64;
    let prod_hi = u128::from(u).saturating_mul(hi);
    let result = prod_hi.saturating_add(prod_lo).min(span_u128);
    i128::try_from(result).unwrap_or(max_inclusive)
}

/// Summary statistics for a finalized [`EventTimestampsProfile`]'s observed partition groups.
///
/// Contains only counts (never raw partition key values or timestamps).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct EventTimestampsPartitionStats {
    /// Number of distinct observed partition tuples.
    pub observed_partitions: usize,
    /// Row count of the largest observed partition group.
    pub largest_group_size: u64,
    /// Row count of the smallest observed partition group.
    pub smallest_group_size: u64,
}

#[derive(Clone)]
struct PartitionTemporalAccumulator {
    row_count: u64,
    root_histogram: BoundedHistogram,
    stage_duration_histograms: Vec<BoundedHistogram>,
}

impl PartitionTemporalAccumulator {
    fn new(stage_count: usize, max_bins: usize) -> Self {
        let duration_stages = stage_count.saturating_sub(1);
        Self {
            row_count: 0,
            root_histogram: BoundedHistogram::new(max_bins),
            stage_duration_histograms: (0..duration_stages)
                .map(|_| BoundedHistogram::new(max_bins))
                .collect(),
        }
    }

    fn finalize_with_scratch(&mut self, scratch: &mut HistogramMergeScratch) {
        self.root_histogram.finalize_with_scratch(scratch);
        for hist in &mut self.stage_duration_histograms {
            hist.finalize_with_scratch(scratch);
        }
    }
}

/// Bounded two-pass temporal profiler for a standalone column or linked `sequence_group`.
///
/// Tracks per-partition and global bounded histograms for root timestamps and adjacent-stage
/// non-negative durations while enforcing `max_partitions`, `max_total_bins`, and [`ByteBudget`]
/// memory accounting for every partition entry and histogram bin allocation.
pub struct EventTimestampsProfiler {
    stage_count: usize,
    max_partitions: usize,
    max_bins: usize,
    max_total_bins: usize,
    total_bins: usize,
    budget: ByteBudget,
    permit: Option<BudgetPermit>,
    pending_permit: Option<BudgetPermit>,
    partitions: HashMap<Vec<u8>, PartitionTemporalAccumulator>,
    global: PartitionTemporalAccumulator,
}

impl fmt::Debug for EventTimestampsProfiler {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("EventTimestampsProfiler")
            .field("stage_count", &self.stage_count)
            .field("max_partitions", &self.max_partitions)
            .field("max_bins", &self.max_bins)
            .field("max_total_bins", &self.max_total_bins)
            .field("total_bins", &self.total_bins)
            .field("reserved_bytes", &self.reserved_bytes())
            .field("partition_count", &self.partitions.len())
            .finish_non_exhaustive()
    }
}

fn reserve_budget_bytes(
    budget: &ByteBudget,
    permit: &mut Option<BudgetPermit>,
    bytes: usize,
) -> Result<()> {
    if bytes == 0 {
        return Ok(());
    }
    let Some(new_permit) = budget.try_acquire(bytes)? else {
        return Err(DeidError::Core(unbak_core::Error::BudgetExceeded {
            requested: bytes,
            capacity: budget.capacity(),
        }));
    };
    if let Some(existing) = permit.as_mut() {
        existing.merge(new_permit)?;
    } else {
        *permit = Some(new_permit);
    }
    Ok(())
}

#[expect(clippy::too_many_arguments)]
fn observe_budgeted_histogram(
    hist: &mut BoundedHistogram,
    value: i128,
    label: &str,
    scratch: &mut HistogramMergeScratch,
    total_bins: &mut usize,
    max_total_bins: usize,
    budget: &ByteBudget,
    permit: &mut Option<BudgetPermit>,
    pending_permit: &mut Option<BudgetPermit>,
) -> Result<()> {
    hist.observe_with_budget(value, scratch, |kind| match kind {
        HistogramAllocKind::NewBin => {
            if *total_bins >= max_total_bins {
                return Err(DeidError::EventTimestampBinLimitExceeded {
                    column: label.to_owned(),
                    max_total_bins,
                });
            }
            reserve_budget_bytes(budget, permit, std::mem::size_of::<HistogramBin>())?;
            *total_bins = total_bins.saturating_add(1);
            Ok(())
        }
        HistogramAllocKind::PendingBuffer(pending_bytes) => {
            reserve_budget_bytes(budget, pending_permit, pending_bytes)
        }
    })
}

#[expect(clippy::too_many_arguments)]
fn observe_row_into_partition(
    part_acc: &mut PartitionTemporalAccumulator,
    global: &mut PartitionTemporalAccumulator,
    label: &str,
    stage_cols: &[TemporalColumn<'_>],
    row: usize,
    scratch: &mut HistogramMergeScratch,
    total_bins: &mut usize,
    max_total_bins: usize,
    budget: &ByteBudget,
    permit: &mut Option<BudgetPermit>,
    pending_permit: &mut Option<BudgetPermit>,
) -> Result<()> {
    part_acc.row_count = part_acc.row_count.saturating_add(1);
    global.row_count = global.row_count.saturating_add(1);

    let mut prev_ns: Option<i128> = None;
    let mut recorded_root = false;
    for (stage_idx, stage_col) in stage_cols.iter().enumerate() {
        let Some(ts_ns) = stage_col.get_ns(row) else {
            continue;
        };
        if !recorded_root {
            observe_budgeted_histogram(
                &mut part_acc.root_histogram,
                ts_ns,
                label,
                scratch,
                total_bins,
                max_total_bins,
                budget,
                permit,
                pending_permit,
            )?;
            observe_budgeted_histogram(
                &mut global.root_histogram,
                ts_ns,
                label,
                scratch,
                total_bins,
                max_total_bins,
                budget,
                permit,
                pending_permit,
            )?;
            recorded_root = true;
        }
        if stage_idx > 0
            && let Some(prev) = prev_ns
            && let Some(dur_hist) = part_acc.stage_duration_histograms.get_mut(stage_idx - 1)
        {
            let delta = ts_ns.saturating_sub(prev).max(0);
            observe_budgeted_histogram(
                dur_hist,
                delta,
                label,
                scratch,
                total_bins,
                max_total_bins,
                budget,
                permit,
                pending_permit,
            )?;
            if let Some(global_dur) = global.stage_duration_histograms.get_mut(stage_idx - 1) {
                observe_budgeted_histogram(
                    global_dur,
                    delta,
                    label,
                    scratch,
                    total_bins,
                    max_total_bins,
                    budget,
                    permit,
                    pending_permit,
                )?;
            }
        }
        prev_ns = Some(ts_ns);
    }
    Ok(())
}

impl EventTimestampsProfiler {
    /// Create a new profiler for `stage_count` linked columns (`>= 1`) enforcing `max_partitions`,
    /// `DEFAULT_EVENT_TIMESTAMP_BINS` bins per histogram, [`DEFAULT_MAX_EVENT_TIMESTAMP_TOTAL_BINS`],
    /// and a default [`DEFAULT_EVENT_TIMESTAMP_PROFILER_BUDGET_BYTES`] [`ByteBudget`].
    #[must_use]
    pub fn new(stage_count: usize, max_partitions: usize) -> Self {
        Self::with_bins(stage_count, max_partitions, DEFAULT_EVENT_TIMESTAMP_BINS)
    }

    /// Create a new profiler with an explicit bin budget per histogram.
    #[must_use]
    pub fn with_bins(stage_count: usize, max_partitions: usize, max_bins: usize) -> Self {
        Self::with_budget(
            stage_count,
            max_partitions,
            max_bins,
            DEFAULT_MAX_EVENT_TIMESTAMP_TOTAL_BINS,
            default_profiler_budget(),
        )
    }

    /// Create a new profiler enforcing `max_partitions`, `max_bins` per histogram,
    /// `max_total_bins` across all partitions and stages, and charging every partition and bin
    /// allocation against `budget`.
    #[must_use]
    pub fn with_budget(
        stage_count: usize,
        max_partitions: usize,
        max_bins: usize,
        max_total_bins: usize,
        budget: ByteBudget,
    ) -> Self {
        let stages = stage_count.max(1);
        let bins = max_bins.max(1);
        Self {
            stage_count: stages,
            max_partitions: max_partitions.max(1),
            max_bins: bins,
            max_total_bins: max_total_bins.max(1),
            total_bins: 0,
            budget,
            permit: None,
            pending_permit: None,
            partitions: HashMap::new(),
            global: PartitionTemporalAccumulator::new(stages, bins),
        }
    }

    /// Re-bind this profiler to `budget` before Pass 1 profiling begins (no-op if permits have
    /// already been acquired).
    pub(crate) fn set_budget(&mut self, budget: ByteBudget) {
        if self.permit.is_none() && self.pending_permit.is_none() {
            self.budget = budget;
        }
    }

    /// Total histogram bins currently allocated across all partitions and stages.
    #[must_use]
    pub const fn total_bins(&self) -> usize {
        self.total_bins
    }

    /// Bytes currently reserved from [`ByteBudget`] by this profiler.
    #[must_use]
    pub fn reserved_bytes(&self) -> usize {
        self.permit
            .as_ref()
            .map_or(0, BudgetPermit::bytes)
            .saturating_add(self.pending_permit.as_ref().map_or(0, BudgetPermit::bytes))
    }

    /// Observe one batch of ordered stage arrays (`stage_arrays.len() == stage_count`) and
    /// optional `partition_arrays`.
    ///
    /// # Errors
    /// Returns [`DeidError::UnsupportedType`] for non-temporal stage arrays,
    /// [`DeidError::LengthMismatch`] if array lengths differ,
    /// [`DeidError::EventTimestampPartitionLimitExceeded`] when distinct partition tuples exceed
    /// `max_partitions`, [`DeidError::EventTimestampBinLimitExceeded`] when total allocated bins
    /// exceed `max_total_bins`, or [`DeidError::Core`] (`BudgetExceeded`) when `ByteBudget` is
    /// exhausted.
    pub fn observe_stage_arrays(
        &mut self,
        label: &str,
        stage_arrays: &[&dyn Array],
        partition_arrays: &[&dyn Array],
    ) -> Result<()> {
        let Some(n) = self.validate_stage_lengths(label, stage_arrays)? else {
            return Ok(());
        };
        for part in partition_arrays {
            if part.len() != n {
                return Err(DeidError::LengthMismatch {
                    column: label.to_owned(),
                    expected: n,
                    actual: part.len(),
                });
            }
        }
        if n == 0 {
            return Ok(());
        }

        let stage_cols: Vec<TemporalColumn<'_>> = stage_arrays
            .iter()
            .map(|arr| TemporalColumn::new(label, *arr))
            .collect::<Result<Vec<_>>>()?;
        let part_cols: Vec<PartitionKeyColumn<'_>> = partition_arrays
            .iter()
            .map(|a| PartitionKeyColumn::new(*a))
            .collect::<Result<Vec<_>>>()?;
        let mut key_buf = Vec::new();
        let mut key_scratch = String::new();
        let mut merge_scratch = HistogramMergeScratch::default();
        let per_partition_struct_bytes = self.per_partition_struct_bytes();

        for row in 0..n {
            let part_key: &[u8] = if part_cols.is_empty() {
                &[]
            } else {
                encode_partition_key_into(&part_cols, row, &mut key_buf, &mut key_scratch)?;
                key_buf.as_slice()
            };
            self.observe_row_with_key(
                label,
                part_key,
                &stage_cols,
                row,
                per_partition_struct_bytes,
                &mut merge_scratch,
            )?;
        }
        Ok(())
    }

    /// Observe one batch of ordered stage arrays using pre-encoded [`EncodedPartitionKeys`].
    pub(crate) fn observe_stage_arrays_with_encoded_partitions(
        &mut self,
        label: &str,
        stage_arrays: &[&dyn Array],
        encoded_partitions: &EncodedPartitionKeys,
    ) -> Result<()> {
        let Some(n) = self.validate_stage_lengths(label, stage_arrays)? else {
            return Ok(());
        };
        if encoded_partitions.len() != n {
            return Err(DeidError::LengthMismatch {
                column: label.to_owned(),
                expected: n,
                actual: encoded_partitions.len(),
            });
        }
        if n == 0 {
            return Ok(());
        }

        let stage_cols: Vec<TemporalColumn<'_>> = stage_arrays
            .iter()
            .map(|arr| TemporalColumn::new(label, *arr))
            .collect::<Result<Vec<_>>>()?;
        let mut merge_scratch = HistogramMergeScratch::default();
        let per_partition_struct_bytes = self.per_partition_struct_bytes();

        for row in 0..n {
            let part_key = encoded_partitions.row_key(row);
            self.observe_row_with_key(
                label,
                part_key,
                &stage_cols,
                row,
                per_partition_struct_bytes,
                &mut merge_scratch,
            )?;
        }
        Ok(())
    }

    fn validate_stage_lengths(
        &self,
        label: &str,
        stage_arrays: &[&dyn Array],
    ) -> Result<Option<usize>> {
        if stage_arrays.len() != self.stage_count {
            return Err(DeidError::LengthMismatch {
                column: label.to_owned(),
                expected: self.stage_count,
                actual: stage_arrays.len(),
            });
        }
        let Some(first) = stage_arrays.first() else {
            return Ok(None);
        };
        let n = first.len();
        for arr in stage_arrays.iter().skip(1) {
            if arr.len() != n {
                return Err(DeidError::LengthMismatch {
                    column: label.to_owned(),
                    expected: n,
                    actual: arr.len(),
                });
            }
        }
        Ok(Some(n))
    }

    fn per_partition_struct_bytes(&self) -> usize {
        std::mem::size_of::<Vec<u8>>()
            .saturating_add(std::mem::size_of::<PartitionTemporalAccumulator>())
            .saturating_add(
                self.stage_count
                    .saturating_sub(1)
                    .saturating_mul(std::mem::size_of::<BoundedHistogram>()),
            )
    }

    fn observe_row_with_key(
        &mut self,
        label: &str,
        part_key: &[u8],
        stage_cols: &[TemporalColumn<'_>],
        row: usize,
        per_partition_struct_bytes: usize,
        merge_scratch: &mut HistogramMergeScratch,
    ) -> Result<()> {
        if let Some(part_acc) = self.partitions.get_mut(part_key) {
            return observe_row_into_partition(
                part_acc,
                &mut self.global,
                label,
                stage_cols,
                row,
                merge_scratch,
                &mut self.total_bins,
                self.max_total_bins,
                &self.budget,
                &mut self.permit,
                &mut self.pending_permit,
            );
        }
        if self.partitions.len() >= self.max_partitions {
            return Err(DeidError::EventTimestampPartitionLimitExceeded {
                column: label.to_owned(),
                max_partitions: self.max_partitions,
            });
        }
        let entry_bytes = per_partition_struct_bytes.saturating_add(part_key.len());
        reserve_budget_bytes(&self.budget, &mut self.permit, entry_bytes)?;
        let part_acc = self
            .partitions
            .entry(part_key.to_vec())
            .or_insert_with(|| PartitionTemporalAccumulator::new(self.stage_count, self.max_bins));
        observe_row_into_partition(
            part_acc,
            &mut self.global,
            label,
            stage_cols,
            row,
            merge_scratch,
            &mut self.total_bins,
            self.max_total_bins,
            &self.budget,
            &mut self.permit,
            &mut self.pending_permit,
        )
    }

    /// Finalize accumulated Pass 1 histograms into an immutable [`EventTimestampsProfile`].
    #[must_use]
    pub fn finish(mut self) -> EventTimestampsProfile {
        let mut scratch = HistogramMergeScratch::default();
        let mut largest_group_size = 0u64;
        let mut smallest_group_size = u64::MAX;
        for acc in self.partitions.values_mut() {
            acc.finalize_with_scratch(&mut scratch);
            largest_group_size = largest_group_size.max(acc.row_count);
            smallest_group_size = smallest_group_size.min(acc.row_count);
        }
        self.global.finalize_with_scratch(&mut scratch);
        // All histogram `pending` buffers were drained and dropped above; release their permits
        // back to `ByteBudget` so the finalized profile only retains partition and bin bytes.
        drop(self.pending_permit);
        if self.partitions.is_empty() {
            smallest_group_size = 0;
        }
        let stats = EventTimestampsPartitionStats {
            observed_partitions: self.partitions.len(),
            largest_group_size,
            smallest_group_size,
        };
        EventTimestampsProfile {
            stage_count: self.stage_count,
            partitions: self.partitions,
            global: self.global,
            stats,
            _permit: self.permit,
        }
    }
}

/// Immutable finalized temporal distribution profile used in Pass 2 synthesis.
pub struct EventTimestampsProfile {
    stage_count: usize,
    partitions: HashMap<Vec<u8>, PartitionTemporalAccumulator>,
    global: PartitionTemporalAccumulator,
    stats: EventTimestampsPartitionStats,
    /// Keeps the [`ByteBudget`] reservation alive until the finalized profile is dropped.
    _permit: Option<BudgetPermit>,
}

impl fmt::Debug for EventTimestampsProfile {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("EventTimestampsProfile")
            .field("stage_count", &self.stage_count)
            .field("stats", &self.stats)
            .finish_non_exhaustive()
    }
}

impl EventTimestampsProfile {
    /// Scrubbed partition cardinality summary (counts only, never raw partition values).
    #[must_use]
    pub const fn partition_stats(&self) -> EventTimestampsPartitionStats {
        self.stats
    }

    fn root_histogram_for(&self, part_key: &[u8]) -> &BoundedHistogram {
        if let Some(part) = self.partitions.get(part_key)
            && part.root_histogram.total_count() > 0
        {
            return &part.root_histogram;
        }
        &self.global.root_histogram
    }

    fn duration_histogram_for(
        &self,
        part_key: &[u8],
        stage_idx: usize,
    ) -> Option<&BoundedHistogram> {
        let dur_idx = stage_idx.checked_sub(1)?;
        if let Some(part) = self.partitions.get(part_key)
            && let Some(hist) = part.stage_duration_histograms.get(dur_idx)
            && hist.total_count() > 0
        {
            return Some(hist);
        }
        self.global.stage_duration_histograms.get(dur_idx)
    }
}

/// Precompiled domain-separated HMAC-SHA256 prefixes for `consistent: true` event timestamp draws.
pub(crate) struct CompiledEventTimestampsPrefixes {
    present_prefix: FramedHmacPrefix,
    absent_digest: Zeroizing<[u8; 32]>,
}

impl fmt::Debug for CompiledEventTimestampsPrefixes {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CompiledEventTimestampsPrefixes")
            .finish_non_exhaustive()
    }
}

impl CompiledEventTimestampsPrefixes {
    pub(crate) fn compile(
        column: &str,
        entity_type: &EntityType,
        key: &SecretBytes,
        cross_column: bool,
    ) -> Self {
        let domain = if cross_column {
            DOMAIN_EVENT_TIMESTAMPS_REF
        } else {
            DOMAIN_EVENT_TIMESTAMPS
        };
        let base = FramedHmacPrefix::new(key, domain)
            .with_part(entity_type.domain_tag().as_bytes())
            .with_part(column.as_bytes());
        let present_prefix = base.with_part(ENTITY_KEY_PRESENT_TAG);
        let absent_digest = Zeroizing::new(base.finalize_with(&[ENTITY_KEY_ABSENT_TAG]));
        Self {
            present_prefix,
            absent_digest,
        }
    }

    fn draw_pair(&self, entity_opt: Option<&str>) -> (u64, u64) {
        let digest = match entity_opt {
            Some(ekey) => Zeroizing::new(self.present_prefix.finalize_with(&[ekey.as_bytes()])),
            None => self.absent_digest.clone(),
        };
        let u_bin = u64::from_be_bytes([
            digest[0], digest[1], digest[2], digest[3], digest[4], digest[5], digest[6], digest[7],
        ]);
        let u_off = u64::from_be_bytes([
            digest[8], digest[9], digest[10], digest[11], digest[12], digest[13], digest[14],
            digest[15],
        ]);
        (u_bin, u_off)
    }
}

/// Synthesize a single stage column of an `event_timestamps` rule using a finalized
/// [`EventTimestampsProfile`].
///
/// Updates `prev_stage_ns[orig_row]` with each non-null synthesized timestamp in nanoseconds so
/// subsequent stages in the same `sequence_group` are guaranteed to satisfy
/// `stage[i] <= stage[i+1]`.
#[expect(clippy::too_many_arguments)]
pub(crate) fn event_timestamps_array_with_profile(
    column: &str,
    src_arr: &dyn Array,
    stage_index: usize,
    profile: &EventTimestampsProfile,
    partition_arrays: &[&dyn Array],
    encoded_partitions: Option<&EncodedPartitionKeys>,
    preserve_nulls: bool,
    entity_type: &EntityType,
    entity_keys: Option<&EntityKeyColumn<'_>>,
    key: Option<&SecretBytes>,
    cross_column: bool,
    precompiled: Option<&CompiledEventTimestampsPrefixes>,
    row_indices: Option<&[usize]>,
    prev_stage_ns: Option<&mut [Option<i128>]>,
    rng: &mut CsprngStream,
) -> Result<ArrayRef> {
    let kind = TemporalKind::from_data_type(column, src_arr.data_type())?;
    let step_ns = kind.step_ns();
    let n = src_arr.len();

    let owned_prefixes = if precompiled.is_none() {
        key.map(|k| CompiledEventTimestampsPrefixes::compile(column, entity_type, k, cross_column))
    } else {
        None
    };
    let active_prefixes = precompiled.or(owned_prefixes.as_ref());

    let part_cols: Vec<PartitionKeyColumn<'_>> = if encoded_partitions.is_some() {
        Vec::new()
    } else {
        partition_arrays
            .iter()
            .map(|a| PartitionKeyColumn::new(*a))
            .collect::<Result<Vec<_>>>()?
    };
    let mut key_buf = Vec::new();
    let mut key_scratch = String::new();
    let mut prev_stage_ns = prev_stage_ns;

    let mut builder = TemporalBuilder::with_capacity(&kind, n);

    for out_idx in 0..n {
        let orig_row = row_indices.map_or(out_idx, |indices| indices[out_idx]);
        if src_arr.is_null(out_idx) && preserve_nulls {
            builder.append_null();
            continue;
        }

        let part_key: &[u8] = if let Some(encoded) = encoded_partitions {
            encoded.row_key(orig_row)
        } else if part_cols.is_empty() {
            &[]
        } else {
            encode_partition_key_into(&part_cols, orig_row, &mut key_buf, &mut key_scratch)?;
            key_buf.as_slice()
        };

        let (u_bin, u_off) = if let Some(prefixes) = active_prefixes {
            let entity_opt = entity_keys.and_then(|ek| ek.get(orig_row));
            prefixes.draw_pair(entity_opt)
        } else {
            let u1 = rng.next_u64(column, "event_timestamps")?;
            let u2 = rng.next_u64(column, "event_timestamps")?;
            (u1, u2)
        };

        let prev_val = prev_stage_ns
            .as_deref()
            .and_then(|slice| slice.get(orig_row).copied().flatten());

        let synthesized = if stage_index > 0
            && let Some(prev) = prev_val
        {
            let delta = profile
                .duration_histogram_for(part_key, stage_index)
                .and_then(|h| h.sample(u_bin, u_off, step_ns))
                .unwrap_or(0)
                .max(0);
            prev.saturating_add(delta)
        } else {
            profile
                .root_histogram_for(part_key)
                .sample(u_bin, u_off, step_ns)
                .unwrap_or(DEFAULT_FALLBACK_ROOT_NS)
        };

        if let Some(slice) = prev_stage_ns.as_deref_mut()
            && let Some(slot) = slice.get_mut(orig_row)
        {
            *slot = Some(synthesized);
        }
        builder.append_ns(column, synthesized)?;
    }

    Ok(builder.finish())
}

/// Standalone helper for synthesizing a multi-stage or single-column `event_timestamps` sequence
/// directly from Arrow arrays (used by preview and unit tests).
///
/// # Errors
/// Returns [`DeidError`] on unsupported temporal types, length mismatches, or exceeded
/// `max_partitions`.
#[expect(clippy::too_many_arguments)]
pub fn event_timestamps_sequence_arrays(
    column_names: &[&str],
    stage_arrays: &[&dyn Array],
    partition_arrays: &[&dyn Array],
    max_partitions: Option<usize>,
    preserve_nulls: &[bool],
    entity_type: &EntityType,
    entity_keys: Option<&[Option<Sensitive<String>>]>,
    keys: &[Option<&SecretBytes>],
) -> Result<(Vec<ArrayRef>, EventTimestampsPartitionStats)> {
    let stage_count = stage_arrays.len();
    if stage_count == 0 {
        return Ok((Vec::new(), EventTimestampsPartitionStats::default()));
    }
    let label = column_names.first().copied().unwrap_or("event_timestamps");
    let max_parts = max_partitions.unwrap_or(DEFAULT_MAX_CATEGORICAL_PARTITIONS);
    let n = stage_arrays[0].len();
    let encoded_partitions = if partition_arrays.is_empty() {
        None
    } else {
        Some(EncodedPartitionKeys::encode(label, partition_arrays, n)?)
    };
    let mut profiler = EventTimestampsProfiler::new(stage_count, max_parts);
    if let Some(encoded) = encoded_partitions.as_ref() {
        profiler.observe_stage_arrays_with_encoded_partitions(label, stage_arrays, encoded)?;
    } else {
        profiler.observe_stage_arrays(label, stage_arrays, &[])?;
    }
    let profile = profiler.finish();
    let stats = profile.partition_stats();

    let mut prev_stage_ns: Vec<Option<i128>> = vec![None; n];
    let mut rng = CsprngStream::default();
    let entity_col = entity_keys.map(EntityKeyColumn::from_slice);

    let mut outputs = Vec::with_capacity(stage_count);
    for (stage_idx, stage_array) in stage_arrays.iter().enumerate() {
        let col_name = column_names
            .get(stage_idx)
            .copied()
            .unwrap_or("event_timestamps");
        let p_nulls = preserve_nulls.get(stage_idx).copied().unwrap_or(true);
        let key = keys.get(stage_idx).copied().flatten();
        let arr = event_timestamps_array_with_profile(
            col_name,
            *stage_array,
            stage_idx,
            &profile,
            &[],
            encoded_partitions.as_ref(),
            p_nulls,
            entity_type,
            entity_col.as_ref(),
            key,
            false,
            None,
            None,
            Some(&mut prev_stage_ns),
            &mut rng,
        )?;
        outputs.push(arr);
    }

    Ok((outputs, stats))
}

#[cfg(test)]
mod tests {
    use super::*;
    use arrow_array::{
        Date32Array, StringArray, TimestampMicrosecondArray, TimestampNanosecondArray,
    };
    use arrow_schema::TimeUnit;

    #[test]
    fn bounded_histogram_stays_within_bin_cap_across_large_stream() {
        let mut hist = BoundedHistogram::new(32);
        for i in 0..5_000_i128 {
            hist.observe(i * 1_000_000_000);
        }
        assert!(
            hist.bins.len() <= 32,
            "expected <= 32 bins, got {}",
            hist.bins.len()
        );
        assert_eq!(hist.total_count, 5_000);
        let sample = hist
            .sample(u64::MAX / 2, u64::MAX / 2, 1_000_000_000)
            .expect("sample");
        assert!((0..=5_000_i128 * 1_000_000_000).contains(&sample));
    }

    #[test]
    #[expect(clippy::too_many_lines)]
    fn linked_sequence_preserves_chronological_order_and_resamples_durations() {
        let base_us: i64 = 1_739_520_000_000_000; // 2025-02-14T08:00:00Z
        let mut admit = Vec::new();
        let mut triage = Vec::new();
        let mut discharge = Vec::new();
        let mut dept = Vec::new();
        for i in 0..60_i64 {
            let is_ed = i % 2 == 0;
            let a = base_us + i * 3_600_000_000;
            let d1 = if is_ed {
                (10 + (i % 7) * 5) * 60_000_000
            } else {
                (60 + (i % 5) * 15) * 60_000_000
            };
            let d2 = if is_ed {
                (120 + (i % 9) * 30) * 60_000_000
            } else {
                (480 + (i % 6) * 60) * 60_000_000
            };
            admit.push(Some(a));
            triage.push(Some(a + d1));
            discharge.push(Some(a + d1 + d2));
            dept.push(Some(if is_ed { "ED" } else { "ICU" }));
        }
        let admit_arr: ArrayRef =
            Arc::new(TimestampMicrosecondArray::from(admit.clone()).with_timezone("UTC"));
        let triage_arr: ArrayRef =
            Arc::new(TimestampMicrosecondArray::from(triage.clone()).with_timezone("UTC"));
        let discharge_arr: ArrayRef =
            Arc::new(TimestampMicrosecondArray::from(discharge.clone()).with_timezone("UTC"));
        let dept_arr: ArrayRef = Arc::new(StringArray::from(dept));

        let key = SecretBytes::new(vec![0x42; 32]);
        let entity_keys: Vec<Option<Sensitive<String>>> = (0..60)
            .map(|i| Some(Sensitive::new(format!("enc-{i}"))))
            .collect();

        let (outs, stats) = event_timestamps_sequence_arrays(
            &["admitted_at", "triage_at", "discharged_at"],
            &[
                admit_arr.as_ref(),
                triage_arr.as_ref(),
                discharge_arr.as_ref(),
            ],
            &[dept_arr.as_ref()],
            Some(16),
            &[true, true, true],
            &EntityType::Patient,
            Some(&entity_keys),
            &[Some(&key), Some(&key), Some(&key)],
        )
        .expect("sequence synthesis");

        assert_eq!(stats.observed_partitions, 2);
        assert_eq!(outs.len(), 3);
        assert_eq!(
            outs[0].data_type(),
            &DataType::Timestamp(TimeUnit::Microsecond, Some("UTC".into()))
        );

        let o0 = outs[0]
            .as_any()
            .downcast_ref::<TimestampMicrosecondArray>()
            .unwrap();
        let o1 = outs[1]
            .as_any()
            .downcast_ref::<TimestampMicrosecondArray>()
            .unwrap();
        let o2 = outs[2]
            .as_any()
            .downcast_ref::<TimestampMicrosecondArray>()
            .unwrap();

        let mut duration_changed_count = 0usize;
        for i in 0..60 {
            let v0 = o0.value(i);
            let v1 = o1.value(i);
            let v2 = o2.value(i);
            assert!(v0 <= v1, "row {i}: admitted ({v0}) > triage ({v1})");
            assert!(v1 <= v2, "row {i}: triage ({v1}) > discharged ({v2})");
            let orig_delta = triage[i].unwrap() - admit[i].unwrap();
            if (v1 - v0) != orig_delta {
                duration_changed_count += 1;
            }
        }
        assert!(
            duration_changed_count > 10,
            "expected independently resampled durations, only {duration_changed_count} differed"
        );

        // Determinism check: identical key + entity_keys -> identical output.
        let (outs_again, _) = event_timestamps_sequence_arrays(
            &["admitted_at", "triage_at", "discharged_at"],
            &[
                admit_arr.as_ref(),
                triage_arr.as_ref(),
                discharge_arr.as_ref(),
            ],
            &[dept_arr.as_ref()],
            Some(16),
            &[true, true, true],
            &EntityType::Patient,
            Some(&entity_keys),
            &[Some(&key), Some(&key), Some(&key)],
        )
        .expect("second deterministic run");
        for stage in 0..3 {
            assert_eq!(outs[stage].as_ref(), outs_again[stage].as_ref());
        }
    }

    #[test]
    fn sequence_preserves_null_intermediate_stages_and_handles_preserve_nulls_false() {
        let a_arr: ArrayRef = Arc::new(Date32Array::from(vec![Some(20_000), Some(20_010), None]));
        let b_arr: ArrayRef = Arc::new(Date32Array::from(vec![Some(20_002), None, None]));
        let c_arr: ArrayRef = Arc::new(Date32Array::from(vec![Some(20_005), Some(20_015), None]));
        let key = SecretBytes::new(vec![0x11; 32]);

        let (outs_preserve, _) = event_timestamps_sequence_arrays(
            &["a", "b", "c"],
            &[a_arr.as_ref(), b_arr.as_ref(), c_arr.as_ref()],
            &[],
            None,
            &[true, true, true],
            &EntityType::Patient,
            None,
            &[Some(&key), Some(&key), Some(&key)],
        )
        .expect("preserve nulls");

        let oa = outs_preserve[0]
            .as_any()
            .downcast_ref::<Date32Array>()
            .unwrap();
        let ob = outs_preserve[1]
            .as_any()
            .downcast_ref::<Date32Array>()
            .unwrap();
        let oc = outs_preserve[2]
            .as_any()
            .downcast_ref::<Date32Array>()
            .unwrap();
        assert!(!oa.is_null(1) && ob.is_null(1) && !oc.is_null(1));
        assert!(
            oa.value(1) <= oc.value(1),
            "stage 0 <= stage 2 when stage 1 is null"
        );
        assert!(oa.is_null(2) && ob.is_null(2) && oc.is_null(2));

        let (outs_fill, _) = event_timestamps_sequence_arrays(
            &["a", "b", "c"],
            &[a_arr.as_ref(), b_arr.as_ref(), c_arr.as_ref()],
            &[],
            None,
            &[false, false, false],
            &EntityType::Patient,
            None,
            &[Some(&key), Some(&key), Some(&key)],
        )
        .expect("fill nulls");
        for arr in &outs_fill {
            assert_eq!(arr.null_count(), 0);
        }
    }

    #[test]
    fn preserves_timestamp_nanosecond_timezone_and_enforces_max_partitions() {
        let ts_arr: ArrayRef = Arc::new(
            TimestampNanosecondArray::from(vec![
                Some(1_739_520_000_000_000_000_i64),
                Some(1_739_523_600_000_000_000_i64),
                Some(1_739_527_200_000_000_000_i64),
            ])
            .with_timezone("America/New_York"),
        );
        let part_arr: ArrayRef = Arc::new(StringArray::from(vec!["A", "B", "C"]));

        // Exceeds max_partitions = 2 -> fail closed.
        let err = event_timestamps_sequence_arrays(
            &["ts"],
            &[ts_arr.as_ref()],
            &[part_arr.as_ref()],
            Some(2),
            &[true],
            &EntityType::Patient,
            None,
            &[None],
        )
        .expect_err("must fail closed when partitions exceed cap");
        assert!(matches!(
            err,
            DeidError::EventTimestampPartitionLimitExceeded { .. }
        ));

        // Within cap = 4 -> preserves TimestampNanosecond + timezone.
        let (outs, stats) = event_timestamps_sequence_arrays(
            &["ts"],
            &[ts_arr.as_ref()],
            &[part_arr.as_ref()],
            Some(4),
            &[true],
            &EntityType::Patient,
            None,
            &[None],
        )
        .expect("within cap");
        assert_eq!(stats.observed_partitions, 3);
        assert_eq!(
            outs[0].data_type(),
            &DataType::Timestamp(TimeUnit::Nanosecond, Some("America/New_York".into()))
        );
    }

    #[test]
    fn profiler_enforces_byte_budget_and_releases_on_drop() {
        let budget = ByteBudget::new(4096).expect("budget");
        let ts_arr: ArrayRef = Arc::new(TimestampMicrosecondArray::from(
            (0..200_i64)
                .map(|i| Some(1_735_689_600_000_000 + i * 1_000_000))
                .collect::<Vec<_>>(),
        ));
        let part_arr: ArrayRef = Arc::new(StringArray::from(
            (0..200).map(|i| format!("part_{i}")).collect::<Vec<_>>(),
        ));

        // Exhausting a tiny ByteBudget must fail closed with BudgetExceeded and release permits on drop.
        let mut tiny_profiler = EventTimestampsProfiler::with_budget(
            1,
            1000,
            DEFAULT_EVENT_TIMESTAMP_BINS,
            DEFAULT_MAX_EVENT_TIMESTAMP_TOTAL_BINS,
            budget.clone(),
        );
        let err = tiny_profiler
            .observe_stage_arrays("ts", &[ts_arr.as_ref()], &[part_arr.as_ref()])
            .expect_err("must fail closed when ByteBudget is exhausted");
        assert!(matches!(
            err,
            DeidError::Core(unbak_core::Error::BudgetExceeded { .. })
        ));
        assert!(budget.stats().in_use > 0);
        drop(tiny_profiler);
        assert_eq!(
            budget.stats().in_use,
            0,
            "dropping profiler must release all ByteBudget permits"
        );

        // Within budget: permit transfers to finalized profile and releases when profile drops.
        let roomy_budget = ByteBudget::new(64 * 1024).expect("roomy budget");
        let small_ts: ArrayRef = Arc::new(TimestampMicrosecondArray::from(vec![
            Some(1_735_689_600_000_000_i64),
            Some(1_735_689_660_000_000_i64),
        ]));
        let mut profiler = EventTimestampsProfiler::with_budget(
            1,
            16,
            DEFAULT_EVENT_TIMESTAMP_BINS,
            DEFAULT_MAX_EVENT_TIMESTAMP_TOTAL_BINS,
            roomy_budget.clone(),
        );
        profiler
            .observe_stage_arrays("ts", &[small_ts.as_ref()], &[])
            .expect("within roomy budget");
        let reserved = profiler.reserved_bytes();
        assert!(reserved > 0);
        assert_eq!(roomy_budget.stats().in_use, reserved);
        let profile = profiler.finish();
        assert_eq!(
            roomy_budget.stats().in_use,
            reserved,
            "finalized profile must retain ByteBudget permit"
        );
        drop(profile);
        assert_eq!(
            roomy_budget.stats().in_use,
            0,
            "dropping finalized profile must release ByteBudget permit"
        );
    }

    #[test]
    fn profiler_enforces_strict_max_total_bins_cap() {
        let budget = ByteBudget::new(1024 * 1024).expect("budget");
        let ts_arr: ArrayRef = Arc::new(TimestampMicrosecondArray::from(
            (0..50_i64)
                .map(|i| Some(1_735_689_600_000_000 + i * 60_000_000))
                .collect::<Vec<_>>(),
        ));
        let mut profiler = EventTimestampsProfiler::with_budget(1, 16, 64, 10, budget);
        let err = profiler
            .observe_stage_arrays("ts", &[ts_arr.as_ref()], &[])
            .expect_err("must fail closed when total bins exceed max_total_bins");
        assert!(matches!(
            err,
            DeidError::EventTimestampBinLimitExceeded {
                max_total_bins: 10,
                ..
            }
        ));
        assert!(profiler.total_bins() <= 10);
    }

    #[test]
    fn finalized_histogram_binary_search_sample_matches_linear_scan_exactly() {
        let mut hist = BoundedHistogram::new(64);
        for i in 0..4_000_i128 {
            // Mix of clustered and spread values so bins have varying widths and weights.
            let v = if i % 5 == 0 {
                (i / 5) * 10_000_000_000
            } else {
                (i % 97) * 1_000_000_000
            };
            hist.observe(v);
        }
        let mut scratch = HistogramMergeScratch::default();
        hist.finalize_with_scratch(&mut scratch);

        assert!(hist.prefix_valid, "finalize must mark prefix_counts valid");
        assert!(
            hist.pending.is_empty(),
            "finalize must drain pending buffer"
        );
        assert_eq!(
            hist.pending.capacity(),
            0,
            "finalize must release pending buffer"
        );
        assert!(hist.bins.len() <= 64);

        // Verify bin invariants: strictly sorted, disjoint, cumulative sums match total_count.
        let mut running = 0u64;
        for (i, bin) in hist.bins.iter().enumerate() {
            assert!(bin.min <= bin.max);
            assert!(bin.count > 0);
            running = running.saturating_add(bin.count);
            assert_eq!(bin.cumulative_count, running);
            if i > 0 {
                assert!(hist.bins[i - 1].max < bin.min);
            }
        }
        assert_eq!(running, hist.total_count);

        // Compare binary-search sample against an unfinalized linear-scan clone across dense draws.
        let mut linear = hist.clone();
        linear.prefix_valid = false;
        let step_ns = 1_000_i128;
        let probe_u_bins = [
            0_u64,
            1,
            u64::MAX / 128,
            u64::MAX / 4,
            u64::MAX / 2,
            (u64::MAX / 4) * 3,
            u64::MAX - 1,
            u64::MAX,
        ];
        for (idx, &u_bin) in probe_u_bins.iter().enumerate() {
            let u_off = (idx as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15);
            assert_eq!(
                hist.sample(u_bin, u_off, step_ns),
                linear.sample(u_bin, u_off, step_ns),
                "binary search sample must match linear scan for u_bin={u_bin}"
            );
        }
        for i in 0..512_u64 {
            let u_bin = i.wrapping_mul(u64::MAX / 512);
            let u_off = i.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1);
            assert_eq!(
                hist.sample(u_bin, u_off, step_ns),
                linear.sample(u_bin, u_off, step_ns),
                "binary search sample must match linear scan at probe {i}"
            );
        }
    }

    #[test]
    fn bounded_histogram_preserves_bimodal_gap_and_handles_single_bin_cap() {
        // Bimodal stream: two tight clusters separated by a large gap must not merge across gap.
        let mut bimodal = BoundedHistogram::new(16);
        for i in 0..1_000_i128 {
            bimodal.observe(i * 1_000);
        }
        for i in 0..1_000_i128 {
            bimodal.observe(1_000_000_000_000 + i * 1_000);
        }
        let mut scratch = HistogramMergeScratch::default();
        bimodal.finalize_with_scratch(&mut scratch);
        assert!(bimodal.bin_count() <= 16);
        assert_eq!(bimodal.total_count(), 2_000);
        // No single bin should span across the 1e12 gap between the two modes.
        for bin in &bimodal.bins {
            assert!(
                bin.max - bin.min < 500_000_000_000,
                "bimodal clusters must not be merged across empty gap: {bin:?}"
            );
        }

        // Single-bin edge case: expands min/max in O(1) without allocating pending buffer.
        let mut single = BoundedHistogram::new(1);
        for v in [100_i128, -50, 250, 42] {
            single.observe(v);
        }
        assert_eq!(single.bin_count(), 1);
        assert_eq!(single.total_count(), 4);
        assert_eq!(single.bins[0].min, -50);
        assert_eq!(single.bins[0].max, 250);
    }

    #[test]
    fn profiler_propagates_pending_buffer_budget_error_and_releases_pending_bytes_on_finish() {
        let bin_bytes = std::mem::size_of::<HistogramBin>();
        let part_bytes =
            std::mem::size_of::<Vec<u8>>() + std::mem::size_of::<PartitionTemporalAccumulator>();
        let pending_bytes = 4 * std::mem::size_of::<i128>();
        let ts_arr: ArrayRef = Arc::new(TimestampMicrosecondArray::from(
            (0..200_i64)
                .map(|i| Some(1_735_689_600_000_000 + i * 60_000_000))
                .collect::<Vec<_>>(),
        ));

        // Exact budget for 1 partition + 2 * 4 bins without room for pending buffers must fail
        // closed with BudgetExceeded rather than falling back to a different merge algorithm.
        let bins_only_cap = part_bytes + 8 * bin_bytes;
        let tight_budget = ByteBudget::new(bins_only_cap).expect("tight budget");
        let mut tight_profiler =
            EventTimestampsProfiler::with_budget(1, 4, 4, 64, tight_budget.clone());
        let err = tight_profiler
            .observe_stage_arrays("ts", &[ts_arr.as_ref()], &[])
            .expect_err("must propagate BudgetExceeded when PendingBuffer cannot be reserved");
        assert!(matches!(
            err,
            DeidError::Core(unbak_core::Error::BudgetExceeded { .. })
        ));
        drop(tight_profiler);
        assert_eq!(tight_budget.stats().in_use, 0);

        // With room for both partition + global PendingBuffer allocations, Pass 1 succeeds and
        // finish() releases the pending buffer permit bytes while retaining partition + bin bytes.
        let full_cap = bins_only_cap + 2 * pending_bytes;
        let full_budget = ByteBudget::new(full_cap).expect("full budget");
        let mut profiler = EventTimestampsProfiler::with_budget(1, 4, 4, 64, full_budget.clone());
        profiler
            .observe_stage_arrays("ts", &[ts_arr.as_ref()], &[])
            .expect("must succeed when budget accommodates bins and pending buffers");
        assert_eq!(profiler.total_bins(), 8);
        assert_eq!(profiler.reserved_bytes(), full_cap);
        assert_eq!(full_budget.stats().in_use, full_cap);

        let profile = profiler.finish();
        assert!(profile.global.root_histogram.prefix_valid);
        assert_eq!(profile.global.root_histogram.total_count(), 200);
        assert_eq!(
            full_budget.stats().in_use,
            bins_only_cap,
            "finish() must release PendingBuffer bytes back to ByteBudget"
        );
        drop(profile);
        assert_eq!(full_budget.stats().in_use, 0);
    }
}
