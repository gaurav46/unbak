//! Release benchmark for `policy_inheritance::resolve_child_definition` and
//! `policy_inheritance::compute_override_patch_lenient` scaling with 500 tables,
//! 2,000 column overrides, and 200 row rules per table.
//!
//! Run with:
//! `cargo bench -p unbak-server --bench policy_inheritance_scaling`

#![forbid(unsafe_code)]
#![expect(clippy::cast_precision_loss)]

use std::collections::BTreeMap;
use std::hint::black_box;
use std::time::{Duration, Instant};

use unbak_server::models::{
    ColumnAction, PolicyColumnOverride, PolicyColumnRule, PolicyDefinition, PolicyEnvironment,
    PolicyOverridePatch, PolicyRowOverride, PolicyRowRule, PolicyTableOverride, PolicyTableRule,
    RowColumnOverride, TableMode,
};
use unbak_server::policy_inheritance::{compute_override_patch_lenient, resolve_child_definition};

const PARENT_TABLES: usize = 450;
const CHILD_ONLY_TABLES: usize = 50;
const TOTAL_TABLES: usize = PARENT_TABLES + CHILD_ONLY_TABLES;
const COL_OVERRIDES_PER_TABLE: usize = 4;
const ROW_RULES_PER_TABLE: usize = 200;

fn col(name: &str, action: ColumnAction, locked: bool) -> PolicyColumnRule {
    PolicyColumnRule {
        column: name.to_owned(),
        output_name: None,
        classification: None,
        action,
        entity_type: None,
        key_name: None,
        transform_params: None,
        preset_id: None,
        comment: None,
        fk_override: false,
        locked_for_children: locked,
    }
}

fn make_row_rule(idx: usize, col_name: &str, action: ColumnAction) -> PolicyRowRule {
    let mut column_overrides = BTreeMap::new();
    column_overrides.insert(col_name.to_owned(), RowColumnOverride::Action(action));
    PolicyRowRule {
        exclude_when: None,
        when: Some(format!("id == {idx}")),
        column_overrides,
    }
}

fn build_fixture() -> (PolicyDefinition, PolicyDefinition, PolicyOverridePatch) {
    let mut parent_tables = Vec::with_capacity(PARENT_TABLES);
    let mut child_tables = Vec::with_capacity(TOTAL_TABLES);
    let mut table_overrides = Vec::with_capacity(CHILD_ONLY_TABLES);
    let mut column_overrides = Vec::with_capacity(TOTAL_TABLES * COL_OVERRIDES_PER_TABLE);
    let mut row_overrides = Vec::with_capacity(TOTAL_TABLES);

    for t in 0..PARENT_TABLES {
        let schema = "public".to_owned();
        let table = format!("table_{t:04}");

        let mut p_rows = Vec::with_capacity(ROW_RULES_PER_TABLE);
        let mut c_rows = Vec::with_capacity(ROW_RULES_PER_TABLE);
        for r in 0..ROW_RULES_PER_TABLE {
            if r < 10 {
                // Locked parent row rules; child drops the first 2 so restoration path runs.
                let p_rule = make_row_rule(r, "ssn", ColumnAction::Redact);
                if r >= 2 {
                    c_rows.push(p_rule.clone());
                }
                p_rows.push(p_rule);
            } else if r < 150 {
                // Shared unlocked row rules.
                let rule = make_row_rule(r, "email", ColumnAction::Fake);
                p_rows.push(rule.clone());
                c_rows.push(rule);
            } else {
                // Parent has one set of unlocked rules; child replaces them with different rules.
                p_rows.push(make_row_rule(r, "email", ColumnAction::Redact));
                c_rows.push(make_row_rule(r + 10_000, "email", ColumnAction::Tokenize));
            }
        }
        // Add 2 child rules attempting to override locked `ssn` plus `email` to exercise stripping.
        for extra in 0..2 {
            let mut ov = BTreeMap::new();
            ov.insert(
                "ssn".to_owned(),
                RowColumnOverride::Action(ColumnAction::Keep),
            );
            ov.insert(
                "email".to_owned(),
                RowColumnOverride::Action(ColumnAction::Fake),
            );
            c_rows.push(PolicyRowRule {
                exclude_when: None,
                when: Some(format!("id == {}", 50_000 + extra)),
                column_overrides: ov,
            });
        }

        parent_tables.push(PolicyTableRule {
            schema_name: schema.clone(),
            table_name: table.clone(),
            mode: TableMode::DeIdentify,
            incremental: None,
            entity_type: None,
            entity_key_column: None,
            columns: vec![
                col("id", ColumnAction::Keep, false),
                col("email", ColumnAction::Redact, false),
                col("ssn", ColumnAction::Redact, true),
            ],
            rows: p_rows,
            where_filter: None,
        });

        let mut c_cols = vec![
            col("id", ColumnAction::Keep, false),
            col("email", ColumnAction::Fake, false),
            col("ssn", ColumnAction::Redact, false),
        ];
        column_overrides.push(PolicyColumnOverride {
            schema_name: schema.clone(),
            table_name: table.clone(),
            column: "email".to_owned(),
            rule: Some(col("email", ColumnAction::Fake, false)),
        });
        for extra_col in 0..(COL_OVERRIDES_PER_TABLE - 1) {
            let col_name = format!("child_col_{extra_col}");
            let rule = col(&col_name, ColumnAction::Tokenize, false);
            c_cols.push(rule.clone());
            column_overrides.push(PolicyColumnOverride {
                schema_name: schema.clone(),
                table_name: table.clone(),
                column: col_name,
                rule: Some(rule),
            });
        }

        row_overrides.push(PolicyRowOverride {
            schema_name: schema.clone(),
            table_name: table.clone(),
            rows: c_rows.clone(),
        });

        child_tables.push(PolicyTableRule {
            schema_name: schema,
            table_name: table,
            mode: TableMode::DeIdentify,
            incremental: None,
            entity_type: None,
            entity_key_column: None,
            columns: c_cols,
            rows: c_rows,
            where_filter: None,
        });
    }

    for t in 0..CHILD_ONLY_TABLES {
        let schema = "analytics".to_owned();
        let table = format!("child_only_{t:04}");
        let mut c_cols = Vec::with_capacity(COL_OVERRIDES_PER_TABLE);
        for c in 0..COL_OVERRIDES_PER_TABLE {
            let col_name = format!("col_{c}");
            let rule = col(&col_name, ColumnAction::Keep, false);
            c_cols.push(rule.clone());
            column_overrides.push(PolicyColumnOverride {
                schema_name: schema.clone(),
                table_name: table.clone(),
                column: col_name,
                rule: Some(rule),
            });
        }
        let rows: Vec<PolicyRowRule> = (0..ROW_RULES_PER_TABLE)
            .map(|r| make_row_rule(r, "col_0", ColumnAction::Redact))
            .collect();

        table_overrides.push(PolicyTableOverride {
            schema_name: schema.clone(),
            table_name: table.clone(),
            excluded: false,
            mode: Some(TableMode::DeIdentify),
            incremental: Some(None),
            entity_type: Some(None),
            entity_key_column: Some(None),
        });
        row_overrides.push(PolicyRowOverride {
            schema_name: schema.clone(),
            table_name: table.clone(),
            rows: rows.clone(),
        });
        child_tables.push(PolicyTableRule {
            schema_name: schema,
            table_name: table,
            mode: TableMode::DeIdentify,
            incremental: None,
            entity_type: None,
            entity_key_column: None,
            columns: c_cols,
            rows,
            where_filter: None,
        });
    }

    assert_eq!(child_tables.len(), TOTAL_TABLES);
    assert_eq!(
        column_overrides.len(),
        TOTAL_TABLES * COL_OVERRIDES_PER_TABLE
    );

    let parent_def = PolicyDefinition {
        tables: parent_tables,
        subsetting: None,
        virtual_foreign_keys: vec![],
    };
    let child_def = PolicyDefinition {
        tables: child_tables,
        subsetting: None,
        virtual_foreign_keys: vec![],
    };
    let patch = PolicyOverridePatch {
        table_overrides,
        column_overrides,
        row_overrides,
        subsetting_override: None,
        virtual_foreign_keys_override: None,
    };
    (parent_def, child_def, patch)
}

fn measure<F>(label: &str, iters: usize, mut f: F)
where
    F: FnMut(),
{
    // Warmup
    f();

    let mut samples_ns = Vec::with_capacity(iters);
    let wall_start = Instant::now();
    for _ in 0..iters {
        let t0 = Instant::now();
        f();
        let elapsed = t0.elapsed();
        samples_ns.push(u64::try_from(elapsed.as_nanos()).unwrap_or(u64::MAX));
    }
    let wall = wall_start.elapsed();
    samples_ns.sort_unstable();
    let n = samples_ns.len();
    let p50_ms = samples_ns[(n * 50) / 100] as f64 / 1_000_000.0;
    let p95_ms = samples_ns[(n * 95) / 100] as f64 / 1_000_000.0;
    let mean_ms = (wall.as_secs_f64() * 1_000.0) / (iters as f64);

    println!(
        "{label} ({TOTAL_TABLES} tables, {} col overrides, {ROW_RULES_PER_TABLE} rows/table, {iters} iters): \
         mean={mean_ms:.3}ms p50={p50_ms:.3}ms p95={p95_ms:.3}ms total={wall:?}",
        TOTAL_TABLES * COL_OVERRIDES_PER_TABLE
    );
    assert!(
        Duration::from_nanos(samples_ns[(n * 95) / 100]) < Duration::from_secs(30),
        "{label} p95 exceeded generous sanity guard"
    );
}

fn main() {
    let (parent_def, child_def, patch) = build_fixture();

    measure("resolve_child_definition", 5, || {
        let merged = resolve_child_definition(
            black_box(&parent_def),
            black_box(&patch),
            black_box(Some(&parent_def)),
            PolicyEnvironment::LowerEnv,
        );
        assert_eq!(merged.definition.tables.len(), TOTAL_TABLES);
        black_box(&merged);
    });

    measure("compute_override_patch_lenient", 5, || {
        let (computed_patch, conflicts) =
            compute_override_patch_lenient(black_box(&parent_def), black_box(&child_def));
        assert_eq!(
            computed_patch.column_overrides.len(),
            TOTAL_TABLES * COL_OVERRIDES_PER_TABLE
        );
        assert!(!conflicts.is_empty());
        black_box((&computed_patch, &conflicts));
    });
}
