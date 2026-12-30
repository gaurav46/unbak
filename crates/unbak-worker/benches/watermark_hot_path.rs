//! Reproducible before-and-after benchmark for `WatermarkFilterAndTrackTransform::apply`:
//! compares the baseline unoptimized path (per-batch `schema().index_of`, scalar `BooleanArray`
//! mask allocation, unconditional `filter_record_batch`, and second-pass `extract_max_watermark`)
//! against the fused zero-copy fast-path implementation on wide 4,096-row batches across:
//! 1. 100%-match (PostgreSQL SQL pushdown steady state)
//! 2. 0%-match (older `source-mssql-bak` pages below watermark)
//! 3. Partial-match (~50% matching rows)
//! 4. No-threshold (initial full load / post-reset backfill)
//!
//! Run with:
//! `cargo bench -p unbak-worker --bench watermark_hot_path`

#![forbid(unsafe_code)]
#![expect(clippy::expect_used, clippy::cast_precision_loss)]

use std::hint::black_box;
use std::sync::Arc;
use std::time::Instant;

use arrow_array::{
    Array, ArrayRef, BooleanArray, Float64Array, Int64Array, RecordBatch, StringArray,
};
use arrow_schema::{DataType, Field, Schema};
use arrow_select::filter::filter_record_batch;
use unbak_core::Transform;
use unbak_worker::{WatermarkFilterAndTrackTransform, WatermarkTracker, WatermarkValue};

const BATCH_COUNT: usize = 64;
const BATCH_ROWS: usize = 4_096;
const ITERATIONS: usize = 16;

fn build_wide_batches(start_wm: i64, step: i64) -> Vec<RecordBatch> {
    let mut fields = vec![
        Field::new("id", DataType::Int64, false),
        Field::new("updated_seq", DataType::Int64, false),
        Field::new("tenant", DataType::Utf8, false),
        Field::new("category", DataType::Utf8, false),
        Field::new("notes", DataType::Utf8, false),
        Field::new("amount", DataType::Float64, false),
    ];
    for i in 0..10 {
        fields.push(Field::new(format!("metric_{i}"), DataType::Int64, false));
    }
    let schema = Arc::new(Schema::new(fields));

    let mut batches = Vec::with_capacity(BATCH_COUNT);
    for b in 0..BATCH_COUNT {
        let base = (b * BATCH_ROWS) as i64;
        let ids: Vec<i64> = (0..BATCH_ROWS).map(|i| base + i as i64).collect();
        let wms: Vec<i64> = (0..BATCH_ROWS)
            .map(|i| start_wm + (base + i as i64) * step)
            .collect();
        let tenants: Vec<String> = (0..BATCH_ROWS)
            .map(|i| format!("tenant-{:03}", (b * BATCH_ROWS + i) % 128))
            .collect();
        let categories: Vec<String> = (0..BATCH_ROWS)
            .map(|i| format!("category-{:02}", (b * BATCH_ROWS + i) % 16))
            .collect();
        let notes: Vec<String> = (0..BATCH_ROWS)
            .map(|i| format!("synthetic-wide-record-payload-{:08}", b * BATCH_ROWS + i))
            .collect();
        let amounts: Vec<f64> = (0..BATCH_ROWS)
            .map(|i| ((b * BATCH_ROWS + i) % 10_000) as f64 * 0.25)
            .collect();

        let mut columns: Vec<ArrayRef> = vec![
            Arc::new(Int64Array::from(ids)),
            Arc::new(Int64Array::from(wms)),
            Arc::new(StringArray::from(tenants)),
            Arc::new(StringArray::from(categories)),
            Arc::new(StringArray::from(notes)),
            Arc::new(Float64Array::from(amounts)),
        ];
        for m in 0..10i64 {
            let vals: Vec<i64> = (0..BATCH_ROWS)
                .map(|i| (base + i as i64).wrapping_mul(m + 1))
                .collect();
            columns.push(Arc::new(Int64Array::from(vals)));
        }

        batches.push(
            RecordBatch::try_new(Arc::clone(&schema), columns).expect("wide watermark batch"),
        );
    }
    batches
}

fn baseline_apply(
    batch: &RecordBatch,
    watermark_column: &str,
    threshold: Option<(i64, bool)>,
    tracker: &WatermarkTracker,
) -> RecordBatch {
    if batch.num_rows() == 0 {
        return batch.clone();
    }
    let col_idx = batch
        .schema()
        .index_of(watermark_column)
        .expect("watermark column present");
    let filtered = if let Some((t, inclusive)) = threshold {
        let arr = batch
            .column(col_idx)
            .as_any()
            .downcast_ref::<Int64Array>()
            .expect("Int64Array");
        let mask: BooleanArray = arr
            .iter()
            .map(|opt| Some(opt.is_some_and(|v| if inclusive { v >= t } else { v > t })))
            .collect();
        filter_record_batch(batch, &mask).expect("baseline filter_record_batch")
    } else {
        batch.clone()
    };

    if filtered.num_rows() == 0 {
        return filtered;
    }

    let arr = filtered
        .column(col_idx)
        .as_any()
        .downcast_ref::<Int64Array>()
        .expect("Int64Array");
    if let Some(max_v) = arr.iter().flatten().max() {
        tracker.observe(WatermarkValue::Int(max_v));
    }
    filtered
}

fn bench_workload(label: &str, batches: &[RecordBatch], threshold: Option<(i64, bool)>) {
    let total_rows = batches.len() * BATCH_ROWS * ITERATIONS;

    // Warmup both paths once to avoid cold-cache / frequency-ramp skew.
    let warmup_tracker = WatermarkTracker::new();
    let warmup_tx = WatermarkFilterAndTrackTransform::new(
        "updated_seq".to_owned(),
        threshold.map(|(t, inc)| (WatermarkValue::Int(t), inc)),
        warmup_tracker.clone(),
    );
    for batch in batches.iter().take(4) {
        black_box(baseline_apply(
            batch,
            "updated_seq",
            threshold,
            &warmup_tracker,
        ));
        black_box(warmup_tx.apply(batch.clone()).expect("warmup apply"));
    }

    let base_tracker = WatermarkTracker::new();
    let base_start = Instant::now();
    let mut base_kept = 0usize;
    for _ in 0..ITERATIONS {
        for batch in batches {
            let out = baseline_apply(batch, "updated_seq", threshold, &base_tracker);
            base_kept += out.num_rows();
            black_box(&out);
        }
    }
    let base_ms = base_start.elapsed().as_secs_f64() * 1_000.0;

    let opt_tracker = WatermarkTracker::new();
    let transform = WatermarkFilterAndTrackTransform::new(
        "updated_seq".to_owned(),
        threshold.map(|(t, inc)| (WatermarkValue::Int(t), inc)),
        opt_tracker.clone(),
    );
    let opt_start = Instant::now();
    let mut opt_kept = 0usize;
    for _ in 0..ITERATIONS {
        for batch in batches {
            let out = transform.apply(batch.clone()).expect("optimized apply");
            opt_kept += out.num_rows();
            black_box(&out);
        }
    }
    let opt_ms = opt_start.elapsed().as_secs_f64() * 1_000.0;

    assert_eq!(base_kept, opt_kept, "{label}: kept row count mismatch");
    assert_eq!(
        base_tracker.max_observed(),
        opt_tracker.max_observed(),
        "{label}: max watermark mismatch"
    );

    let base_rows_per_s = total_rows as f64 / (base_ms / 1_000.0);
    let opt_rows_per_s = total_rows as f64 / (opt_ms / 1_000.0);
    let speedup = base_ms / opt_ms;
    println!(
        "{label:<16} (rows={total_rows}, kept={opt_kept}): \
         baseline={base_ms:.2}ms ({base_rows_per_s:.0} rows/s), \
         optimized={opt_ms:.2}ms ({opt_rows_per_s:.0} rows/s), \
         speedup={speedup:.2}x"
    );
}

fn main() {
    let monotonic_batches = build_wide_batches(1, 1);
    let total_unique = (BATCH_COUNT * BATCH_ROWS) as i64;
    // Partial workload where every batch has ~50% matching rows (modulo 2 pattern).
    let partial_batches: Vec<RecordBatch> = monotonic_batches
        .iter()
        .map(|batch| {
            let mut cols = batch.columns().to_vec();
            let wms: Vec<i64> = (0..BATCH_ROWS)
                .map(|i| {
                    if i.is_multiple_of(2) {
                        100 + i as i64
                    } else {
                        10
                    }
                })
                .collect();
            cols[1] = Arc::new(Int64Array::from(wms));
            RecordBatch::try_new(batch.schema(), cols).expect("partial batch")
        })
        .collect();

    bench_workload("all_match", &monotonic_batches, Some((0, false)));
    bench_workload(
        "none_match",
        &monotonic_batches,
        Some((total_unique + 100, false)),
    );
    bench_workload("partial_match", &partial_batches, Some((50, false)));
    bench_workload("no_threshold", &monotonic_batches, None);
}
