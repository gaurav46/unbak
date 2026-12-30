//! Micro-benchmark harness for `unbak-policy` vectorized predicate evaluation and
//! schema-bound [`BoundPredicate`] execution on wide tables and compound predicates.
//!
//! Run with:
//! ```bash
//! cargo bench -p unbak-policy --bench predicate_throughput --locked
//! ```

#![forbid(unsafe_code)]
#![expect(clippy::expect_used, clippy::cast_precision_loss)]

use std::hint::black_box;
use std::sync::Arc;
use std::time::Instant;

use arrow_array::{ArrayRef, Int16Array, Int64Array, RecordBatch, StringArray};
use arrow_schema::{DataType, Field, Schema};
use unbak_policy::RowPredicate;

const ROWS_PER_BATCH: usize = 8_192;
const WIDE_COLS: usize = 200;
const WARMUP_ITERS: usize = 20;
const BENCH_ITERS: usize = 200;

fn build_wide_batch(rows: usize, nullable: bool) -> RecordBatch {
    let mut fields = Vec::with_capacity(WIDE_COLS);
    let mut arrays: Vec<ArrayRef> = Vec::with_capacity(WIDE_COLS);

    for c in 0..WIDE_COLS.saturating_sub(4) {
        fields.push(Field::new(format!("attr_{c:03}"), DataType::Int64, false));
        let vals: Vec<i64> = (0..rows)
            .map(|r| (r as i64).wrapping_add(c as i64))
            .collect();
        arrays.push(Arc::new(Int64Array::from(vals)));
    }

    fields.push(Field::new("age", DataType::Int16, nullable));
    if nullable {
        let vals: Vec<Option<i16>> = (0..rows)
            .map(|r| (!r.is_multiple_of(16)).then_some((r % 100) as i16))
            .collect();
        arrays.push(Arc::new(Int16Array::from(vals)));
    } else {
        let vals: Vec<i16> = (0..rows).map(|r| (r % 100) as i16).collect();
        arrays.push(Arc::new(Int16Array::from(vals)));
    }

    fields.push(Field::new("score", DataType::Int64, nullable));
    if nullable {
        let vals: Vec<Option<i64>> = (0..rows)
            .map(|r| (!r.is_multiple_of(20)).then_some((r % 1000) as i64))
            .collect();
        arrays.push(Arc::new(Int64Array::from(vals)));
    } else {
        let vals: Vec<i64> = (0..rows).map(|r| (r % 1000) as i64).collect();
        arrays.push(Arc::new(Int64Array::from(vals)));
    }

    fields.push(Field::new("region", DataType::Utf8, nullable));
    if nullable {
        let vals: Vec<Option<&str>> = (0..rows)
            .map(|r| {
                (!r.is_multiple_of(25)).then_some(match r % 4 {
                    0 => "us",
                    1 => "eu",
                    2 => "apac",
                    _ => "latam",
                })
            })
            .collect();
        arrays.push(Arc::new(StringArray::from(vals)));
    } else {
        let vals: Vec<&str> = (0..rows)
            .map(|r| match r % 4 {
                0 => "us",
                1 => "eu",
                2 => "apac",
                _ => "latam",
            })
            .collect();
        arrays.push(Arc::new(StringArray::from(vals)));
    }

    fields.push(Field::new("status", DataType::Utf8, false));
    let status_vals: Vec<&str> = (0..rows)
        .map(|r| if r.is_multiple_of(50) { "VIP" } else { "STD" })
        .collect();
    arrays.push(Arc::new(StringArray::from(status_vals)));

    RecordBatch::try_new(Arc::new(Schema::new(fields)), arrays).expect("wide batch")
}

fn run_bench<F>(label: &str, rows: usize, mut f: F)
where
    F: FnMut(),
{
    for _ in 0..WARMUP_ITERS {
        f();
    }
    let start = Instant::now();
    for _ in 0..BENCH_ITERS {
        f();
    }
    let elapsed = start.elapsed();
    let total_rows = (rows * BENCH_ITERS) as f64;
    let avg_batch_us = (elapsed.as_secs_f64() * 1_000_000.0) / BENCH_ITERS as f64;
    let rows_per_sec = total_rows / elapsed.as_secs_f64();
    println!(
        "{label:<46} avg_batch_us={avg_batch_us:>8.2}  throughput_rows_per_sec={rows_per_sec:>13.1}"
    );
}

fn main() {
    let non_null = build_wide_batch(ROWS_PER_BATCH, false);
    let nullable = build_wide_batch(ROWS_PER_BATCH, true);

    println!(
        "=== unbak-policy predicate_throughput benchmark (rows/batch={ROWS_PER_BATCH}, cols={WIDE_COLS}, iters={BENCH_ITERS}) ==="
    );

    let compound = RowPredicate::parse(
        "(age >= 21 AND age <= 65 AND score > 250) OR (region = 'eu' AND status = 'VIP')",
    )
    .expect("compound");
    let bound_compound_nn = compound.bind(non_null.schema_ref().as_ref()).expect("bind");
    let bound_compound_null = compound.bind(nullable.schema_ref().as_ref()).expect("bind");

    run_bench(
        "wide_200col_compound_unbound_nonnull",
        ROWS_PER_BATCH,
        || {
            black_box(compound.evaluate_mask(&non_null).expect("eval"));
        },
    );
    run_bench("wide_200col_compound_bound_nonnull", ROWS_PER_BATCH, || {
        black_box(bound_compound_nn.evaluate_mask(&non_null).expect("eval"));
    });
    run_bench(
        "wide_200col_compound_bound_nullable",
        ROWS_PER_BATCH,
        || {
            black_box(bound_compound_null.evaluate_mask(&nullable).expect("eval"));
        },
    );

    let narrow_in_range = RowPredicate::parse("age >= 50").expect("narrow");
    let bound_narrow_in = narrow_in_range
        .bind(non_null.schema_ref().as_ref())
        .expect("bind");
    run_bench("wide_200col_i16_in_range_bound", ROWS_PER_BATCH, || {
        black_box(bound_narrow_in.evaluate_mask(&non_null).expect("eval"));
    });

    let narrow_oob = RowPredicate::parse("age > 100000").expect("narrow oob");
    let bound_narrow_oob = narrow_oob
        .bind(non_null.schema_ref().as_ref())
        .expect("bind");
    run_bench("wide_200col_i16_out_of_range_bound", ROWS_PER_BATCH, || {
        black_box(bound_narrow_oob.evaluate_mask(&non_null).expect("eval"));
    });

    let short_circuit_and =
        RowPredicate::parse("age > 100000 AND region = 'eu' AND status = 'VIP'").expect("sc and");
    let bound_sc_and = short_circuit_and
        .bind(non_null.schema_ref().as_ref())
        .expect("bind");
    run_bench(
        "wide_200col_short_circuit_and_bound",
        ROWS_PER_BATCH,
        || {
            black_box(bound_sc_and.evaluate_mask(&non_null).expect("eval"));
        },
    );
}
