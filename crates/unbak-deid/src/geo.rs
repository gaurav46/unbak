//! Two-pass density-aware geographic coordinate generator (`geo`) with paired `(lat, lon)` linking.
//!
//! - **Pass 1 ([`GeoProfiler`])**: counts non-null finite `(lat, lon)` pairs per `grid_size_km` x
//!   `grid_size_km` global grid cell while charging every cell allocation against a [`ByteBudget`].
//! - **Pass 2 ([`geo_pair_arrays`])**: resamples each coordinate pair uniformly inside its own cell
//!   when `count >= min_cell_count`, or from the nearest qualifying cell (by Haversine distance
//!   between cell centers) when sparse.
//!
//! Coordinates are clamped to `[-90.0, 90.0]` for latitude and wrapped into `[-180.0, 180.0]` for
//! longitude across the antimeridian. If zero cells qualify, execution returns
//! [`DeidError::GeoNoQualifyingCells`] rather than emitting raw coordinates.

use std::collections::HashMap;
use std::sync::Arc;

use arrow_array::builder::{Decimal128Builder, Float32Builder, Float64Builder};
use arrow_array::{Array, ArrayRef, Decimal128Array, Float32Array, Float64Array};
use arrow_schema::DataType;
use unbak_core::{BudgetPermit, ByteBudget, SecretBytes, Sensitive};
use unbak_policy::EntityType;
use zeroize::Zeroizing;

use crate::csprng::CsprngStream;
use crate::downcast;
use crate::entity::{
    DOMAIN_GEO, DOMAIN_GEO_REF, ENTITY_KEY_ABSENT_TAG, ENTITY_KEY_PRESENT_TAG, EntityKeyColumn,
    FramedHmacPrefix,
};
use crate::error::{DeidError, Result};

/// Approximate kilometers per degree of latitude on WGS-84.
const KM_PER_DEGREE_LAT: f64 = 111.32;

/// Mean Earth radius in kilometers for Haversine great-circle distance.
const EARTH_RADIUS_KM: f64 = 6_371.008_8;

/// Conservative byte accounting per distinct [`GeoCellKey`] entry in [`GeoProfiler`] (covers both
/// Pass 1 `HashMap` storage and Pass 2 retained [`GeoProfile`] qualifying cell + weight entries).
const ESTIMATED_CELL_ENTRY_BYTES: usize = 80;

/// Default [`ByteBudget`] capacity (`16 MiB`) bounding Pass 1 [`GeoProfiler`] state when no
/// external worker budget is supplied.
pub const DEFAULT_GEO_PROFILER_BUDGET_BYTES: usize = 16 * 1024 * 1024;

#[expect(
    clippy::expect_used,
    reason = "DEFAULT_GEO_PROFILER_BUDGET_BYTES (16 MiB) is strictly below MAX_BUDGET_CAPACITY (u32::MAX)"
)]
pub(crate) fn default_geo_profiler_budget() -> ByteBudget {
    ByteBudget::new(DEFAULT_GEO_PROFILER_BUDGET_BYTES)
        .expect("default geo profiler budget fits in u32::MAX")
}

/// Clamp latitude into `[-90.0, 90.0]`.
#[must_use]
pub const fn clamp_latitude(lat: f64) -> f64 {
    lat.clamp(-90.0, 90.0)
}

/// Wrap longitude into `[-180.0, 180.0]` across the antimeridian.
#[must_use]
pub fn wrap_longitude(lon: f64) -> f64 {
    let mut wrapped = (lon + 180.0).rem_euclid(360.0) - 180.0;
    if (wrapped + 180.0).abs() <= f64::EPSILON && lon > 0.0 {
        wrapped = 180.0;
    }
    wrapped
}

/// Great-circle Haversine distance in kilometers between two `(lat, lon)` degree pairs.
#[must_use]
pub fn haversine_km(lat1: f64, lon1: f64, lat2: f64, lon2: f64) -> f64 {
    let r1 = clamp_latitude(lat1).to_radians();
    let r2 = clamp_latitude(lat2).to_radians();
    let d_lat = (clamp_latitude(lat2) - clamp_latitude(lat1)).to_radians();
    let d_lon = (wrap_longitude(lon2) - wrap_longitude(lon1)).to_radians();
    let a = (d_lat * 0.5).sin().powi(2) + r1.cos() * r2.cos() * (d_lon * 0.5).sin().powi(2);
    let c = 2.0 * a.clamp(0.0, 1.0).sqrt().asin();
    EARTH_RADIUS_KM * c
}

/// Discrete global grid cell index `(lat_idx, lon_idx)`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct GeoCellKey {
    /// Latitude band index (`0..=max_lat_idx`).
    pub lat_idx: i32,
    /// Longitude bin index within the latitude band (`0..=max_lon_idx`).
    pub lon_idx: i32,
}

/// Geographic bounding box and center of a single grid cell.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct GeoCellBounds {
    /// Southern latitude bound in `[-90.0, 90.0]`.
    pub lat_min: f64,
    /// Northern latitude bound in `[-90.0, 90.0]`.
    pub lat_max: f64,
    /// Western longitude bound in `[-180.0, 180.0]`.
    pub lon_min: f64,
    /// Eastern longitude bound in `[-180.0, 180.0]`.
    pub lon_max: f64,
    /// Center latitude.
    pub center_lat: f64,
    /// Center longitude.
    pub center_lon: f64,
}

#[inline]
fn lat_step_deg(grid_size_km: f64) -> f64 {
    (grid_size_km / KM_PER_DEGREE_LAT).clamp(1e-6, 180.0)
}

#[inline]
fn lon_step_deg(grid_size_km: f64, center_lat: f64) -> f64 {
    let cos_lat = center_lat.to_radians().cos().abs().max(0.01);
    (grid_size_km / (KM_PER_DEGREE_LAT * cos_lat)).clamp(1e-6, 360.0)
}

/// Maps a `(lat, lon)` coordinate pair into its discrete spatial grid cell key for `grid_size_km`.
#[expect(
    clippy::cast_possible_truncation,
    reason = "grid cell indices for grid_size_km >= 0.01 km fit comfortably inside i32"
)]
#[must_use]
pub fn cell_key_for_point(lat: f64, lon: f64, grid_size_km: f64) -> GeoCellKey {
    let clamped_lat = clamp_latitude(lat);
    let wrapped_lon = wrap_longitude(lon);

    let d_lat = lat_step_deg(grid_size_km);
    let max_lat_idx = ((180.0 / d_lat).ceil() as i32 - 1).max(0);
    let lat_idx = (((clamped_lat + 90.0) / d_lat).floor() as i32).clamp(0, max_lat_idx);

    let lat_min = (-90.0 + f64::from(lat_idx) * d_lat).clamp(-90.0, 90.0);
    let lat_max = (-90.0 + f64::from(lat_idx + 1) * d_lat).clamp(-90.0, 90.0);
    let center_lat = f64::midpoint(lat_min, lat_max);

    let d_lon = lon_step_deg(grid_size_km, center_lat);
    let max_lon_idx = ((360.0 / d_lon).ceil() as i32 - 1).max(0);
    let lon_idx = (((wrapped_lon + 180.0) / d_lon).floor() as i32).clamp(0, max_lon_idx);

    GeoCellKey { lat_idx, lon_idx }
}

/// Compute exact geographic bounds and center point for `key` at `grid_size_km`.
#[must_use]
pub fn cell_bounds(key: GeoCellKey, grid_size_km: f64) -> GeoCellBounds {
    let d_lat = lat_step_deg(grid_size_km);
    let lat_min = (-90.0 + f64::from(key.lat_idx) * d_lat).clamp(-90.0, 90.0);
    let lat_max = (-90.0 + f64::from(key.lat_idx + 1) * d_lat).clamp(-90.0, 90.0);
    let center_lat = f64::midpoint(lat_min, lat_max);

    let d_lon = lon_step_deg(grid_size_km, center_lat);
    let lon_min = (-180.0 + f64::from(key.lon_idx) * d_lon).clamp(-180.0, 180.0);
    let lon_max = (lon_min + d_lon).clamp(-180.0, 180.0);
    let center_lon = wrap_longitude(f64::midpoint(lon_min, lon_max));

    GeoCellBounds {
        lat_min,
        lat_max,
        lon_min,
        lon_max,
        center_lat,
        center_lon,
    }
}

/// Supported numeric Arrow representations for geographic coordinate columns.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum GeoCoordType {
    Float32,
    Float64,
    Decimal128 { precision: u8, scale: i8 },
}

impl GeoCoordType {
    fn from_data_type(column: &str, dt: &DataType) -> Result<Self> {
        match dt {
            DataType::Float32 => Ok(Self::Float32),
            DataType::Float64 => Ok(Self::Float64),
            DataType::Decimal128(precision, scale) => Ok(Self::Decimal128 {
                precision: *precision,
                scale: *scale,
            }),
            other => Err(DeidError::UnsupportedType {
                column: column.to_owned(),
                operation: "geo",
                data_type: format!("{other:?}"),
            }),
        }
    }
}

/// Zero-allocation typed coordinate reader over a single Arrow array.
enum CoordReader<'a> {
    Float64(&'a Float64Array),
    Float32(&'a Float32Array),
    Decimal128 {
        arr: &'a Decimal128Array,
        factor: f64,
        precision: u8,
        scale: i8,
    },
}

impl<'a> CoordReader<'a> {
    fn new(column: &str, array: &'a dyn Array) -> Result<Self> {
        match GeoCoordType::from_data_type(column, array.data_type())? {
            GeoCoordType::Float64 => Ok(Self::Float64(downcast::<Float64Array>(
                array, column, "geo",
            )?)),
            GeoCoordType::Float32 => Ok(Self::Float32(downcast::<Float32Array>(
                array, column, "geo",
            )?)),
            GeoCoordType::Decimal128 { precision, scale } => {
                let arr = downcast::<Decimal128Array>(array, column, "geo")?;
                let factor = 10_f64.powi(i32::from(scale));
                Ok(Self::Decimal128 {
                    arr,
                    factor,
                    precision,
                    scale,
                })
            }
        }
    }

    const fn coord_type(&self) -> GeoCoordType {
        match *self {
            Self::Float64(_) => GeoCoordType::Float64,
            Self::Float32(_) => GeoCoordType::Float32,
            Self::Decimal128 {
                precision, scale, ..
            } => GeoCoordType::Decimal128 { precision, scale },
        }
    }

    #[inline]
    #[expect(
        clippy::cast_precision_loss,
        reason = "Decimal128 coordinates in [-180, 180] convert cleanly to f64"
    )]
    fn get(&self, row: usize) -> Option<f64> {
        match *self {
            Self::Float64(arr) => {
                if arr.is_null(row) {
                    None
                } else {
                    let v = arr.value(row);
                    v.is_finite().then_some(v)
                }
            }
            Self::Float32(arr) => {
                if arr.is_null(row) {
                    None
                } else {
                    let v = f64::from(arr.value(row));
                    v.is_finite().then_some(v)
                }
            }
            Self::Decimal128 { arr, factor, .. } => {
                if arr.is_null(row) {
                    None
                } else {
                    let v = (arr.value(row) as f64) / factor;
                    v.is_finite().then_some(v)
                }
            }
        }
    }
}

/// Streaming typed Arrow coordinate builder avoiding intermediate `Vec<Option<f64>>` buffers.
enum CoordBuilder {
    Float64(Float64Builder),
    Float32(Float32Builder),
    Decimal128 {
        builder: Decimal128Builder,
        factor: f64,
        max_abs: i128,
    },
}

impl CoordBuilder {
    fn with_capacity(kind: GeoCoordType, len: usize) -> Self {
        match kind {
            GeoCoordType::Float64 => Self::Float64(Float64Builder::with_capacity(len)),
            GeoCoordType::Float32 => Self::Float32(Float32Builder::with_capacity(len)),
            GeoCoordType::Decimal128 { precision, scale } => {
                let builder = Decimal128Builder::with_capacity(len)
                    .with_data_type(DataType::Decimal128(precision, scale));
                let factor = 10_f64.powi(i32::from(scale));
                let max_abs = 10_i128
                    .checked_pow(u32::from(precision))
                    .map_or(i128::MAX, |p| p - 1);
                Self::Decimal128 {
                    builder,
                    factor,
                    max_abs,
                }
            }
        }
    }

    #[inline]
    #[expect(
        clippy::cast_possible_truncation,
        reason = "clamped coordinates in [-180, 180] fit cleanly in f32 and scaled Decimal128"
    )]
    fn append_value(&mut self, column: &str, v: f64) -> Result<()> {
        match self {
            Self::Float64(builder) => builder.append_value(v),
            Self::Float32(builder) => builder.append_value(v as f32),
            Self::Decimal128 {
                builder,
                factor,
                max_abs,
            } => {
                let scaled = (v * *factor).round();
                if !scaled.is_finite() {
                    return Err(DeidError::IntegerOverflow {
                        column: column.to_owned(),
                        operation: "geo",
                    });
                }
                let raw = (scaled as i128).clamp(-*max_abs, *max_abs);
                builder.append_value(raw);
            }
        }
        Ok(())
    }

    #[inline]
    fn append_null(&mut self) {
        match self {
            Self::Float64(builder) => builder.append_null(),
            Self::Float32(builder) => builder.append_null(),
            Self::Decimal128 { builder, .. } => builder.append_null(),
        }
    }

    fn finish(self) -> ArrayRef {
        match self {
            Self::Float64(mut builder) => Arc::new(builder.finish()),
            Self::Float32(mut builder) => Arc::new(builder.finish()),
            Self::Decimal128 { mut builder, .. } => Arc::new(builder.finish()),
        }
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

/// Resolution metadata returned by [`GeoProfile::resolve_point`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct GeoCellResolution {
    /// Target grid cell from which the masked coordinate pair will be resampled.
    pub target_cell: GeoCellKey,
    /// Geographic bounds of `target_cell`.
    pub target_bounds: GeoCellBounds,
    /// Observed non-null coordinate count in the input point's original cell.
    pub source_cell_count: u64,
    /// Observed non-null coordinate count in `target_cell` (`>= min_cell_count`).
    pub target_cell_count: u64,
    /// `true` when the original cell was sparse (`source_cell_count < min_cell_count`) and fell
    /// back to the nearest qualifying cell.
    pub is_fallback: bool,
}

/// Pass 1 spatial density profiler counting non-null `(lat, lon)` pairs per grid cell under a
/// bounded [`ByteBudget`].
#[derive(Debug)]
pub struct GeoProfiler {
    geo_group: String,
    grid_size_km: f64,
    min_cell_count: usize,
    counts: HashMap<GeoCellKey, u64>,
    total_pairs: u64,
    budget: ByteBudget,
    permit: Option<BudgetPermit>,
}

impl GeoProfiler {
    /// Create a new [`GeoProfiler`] using the default `16 MiB` [`ByteBudget`].
    #[must_use]
    pub fn new(geo_group: impl Into<String>, grid_size_km: f64, min_cell_count: usize) -> Self {
        Self::with_budget(
            geo_group,
            grid_size_km,
            min_cell_count,
            default_geo_profiler_budget(),
        )
    }

    /// Create a new [`GeoProfiler`] charging every distinct cell entry against `budget`.
    #[must_use]
    pub fn with_budget(
        geo_group: impl Into<String>,
        grid_size_km: f64,
        min_cell_count: usize,
        budget: ByteBudget,
    ) -> Self {
        Self {
            geo_group: geo_group.into(),
            grid_size_km,
            min_cell_count: min_cell_count.max(1),
            counts: HashMap::new(),
            total_pairs: 0,
            budget,
            permit: None,
        }
    }

    /// Re-bind this profiler to an external worker [`ByteBudget`] before Pass 1 profiling starts.
    pub(crate) fn set_budget(&mut self, budget: ByteBudget) {
        if self.permit.is_none() {
            self.budget = budget;
        }
    }

    /// Bytes currently reserved from [`ByteBudget`] by this profiler.
    #[must_use]
    pub fn reserved_bytes(&self) -> usize {
        self.permit.as_ref().map_or(0, BudgetPermit::bytes)
    }

    /// Number of distinct grid cells observed so far.
    #[must_use]
    pub fn distinct_cells(&self) -> usize {
        self.counts.len()
    }

    /// Total number of non-null finite `(lat, lon)` pairs observed so far.
    #[must_use]
    pub const fn total_pairs(&self) -> u64 {
        self.total_pairs
    }

    /// Observe a batch of paired latitude and longitude Arrow arrays.
    ///
    /// # Errors
    /// Returns [`DeidError::UnsupportedType`] if either array is not `Float32`, `Float64`, or
    /// `Decimal128`, [`DeidError::LengthMismatch`] if array lengths differ, or [`DeidError::Core`]
    /// (`BudgetExceeded`) when `ByteBudget` is exhausted.
    pub fn observe_pair_arrays(
        &mut self,
        lat_col: &str,
        lat_arr: &dyn Array,
        lon_col: &str,
        lon_arr: &dyn Array,
    ) -> Result<()> {
        if lat_arr.len() != lon_arr.len() {
            return Err(DeidError::LengthMismatch {
                column: lon_col.to_owned(),
                expected: lat_arr.len(),
                actual: lon_arr.len(),
            });
        }
        let lat_reader = CoordReader::new(lat_col, lat_arr)?;
        let lon_reader = CoordReader::new(lon_col, lon_arr)?;
        for row in 0..lat_arr.len() {
            let (Some(lat), Some(lon)) = (lat_reader.get(row), lon_reader.get(row)) else {
                continue;
            };
            let key = cell_key_for_point(lat, lon, self.grid_size_km);
            if let Some(count) = self.counts.get_mut(&key) {
                *count = count.saturating_add(1);
            } else {
                reserve_budget_bytes(&self.budget, &mut self.permit, ESTIMATED_CELL_ENTRY_BYTES)?;
                self.counts.insert(key, 1);
            }
            self.total_pairs = self.total_pairs.saturating_add(1);
        }
        Ok(())
    }

    /// Finalize accumulated Pass 1 cell counts into an immutable [`GeoProfile`].
    ///
    /// Sparse cells (`count < min_cell_count`) are dropped immediately so only qualifying cells
    /// remain resident in Pass 2, and the profiler's [`BudgetPermit`] transfers into the returned
    /// [`GeoProfile`] until it is dropped.
    #[must_use]
    pub fn finish(self) -> GeoProfile {
        let min_count = self.min_cell_count as u64;
        let mut qualifying: Vec<(GeoCellKey, GeoCellBounds, u64)> = Vec::new();

        for (key, count) in self.counts {
            if count >= min_count {
                let bounds = cell_bounds(key, self.grid_size_km);
                qualifying.push((key, bounds, count));
            }
        }
        // Deterministic ordering by GeoCellKey (lat_idx, then lon_idx) enables O(log Q) exact
        // lookup, latitude-band-pruned nearest-cell search, and reproducible tie-breaking.
        qualifying.sort_by_key(|(k, _, _)| *k);

        let mut cumulative_weights = Vec::with_capacity(qualifying.len());
        let mut total_qualifying_weight: u64 = 0;
        for &(_, _, count) in &qualifying {
            total_qualifying_weight = total_qualifying_weight.saturating_add(count);
            cumulative_weights.push(total_qualifying_weight);
        }

        GeoProfile {
            geo_group: self.geo_group,
            grid_size_km: self.grid_size_km,
            min_cell_count: self.min_cell_count,
            qualifying,
            cumulative_weights,
            total_qualifying_weight,
            permit: self.permit,
        }
    }
}

/// Find the index of the nearest qualifying cell in `qualifying` (sorted by [`GeoCellKey`]) to
/// `(src_key, lat, lon)` using exact Haversine distance with latitude-band pruning.
///
/// Because `qualifying` is sorted by `lat_idx` (monotonically increasing `center_lat`), any cell
/// whose latitude difference `|center_lat - lat|` implies a meridional arc distance strictly
/// greater than `best_dist` cannot beat `best_dist`, allowing outward expansion from the binary
/// search pivot to terminate early without scanning distant bands.
fn find_nearest_qualifying_idx(
    src_key: GeoCellKey,
    lat: f64,
    lon: f64,
    qualifying: &[(GeoCellKey, GeoCellBounds, u64)],
) -> usize {
    let clamped_lat = clamp_latitude(lat);
    let pivot = qualifying.partition_point(|(k, _, _)| *k < src_key);
    let mut best_idx = 0usize;
    let mut best_dist = f64::INFINITY;

    // Expand rightward (increasing lat_idx / center_lat).
    for (idx, &(_key, bounds, _count)) in qualifying.iter().enumerate().skip(pivot) {
        let lat_lb = EARTH_RADIUS_KM * (bounds.center_lat - clamped_lat).abs().to_radians();
        if lat_lb > best_dist {
            break;
        }
        let dist = haversine_km(lat, lon, bounds.center_lat, bounds.center_lon);
        if dist < best_dist || (dist.to_bits() == best_dist.to_bits() && idx < best_idx) {
            best_dist = dist;
            best_idx = idx;
        }
    }

    // Expand leftward (decreasing lat_idx / center_lat).
    for idx in (0..pivot).rev() {
        let (_key, bounds, _count) = qualifying[idx];
        let lat_lb = EARTH_RADIUS_KM * (bounds.center_lat - clamped_lat).abs().to_radians();
        if lat_lb > best_dist {
            break;
        }
        let dist = haversine_km(lat, lon, bounds.center_lat, bounds.center_lon);
        if dist < best_dist || (dist.to_bits() == best_dist.to_bits() && idx < best_idx) {
            best_dist = dist;
            best_idx = idx;
        }
    }

    best_idx
}

/// Immutable Pass 1 spatial density profile used during Pass 2 resampling.
///
/// Retains the [`BudgetPermit`] acquired during Pass 1 until dropped.
#[derive(Debug)]
pub struct GeoProfile {
    geo_group: String,
    grid_size_km: f64,
    min_cell_count: usize,
    qualifying: Vec<(GeoCellKey, GeoCellBounds, u64)>,
    cumulative_weights: Vec<u64>,
    total_qualifying_weight: u64,
    permit: Option<BudgetPermit>,
}

impl GeoProfile {
    /// Grid cell size in kilometers.
    #[must_use]
    pub const fn grid_size_km(&self) -> f64 {
        self.grid_size_km
    }

    /// Configured minimum records per cell threshold.
    #[must_use]
    pub const fn min_cell_count(&self) -> usize {
        self.min_cell_count
    }

    /// Number of grid cells that met `count >= min_cell_count`.
    #[must_use]
    pub fn qualifying_cell_count(&self) -> usize {
        self.qualifying.len()
    }

    /// Bytes currently reserved from [`ByteBudget`] by this finalized profile.
    #[must_use]
    pub fn reserved_bytes(&self) -> usize {
        self.permit.as_ref().map_or(0, BudgetPermit::bytes)
    }

    /// Resolve a non-null `(lat, lon)` pair to its qualifying cell or nearest qualifying cell.
    ///
    /// For sparse cells (which are dropped on [`GeoProfiler::finish`] to bound memory),
    /// `source_cell_count` is reported as `0`.
    ///
    /// # Errors
    /// Returns [`DeidError::GeoNoQualifyingCells`] if zero cells in the profile met
    /// `min_cell_count`.
    pub fn resolve_point(&self, lat: f64, lon: f64) -> Result<GeoCellResolution> {
        if self.qualifying.is_empty() {
            return Err(DeidError::GeoNoQualifyingCells {
                geo_group: self.geo_group.clone(),
                min_cell_count: self.min_cell_count,
            });
        }
        let src_key = cell_key_for_point(lat, lon, self.grid_size_km);
        if let Ok(idx) = self
            .qualifying
            .binary_search_by_key(&src_key, |(k, _, _)| *k)
        {
            let (target_cell, target_bounds, q_count) = self.qualifying[idx];
            return Ok(GeoCellResolution {
                target_cell,
                target_bounds,
                source_cell_count: q_count,
                target_cell_count: q_count,
                is_fallback: false,
            });
        }
        let src_bounds = cell_bounds(src_key, self.grid_size_km);
        let target_idx = find_nearest_qualifying_idx(
            src_key,
            src_bounds.center_lat,
            src_bounds.center_lon,
            &self.qualifying,
        );
        let (target_cell, target_bounds, target_cell_count) = self.qualifying[target_idx];
        Ok(GeoCellResolution {
            target_cell,
            target_bounds,
            source_cell_count: 0,
            target_cell_count,
            is_fallback: true,
        })
    }

    /// Select a qualifying cell weighted by observed cell density using `u in [0, 1)`.
    fn pick_weighted_qualifying(&self, u: f64) -> Result<GeoCellBounds> {
        if self.qualifying.is_empty() || self.total_qualifying_weight == 0 {
            return Err(DeidError::GeoNoQualifyingCells {
                geo_group: self.geo_group.clone(),
                min_cell_count: self.min_cell_count,
            });
        }
        #[expect(
            clippy::cast_precision_loss,
            clippy::cast_possible_truncation,
            clippy::cast_sign_loss,
            reason = "u in [0, 1) scaled by total_qualifying_weight is non-negative and bounded"
        )]
        let target =
            ((u.clamp(0.0, 1.0 - f64::EPSILON)) * (self.total_qualifying_weight as f64)) as u64;
        let idx = self
            .cumulative_weights
            .partition_point(|&cum| cum <= target)
            .min(self.qualifying.len() - 1);
        Ok(self.qualifying[idx].1)
    }
}

/// Precompiled HMAC-SHA256 prefix for deterministic `geo` resampling.
///
/// Uses [`ENTITY_KEY_PRESENT_TAG`] for non-null entity keys and a precomputed
/// [`ENTITY_KEY_ABSENT_TAG`] digest for `NULL` entity keys (batch-boundary independent per ADR
/// 0010).
#[derive(Debug)]
pub(crate) struct CompiledGeoPrefix {
    present_prefix: FramedHmacPrefix,
    absent_digest: Zeroizing<[u8; 32]>,
}

impl CompiledGeoPrefix {
    pub(crate) fn compile(
        geo_group: &str,
        entity_type: &EntityType,
        key: &SecretBytes,
        cross_column: bool,
    ) -> Self {
        let domain = if cross_column {
            DOMAIN_GEO_REF
        } else {
            DOMAIN_GEO
        };
        let entity_str = entity_type.to_string();
        let base = FramedHmacPrefix::new(key, domain)
            .with_part(entity_str.as_bytes())
            .with_part(geo_group.as_bytes());
        let present_prefix = base.with_part(ENTITY_KEY_PRESENT_TAG);
        let absent_digest = Zeroizing::new(base.finalize_with(&[ENTITY_KEY_ABSENT_TAG]));
        Self {
            present_prefix,
            absent_digest,
        }
    }

    fn derive_uniforms(&self, key_bytes: Option<&[u8]>) -> (f64, f64, f64) {
        let digest = match key_bytes {
            Some(bytes) => Zeroizing::new(self.present_prefix.finalize_with(&[bytes])),
            None => self.absent_digest.clone(),
        };
        let u_lat = bytes_to_unit_f64(&digest[0..8]);
        let u_lon = bytes_to_unit_f64(&digest[8..16]);
        let u_cell = bytes_to_unit_f64(&digest[16..24]);
        (u_lat, u_lon, u_cell)
    }
}

#[inline]
#[expect(
    clippy::cast_precision_loss,
    reason = "top 53 bits of u64 map exactly into IEEE 754 f64 significand"
)]
fn bytes_to_unit_f64(slice: &[u8]) -> f64 {
    let mut buf = [0u8; 8];
    buf.copy_from_slice(slice);
    let raw = u64::from_le_bytes(buf) >> 11;
    (raw as f64) * (1.0 / ((1_u64 << 53) as f64))
}

#[inline]
fn sample_in_bounds(bounds: GeoCellBounds, u_lat: f64, u_lon: f64) -> (f64, f64) {
    let lat = clamp_latitude(bounds.lat_min + u_lat * (bounds.lat_max - bounds.lat_min));
    let lon = wrap_longitude(bounds.lon_min + u_lon * (bounds.lon_max - bounds.lon_min));
    (lat, lon)
}

/// Pass 2 resampling for a paired `(lat_arr, lon_arr)` column group using a finalized [`GeoProfile`].
///
/// Both output arrays are emitted from the exact same resampled `(lat, lon)` point per row and
/// preserve each column's exact Arrow `DataType` (`Float32`, `Float64`, or `Decimal128`).
///
/// # Errors
/// Returns [`DeidError::GeoNoQualifyingCells`] if zero cells qualified and a non-null pair (or
/// `preserve_nulls = false` null row) must be resampled, [`DeidError::LengthMismatch`] if array
/// lengths differ, [`DeidError::UnsupportedType`] for non-numeric types, or [`DeidError::RngFailed`]
/// if OS CSPRNG fails in non-consistent mode.
#[expect(clippy::too_many_arguments)]
pub(crate) fn geo_pair_arrays_with_context(
    lat_col: &str,
    lat_arr: &dyn Array,
    lon_col: &str,
    lon_arr: &dyn Array,
    profile: &GeoProfile,
    preserve_nulls: bool,
    consistent: bool,
    compiled_prefix: Option<&CompiledGeoPrefix>,
    entity_keys: Option<&EntityKeyColumn<'_>>,
    rng: &mut CsprngStream,
) -> Result<(ArrayRef, ArrayRef)> {
    if lat_arr.len() != lon_arr.len() {
        return Err(DeidError::LengthMismatch {
            column: lon_col.to_owned(),
            expected: lat_arr.len(),
            actual: lon_arr.len(),
        });
    }
    let n = lat_arr.len();
    if let Some(keys) = entity_keys
        && keys.len() != n
    {
        return Err(DeidError::LengthMismatch {
            column: lat_col.to_owned(),
            expected: n,
            actual: keys.len(),
        });
    }

    let lat_reader = CoordReader::new(lat_col, lat_arr)?;
    let lon_reader = CoordReader::new(lon_col, lon_arr)?;

    let mut lat_builder = CoordBuilder::with_capacity(lat_reader.coord_type(), n);
    let mut lon_builder = CoordBuilder::with_capacity(lon_reader.coord_type(), n);

    for row in 0..n {
        let (lat_opt, lon_opt) = (lat_reader.get(row), lon_reader.get(row));
        let (u_lat, u_lon, u_cell) = if consistent {
            let prefix = compiled_prefix.ok_or_else(|| DeidError::MissingKey {
                key_ref: profile.geo_group.clone(),
            })?;
            let key_bytes = entity_keys.and_then(|k| k.get(row)).map(str::as_bytes);
            prefix.derive_uniforms(key_bytes)
        } else {
            let r1 = rng.next_u64(lat_col, "geo")?.to_le_bytes();
            let r2 = rng.next_u64(lat_col, "geo")?.to_le_bytes();
            let r3 = rng.next_u64(lat_col, "geo")?.to_le_bytes();
            (
                bytes_to_unit_f64(&r1),
                bytes_to_unit_f64(&r2),
                bytes_to_unit_f64(&r3),
            )
        };

        match (lat_opt, lon_opt) {
            (Some(lat), Some(lon)) => {
                let res = profile.resolve_point(lat, lon)?;
                let (new_lat, new_lon) = sample_in_bounds(res.target_bounds, u_lat, u_lon);
                lat_builder.append_value(lat_col, new_lat)?;
                lon_builder.append_value(lon_col, new_lon)?;
            }
            _ => {
                if preserve_nulls {
                    lat_builder.append_null();
                    lon_builder.append_null();
                } else {
                    let bounds = profile.pick_weighted_qualifying(u_cell)?;
                    let (new_lat, new_lon) = sample_in_bounds(bounds, u_lat, u_lon);
                    lat_builder.append_value(lat_col, new_lat)?;
                    lon_builder.append_value(lon_col, new_lon)?;
                }
            }
        }
    }

    Ok((lat_builder.finish(), lon_builder.finish()))
}

/// Convenience public Pass 2 entry point for resampling a paired `(lat_arr, lon_arr)` using a
/// finalized [`GeoProfile`].
///
/// # Errors
/// Returns [`DeidError::GeoNoQualifyingCells`] if the profile has no qualifying cells,
/// [`DeidError::UnsupportedType`] if either coordinate array has an unsupported type, or
/// [`DeidError::RngFailed`] if random sampling fails.
#[expect(clippy::too_many_arguments)]
pub fn geo_pair_arrays(
    lat_col: &str,
    lat_arr: &dyn Array,
    lon_col: &str,
    lon_arr: &dyn Array,
    profile: &GeoProfile,
    preserve_nulls: bool,
    consistent: bool,
    entity_type: Option<&EntityType>,
    key: Option<&SecretBytes>,
    entity_keys: Option<&[Option<Sensitive<String>>]>,
) -> Result<(ArrayRef, ArrayRef)> {
    let prefix = if consistent {
        let secret = key.ok_or_else(|| DeidError::MissingKey {
            key_ref: profile.geo_group.clone(),
        })?;
        let ent = entity_type.cloned().unwrap_or(EntityType::Patient);
        Some(CompiledGeoPrefix::compile(
            &profile.geo_group,
            &ent,
            secret,
            false,
        ))
    } else {
        None
    };
    let wrapped_keys = entity_keys.map(EntityKeyColumn::BorrowedSlice);
    let mut rng = CsprngStream::default();
    geo_pair_arrays_with_context(
        lat_col,
        lat_arr,
        lon_col,
        lon_arr,
        profile,
        preserve_nulls,
        consistent,
        prefix.as_ref(),
        wrapped_keys.as_ref(),
        &mut rng,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dense_and_sparse_cells_resample_correctly() {
        // 20 dense points in SF + 1 sparse rural point ~15 km south.
        let mut lats = Vec::new();
        let mut lons = Vec::new();
        for i in 0..20 {
            lats.push(Some(37.7749 + f64::from(i) * 0.0001));
            lons.push(Some(-122.4194 + f64::from(i) * 0.0001));
        }
        // Sparse rural outlier cell.
        lats.push(Some(37.6500));
        lons.push(Some(-122.4700));
        // Null on lat -> both must become NULL when preserve_nulls=true.
        lats.push(None);
        lons.push(Some(-122.4194));

        let lat_arr = Float64Array::from(lats);
        let lon_arr = Float64Array::from(lons);

        let mut profiler = GeoProfiler::new("patient_home", 4.9, 15);
        profiler
            .observe_pair_arrays("lat", &lat_arr, "lon", &lon_arr)
            .unwrap();
        assert_eq!(profiler.total_pairs(), 21);
        assert!(profiler.reserved_bytes() > 0);

        let profile = profiler.finish();
        assert_eq!(profile.qualifying_cell_count(), 1);
        assert!(profile.reserved_bytes() > 0);

        let dense_res = profile.resolve_point(37.7749, -122.4194).unwrap();
        assert!(!dense_res.is_fallback);
        assert_eq!(dense_res.source_cell_count, 20);

        let sparse_res = profile.resolve_point(37.6500, -122.4700).unwrap();
        assert!(sparse_res.is_fallback);
        assert_eq!(sparse_res.source_cell_count, 0);
        assert_eq!(sparse_res.target_cell, dense_res.target_cell);

        let key = SecretBytes::new(vec![0x42; 32]);
        let keys: Vec<Option<Sensitive<String>>> = (0..22)
            .map(|i| Some(Sensitive::new(format!("p-{i}"))))
            .collect();

        let (out_lat_1, out_lon_1) = geo_pair_arrays(
            "lat",
            &lat_arr,
            "lon",
            &lon_arr,
            &profile,
            true,
            true,
            Some(&EntityType::Patient),
            Some(&key),
            Some(&keys),
        )
        .unwrap();
        let (out_lat_2, out_lon_2) = geo_pair_arrays(
            "lat",
            &lat_arr,
            "lon",
            &lon_arr,
            &profile,
            true,
            true,
            Some(&EntityType::Patient),
            Some(&key),
            Some(&keys),
        )
        .unwrap();

        let first_lat = out_lat_1.as_any().downcast_ref::<Float64Array>().unwrap();
        let first_lon = out_lon_1.as_any().downcast_ref::<Float64Array>().unwrap();
        let second_lat = out_lat_2.as_any().downcast_ref::<Float64Array>().unwrap();
        let second_lon = out_lon_2.as_any().downcast_ref::<Float64Array>().unwrap();

        // Consistent mode is deterministic.
        assert_eq!(first_lat, second_lat);
        assert_eq!(first_lon, second_lon);

        // Every non-null point lands inside the qualifying cell bounds.
        let b = dense_res.target_bounds;
        for row in 0..21 {
            let la = first_lat.value(row);
            let lo = first_lon.value(row);
            assert!(la >= b.lat_min && la <= b.lat_max);
            assert!(lo >= b.lon_min && lo <= b.lon_max);
        }

        // Row 21 had NULL lat -> BOTH lat and lon outputs are NULL.
        assert!(first_lat.is_null(21));
        assert!(first_lon.is_null(21));
    }

    #[test]
    fn null_entity_key_is_batch_boundary_independent() {
        let lats = Float64Array::from(vec![37.7749; 20]);
        let lons = Float64Array::from(vec![-122.4194; 20]);
        let mut profiler = GeoProfiler::new("adr0010_group", 4.9, 15);
        profiler
            .observe_pair_arrays("lat", &lats, "lon", &lons)
            .unwrap();
        let profile = profiler.finish();

        let key = SecretBytes::new(vec![0x77; 32]);
        let batch_lats = Float64Array::from(vec![37.7749, 37.7749]);
        let batch_lons = Float64Array::from(vec![-122.4194, -122.4194]);
        let null_keys: Vec<Option<Sensitive<String>>> = vec![None, None];

        let (out_lat, out_lon) = geo_pair_arrays(
            "lat",
            &batch_lats,
            "lon",
            &batch_lons,
            &profile,
            true,
            true,
            Some(&EntityType::Patient),
            Some(&key),
            Some(&null_keys),
        )
        .unwrap();
        let lat_f = out_lat.as_any().downcast_ref::<Float64Array>().unwrap();
        let lon_f = out_lon.as_any().downcast_ref::<Float64Array>().unwrap();

        // Row 0 and row 1 both have NULL entity key -> identical deterministic output (ADR 0010).
        assert_eq!(lat_f.value(0).to_bits(), lat_f.value(1).to_bits());
        assert_eq!(lon_f.value(0).to_bits(), lon_f.value(1).to_bits());
    }

    #[test]
    fn zero_qualifying_cells_returns_error() {
        let lat_arr = Float64Array::from(vec![37.7749, 37.7750]);
        let lon_arr = Float64Array::from(vec![-122.4194, -122.4195]);
        let mut profiler = GeoProfiler::new("g1", 4.9, 15);
        profiler
            .observe_pair_arrays("lat", &lat_arr, "lon", &lon_arr)
            .unwrap();
        let profile = profiler.finish();
        assert_eq!(profile.qualifying_cell_count(), 0);
        let err = geo_pair_arrays(
            "lat", &lat_arr, "lon", &lon_arr, &profile, true, false, None, None, None,
        )
        .unwrap_err();
        assert!(matches!(err, DeidError::GeoNoQualifyingCells { .. }));
    }

    #[test]
    fn antimeridian_wrapping_and_polar_clamping() {
        assert!((wrap_longitude(181.5) - (-178.5)).abs() < 1e-9);
        assert!((wrap_longitude(-181.5) - 178.5).abs() < 1e-9);
        assert!((clamp_latitude(95.0) - 90.0).abs() < 1e-9);
        assert!((clamp_latitude(-95.0) - (-90.0)).abs() < 1e-9);

        // Distance across the antimeridian is small (~2.2 km), not ~40,000 km.
        let d = haversine_km(0.0, 179.99, 0.0, -179.99);
        assert!(d < 5.0, "expected < 5 km across antimeridian, got {d}");
    }

    #[test]
    fn budget_exceeded_and_profile_permit_lifecycle() {
        // 100-byte budget fits only 1 cell (80 B), fails on 2nd distinct cell.
        let tiny_budget = ByteBudget::new(100).unwrap();
        {
            let mut profiler = GeoProfiler::with_budget("g_budget", 4.9, 1, tiny_budget.clone());
            let lat_arr = Float64Array::from(vec![10.0, 20.0]);
            let lon_arr = Float64Array::from(vec![10.0, 20.0]);
            let err = profiler
                .observe_pair_arrays("lat", &lat_arr, "lon", &lon_arr)
                .unwrap_err();
            assert!(matches!(
                err,
                DeidError::Core(unbak_core::Error::BudgetExceeded { .. })
            ));
        }
        assert_eq!(
            tiny_budget.stats().in_use,
            0,
            "dropping profiler must release all ByteBudget permits"
        );

        // Within budget: permit transfers to finalized GeoProfile and releases when profile drops.
        let budget = ByteBudget::new(512).unwrap();
        let mut profiler = GeoProfiler::with_budget("g_retain", 4.9, 1, budget.clone());
        let lat_arr = Float64Array::from(vec![10.0, 20.0]);
        let lon_arr = Float64Array::from(vec![10.0, 20.0]);
        profiler
            .observe_pair_arrays("lat", &lat_arr, "lon", &lon_arr)
            .unwrap();
        let reserved = profiler.reserved_bytes();
        assert_eq!(reserved, 2 * ESTIMATED_CELL_ENTRY_BYTES);
        let profile = profiler.finish();
        assert_eq!(
            budget.stats().in_use,
            reserved,
            "finalized GeoProfile must retain ByteBudget permit"
        );
        drop(profile);
        assert_eq!(
            budget.stats().in_use,
            0,
            "dropping finalized GeoProfile must release ByteBudget permit"
        );
    }

    #[test]
    fn decimal128_and_float32_types_preserved() {
        let mut dec_builder =
            Decimal128Builder::with_capacity(16).with_data_type(DataType::Decimal128(9, 6));
        for i in 0..16 {
            dec_builder.append_value(37_774_900 + i * 10);
        }
        let lat_arr = dec_builder.finish();
        let lon_arr = Float32Array::from(vec![-122.4194_f32; 16]);

        let mut profiler = GeoProfiler::new("dec_pair", 4.9, 15);
        profiler
            .observe_pair_arrays("lat", &lat_arr, "lon", &lon_arr)
            .unwrap();
        let profile = profiler.finish();

        let (out_lat, out_lon) = geo_pair_arrays(
            "lat", &lat_arr, "lon", &lon_arr, &profile, true, false, None, None, None,
        )
        .unwrap();
        assert_eq!(out_lat.data_type(), &DataType::Decimal128(9, 6));
        assert_eq!(out_lon.data_type(), &DataType::Float32);
    }
}
