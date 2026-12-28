//! Two-pass partitioned multivariate Gaussian synthesis (`continuous`) with optional Differential
//! Privacy for numeric Arrow columns.
//!
//! Supports `Int8`, `Int16`, `Int32`, `Int64`, `UInt8`, `Float32`, `Float64`, and `Decimal128`.
//!
//! - **Pass 1 ([`ContinuousProfiler`])**: accumulates online Welford means, variances, and
//!   pairwise co-moments per partition tuple (encoded via `PartitionKeyColumn`) using strictly
//!   `O(d^2)` memory per partition for `d` linked columns without ever buffering raw rows.
//! - **Finalization ([`ContinuousProfile`])**: optionally applies Differential Privacy clipping,
//!   calibrated Laplace noise on sufficient statistics, and small-partition suppression
//!   (`total_rows < min_partition_size`), then regularizes non-positive-definite covariance
//!   matrices with minimal diagonal jitter and computes the lower-triangular Cholesky factor `L`.
//! - **Pass 2 (`sample_continuous_group_partitioned`)**: samples correlated Gaussian vectors
//!   `x = mu + L * z` using Box-Muller standard normal draws backed by either
//!   `FramedHmacPrefix` (when `consistent == true`) or `CsprngStream` (when `consistent == false`),
//!   applying `[min, max]` clamping, integer rounding, `Decimal128` scale preservation, and
//!   `preserve_nulls` semantics matching [`crate::noise`].
//! - Raw source cell values and raw partition keys are never embedded in errors, logs, or
//!   [`ContinuousProfileStats`].

use std::collections::HashMap;
use std::f64::consts::TAU;
use std::fmt;
use std::sync::Arc;

use arrow_array::builder::{Decimal128Builder, PrimitiveBuilder};
use arrow_array::types::{
    Float32Type, Float64Type, Int8Type, Int16Type, Int32Type, Int64Type, UInt8Type,
};
use arrow_array::{Array, ArrayRef, ArrowPrimitiveType, Decimal128Array, PrimitiveArray};
use arrow_schema::DataType;
use unbak_core::SecretBytes;
use unbak_policy::{
    DEFAULT_CONTINUOUS_EPSILON, DEFAULT_CONTINUOUS_MIN_PARTITION_SIZE,
    DEFAULT_MAX_CATEGORICAL_PARTITIONS, EntityType,
};
use zeroize::Zeroizing;

use crate::categorical::{PartitionKeyColumn, encode_partition_key_into};
use crate::csprng::CsprngStream;
use crate::downcast;
use crate::entity::{
    DOMAIN_CONTINUOUS, DOMAIN_CONTINUOUS_LINKED, DOMAIN_CONTINUOUS_LINKED_REF,
    DOMAIN_CONTINUOUS_REF, ENTITY_KEY_ABSENT_TAG, ENTITY_KEY_PRESENT_TAG, EntityKeyColumn,
    FramedHmacPrefix,
};
use crate::error::{DeidError, Result};

const DEFAULT_DP_CLIP_HALF_RANGE: f64 = 1_000_000.0;

/// Scrubbed pairwise correlation between two linked columns in a finalized [`ContinuousProfile`].
#[derive(Debug, Clone, PartialEq)]
pub struct ContinuousCorrelationStat {
    /// First column name.
    pub column_a: String,
    /// Second column name.
    pub column_b: String,
    /// Sample Pearson correlation coefficient in `[-1.0, 1.0]`.
    pub correlation: f64,
}

/// Scrubbed aggregate summary statistics for a finalized [`ContinuousProfile`].
///
/// Contains only counts and aggregate moments (never raw cell values or partition keys).
#[derive(Debug, Clone, PartialEq)]
pub struct ContinuousProfileStats {
    /// Number of distinct partition tuples observed in Pass 1.
    pub observed_partitions: usize,
    /// Number of partitions suppressed because `total_rows < min_partition_size` in DP mode.
    pub suppressed_partitions: usize,
    /// Row count of the largest observed partition group.
    pub largest_group_size: u64,
    /// Row count of the smallest observed partition group.
    pub smallest_group_size: u64,
    /// Per-column weighted mean across non-suppressed partitions (aligned with profiler columns).
    pub fitted_means: Vec<Option<f64>>,
    /// Per-column pooled standard deviation across non-suppressed partitions.
    pub fitted_std_devs: Vec<Option<f64>>,
    /// Pairwise Pearson correlations for linked columns (`d >= 2`).
    pub correlations: Vec<ContinuousCorrelationStat>,
}

/// Configuration for a single-column or `link_group`-linked [`ContinuousProfiler`].
#[derive(Debug, Clone)]
pub struct ContinuousProfilerConfig {
    /// Ordered column names in this group (`len == 1` for unlinked, `len >= 2` for `link_group`).
    pub columns: Vec<String>,
    /// Optional `(min, max)` bounds per column (used as clipping bounds in DP mode and clamping
    /// bounds in Pass 2).
    pub bounds: Vec<(Option<f64>, Option<f64>)>,
    /// Maximum number of distinct partition tuples tracked in Pass 1.
    pub max_partitions: usize,
    /// Enable Differential Privacy moment perturbation and small-partition suppression.
    pub differential_privacy: bool,
    /// Strictly positive finite privacy budget (`epsilon > 0.0`).
    pub epsilon: f64,
    /// Minimum partition row count required to emit synthetic values when DP is enabled.
    pub min_partition_size: usize,
}

impl ContinuousProfilerConfig {
    /// Build a univariate profiler configuration for a single numeric column.
    #[must_use]
    pub fn univariate(
        column: String,
        min: Option<f64>,
        max: Option<f64>,
        max_partitions: Option<usize>,
        differential_privacy: bool,
        epsilon: Option<f64>,
        min_partition_size: Option<usize>,
    ) -> Self {
        Self {
            columns: vec![column],
            bounds: vec![(min, max)],
            max_partitions: max_partitions.unwrap_or(DEFAULT_MAX_CATEGORICAL_PARTITIONS),
            differential_privacy,
            epsilon: epsilon.unwrap_or(DEFAULT_CONTINUOUS_EPSILON),
            min_partition_size: min_partition_size.unwrap_or(DEFAULT_CONTINUOUS_MIN_PARTITION_SIZE),
        }
    }
}

#[derive(Clone)]
struct PartitionAccumulator {
    total_rows: u64,
    col_count: Vec<u64>,
    col_mean: Vec<f64>,
    col_m2: Vec<f64>,
    pair_count: Vec<u64>,
    pair_mean_i: Vec<f64>,
    pair_mean_j: Vec<f64>,
    pair_c_ij: Vec<f64>,
}

impl PartitionAccumulator {
    fn new(dim: usize) -> Self {
        let pairs = dim.saturating_mul(dim.saturating_sub(1)) / 2;
        Self {
            total_rows: 0,
            col_count: vec![0; dim],
            col_mean: vec![0.0; dim],
            col_m2: vec![0.0; dim],
            pair_count: vec![0; pairs],
            pair_mean_i: vec![0.0; pairs],
            pair_mean_j: vec![0.0; pairs],
            pair_c_ij: vec![0.0; pairs],
        }
    }

    #[expect(clippy::cast_precision_loss)]
    fn observe_row(&mut self, values: &[Option<f64>]) {
        let dim = values.len();
        self.total_rows = self.total_rows.saturating_add(1);
        for (i, val) in values.iter().enumerate() {
            if let Some(x) = *val {
                let n = self.col_count[i].saturating_add(1);
                self.col_count[i] = n;
                let n_f = n as f64;
                let delta = x - self.col_mean[i];
                let mean = self.col_mean[i] + delta / n_f;
                self.col_mean[i] = mean;
                let delta2 = x - mean;
                self.col_m2[i] += delta * delta2;
            }
        }
        if dim > 1 {
            let mut pair_idx = 0usize;
            for i in 0..dim {
                for j in (i + 1)..dim {
                    if let (Some(xi), Some(xj)) = (values[i], values[j]) {
                        let n = self.pair_count[pair_idx].saturating_add(1);
                        self.pair_count[pair_idx] = n;
                        let n_f = n as f64;
                        let dx = xi - self.pair_mean_i[pair_idx];
                        self.pair_mean_i[pair_idx] += dx / n_f;
                        let dy = xj - self.pair_mean_j[pair_idx];
                        self.pair_mean_j[pair_idx] += dy / n_f;
                        self.pair_c_ij[pair_idx] += dx * (xj - self.pair_mean_j[pair_idx]);
                    }
                    pair_idx += 1;
                }
            }
        }
    }
}

enum NumericColumnReader<'a> {
    Int8(&'a PrimitiveArray<Int8Type>),
    Int16(&'a PrimitiveArray<Int16Type>),
    Int32(&'a PrimitiveArray<Int32Type>),
    Int64(&'a PrimitiveArray<Int64Type>),
    UInt8(&'a PrimitiveArray<UInt8Type>),
    Float32(&'a PrimitiveArray<Float32Type>),
    Float64(&'a PrimitiveArray<Float64Type>),
    Decimal128 {
        array: &'a Decimal128Array,
        inv_factor: f64,
    },
}

impl<'a> NumericColumnReader<'a> {
    fn new(column: &str, array: &'a dyn Array) -> Result<Self> {
        match array.data_type() {
            DataType::Int8 => Ok(Self::Int8(downcast::<PrimitiveArray<Int8Type>>(
                array,
                column,
                "continuous",
            )?)),
            DataType::Int16 => Ok(Self::Int16(downcast::<PrimitiveArray<Int16Type>>(
                array,
                column,
                "continuous",
            )?)),
            DataType::Int32 => Ok(Self::Int32(downcast::<PrimitiveArray<Int32Type>>(
                array,
                column,
                "continuous",
            )?)),
            DataType::Int64 => Ok(Self::Int64(downcast::<PrimitiveArray<Int64Type>>(
                array,
                column,
                "continuous",
            )?)),
            DataType::UInt8 => Ok(Self::UInt8(downcast::<PrimitiveArray<UInt8Type>>(
                array,
                column,
                "continuous",
            )?)),
            DataType::Float32 => Ok(Self::Float32(downcast::<PrimitiveArray<Float32Type>>(
                array,
                column,
                "continuous",
            )?)),
            DataType::Float64 => Ok(Self::Float64(downcast::<PrimitiveArray<Float64Type>>(
                array,
                column,
                "continuous",
            )?)),
            DataType::Decimal128(_, scale) => {
                let arr = downcast::<Decimal128Array>(array, column, "continuous")?;
                let inv_factor = 10_f64.powi(-i32::from(*scale));
                Ok(Self::Decimal128 {
                    array: arr,
                    inv_factor,
                })
            }
            other => Err(DeidError::UnsupportedType {
                column: column.to_owned(),
                operation: "continuous",
                data_type: format!("{other:?}"),
            }),
        }
    }

    #[expect(clippy::cast_precision_loss)]
    fn value_f64(&self, row: usize) -> Option<f64> {
        let v = match self {
            Self::Int8(arr) => (!arr.is_null(row)).then(|| f64::from(arr.value(row))),
            Self::Int16(arr) => (!arr.is_null(row)).then(|| f64::from(arr.value(row))),
            Self::Int32(arr) => (!arr.is_null(row)).then(|| f64::from(arr.value(row))),
            Self::Int64(arr) => (!arr.is_null(row)).then(|| arr.value(row) as f64),
            Self::UInt8(arr) => (!arr.is_null(row)).then(|| f64::from(arr.value(row))),
            Self::Float32(arr) => (!arr.is_null(row)).then(|| f64::from(arr.value(row))),
            Self::Float64(arr) => (!arr.is_null(row)).then(|| arr.value(row)),
            Self::Decimal128 { array, inv_factor } => {
                (!array.is_null(row)).then(|| (array.value(row) as f64) * inv_factor)
            }
        }?;
        v.is_finite().then_some(v)
    }
}

fn effective_dp_clip_bounds(bounds: (Option<f64>, Option<f64>)) -> (f64, f64) {
    match bounds {
        (Some(lo), Some(hi)) => (lo, hi),
        (Some(lo), None) => (lo, lo + DEFAULT_DP_CLIP_HALF_RANGE),
        (None, Some(hi)) => (hi - DEFAULT_DP_CLIP_HALF_RANGE, hi),
        (None, None) => (-DEFAULT_DP_CLIP_HALF_RANGE, DEFAULT_DP_CLIP_HALF_RANGE),
    }
}

/// Online Pass 1 profiler for [`unbak_policy::ColumnRule::Continuous`].
///
/// Uses `O(d^2)` memory per distinct partition tuple and never buffers raw source rows.
#[derive(Clone)]
pub struct ContinuousProfiler {
    config: ContinuousProfilerConfig,
    partitions: HashMap<Vec<u8>, PartitionAccumulator>,
}

impl fmt::Debug for ContinuousProfiler {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ContinuousProfiler")
            .field("columns", &self.config.columns)
            .field("max_partitions", &self.config.max_partitions)
            .field("observed_partitions", &self.partitions.len())
            .field("differential_privacy", &self.config.differential_privacy)
            .finish()
    }
}

impl ContinuousProfiler {
    /// Create a new [`ContinuousProfiler`] from the given configuration.
    #[must_use]
    pub fn new(config: ContinuousProfilerConfig) -> Self {
        Self {
            config,
            partitions: HashMap::new(),
        }
    }

    /// Observe a batch of aligned numeric arrays and optional partition-key arrays.
    ///
    /// # Errors
    /// Returns [`DeidError::UnsupportedType`] if any target array is non-numeric,
    /// [`DeidError::LengthMismatch`] if array lengths differ, or
    /// [`DeidError::ContinuousPartitionLimitExceeded`] if distinct partitions exceed
    /// `max_partitions`.
    pub fn observe_arrays_with_partitions(
        &mut self,
        arrays: &[&dyn Array],
        partition_arrays: &[&dyn Array],
    ) -> Result<()> {
        let dim = self.config.columns.len();
        if arrays.len() != dim || dim == 0 {
            return Err(DeidError::LengthMismatch {
                column: self
                    .config
                    .columns
                    .first()
                    .cloned()
                    .unwrap_or_else(|| "<continuous>".to_owned()),
                expected: dim,
                actual: arrays.len(),
            });
        }
        let num_rows = arrays[0].len();
        for (i, arr) in arrays.iter().enumerate() {
            if arr.len() != num_rows {
                return Err(DeidError::LengthMismatch {
                    column: self.config.columns[i].clone(),
                    expected: num_rows,
                    actual: arr.len(),
                });
            }
        }
        for part_arr in partition_arrays {
            if part_arr.len() != num_rows {
                return Err(DeidError::LengthMismatch {
                    column: self.config.columns[0].clone(),
                    expected: num_rows,
                    actual: part_arr.len(),
                });
            }
        }

        let readers: Vec<NumericColumnReader<'_>> = arrays
            .iter()
            .enumerate()
            .map(|(i, arr)| NumericColumnReader::new(&self.config.columns[i], *arr))
            .collect::<Result<Vec<_>>>()?;

        let part_cols: Vec<PartitionKeyColumn<'_>> = partition_arrays
            .iter()
            .map(|arr| PartitionKeyColumn::new(*arr))
            .collect::<Result<Vec<_>>>()?;

        let dp_clips: Vec<(f64, f64)> = if self.config.differential_privacy {
            self.config
                .bounds
                .iter()
                .map(|&b| effective_dp_clip_bounds(b))
                .collect()
        } else {
            Vec::new()
        };

        let mut key_buf = Vec::new();
        let mut scratch = String::new();
        let mut row_vals = vec![None; dim];

        for row in 0..num_rows {
            if part_cols.is_empty() {
                key_buf.clear();
            } else {
                encode_partition_key_into(&part_cols, row, &mut key_buf, &mut scratch)?;
            }

            if !self.partitions.contains_key(&key_buf) {
                if self.partitions.len() >= self.config.max_partitions {
                    return Err(DeidError::ContinuousPartitionLimitExceeded {
                        column: self.config.columns[0].clone(),
                        max_partitions: self.config.max_partitions,
                    });
                }
                self.partitions
                    .insert(key_buf.clone(), PartitionAccumulator::new(dim));
            }

            for i in 0..dim {
                let mut val = readers[i].value_f64(row);
                if self.config.differential_privacy
                    && let Some(v) = val
                {
                    let (lo, hi) = dp_clips[i];
                    val = Some(v.clamp(lo, hi));
                }
                row_vals[i] = val;
            }

            if let Some(acc) = self.partitions.get_mut(&key_buf) {
                acc.observe_row(&row_vals);
            }
        }

        Ok(())
    }

    /// Finalize accumulated Pass 1 sufficient statistics into an immutable [`ContinuousProfile`].
    ///
    /// Applies optional Differential Privacy perturbation and small-partition suppression,
    /// regularizes non-PSD covariance matrices with minimal diagonal jitter, and computes
    /// lower-triangular Cholesky factors `L`.
    ///
    /// # Errors
    /// Returns [`DeidError::RngFailed`] if OS CSPRNG fails while sampling DP noise.
    #[expect(clippy::cast_precision_loss, clippy::too_many_lines)]
    pub fn finish(self) -> Result<ContinuousProfile> {
        let dim = self.config.columns.len();
        let mut rng = CsprngStream::default();
        let dp_clips: Vec<(f64, f64)> = self
            .config
            .bounds
            .iter()
            .map(|&b| effective_dp_clip_bounds(b))
            .collect();

        let mut distributions = HashMap::with_capacity(self.partitions.len());
        let mut observed_partitions = 0usize;
        let mut suppressed_partitions = 0usize;
        let mut largest_group_size = 0u64;
        let mut smallest_group_size = u64::MAX;

        // Weighted aggregate accumulators across non-suppressed partitions for scrubbed preview.
        let mut agg_weight = 0.0f64;
        let mut agg_mean = vec![0.0f64; dim];
        let mut agg_second_moment = vec![0.0f64; dim * dim];

        // Sort keys deterministically before sampling DP noise.
        let mut entries: Vec<(Vec<u8>, PartitionAccumulator)> =
            self.partitions.into_iter().collect();
        entries.sort_by(|a, b| a.0.cmp(&b.0));

        let num_cov_entries = dim.saturating_mul(dim.saturating_add(1)) / 2;
        let eps_mean = (self.config.epsilon * 0.5) / (dim.max(1) as f64);
        let eps_cov = (self.config.epsilon * 0.5) / (num_cov_entries.max(1) as f64);

        for (key, acc) in entries {
            observed_partitions += 1;
            largest_group_size = largest_group_size.max(acc.total_rows);
            smallest_group_size = smallest_group_size.min(acc.total_rows);

            if self.config.differential_privacy
                && acc.total_rows < (self.config.min_partition_size as u64)
            {
                suppressed_partitions += 1;
                distributions.insert(key, PartitionDistribution::suppressed(dim));
                continue;
            }

            let mut means = acc.col_mean.clone();
            let mut cov = vec![0.0f64; dim * dim];
            for i in 0..dim {
                if acc.col_count[i] > 1 {
                    cov[i * dim + i] = (acc.col_m2[i] / ((acc.col_count[i] - 1) as f64)).max(0.0);
                }
            }
            if dim > 1 {
                let mut pair_idx = 0usize;
                for i in 0..dim {
                    for j in (i + 1)..dim {
                        if acc.pair_count[pair_idx] > 1 {
                            let c =
                                acc.pair_c_ij[pair_idx] / ((acc.pair_count[pair_idx] - 1) as f64);
                            cov[i * dim + j] = c;
                            cov[j * dim + i] = c;
                        }
                        pair_idx += 1;
                    }
                }
            }

            if self.config.differential_privacy {
                let col_label = self.config.columns[0].as_str();
                for i in 0..dim {
                    let (lo, hi) = dp_clips[i];
                    let delta = (hi - lo).max(0.0);
                    if acc.col_count[i] > 0 && delta > 0.0 {
                        let scale = delta / ((acc.col_count[i] as f64) * eps_mean);
                        let noise = sample_laplace(col_label, scale, &mut rng)?;
                        means[i] = (means[i] + noise).clamp(lo, hi);
                    }
                    if acc.col_count[i] > 1 && delta > 0.0 {
                        let scale = (delta * delta) / ((acc.col_count[i] as f64) * eps_cov);
                        let noise = sample_laplace(col_label, scale, &mut rng)?;
                        cov[i * dim + i] = (cov[i * dim + i] + noise).max(0.0);
                    }
                }
                if dim > 1 {
                    let mut pair_idx = 0usize;
                    for i in 0..dim {
                        let delta_i = (dp_clips[i].1 - dp_clips[i].0).max(0.0);
                        for j in (i + 1)..dim {
                            let delta_j = (dp_clips[j].1 - dp_clips[j].0).max(0.0);
                            if acc.pair_count[pair_idx] > 1 && delta_i > 0.0 && delta_j > 0.0 {
                                let scale = (delta_i * delta_j)
                                    / ((acc.pair_count[pair_idx] as f64) * eps_cov);
                                let noise = sample_laplace(col_label, scale, &mut rng)?;
                                let max_cov = (cov[i * dim + i] * cov[j * dim + j]).sqrt();
                                let c = (cov[i * dim + j] + noise).clamp(-max_cov, max_cov);
                                cov[i * dim + j] = c;
                                cov[j * dim + i] = c;
                            }
                            pair_idx += 1;
                        }
                    }
                }
            }

            let cholesky = cholesky_with_psd_regularization(&cov, dim);
            let has_data: Vec<bool> = acc.col_count.iter().map(|&c| c > 0).collect();

            // Accumulate scrubbed aggregate stats across non-suppressed partitions.
            let w = acc.total_rows as f64;
            if w > 0.0 && has_data.iter().any(|&h| h) {
                agg_weight += w;
                for i in 0..dim {
                    agg_mean[i] += w * means[i];
                    for j in 0..dim {
                        agg_second_moment[i * dim + j] +=
                            w * (cov[i * dim + j] + means[i] * means[j]);
                    }
                }
            }

            distributions.insert(
                key,
                PartitionDistribution {
                    suppressed: false,
                    has_data,
                    means,
                    cholesky,
                },
            );
        }

        if observed_partitions == 0 {
            smallest_group_size = 0;
        }

        let mut fitted_means = vec![None; dim];
        let mut fitted_std_devs = vec![None; dim];
        let mut correlations = Vec::new();

        if agg_weight > 0.0 {
            for i in 0..dim {
                agg_mean[i] /= agg_weight;
                fitted_means[i] = Some(agg_mean[i]);
            }
            let mut pooled_vars = vec![0.0f64; dim];
            for i in 0..dim {
                let var = (agg_second_moment[i * dim + i] / agg_weight - agg_mean[i] * agg_mean[i])
                    .max(0.0);
                pooled_vars[i] = var;
                fitted_std_devs[i] = Some(var.sqrt());
            }
            if dim > 1 {
                for i in 0..dim {
                    for j in (i + 1)..dim {
                        let denom = (pooled_vars[i] * pooled_vars[j]).sqrt();
                        let r = if denom > 0.0 {
                            let cov_ij = agg_second_moment[i * dim + j] / agg_weight
                                - agg_mean[i] * agg_mean[j];
                            (cov_ij / denom).clamp(-1.0, 1.0)
                        } else {
                            0.0
                        };
                        correlations.push(ContinuousCorrelationStat {
                            column_a: self.config.columns[i].clone(),
                            column_b: self.config.columns[j].clone(),
                            correlation: r,
                        });
                    }
                }
            }
        }

        Ok(ContinuousProfile {
            columns: self.config.columns,
            distributions,
            stats: ContinuousProfileStats {
                observed_partitions,
                suppressed_partitions,
                largest_group_size,
                smallest_group_size,
                fitted_means,
                fitted_std_devs,
                correlations,
            },
        })
    }
}

#[derive(Clone)]
struct PartitionDistribution {
    suppressed: bool,
    has_data: Vec<bool>,
    means: Vec<f64>,
    /// Row-major `dim x dim` lower-triangular Cholesky factor `L` (`L * L^T ≈ Sigma`).
    cholesky: Vec<f64>,
}

impl PartitionDistribution {
    fn suppressed(dim: usize) -> Self {
        Self {
            suppressed: true,
            has_data: vec![false; dim],
            means: vec![0.0; dim],
            cholesky: vec![0.0; dim * dim],
        }
    }
}

/// Immutable finalized Pass 1 distribution profile used during Pass 2 synthesis.
#[derive(Clone)]
pub struct ContinuousProfile {
    columns: Vec<String>,
    distributions: HashMap<Vec<u8>, PartitionDistribution>,
    stats: ContinuousProfileStats,
}

impl fmt::Debug for ContinuousProfile {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ContinuousProfile")
            .field("columns", &self.columns)
            .field("stats", &self.stats)
            .finish_non_exhaustive()
    }
}

impl ContinuousProfile {
    /// Return scrubbed aggregate summary statistics (zero raw values or partition keys).
    #[must_use]
    pub fn stats(&self) -> &ContinuousProfileStats {
        &self.stats
    }

    /// Return the ordered column names covered by this profile.
    #[must_use]
    pub fn columns(&self) -> &[String] {
        &self.columns
    }
}

/// Compute lower-triangular Cholesky factor `L` such that `L * L^T = Sigma + lambda * I`
/// with minimal non-negative diagonal jitter `lambda` when `Sigma` is not positive semi-definite.
fn cholesky_with_psd_regularization(cov: &[f64], dim: usize) -> Vec<f64> {
    if dim == 0 {
        return Vec::new();
    }
    let mut base = vec![0.0f64; dim * dim];
    let mut max_diag = 0.0f64;
    for i in 0..dim {
        let diag = cov[i * dim + i].max(0.0);
        base[i * dim + i] = diag;
        max_diag = max_diag.max(diag);
        for j in (i + 1)..dim {
            let sym = f64::midpoint(cov[i * dim + j], cov[j * dim + i]);
            base[i * dim + j] = sym;
            base[j * dim + i] = sym;
        }
    }

    if let Some(l) = try_cholesky(&base, dim) {
        return l;
    }

    let mut jitter = (max_diag * 1e-9).max(1e-12);
    for _ in 0..64 {
        let mut reg = base.clone();
        for i in 0..dim {
            reg[i * dim + i] += jitter;
        }
        if let Some(l) = try_cholesky(&reg, dim) {
            return l;
        }
        jitter *= 2.0;
    }

    // Fallback: independent diagonal standard deviations.
    let mut diag_l = vec![0.0f64; dim * dim];
    for i in 0..dim {
        diag_l[i * dim + i] = base[i * dim + i].sqrt();
    }
    diag_l
}

fn try_cholesky(mat: &[f64], dim: usize) -> Option<Vec<f64>> {
    let mut l = vec![0.0f64; dim * dim];
    for i in 0..dim {
        for j in 0..=i {
            let mut sum = mat[i * dim + j];
            for k in 0..j {
                sum -= l[i * dim + k] * l[j * dim + k];
            }
            if i == j {
                if sum < -1e-12 {
                    return None;
                }
                if sum <= 0.0 {
                    l[i * dim + j] = 0.0;
                } else {
                    l[i * dim + j] = sum.sqrt();
                }
            } else {
                let diag = l[j * dim + j];
                if diag == 0.0 {
                    if sum.abs() > 1e-12 {
                        return None;
                    }
                    l[i * dim + j] = 0.0;
                } else {
                    l[i * dim + j] = sum / diag;
                }
            }
        }
    }
    Some(l)
}

/// Map a `u64` uniformly to `(0.0, 1.0]` using the top 53 bits so `ln(u)` is always finite.
#[expect(clippy::cast_precision_loss)]
fn u64_to_unit_open_zero(bits: u64) -> f64 {
    let top53 = bits >> 11;
    ((top53 as f64) + 1.0) / ((1_u64 << 53) as f64)
}

/// Sample a Laplace(0, scale) variate from a single CSPRNG draw.
fn sample_laplace(column: &str, scale: f64, rng: &mut CsprngStream) -> Result<f64> {
    if !scale.is_finite() || scale <= 0.0 {
        return Ok(0.0);
    }
    let bits = rng.next_u64(column, "continuous_dp")?;
    let sign = if (bits & 1) == 0 { 1.0 } else { -1.0 };
    let u = u64_to_unit_open_zero(bits);
    Ok(-scale * sign * u.ln())
}

/// Precompiled HMAC-SHA256 prefix for keyed deterministic `ColumnRule::Continuous` sampling.
pub(crate) enum CompiledContinuousPrefixes {
    Keyed {
        present_prefix: FramedHmacPrefix,
        absent_prefix: FramedHmacPrefix,
    },
}

impl fmt::Debug for CompiledContinuousPrefixes {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("CompiledContinuousPrefixes(<redacted>)")
    }
}

impl CompiledContinuousPrefixes {
    #[must_use]
    pub(crate) fn compile(
        group_or_column: &str,
        entity_type: &EntityType,
        key: &SecretBytes,
        linked: bool,
        cross_column: bool,
    ) -> Self {
        let domain = match (linked, cross_column) {
            (false, false) => DOMAIN_CONTINUOUS,
            (false, true) => DOMAIN_CONTINUOUS_REF,
            (true, false) => DOMAIN_CONTINUOUS_LINKED,
            (true, true) => DOMAIN_CONTINUOUS_LINKED_REF,
        };
        let base = FramedHmacPrefix::new(key, domain)
            .with_part(entity_type.domain_tag().as_bytes())
            .with_part(group_or_column.as_bytes());
        let present_prefix = base.with_part(ENTITY_KEY_PRESENT_TAG);
        let absent_prefix = base.with_part(ENTITY_KEY_ABSENT_TAG);
        Self::Keyed {
            present_prefix,
            absent_prefix,
        }
    }

    fn draw_standard_normals(&self, entity_key: Option<&str>, dim: usize, out_z: &mut [f64]) {
        let Self::Keyed {
            present_prefix,
            absent_prefix,
        } = self;
        let mut idx = 0usize;
        let mut block: u32 = 0;
        while idx < dim {
            let block_bytes = block.to_be_bytes();
            let digest = Zeroizing::new(match entity_key {
                Some(k) => present_prefix.finalize_with(&[k.as_bytes(), &block_bytes]),
                None => absent_prefix.finalize_with(&[&block_bytes]),
            });
            let b0 = u64::from_be_bytes([
                digest[0], digest[1], digest[2], digest[3], digest[4], digest[5], digest[6],
                digest[7],
            ]);
            let b1 = u64::from_be_bytes([
                digest[8], digest[9], digest[10], digest[11], digest[12], digest[13], digest[14],
                digest[15],
            ]);
            let (z0, z1) = box_muller(b0, b1);
            out_z[idx] = z0;
            if idx + 1 < dim {
                out_z[idx + 1] = z1;
            }
            idx += 2;
            block = block.wrapping_add(1);
        }
    }
}

fn box_muller(b0: u64, b1: u64) -> (f64, f64) {
    let u1 = u64_to_unit_open_zero(b0);
    let u2 = u64_to_unit_open_zero(b1);
    let r = (-2.0 * u1.ln()).sqrt();
    let theta = TAU * u2;
    (r * theta.cos(), r * theta.sin())
}

fn draw_standard_normals_csprng(
    column: &str,
    dim: usize,
    rng: &mut CsprngStream,
    out_z: &mut [f64],
) -> Result<()> {
    let mut idx = 0usize;
    while idx < dim {
        let b0 = rng.next_u64(column, "continuous")?;
        let b1 = rng.next_u64(column, "continuous")?;
        let (z0, z1) = box_muller(b0, b1);
        out_z[idx] = z0;
        if idx + 1 < dim {
            out_z[idx + 1] = z1;
        }
        idx += 2;
    }
    Ok(())
}

/// Pass 2 synthesis for a univariate or `link_group`-linked group of `Continuous` columns.
///
/// Returns one Arrow [`ArrayRef`] per column in `profile.columns()`, preserving each column's
/// Arrow numeric data type, `[min, max]` clamping, `Decimal128` scale, and `preserve_nulls`
/// behavior.
///
/// # Errors
/// Returns [`DeidError`] on unsupported Arrow types, length mismatches, or CSPRNG failure.
#[expect(clippy::too_many_arguments, clippy::too_many_lines)]
pub(crate) fn sample_continuous_group_partitioned(
    group_label: &str,
    source_arrays: &[&dyn Array],
    profile: &ContinuousProfile,
    partition_arrays: &[&dyn Array],
    bounds: &[(Option<f64>, Option<f64>)],
    preserve_nulls: &[bool],
    entity_type: &EntityType,
    entity_keys: Option<&EntityKeyColumn<'_>>,
    key: Option<&SecretBytes>,
    linked: bool,
    cross_column: bool,
    row_indices: Option<&[usize]>,
    precompiled: Option<&CompiledContinuousPrefixes>,
    rng: &mut CsprngStream,
) -> Result<Vec<ArrayRef>> {
    let dim = profile.columns.len();
    if source_arrays.len() != dim || bounds.len() != dim || preserve_nulls.len() != dim || dim == 0
    {
        return Err(DeidError::LengthMismatch {
            column: group_label.to_owned(),
            expected: dim,
            actual: source_arrays.len(),
        });
    }
    let num_rows = source_arrays[0].len();
    for (i, arr) in source_arrays.iter().enumerate() {
        if arr.len() != num_rows {
            return Err(DeidError::LengthMismatch {
                column: profile.columns[i].clone(),
                expected: num_rows,
                actual: arr.len(),
            });
        }
    }
    for part_arr in partition_arrays {
        if part_arr.len() != num_rows {
            return Err(DeidError::LengthMismatch {
                column: group_label.to_owned(),
                expected: num_rows,
                actual: part_arr.len(),
            });
        }
    }

    let owned_prefix;
    let active_prefix: Option<&CompiledContinuousPrefixes> = if let Some(p) = precompiled {
        Some(p)
    } else if let Some(secret) = key {
        owned_prefix = CompiledContinuousPrefixes::compile(
            group_label,
            entity_type,
            secret,
            linked,
            cross_column,
        );
        Some(&owned_prefix)
    } else {
        None
    };

    let part_cols: Vec<PartitionKeyColumn<'_>> = partition_arrays
        .iter()
        .map(|arr| PartitionKeyColumn::new(*arr))
        .collect::<Result<Vec<_>>>()?;

    let mut per_col_values: Vec<Vec<Option<f64>>> =
        (0..dim).map(|_| Vec::with_capacity(num_rows)).collect();
    let mut key_buf = Vec::new();
    let mut scratch = String::new();
    let mut z = vec![0.0f64; dim];

    for row in 0..num_rows {
        if part_cols.is_empty() {
            key_buf.clear();
        } else {
            encode_partition_key_into(&part_cols, row, &mut key_buf, &mut scratch)?;
        }

        let Some(dist) = profile.distributions.get(&key_buf) else {
            for col_vals in &mut per_col_values {
                col_vals.push(None);
            }
            continue;
        };

        if dist.suppressed {
            for col_vals in &mut per_col_values {
                col_vals.push(None);
            }
            continue;
        }

        if let Some(prefix) = active_prefix {
            let key_row = row_indices.map_or(row, |indices| indices[row]);
            let ent_key = entity_keys.and_then(|cols| cols.get(key_row));
            prefix.draw_standard_normals(ent_key, dim, &mut z);
        } else {
            draw_standard_normals_csprng(group_label, dim, rng, &mut z)?;
        }

        for i in 0..dim {
            if !dist.has_data[i] || (preserve_nulls[i] && source_arrays[i].is_null(row)) {
                per_col_values[i].push(None);
                continue;
            }
            let mut val = dist.means[i];
            let row_offset = i * dim;
            for j in 0..=i {
                val += dist.cholesky[row_offset + j] * z[j];
            }
            if !val.is_finite() {
                val = dist.means[i];
            }
            let (lo, hi) = bounds[i];
            if let Some(min_v) = lo
                && val < min_v
            {
                val = min_v;
            }
            if let Some(max_v) = hi
                && val > max_v
            {
                val = max_v;
            }
            if val == 0.0 {
                val = 0.0;
            }
            per_col_values[i].push(Some(val));
        }
    }

    let mut outputs = Vec::with_capacity(dim);
    for i in 0..dim {
        outputs.push(build_numeric_array(
            &profile.columns[i],
            source_arrays[i].data_type(),
            &per_col_values[i],
        )?);
    }
    Ok(outputs)
}

/// Public helper for Pass 2 univariate or multivariate continuous sampling (used by server preview
/// and integration tests).
///
/// # Errors
/// Returns [`DeidError`] on unsupported Arrow types, length mismatches, or CSPRNG failure.
#[expect(clippy::too_many_arguments)]
pub fn continuous_arrays_partitioned(
    group_label: &str,
    source_arrays: &[&dyn Array],
    profile: &ContinuousProfile,
    partition_arrays: &[&dyn Array],
    bounds: &[(Option<f64>, Option<f64>)],
    preserve_nulls: &[bool],
    entity_type: &EntityType,
    entity_keys: Option<&[Option<unbak_core::Sensitive<String>>]>,
    key: Option<&SecretBytes>,
) -> Result<Vec<ArrayRef>> {
    let owned_key_col = entity_keys.map(EntityKeyColumn::from_slice);
    let mut rng = CsprngStream::default();
    sample_continuous_group_partitioned(
        group_label,
        source_arrays,
        profile,
        partition_arrays,
        bounds,
        preserve_nulls,
        entity_type,
        owned_key_col.as_ref(),
        key,
        profile.columns.len() > 1,
        false,
        None,
        None,
        &mut rng,
    )
}

fn build_numeric_array(
    column: &str,
    data_type: &DataType,
    values: &[Option<f64>],
) -> Result<ArrayRef> {
    match data_type {
        DataType::Int8 => Ok(build_primitive::<Int8Type>(values, clamp_to_i8)),
        DataType::Int16 => Ok(build_primitive::<Int16Type>(values, clamp_to_i16)),
        DataType::Int32 => Ok(build_primitive::<Int32Type>(values, clamp_to_i32)),
        DataType::Int64 => Ok(build_primitive::<Int64Type>(values, clamp_to_i64)),
        DataType::UInt8 => Ok(build_primitive::<UInt8Type>(values, clamp_to_u8)),
        DataType::Float32 => Ok(build_primitive::<Float32Type>(values, clamp_to_f32)),
        DataType::Float64 => Ok(build_primitive::<Float64Type>(values, |v| v)),
        DataType::Decimal128(precision, scale) => Ok(build_decimal128(values, *precision, *scale)),
        other => Err(DeidError::UnsupportedType {
            column: column.to_owned(),
            operation: "continuous",
            data_type: format!("{other:?}"),
        }),
    }
}

fn build_primitive<T: ArrowPrimitiveType>(
    values: &[Option<f64>],
    convert: fn(f64) -> T::Native,
) -> ArrayRef {
    let mut builder = PrimitiveBuilder::<T>::with_capacity(values.len());
    for v in values {
        match *v {
            Some(x) => builder.append_value(convert(x)),
            None => builder.append_null(),
        }
    }
    Arc::new(builder.finish())
}

#[expect(clippy::cast_precision_loss, clippy::cast_possible_truncation)]
fn build_decimal128(values: &[Option<f64>], precision: u8, scale: i8) -> ArrayRef {
    let factor = 10_f64.powi(i32::from(scale));
    let max_abs = 10_i128
        .checked_pow(u32::from(precision))
        .map_or(i128::MAX, |p| p - 1);
    let max_f = max_abs as f64;
    let mut builder = Decimal128Builder::with_capacity(values.len())
        .with_data_type(DataType::Decimal128(precision, scale));
    for v in values {
        match *v {
            Some(x) => {
                let scaled = (x * factor).round();
                let raw = if scaled >= max_f {
                    max_abs
                } else if scaled <= -max_f {
                    -max_abs
                } else {
                    (scaled as i128).clamp(-max_abs, max_abs)
                };
                builder.append_value(raw);
            }
            None => builder.append_null(),
        }
    }
    Arc::new(builder.finish())
}

#[expect(clippy::cast_possible_truncation)]
fn clamp_to_i8(v: f64) -> i8 {
    let r = v.round();
    if r >= f64::from(i8::MAX) {
        i8::MAX
    } else if r <= f64::from(i8::MIN) {
        i8::MIN
    } else {
        r as i8
    }
}

#[expect(clippy::cast_possible_truncation)]
fn clamp_to_i16(v: f64) -> i16 {
    let r = v.round();
    if r >= f64::from(i16::MAX) {
        i16::MAX
    } else if r <= f64::from(i16::MIN) {
        i16::MIN
    } else {
        r as i16
    }
}

#[expect(clippy::cast_possible_truncation)]
fn clamp_to_i32(v: f64) -> i32 {
    let r = v.round();
    if r >= f64::from(i32::MAX) {
        i32::MAX
    } else if r <= f64::from(i32::MIN) {
        i32::MIN
    } else {
        r as i32
    }
}

#[expect(clippy::cast_possible_truncation, clippy::cast_precision_loss)]
fn clamp_to_i64(v: f64) -> i64 {
    let r = v.round();
    if r >= (i64::MAX as f64) {
        i64::MAX
    } else if r <= (i64::MIN as f64) {
        i64::MIN
    } else {
        r as i64
    }
}

#[expect(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
fn clamp_to_u8(v: f64) -> u8 {
    let r = v.round();
    if r >= f64::from(u8::MAX) {
        u8::MAX
    } else if r <= 0.0 {
        0
    } else {
        r as u8
    }
}

#[expect(clippy::cast_possible_truncation)]
fn clamp_to_f32(v: f64) -> f32 {
    v.clamp(f64::from(f32::MIN), f64::from(f32::MAX)) as f32
}

#[cfg(test)]
mod tests {
    use super::*;
    use arrow_array::{Float64Array, Int32Array, StringArray};

    #[test]
    fn cholesky_regularizes_collinear_and_non_psd_matrices() {
        // Perfectly collinear 2x2 matrix (rank 1).
        let collinear = [4.0, 4.0, 4.0, 4.0];
        let l = cholesky_with_psd_regularization(&collinear, 2);
        assert!(l.iter().all(|v| v.is_finite()));
        assert!((l[0] - 2.0).abs() < 1e-6);
        assert!((l[2] - 2.0).abs() < 1e-6);

        // Non-PSD matrix (correlation > 1 from DP noise).
        let non_psd = [1.0, 1.5, 1.5, 1.0];
        let l2 = cholesky_with_psd_regularization(&non_psd, 2);
        assert!(l2.iter().all(|v| v.is_finite()));
        assert!(l2[0] > 0.0);
        assert!(l2[3] > 0.0);
    }

    #[test]
    fn profiler_recovers_mean_variance_and_correlation_across_batches() {
        let mut profiler = ContinuousProfiler::new(ContinuousProfilerConfig {
            columns: vec!["salary".to_owned(), "bonus".to_owned()],
            bounds: vec![(None, None), (None, None)],
            max_partitions: 16,
            differential_privacy: false,
            epsilon: 1.0,
            min_partition_size: 25,
        });

        let x1: ArrayRef = Arc::new(Float64Array::from(vec![
            Some(100.0),
            Some(120.0),
            Some(140.0),
            None,
        ]));
        let y1: ArrayRef = Arc::new(Float64Array::from(vec![
            Some(10.0),
            Some(12.0),
            Some(14.0),
            Some(15.0),
        ]));
        let x2: ArrayRef = Arc::new(Float64Array::from(vec![Some(160.0), Some(180.0)]));
        let y2: ArrayRef = Arc::new(Float64Array::from(vec![Some(16.0), Some(18.0)]));

        profiler
            .observe_arrays_with_partitions(&[x1.as_ref(), y1.as_ref()], &[])
            .unwrap();
        profiler
            .observe_arrays_with_partitions(&[x2.as_ref(), y2.as_ref()], &[])
            .unwrap();

        let profile = profiler.finish().unwrap();
        let stats = profile.stats();
        assert_eq!(stats.observed_partitions, 1);
        assert_eq!(stats.suppressed_partitions, 0);
        assert!((stats.fitted_means[0].unwrap() - 140.0).abs() < 1e-9);
        assert_eq!(stats.correlations.len(), 1);
        assert!((stats.correlations[0].correlation - 1.0).abs() < 1e-9);
    }

    #[test]
    fn dp_mode_suppresses_small_partitions_and_preserves_large_partitions() {
        let mut profiler = ContinuousProfiler::new(ContinuousProfilerConfig {
            columns: vec!["score".to_owned()],
            bounds: vec![(Some(0.0), Some(100.0))],
            max_partitions: 16,
            differential_privacy: true,
            epsilon: 2.0,
            min_partition_size: 10,
        });

        let mut vals = Vec::new();
        let mut parts = Vec::new();
        for i in 0..20 {
            vals.push(Some(50 + (i % 5)));
            parts.push("large");
        }
        for i in 0..3 {
            vals.push(Some(90 + i));
            parts.push("small");
        }
        let arr: ArrayRef = Arc::new(Int32Array::from(vals));
        let part_arr: ArrayRef = Arc::new(StringArray::from(parts));
        profiler
            .observe_arrays_with_partitions(&[arr.as_ref()], &[part_arr.as_ref()])
            .unwrap();

        let profile = profiler.finish().unwrap();
        assert_eq!(profile.stats().observed_partitions, 2);
        assert_eq!(profile.stats().suppressed_partitions, 1);

        let out = continuous_arrays_partitioned(
            "score",
            &[arr.as_ref()],
            &profile,
            &[part_arr.as_ref()],
            &[(Some(0.0), Some(100.0))],
            &[true],
            &EntityType::Patient,
            None,
            None,
        )
        .unwrap();
        let out_i32 = out[0].as_any().downcast_ref::<Int32Array>().unwrap();
        // Large partition rows are synthesized; small partition rows are suppressed (NULL).
        for row in 0..20 {
            assert!(!out_i32.is_null(row));
            let v = out_i32.value(row);
            assert!((0..=100).contains(&v));
        }
        for row in 20..23 {
            assert!(out_i32.is_null(row));
        }
    }
}
