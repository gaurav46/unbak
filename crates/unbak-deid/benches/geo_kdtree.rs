//! Before-and-after benchmark comparing baseline `O(Q)` linear Haversine scan against the 3D
//! unit-sphere ECEF KD-tree used by `GeoProfiler::finish` and `GeoProfile::resolve_point` cache
//! misses on large grids (10,000 qualifying cells and 10,000 sparse cells).
//!
//! Run with:
//! `cargo bench -p unbak-deid --bench geo_kdtree`

#![forbid(unsafe_code)]
#![expect(clippy::expect_used, clippy::cast_precision_loss)]

use std::collections::HashSet;
use std::hint::black_box;
use std::time::Instant;

use arrow_array::Float64Array;
use unbak_deid::{
    GeoCellBounds, GeoCellKey, GeoProfiler, cell_bounds, cell_key_for_point, haversine_km,
};

const GRID_SIZE_KM: f64 = 10.0;
const MIN_CELL_COUNT: usize = 2;
const QUALIFYING_CELLS: usize = 10_000;
const SPARSE_CELLS: usize = 10_000;
const MISS_QUERIES: usize = 10_000;
const FINISH_RUNS: usize = 5;
const MISS_RUNS: usize = 5;

/// Deterministic splitmix64 PRNG for reproducible synthetic global coordinate grids.
struct SplitMix64(u64);

impl SplitMix64 {
    const fn new(seed: u64) -> Self {
        Self(seed)
    }

    const fn next_u64(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    fn next_unit_f64(&mut self) -> f64 {
        ((self.next_u64() >> 11) as f64) * (1.0 / ((1_u64 << 53) as f64))
    }

    fn next_lat_lon(&mut self) -> (f64, f64) {
        let lat = -80.0 + self.next_unit_f64() * 160.0;
        let lon = -180.0 + self.next_unit_f64() * 360.0;
        (lat, lon)
    }
}

/// Baseline O(Q) linear Haversine scan matching the pre-KD-tree `find_nearest_qualifying_idx`.
fn baseline_nearest_qualifying_idx(
    lat: f64,
    lon: f64,
    qualifying: &[(GeoCellKey, GeoCellBounds)],
) -> usize {
    let mut best_idx = 0usize;
    let mut best_dist = f64::INFINITY;
    for (idx, &(_key, bounds)) in qualifying.iter().enumerate() {
        let dist = haversine_km(lat, lon, bounds.center_lat, bounds.center_lon);
        if dist < best_dist {
            best_dist = dist;
            best_idx = idx;
        }
    }
    best_idx
}

fn generate_distinct_cells(
    rng: &mut SplitMix64,
    count: usize,
    exclude: &mut HashSet<GeoCellKey>,
) -> Vec<(GeoCellKey, GeoCellBounds, f64, f64)> {
    let mut out = Vec::with_capacity(count);
    while out.len() < count {
        let (lat, lon) = rng.next_lat_lon();
        let key = cell_key_for_point(lat, lon, GRID_SIZE_KM);
        if exclude.insert(key) {
            out.push((key, cell_bounds(key, GRID_SIZE_KM), lat, lon));
        }
    }
    out
}

fn median_and_range(samples: &[f64]) -> (f64, f64, f64) {
    let mut sorted = samples.to_vec();
    sorted.sort_by(f64::total_cmp);
    let mid = sorted.len() / 2;
    let median = if sorted.len().is_multiple_of(2) {
        0.5 * (sorted[mid - 1] + sorted[mid])
    } else {
        sorted[mid]
    };
    (median, sorted[0], sorted[sorted.len() - 1])
}

fn main() {
    let mut rng = SplitMix64::new(0x5EED_6E00_C0DE_0001);
    let mut used_keys: HashSet<GeoCellKey> =
        HashSet::with_capacity(QUALIFYING_CELLS + SPARSE_CELLS + MISS_QUERIES);

    let qual_cells = generate_distinct_cells(&mut rng, QUALIFYING_CELLS, &mut used_keys);
    let sparse_cells = generate_distinct_cells(&mut rng, SPARSE_CELLS, &mut used_keys);
    let miss_cells = generate_distinct_cells(&mut rng, MISS_QUERIES, &mut used_keys);

    // Build sorted qualifying list for the baseline linear scan.
    let mut qualifying_sorted: Vec<(GeoCellKey, GeoCellBounds)> =
        qual_cells.iter().map(|&(k, b, _, _)| (k, b)).collect();
    qualifying_sorted.sort_by_key(|(k, _)| *k);

    // Build Pass 1 arrays: MIN_CELL_COUNT copies of each qualifying cell + 1 copy of each sparse cell.
    let mut obs_lats = Vec::with_capacity(QUALIFYING_CELLS * MIN_CELL_COUNT + SPARSE_CELLS);
    let mut obs_lons = Vec::with_capacity(QUALIFYING_CELLS * MIN_CELL_COUNT + SPARSE_CELLS);
    for &(_, _, lat, lon) in &qual_cells {
        for _ in 0..MIN_CELL_COUNT {
            obs_lats.push(lat);
            obs_lons.push(lon);
        }
    }
    for &(_, _, lat, lon) in &sparse_cells {
        obs_lats.push(lat);
        obs_lons.push(lon);
    }
    let obs_lat_arr = Float64Array::from(obs_lats);
    let obs_lon_arr = Float64Array::from(obs_lons);

    let build_profiler = || {
        let mut profiler = GeoProfiler::new("bench_geo", GRID_SIZE_KM, MIN_CELL_COUNT);
        profiler
            .observe_pair_arrays("lat", &obs_lat_arr, "lon", &obs_lon_arr)
            .expect("observe geo bench pairs");
        profiler
    };

    // Correctness check before timing: verify KD-tree profile matches baseline on all miss queries
    // and on a sample of sparse cells.
    let profile = build_profiler().finish();
    assert_eq!(profile.qualifying_cell_count(), QUALIFYING_CELLS);
    for &(_, bounds, lat, lon) in sparse_cells.iter().take(256) {
        let expected = qualifying_sorted[baseline_nearest_qualifying_idx(
            bounds.center_lat,
            bounds.center_lon,
            &qualifying_sorted,
        )]
        .0;
        let resolved = profile.resolve_point(lat, lon).expect("resolve sparse");
        assert!(resolved.is_fallback);
        assert_eq!(resolved.target_cell, expected);
    }
    for &(_, bounds, lat, lon) in miss_cells.iter().take(256) {
        let expected = qualifying_sorted[baseline_nearest_qualifying_idx(
            bounds.center_lat,
            bounds.center_lon,
            &qualifying_sorted,
        )]
        .0;
        let resolved = profile.resolve_point(lat, lon).expect("resolve miss");
        assert!(resolved.is_fallback);
        assert_eq!(resolved.target_cell, expected);
    }

    // Interleaved benchmark 1: GeoProfiler::finish (10k qualifying + 10k sparse cells) vs baseline
    // linear sparse-fallback scan.
    let mut finish_baseline_ms = Vec::with_capacity(FINISH_RUNS);
    let mut finish_kdtree_ms = Vec::with_capacity(FINISH_RUNS);
    for _ in 0..FINISH_RUNS {
        let t0 = Instant::now();
        let mut checksum = 0usize;
        for &(_, bounds, _, _) in &sparse_cells {
            checksum = checksum.wrapping_add(baseline_nearest_qualifying_idx(
                bounds.center_lat,
                bounds.center_lon,
                &qualifying_sorted,
            ));
        }
        black_box(checksum);
        finish_baseline_ms.push(t0.elapsed().as_secs_f64() * 1000.0);

        let profiler = build_profiler();
        let t1 = Instant::now();
        let finished = black_box(profiler.finish());
        finish_kdtree_ms.push(t1.elapsed().as_secs_f64() * 1000.0);
        assert_eq!(finished.qualifying_cell_count(), QUALIFYING_CELLS);
    }

    // Interleaved benchmark 2: GeoProfile::resolve_point on 10k unseen sparse-fallback misses vs
    // baseline linear scan.
    let mut miss_baseline_ms = Vec::with_capacity(MISS_RUNS);
    let mut miss_kdtree_ms = Vec::with_capacity(MISS_RUNS);
    for _ in 0..MISS_RUNS {
        let t0 = Instant::now();
        let mut checksum = 0usize;
        for &(_, bounds, _, _) in &miss_cells {
            checksum = checksum.wrapping_add(baseline_nearest_qualifying_idx(
                bounds.center_lat,
                bounds.center_lon,
                &qualifying_sorted,
            ));
        }
        black_box(checksum);
        miss_baseline_ms.push(t0.elapsed().as_secs_f64() * 1000.0);

        let t1 = Instant::now();
        let mut lat_sum = 0_i64;
        for &(_, _, lat, lon) in &miss_cells {
            let res = profile.resolve_point(lat, lon).expect("resolve miss");
            lat_sum = lat_sum.wrapping_add(i64::from(res.target_cell.lat_idx));
        }
        black_box(lat_sum);
        miss_kdtree_ms.push(t1.elapsed().as_secs_f64() * 1000.0);
    }

    let (fb_med, fb_min, fb_max) = median_and_range(&finish_baseline_ms);
    let (fk_med, fk_min, fk_max) = median_and_range(&finish_kdtree_ms);
    let (mb_med, mb_min, mb_max) = median_and_range(&miss_baseline_ms);
    let (mk_med, mk_min, mk_max) = median_and_range(&miss_kdtree_ms);

    println!(
        "geo_kdtree benchmark (Q={QUALIFYING_CELLS}, S={SPARSE_CELLS}, misses={MISS_QUERIES}, runs={FINISH_RUNS})"
    );
    println!(
        "  GeoProfiler::finish:       baseline median={fb_med:.2} ms (range {fb_min:.2}..{fb_max:.2} ms) | kdtree median={fk_med:.2} ms (range {fk_min:.2}..{fk_max:.2} ms) | speedup={:.1}x",
        fb_med / fk_med
    );
    println!(
        "  GeoProfile::resolve_point: baseline median={mb_med:.2} ms (range {mb_min:.2}..{mb_max:.2} ms) | kdtree median={mk_med:.2} ms (range {mk_min:.2}..{mk_max:.2} ms) | speedup={:.1}x",
        mb_med / mk_med
    );
}
