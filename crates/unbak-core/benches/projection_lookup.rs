//! Micro-benchmark harness for `Projection::resolve` and
//! `TableMeta::projected_arrow_schema` across narrow and wide table widths
//! (50, 500, and 1,000 columns) for both unresolved and resolved projections.
//!
//! Run with:
//! ```bash
//! cargo bench -p unbak-core --bench projection_lookup --locked
//! ```

#![forbid(unsafe_code)]
#![expect(clippy::expect_used, clippy::cast_precision_loss)]

use std::hint::black_box;
use std::time::Instant;

use unbak_core::{ColumnMeta, Projection, TableId, TableMeta};
use unbak_types::{LogicalType, NativeType};

const WIDTHS: [usize; 3] = [50, 500, 1_000];
const WARMUP_ITERS: usize = 20;

fn bench_iters(cols: usize) -> usize {
    match cols {
        0..=100 => 2_000,
        101..=500 => 400,
        _ => 200,
    }
}

fn build_wide_table(cols: usize) -> TableMeta {
    let mut columns = Vec::with_capacity(cols);
    for idx in 0..cols {
        let (native, logical) = match idx % 4 {
            0 => ("bigint", LogicalType::Int64),
            1 => ("nvarchar(128)", LogicalType::Utf8),
            2 => ("date", LogicalType::Date32),
            _ => ("float", LogicalType::Float64),
        };
        columns.push(ColumnMeta {
            name: format!("clinical_col_{idx:04}"),
            ordinal: u32::try_from(idx).expect("column ordinal fits u32"),
            native_type: NativeType::new(native),
            logical_type: logical,
            nullable: idx != 0,
            is_primary_key: idx == 0,
        });
    }

    TableMeta {
        id: TableId::new("dbo", format!("wide_clinical_{cols}")),
        columns,
        primary_key: vec!["clinical_col_0000".to_owned()],
        foreign_keys: vec![],
        estimated_rows: Some(100_000),
        estimated_bytes: Some(1024 * 1024),
    }
}

fn run_bench<F>(label: &str, cols: usize, iters: usize, mut f: F)
where
    F: FnMut(),
{
    for _ in 0..WARMUP_ITERS {
        f();
    }
    let start = Instant::now();
    for _ in 0..iters {
        f();
    }
    let elapsed = start.elapsed();
    let avg_us = (elapsed.as_secs_f64() * 1_000_000.0) / iters as f64;
    let ns_per_col = (avg_us * 1_000.0) / cols as f64;
    println!("{label:<46} iters={iters:<5} avg_us={avg_us:>9.2}  ns_per_col={ns_per_col:>8.2}");
}

fn main() {
    println!("=== unbak-core projection_lookup benchmark ===");
    for cols in WIDTHS {
        let table = build_wide_table(cols);
        // Project all columns in reverse order to exercise non-identity index mapping.
        let projected_names: Vec<String> =
            table.columns.iter().rev().map(|c| c.name.clone()).collect();
        let unresolved = Projection::new(projected_names).expect("valid projection");
        let resolved = unresolved
            .resolve(&table)
            .expect("valid resolved projection");
        let iters = bench_iters(cols);

        run_bench(&format!("resolve_{cols}cols"), cols, iters, || {
            let out = black_box(&unresolved)
                .resolve(black_box(&table))
                .expect("resolve");
            black_box(out);
        });

        run_bench(
            &format!("projected_schema_unresolved_{cols}cols"),
            cols,
            iters,
            || {
                let schema = black_box(&table)
                    .projected_arrow_schema(black_box(&unresolved))
                    .expect("projected_arrow_schema unresolved");
                black_box(schema);
            },
        );

        run_bench(
            &format!("projected_schema_resolved_{cols}cols"),
            cols,
            iters,
            || {
                let schema = black_box(&table)
                    .projected_arrow_schema(black_box(&resolved))
                    .expect("projected_arrow_schema resolved");
                black_box(schema);
            },
        );
    }
}
