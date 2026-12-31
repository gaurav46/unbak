//! Cross-language parity test verifying that Rust's [`propagate_fk_diagnostics`]
//! produces exact matching statuses, root sources, and generators against the shared
//! fixture also consumed by TypeScript's `resolvePolicyFkInheritance` in
//! `ui/src/lib/fkInheritance.test.ts`.

#![forbid(unsafe_code)]
#![expect(clippy::expect_used)]

use std::collections::{BTreeMap, BTreeSet};

use serde::Deserialize;
use unbak_core::TableId;
use unbak_policy::{
    FkColumnRuleState, FkPropagationColumn, FkPropagationEdge, FkPropagationInput,
    FkPropagationStatus, FkPropagationTable, PropagatableGenerator, TableMode,
    propagate_fk_diagnostics,
};

#[derive(Deserialize)]
struct ParityFixtureFile {
    scenarios: Vec<ParityScenario>,
}

#[derive(Deserialize)]
struct ParityScenario {
    name: String,
    tables: Vec<FixtureTable>,
    physical_fks: Vec<FixturePhysicalFk>,
    virtual_fks: Vec<FixtureVirtualFk>,
    cycle_break_edges: Vec<FixtureCycleBreakEdge>,
    expected: BTreeMap<String, ExpectedOutcome>,
}

#[derive(Deserialize)]
struct FixtureTable {
    schema: String,
    table: String,
    mode: String,
    columns: Vec<FixtureColumn>,
}

#[derive(Deserialize)]
struct FixtureColumn {
    name: String,
    action: String,
    #[serde(default)]
    key_name: Option<String>,
    #[serde(default)]
    transform_params: Option<FixtureTransformParams>,
    #[serde(default)]
    fk_override: bool,
}

#[derive(Deserialize)]
struct FixtureTransformParams {
    format_preserving: Option<bool>,
    consistent: Option<bool>,
    preserve_case: Option<bool>,
    consistent_with: Option<String>,
}

#[derive(Deserialize)]
struct FixturePhysicalFk {
    child_schema: String,
    child_table: String,
    constraint_name: String,
    columns: Vec<String>,
    parent_schema: String,
    parent_table: String,
    parent_columns: Vec<String>,
}

#[derive(Deserialize)]
struct FixtureVirtualFk {
    name: String,
    child_schema: String,
    child_table: String,
    child_columns: Vec<String>,
    parent_schema: String,
    parent_table: String,
    parent_columns: Vec<String>,
}

#[derive(Deserialize)]
struct FixtureCycleBreakEdge {
    from_schema: String,
    from_table: String,
    constraint_name: String,
}

#[derive(Deserialize)]
struct ExpectedOutcome {
    status: String,
    source_table_ref: String,
    source_column: String,
    constraint_name: String,
    is_virtual: bool,
    action: String,
    key_name: Option<String>,
    format_preserving: Option<bool>,
    preserve_case: Option<bool>,
}

fn parse_mode(mode: &str) -> TableMode {
    match mode {
        "de_identify" => Some(TableMode::DeIdentify),
        "incremental" => Some(TableMode::Incremental),
        "truncate" => Some(TableMode::Truncate),
        "preserve_destination" => Some(TableMode::PreserveDestination),
        _ => None,
    }
    .expect("valid fixture table mode")
}

fn parse_rule(col: &FixtureColumn) -> FkColumnRuleState {
    match col.action.as_str() {
        "keep" => FkColumnRuleState::Keep,
        "drop" => FkColumnRuleState::Drop,
        "tokenize" => FkColumnRuleState::Propagatable(PropagatableGenerator::tokenize(
            col.key_name.as_deref(),
            col.transform_params
                .as_ref()
                .and_then(|p| p.format_preserving)
                .unwrap_or(false),
        )),
        "character_scramble" => col
            .transform_params
            .as_ref()
            .and_then(|p| {
                PropagatableGenerator::character_scramble(
                    p.preserve_case.unwrap_or(true),
                    p.consistent == Some(true),
                    col.key_name.as_deref(),
                    p.consistent_with.as_deref(),
                )
            })
            .map_or_else(
                || FkColumnRuleState::Other {
                    label: col.action.clone(),
                },
                FkColumnRuleState::Propagatable,
            ),
        other => FkColumnRuleState::Other {
            label: other.to_owned(),
        },
    }
}

#[test]
fn rust_fk_propagation_matches_shared_parity_fixture() {
    let raw = include_str!("../../../testdata/fk_propagation_parity.json");
    let fixture: ParityFixtureFile = serde_json::from_str(raw).expect("valid parity fixture JSON");

    for scenario in &fixture.scenarios {
        let tables = scenario
            .tables
            .iter()
            .map(|t| FkPropagationTable {
                table: TableId::new(&t.schema, &t.table),
                mode: parse_mode(&t.mode),
                columns: t
                    .columns
                    .iter()
                    .map(|c| FkPropagationColumn {
                        name: c.name.clone(),
                        rule: parse_rule(c),
                        fk_override: c.fk_override,
                    })
                    .collect(),
            })
            .collect();

        let mut edges = Vec::new();
        for fk in &scenario.physical_fks {
            edges.push(FkPropagationEdge {
                child_table: TableId::new(&fk.child_schema, &fk.child_table),
                parent_table: TableId::new(&fk.parent_schema, &fk.parent_table),
                constraint_name: fk.constraint_name.clone(),
                is_virtual: false,
                column_pairs: fk
                    .columns
                    .iter()
                    .zip(&fk.parent_columns)
                    .map(|(c, p)| (c.clone(), p.clone()))
                    .collect(),
            });
        }
        for vfk in &scenario.virtual_fks {
            edges.push(FkPropagationEdge {
                child_table: TableId::new(&vfk.child_schema, &vfk.child_table),
                parent_table: TableId::new(&vfk.parent_schema, &vfk.parent_table),
                constraint_name: vfk.name.clone(),
                is_virtual: true,
                column_pairs: vfk
                    .child_columns
                    .iter()
                    .zip(&vfk.parent_columns)
                    .map(|(c, p)| (c.clone(), p.clone()))
                    .collect(),
            });
        }

        let cycle_break_edges: BTreeSet<(TableId, String)> = scenario
            .cycle_break_edges
            .iter()
            .map(|e| {
                (
                    TableId::new(&e.from_schema, &e.from_table),
                    e.constraint_name.clone(),
                )
            })
            .collect();

        let diagnostics = propagate_fk_diagnostics(&FkPropagationInput {
            tables,
            edges,
            cycle_break_edges,
        });

        assert_eq!(
            diagnostics.outcomes.len(),
            scenario.expected.len(),
            "outcome count mismatch in scenario `{}`",
            scenario.name
        );

        for (key, expected) in &scenario.expected {
            let (table_ref, col_name) = key.split_once('\0').expect("key contains NUL separator");
            let (schema, table) = table_ref
                .split_once('.')
                .expect("table_ref contains dot separator");
            let outcome = diagnostics
                .outcomes
                .get(&(TableId::new(schema, table), col_name.to_owned()))
                .expect("expected outcome key must be present in Rust diagnostics");

            let actual_status = match &outcome.status {
                FkPropagationStatus::Inherited => "inherited",
                FkPropagationStatus::Overridden => "overridden",
                FkPropagationStatus::Conflict(_) => "conflict",
            };
            assert_eq!(
                actual_status, expected.status,
                "scenario `{}`",
                scenario.name
            );
            assert_eq!(
                outcome.source_table.to_string(),
                expected.source_table_ref,
                "scenario `{}`",
                scenario.name
            );
            assert_eq!(
                outcome.source_column, expected.source_column,
                "scenario `{}`",
                scenario.name
            );
            assert_eq!(
                outcome.constraint_name, expected.constraint_name,
                "scenario `{}`",
                scenario.name
            );
            assert_eq!(
                outcome.is_virtual, expected.is_virtual,
                "scenario `{}`",
                scenario.name
            );
            assert_eq!(
                outcome.generator.rule_label(),
                expected.action,
                "scenario `{}`",
                scenario.name
            );
            assert_eq!(
                outcome.generator.key_ref(),
                expected.key_name.as_deref(),
                "scenario `{}`",
                scenario.name
            );
            match &outcome.generator {
                PropagatableGenerator::Tokenize {
                    format_preserving, ..
                } => {
                    assert_eq!(
                        Some(*format_preserving),
                        expected.format_preserving,
                        "scenario `{}`",
                        scenario.name
                    );
                }
                PropagatableGenerator::IntegerKey { .. } => {}
                PropagatableGenerator::CharacterScramble { preserve_case, .. }
                | PropagatableGenerator::CharacterSubstitution { preserve_case, .. } => {
                    assert_eq!(
                        Some(*preserve_case),
                        expected.preserve_case,
                        "scenario `{}`",
                        scenario.name
                    );
                }
            }
        }
    }
}
