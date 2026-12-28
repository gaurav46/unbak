//! Micro-benchmark harness for `unbak-policy` foreign-key rule propagation scaling
//! on reverse-ordered foreign-key chains of 50, 200, and 500 tables.
//!
//! Run with:
//! ```bash
//! cargo bench -p unbak-policy --bench fk_propagation_scaling --locked
//! ```

#![forbid(unsafe_code)]
#![expect(clippy::cast_precision_loss)]

use std::collections::BTreeSet;
use std::hint::black_box;
use std::time::Instant;

use unbak_core::TableId;
use unbak_policy::{
    FkColumnRuleState, FkPropagationColumn, FkPropagationEdge, FkPropagationInput,
    FkPropagationTable, PropagatableGenerator, TableMode, propagate_fk_diagnostics,
};

const WARMUP_ITERS: usize = 3;

fn build_reverse_chain(table_count: usize) -> FkPropagationInput {
    let generator = PropagatableGenerator::tokenize(Some("root_key"), true);
    let mut tables = Vec::with_capacity(table_count);
    for idx in 0..table_count {
        let rule = if idx == 0 {
            FkColumnRuleState::Propagatable(generator.clone())
        } else {
            FkColumnRuleState::Keep
        };
        tables.push(FkPropagationTable {
            table: TableId::new("dbo", format!("chain_{idx:04}")),
            mode: TableMode::DeIdentify,
            columns: vec![
                FkPropagationColumn {
                    name: "id".to_owned(),
                    rule,
                    fk_override: false,
                },
                FkPropagationColumn {
                    name: "payload".to_owned(),
                    rule: FkColumnRuleState::Keep,
                    fk_override: false,
                },
            ],
        });
    }

    // Reverse-ordered edges: worst case for full-edge fixed-point scans
    // (chain_{N-1} -> chain_{N-2}, ..., chain_1 -> chain_0).
    let mut edges = Vec::with_capacity(table_count.saturating_sub(1));
    for idx in (1..table_count).rev() {
        edges.push(FkPropagationEdge {
            child_table: TableId::new("dbo", format!("chain_{idx:04}")),
            parent_table: TableId::new("dbo", format!("chain_{:04}", idx - 1)),
            constraint_name: format!("fk_chain_{idx:04}"),
            is_virtual: false,
            column_pairs: vec![("id".to_owned(), "id".to_owned())],
        });
    }

    FkPropagationInput {
        tables,
        edges,
        cycle_break_edges: BTreeSet::new(),
    }
}

fn run_bench(label: &str, iters: usize, input: &FkPropagationInput) -> f64 {
    for _ in 0..WARMUP_ITERS {
        let diag = propagate_fk_diagnostics(black_box(input));
        black_box(diag.outcomes.len());
    }
    let start = Instant::now();
    for _ in 0..iters {
        let diag = propagate_fk_diagnostics(black_box(input));
        black_box(diag.outcomes.len());
    }
    let elapsed = start.elapsed();
    let avg_us = (elapsed.as_secs_f64() * 1_000_000.0) / iters as f64;
    let edges = input.edges.len();
    let ns_per_edge = (avg_us * 1_000.0) / edges.max(1) as f64;
    println!(
        "{label:<36} tables={:<4} edges={:<4} iters={:<4} avg_us={avg_us:>10.2}  ns_per_edge={ns_per_edge:>8.1}",
        input.tables.len(),
        edges,
        iters,
    );
    avg_us
}

fn main() {
    println!("=== unbak-policy fk_propagation_scaling benchmark (reverse-ordered chains) ===");
    let chain_50 = build_reverse_chain(50);
    let chain_200 = build_reverse_chain(200);
    let chain_500 = build_reverse_chain(500);

    let us_50 = run_bench("reverse_chain_50", 200, &chain_50);
    let us_200 = run_bench("reverse_chain_200", 50, &chain_200);
    let us_500 = run_bench("reverse_chain_500", 10, &chain_500);

    println!(
        "scaling ratios: 200/50 = {:.2}x (ideal linear ~4.0x), 500/50 = {:.2}x (ideal linear ~10.0x)",
        us_200 / us_50.max(f64::EPSILON),
        us_500 / us_50.max(f64::EPSILON),
    );
}
