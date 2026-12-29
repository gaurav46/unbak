//! Release benchmark for `privacy::compute_similar_column_groups` scaling on
//! 500-table and 1,000-table schemas with repeated common columns.
//!
//! Run with:
//! `cargo bench -p unbak-server --bench privacy_similarity_scaling`

#![forbid(unsafe_code)]
#![expect(clippy::cast_precision_loss)]

use std::hint::black_box;
use std::time::{Duration, Instant};

use unbak_server::models::{ColumnPrivacyStatus, PrivacyStatus};
use unbak_server::privacy::{DEFAULT_SIMILARITY_THRESHOLD, compute_similar_column_groups};

fn build_repeated_common_columns_schema(num_tables: usize) -> Vec<ColumnPrivacyStatus> {
    let common = [
        ("id", "Int64"),
        ("created_at", "TimestampUs"),
        ("updated_at", "TimestampUs"),
        ("deleted_at", "TimestampUs"),
        ("tenant_id", "Uuid"),
    ];
    let mut columns = Vec::with_capacity(num_tables * common.len());
    for t in 0..num_tables {
        let table = format!("table_{t:04}");
        for &(col_name, logical_type) in &common {
            columns.push(ColumnPrivacyStatus {
                schema_name: "public".to_owned(),
                table_name: table.clone(),
                table_ref: format!("public.{table}"),
                column_name: col_name.to_owned(),
                logical_type: logical_type.to_owned(),
                table_included: true,
                status: PrivacyStatus::NotSensitive,
                label: None,
                label_source: "none".to_owned(),
                current_action: None,
                recommended_action: None,
                detector: None,
                confidence_score: None,
                policy_comment: None,
                fk_inheritance: None,
            });
        }
    }
    columns
}

fn bench_schema(num_tables: usize, iters: usize) {
    let columns = build_repeated_common_columns_schema(num_tables);
    // Warmup
    let warm = compute_similar_column_groups(black_box(&columns), DEFAULT_SIMILARITY_THRESHOLD);
    assert_eq!(warm.len(), 5);
    assert!(warm.iter().all(|g| g.members.len() == num_tables));

    let mut samples_ns = Vec::with_capacity(iters);
    let wall_start = Instant::now();
    for _ in 0..iters {
        let t0 = Instant::now();
        let groups =
            compute_similar_column_groups(black_box(&columns), DEFAULT_SIMILARITY_THRESHOLD);
        let elapsed = t0.elapsed();
        black_box(&groups);
        samples_ns.push(u64::try_from(elapsed.as_nanos()).unwrap_or(u64::MAX));
    }
    let wall = wall_start.elapsed();
    samples_ns.sort_unstable();
    let n = samples_ns.len();
    let p50_ms = samples_ns[(n * 50) / 100] as f64 / 1_000_000.0;
    let p95_ms = samples_ns[(n * 95) / 100] as f64 / 1_000_000.0;
    let mean_ms = (wall.as_secs_f64() * 1_000.0) / (iters as f64);

    println!(
        "privacy_similarity_scaling ({num_tables} tables x 5 cols, {iters} iters): \
         mean={mean_ms:.3}ms p50={p50_ms:.3}ms p95={p95_ms:.3}ms total={wall:?}"
    );
    assert!(
        Duration::from_nanos(samples_ns[(n * 95) / 100]) < Duration::from_secs(5),
        "p95 exceeded generous sanity guard"
    );
}

fn main() {
    bench_schema(500, 15);
    bench_schema(1_000, 10);
}
