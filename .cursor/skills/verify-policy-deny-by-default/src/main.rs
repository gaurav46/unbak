//! Exhaustive bounded checker for ADR 0006 deny-by-default on `PolicyCompiler` and `DeidTransform`.
//!
//! Synthetic catalog and values only. Prints a finding and exits 2 on the first broken invariant.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use arrow_array::{Array, Date32Array, Int32Array, RecordBatch, StringArray};
use arrow_schema::{DataType, Field, Schema};
use async_trait::async_trait;
use unbak_core::{
    ClassificationLabel, ColumnMeta, KeyProvider, SecretBytes, TableId, TableMeta, Transform,
};
use unbak_deid::DeidTransform;
use unbak_policy::{
    ColumnPolicy, ColumnRule, EntityBinding, EntityType, EnvironmentTag, PolicyCompiler,
    PolicyError, PolicySpec, PolicyState, RowPredicate, RowRule, TableMode, TablePolicy,
};
use unbak_types::{LogicalType, NativeType};

const COLS: [&str; 4] = ["id", "ssn", "status", "notes"];

#[derive(Clone, Copy, Debug)]
enum ListChoice {
    Omit,
    Keep,
    Drop,
    Null,
}

struct SyntheticKeys;

#[async_trait]
impl KeyProvider for SyntheticKeys {
    async fn get_key(&self, _key_id: &str) -> unbak_core::Result<SecretBytes> {
        Ok(SecretBytes::new(vec![7u8; 32]))
    }
}

fn catalog() -> TableMeta {
    let types = [
        LogicalType::Int32,
        LogicalType::Utf8,
        LogicalType::Utf8,
        LogicalType::Utf8,
    ];
    TableMeta {
        id: TableId::new("dbo", "patients"),
        columns: COLS
            .iter()
            .enumerate()
            .map(|(i, name)| ColumnMeta {
                name: (*name).to_owned(),
                ordinal: u32::try_from(i).expect("ordinal"),
                native_type: NativeType::new(types[i].to_string()),
                logical_type: types[i].clone(),
                nullable: true,
                is_primary_key: i == 0,
            })
            .collect(),
        primary_key: vec!["id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: Some(2),
        estimated_bytes: None,
    }
}

fn classifications() -> BTreeMap<String, ClassificationLabel> {
    BTreeMap::from([
        ("id".to_owned(), ClassificationLabel::Pii),
        ("ssn".to_owned(), ClassificationLabel::PhiDirect),
        ("status".to_owned(), ClassificationLabel::Public),
        ("notes".to_owned(), ClassificationLabel::Confidential),
    ])
}

fn spec(
    choices: [ListChoice; 4],
    row_rules: Vec<RowRule>,
    state: PolicyState,
    env: EnvironmentTag,
) -> PolicySpec {
    let mut columns = Vec::new();
    for (i, choice) in choices.iter().enumerate() {
        let rule = match choice {
            ListChoice::Omit => continue,
            ListChoice::Keep => ColumnRule::Keep,
            ListChoice::Drop => ColumnRule::Drop,
            ListChoice::Null => ColumnRule::Null,
        };
        columns.push(ColumnPolicy::new(COLS[i], rule));
    }
    PolicySpec {
        subsetting: None,
        id: "fv-deny".to_owned(),
        version: 1,
        state,
        environment: env,
        tables: vec![TablePolicy {
            mode: TableMode::DeIdentify,
            table: TableId::new("dbo", "patients"),
            columns,
            row_rules,
            entity_binding: None,
            extra_entity_keys: BTreeMap::new(),
        }],
    }
}

fn decode_choices(n: usize) -> [ListChoice; 4] {
    let mut choices = [ListChoice::Omit; 4];
    let mut x = n;
    for slot in &mut choices {
        *slot = match x % 4 {
            0 => ListChoice::Omit,
            1 => ListChoice::Keep,
            2 => ListChoice::Drop,
            _ => ListChoice::Null,
        };
        x /= 4;
    }
    choices
}

fn allowed_output(choices: [ListChoice; 4]) -> BTreeSet<String> {
    let mut out = BTreeSet::new();
    for (i, choice) in choices.iter().enumerate() {
        if matches!(choice, ListChoice::Keep | ListChoice::Null) {
            out.insert(COLS[i].to_owned());
        }
    }
    out
}

fn fail(msg: impl AsRef<str>) -> ! {
    eprintln!("FINDING: {}", msg.as_ref());
    std::process::exit(2);
}

fn check_plan(
    label: &str,
    choices: [ListChoice; 4],
    helpers: &BTreeSet<String>,
    plan: &unbak_policy::CompiledTablePlan,
) {
    let allowed = allowed_output(choices);
    for col in &plan.output_columns {
        if !allowed.contains(&col.name) {
            fail(format!(
                "{label}: output column `{}` is not an allow-listed non-Drop column",
                col.name
            ));
        }
    }
    let output_names: BTreeSet<String> =
        plan.output_columns.iter().map(|c| c.name.clone()).collect();
    if output_names != allowed {
        fail(format!(
            "{label}: output_columns {output_names:?} != allow-listed non-Drop {allowed:?}"
        ));
    }
    for hidden in &plan.hidden_columns {
        if output_names.contains(hidden) {
            fail(format!("{label}: hidden column `{hidden}` also in output"));
        }
        if !helpers.contains(hidden) {
            fail(format!(
                "{label}: hidden column `{hidden}` is not a required helper"
            ));
        }
        if allowed.contains(hidden) {
            fail(format!(
                "{label}: allow-listed output column `{hidden}` marked hidden"
            ));
        }
    }
    let proj: BTreeSet<String> = plan
        .selection
        .projection
        .columns()
        .iter()
        .cloned()
        .collect();
    let mut expected_proj = allowed.clone();
    expected_proj.extend(helpers.iter().cloned());
    if proj != expected_proj {
        fail(format!(
            "{label}: projection {proj:?} != output∪helpers {expected_proj:?}"
        ));
    }
    for name in plan.selection.projection.columns() {
        let Some(idx) = COLS.iter().position(|c| *c == name) else {
            fail(format!("{label}: projection names unknown column `{name}`"));
        };
        let omitted_or_drop = matches!(choices[idx], ListChoice::Omit | ListChoice::Drop);
        if omitted_or_drop && !helpers.contains(name) {
            fail(format!(
                "{label}: projection includes `{name}` which is omitted/dropped and not a helper"
            ));
        }
    }
}

fn batch_for(plan: &unbak_policy::CompiledTablePlan) -> RecordBatch {
    let mut fields = Vec::new();
    let mut arrays: Vec<Arc<dyn arrow_array::Array>> = Vec::new();
    for name in plan.selection.projection.columns() {
        if name == "id" {
            fields.push(Field::new(name, DataType::Int32, true));
            arrays.push(Arc::new(Int32Array::from(vec![Some(1), Some(2)])));
        } else {
            fields.push(Field::new(name, DataType::Utf8, true));
            let vals = if name == "status" {
                vec![Some("dropme"), Some("keepme")]
            } else if name == "ssn" {
                vec![Some("SYN-SSN-AAA"), Some("SYN-SSN-BBB")]
            } else {
                vec![Some("n1"), Some("n2")]
            };
            arrays.push(Arc::new(StringArray::from(vals)));
        }
    }
    RecordBatch::try_new(Arc::new(Schema::new(fields)), arrays).expect("synthetic batch")
}

async fn check_transform(
    label: &str,
    choices: [ListChoice; 4],
    ri: usize,
    plan: unbak_policy::CompiledTablePlan,
) {
    if !plan.required_key_refs.is_empty() {
        return;
    }
    let xform = DeidTransform::from_plan(plan.clone(), &SyntheticKeys)
        .await
        .unwrap_or_else(|e| fail(format!("{label}: from_plan {e}")));
    let out = xform
        .apply(batch_for(&plan))
        .unwrap_or_else(|e| fail(format!("{label}: apply {e}")));
    let out_names: Vec<String> = out
        .schema()
        .fields()
        .iter()
        .map(|f| f.name().clone())
        .collect();
    let expected: Vec<String> = plan.output_columns.iter().map(|c| c.name.clone()).collect();
    if out_names != expected {
        fail(format!(
            "{label}: emitted {out_names:?} != output_columns {expected:?}"
        ));
    }
    for hidden in &plan.hidden_columns {
        if out.schema().index_of(hidden).is_ok() {
            fail(format!("{label}: hidden `{hidden}` survived transform"));
        }
    }
    if ri == 1 || ri == 2 {
        assert_surviving_non_matching_row(label, choices, ri, &plan, &out).await;
    }
    if ri == 2 && !allowed_output(choices).contains("ssn") && out.schema().index_of("ssn").is_ok() {
        fail(format!("{label}: ssn emitted after helper-only projection"));
    }
}

fn kept_row_value(name: &str) -> &str {
    match name {
        "ssn" => "SYN-SSN-BBB",
        "status" => "keepme",
        "notes" => "n2",
        other => other,
    }
}

fn assert_keep_column_is_surviving_row(
    label: &str,
    plan: &unbak_policy::CompiledTablePlan,
    out: &RecordBatch,
) -> bool {
    let mut identified = false;
    for col in &plan.output_columns {
        if !matches!(col.rule, ColumnRule::Keep) {
            continue;
        }
        identified = true;
        let idx = out
            .schema()
            .index_of(&col.name)
            .unwrap_or_else(|_| fail(format!("{label}: kept column `{}` missing", col.name)));
        if col.name == "id" {
            let arr = out
                .column(idx)
                .as_any()
                .downcast_ref::<Int32Array>()
                .unwrap_or_else(|| fail(format!("{label}: id column is not Int32")));
            if arr.is_null(0) || arr.value(0) != 2 {
                fail(format!(
                    "{label}: surviving row is not the non-matching fixture row (id={})",
                    if arr.is_null(0) {
                        "null".to_owned()
                    } else {
                        arr.value(0).to_string()
                    }
                ));
            }
        } else {
            let arr = out
                .column(idx)
                .as_any()
                .downcast_ref::<StringArray>()
                .unwrap_or_else(|| fail(format!("{label}: `{}` column is not Utf8", col.name)));
            let expected = kept_row_value(&col.name);
            if arr.is_null(0) || arr.value(0) != expected {
                fail(format!(
                    "{label}: surviving `{}` is not the non-matching fixture value",
                    col.name
                ));
            }
        }
    }
    identified
}

async fn assert_surviving_non_matching_row(
    label: &str,
    choices: [ListChoice; 4],
    ri: usize,
    plan: &unbak_policy::CompiledTablePlan,
    out: &RecordBatch,
) {
    let predicate = if ri == 1 {
        "status = 'dropme'"
    } else {
        "ssn = 'SYN-SSN-AAA'"
    };
    if out.num_rows() != 1 {
        fail(format!(
            "{label}: ExcludeWhen {predicate} left {} rows",
            out.num_rows()
        ));
    }
    if assert_keep_column_is_surviving_row(label, plan, out) {
        return;
    }

    // All emitted columns are Null, so identify the surviving row with an auxiliary Keep of `id`.
    let mut identity_choices = choices;
    identity_choices[0] = ListChoice::Keep;
    let rules = vec![RowRule::ExcludeWhen(
        RowPredicate::parse(predicate).expect("pred"),
    )];
    let identity_plan = PolicyCompiler::compile(
        &spec(
            identity_choices,
            rules,
            PolicyState::Approved,
            EnvironmentTag::ProdAnalytics,
        ),
        &catalog(),
        &classifications(),
    )
    .unwrap_or_else(|e| fail(format!("{label}: identity compile {e}")));
    let xform = DeidTransform::from_plan(identity_plan.clone(), &SyntheticKeys)
        .await
        .unwrap_or_else(|e| fail(format!("{label}: identity from_plan {e}")));
    let identity_out = xform
        .apply(batch_for(&identity_plan))
        .unwrap_or_else(|e| fail(format!("{label}: identity apply {e}")));
    if identity_out.num_rows() != 1 {
        fail(format!(
            "{label}: identity ExcludeWhen {predicate} left {} rows",
            identity_out.num_rows()
        ));
    }
    if !assert_keep_column_is_surviving_row(label, &identity_plan, &identity_out) {
        fail(format!("{label}: identity plan emitted no Keep column"));
    }
}

fn check_dateshift() {
    let dob_table = TableMeta {
        id: TableId::new("dbo", "patients"),
        columns: vec![
            ColumnMeta {
                name: "patient_id".to_owned(),
                ordinal: 0,
                native_type: NativeType::new("int"),
                logical_type: LogicalType::Int32,
                nullable: false,
                is_primary_key: true,
            },
            ColumnMeta {
                name: "dob".to_owned(),
                ordinal: 1,
                native_type: NativeType::new("date"),
                logical_type: LogicalType::Date32,
                nullable: false,
                is_primary_key: false,
            },
            ColumnMeta {
                name: "ssn".to_owned(),
                ordinal: 2,
                native_type: NativeType::new("varchar"),
                logical_type: LogicalType::Utf8,
                nullable: true,
                is_primary_key: false,
            },
        ],
        primary_key: vec!["patient_id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: Some(1),
        estimated_bytes: None,
    };
    let dob_cls = BTreeMap::from([
        ("patient_id".to_owned(), ClassificationLabel::Pii),
        ("dob".to_owned(), ClassificationLabel::PhiQuasi),
        ("ssn".to_owned(), ClassificationLabel::PhiDirect),
    ]);
    let policy = PolicySpec {
        subsetting: None,
        id: "fv-shift".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            mode: TableMode::DeIdentify,
            table: TableId::new("dbo", "patients"),
            columns: vec![ColumnPolicy::new(
                "dob",
                ColumnRule::DateShift {
                    key_ref: "shift-key".to_owned(),
                    max_days: 30,
                    entity_type: None,
                    generalize_over_89: true,
                },
            )],
            row_rules: vec![],
            entity_binding: Some(EntityBinding {
                table: TableId::new("dbo", "patients"),
                primary_entity: EntityType::Patient,
                key_column: "patient_id".to_owned(),
                link_entity: None,
            }),
            extra_entity_keys: BTreeMap::new(),
        }],
    };
    let plan = PolicyCompiler::compile(&policy, &dob_table, &dob_cls)
        .unwrap_or_else(|e| fail(format!("dateshift compile {e}")));
    if plan.output_columns.iter().any(|c| c.name != "dob") {
        fail("dateshift output is not exactly dob");
    }
    if plan.hidden_columns != vec!["patient_id".to_owned()] {
        fail(format!("dateshift hidden {:?}", plan.hidden_columns));
    }
    let proj = plan.selection.projection.columns();
    if proj != ["dob", "patient_id"] {
        fail(format!("dateshift projection {proj:?}"));
    }
    if proj.iter().any(|c| c == "ssn") {
        fail("dateshift projected unlisted ssn");
    }
}

async fn check_dateshift_emit() {
    let dob_table = TableMeta {
        id: TableId::new("dbo", "patients"),
        columns: vec![
            ColumnMeta {
                name: "patient_id".to_owned(),
                ordinal: 0,
                native_type: NativeType::new("int"),
                logical_type: LogicalType::Int32,
                nullable: false,
                is_primary_key: true,
            },
            ColumnMeta {
                name: "dob".to_owned(),
                ordinal: 1,
                native_type: NativeType::new("date"),
                logical_type: LogicalType::Date32,
                nullable: false,
                is_primary_key: false,
            },
            ColumnMeta {
                name: "ssn".to_owned(),
                ordinal: 2,
                native_type: NativeType::new("varchar"),
                logical_type: LogicalType::Utf8,
                nullable: true,
                is_primary_key: false,
            },
        ],
        primary_key: vec!["patient_id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: Some(1),
        estimated_bytes: None,
    };
    let dob_cls = BTreeMap::from([
        ("patient_id".to_owned(), ClassificationLabel::Pii),
        ("dob".to_owned(), ClassificationLabel::PhiQuasi),
        ("ssn".to_owned(), ClassificationLabel::PhiDirect),
    ]);
    let policy = PolicySpec {
        subsetting: None,
        id: "fv-shift".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            mode: TableMode::DeIdentify,
            table: TableId::new("dbo", "patients"),
            columns: vec![ColumnPolicy::new(
                "dob",
                ColumnRule::DateShift {
                    key_ref: "shift-key".to_owned(),
                    max_days: 30,
                    entity_type: None,
                    generalize_over_89: true,
                },
            )],
            row_rules: vec![],
            entity_binding: Some(EntityBinding {
                table: TableId::new("dbo", "patients"),
                primary_entity: EntityType::Patient,
                key_column: "patient_id".to_owned(),
                link_entity: None,
            }),
            extra_entity_keys: BTreeMap::new(),
        }],
    };
    let plan = PolicyCompiler::compile(&policy, &dob_table, &dob_cls)
        .unwrap_or_else(|e| fail(format!("dateshift compile {e}")));
    let xform = DeidTransform::from_plan(plan, &SyntheticKeys)
        .await
        .unwrap_or_else(|e| fail(format!("dateshift from_plan {e}")));
    let batch = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("dob", DataType::Date32, false),
            Field::new("patient_id", DataType::Int32, false),
        ])),
        vec![
            Arc::new(Date32Array::from(vec![10_000])),
            Arc::new(Int32Array::from(vec![1])),
        ],
    )
    .expect("shift batch");
    let out = xform
        .apply(batch)
        .unwrap_or_else(|e| fail(format!("dateshift apply {e}")));
    let names: Vec<_> = out
        .schema()
        .fields()
        .iter()
        .map(|f| f.name().clone())
        .collect();
    if names != vec!["dob".to_owned()] {
        fail(format!("dateshift emitted {names:?}"));
    }
}

fn check_truncate(table: &TableMeta, cls: &BTreeMap<String, ClassificationLabel>) {
    let choices = [
        ListChoice::Keep,
        ListChoice::Omit,
        ListChoice::Keep,
        ListChoice::Omit,
    ];
    let mut policy = spec(
        choices,
        vec![],
        PolicyState::Approved,
        EnvironmentTag::ProdAnalytics,
    );
    policy.tables[0].mode = TableMode::Truncate;
    policy.tables[0].row_rules = vec![RowRule::ExcludeWhen(
        RowPredicate::parse("ssn = 'SYN-SSN-AAA'").expect("pred"),
    )];
    let plan = PolicyCompiler::compile(&policy, table, cls)
        .unwrap_or_else(|e| fail(format!("truncate compile {e}")));
    if !plan.hidden_columns.is_empty() {
        fail(format!("truncate hidden {:?}", plan.hidden_columns));
    }
    if plan.selection.projection.columns() != ["id", "status"] {
        fail(format!(
            "truncate projection {:?}",
            plan.selection.projection.columns()
        ));
    }
}

async fn check_conditional(table: &TableMeta, cls: &BTreeMap<String, ClassificationLabel>) {
    let choices = [
        ListChoice::Keep,
        ListChoice::Omit,
        ListChoice::Keep,
        ListChoice::Omit,
    ];
    let rules = vec![RowRule::ConditionalColumn {
        when: RowPredicate::parse("ssn = 'SYN-SSN-AAA'").expect("pred"),
        column: "status".to_owned(),
        rule: ColumnRule::Null,
    }];
    let policy = spec(
        choices,
        rules,
        PolicyState::Approved,
        EnvironmentTag::ProdAnalytics,
    );
    let plan = PolicyCompiler::compile(&policy, table, cls)
        .unwrap_or_else(|e| fail(format!("conditional compile {e}")));
    if plan.hidden_columns != vec!["ssn".to_owned()] {
        fail(format!("conditional hidden {:?}", plan.hidden_columns));
    }
    if plan.output_columns.iter().any(|c| c.name == "ssn") {
        fail("conditional emitted ssn");
    }
    let xform = DeidTransform::from_plan(plan.clone(), &SyntheticKeys)
        .await
        .unwrap_or_else(|e| fail(format!("conditional from_plan {e}")));
    let out = xform
        .apply(batch_for(&plan))
        .unwrap_or_else(|e| fail(format!("conditional apply {e}")));
    if out.schema().index_of("ssn").is_ok() {
        fail("conditional transform leaked ssn");
    }

    let lower_keep = spec(
        choices,
        vec![RowRule::ConditionalColumn {
            when: RowPredicate::parse("status = 'keepme'").expect("pred"),
            column: "id".to_owned(),
            rule: ColumnRule::Keep,
        }],
        PolicyState::Approved,
        EnvironmentTag::LowerEnv,
    );
    // id is Pii, Keep is allowed. Use ssn listed as Null with conditional Keep.
    let _ = lower_keep;
    let ssn_null_keep = PolicySpec {
        subsetting: None,
        id: "fv-cond-lower".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            mode: TableMode::DeIdentify,
            table: TableId::new("dbo", "patients"),
            columns: vec![
                ColumnPolicy::new("id", ColumnRule::Keep),
                ColumnPolicy::new("ssn", ColumnRule::Null),
            ],
            row_rules: vec![RowRule::ConditionalColumn {
                when: RowPredicate::parse("status = 'keepme'").expect("pred"),
                column: "ssn".to_owned(),
                rule: ColumnRule::Keep,
            }],
            entity_binding: None,
            extra_entity_keys: BTreeMap::new(),
        }],
    };
    match PolicyCompiler::compile(&ssn_null_keep, table, cls) {
        Err(PolicyError::LowerEnvKeepForbidden { column, .. }) if column == "ssn" => {}
        other => fail(format!(
            "lower-env conditional keep on ssn should fail, got {other:?}"
        )),
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let table = catalog();
    let cls = classifications();
    let mut compiled_ok = 0usize;
    let mut rejected = 0usize;
    let mut transformed = 0usize;

    let valid = [
        ListChoice::Keep,
        ListChoice::Omit,
        ListChoice::Keep,
        ListChoice::Omit,
    ];
    let draft = spec(
        valid,
        vec![],
        PolicyState::Draft,
        EnvironmentTag::ProdAnalytics,
    );
    match PolicyCompiler::compile(&draft, &table, &cls) {
        Err(PolicyError::PolicyNotApproved { .. }) => {}
        other => fail(format!(
            "draft compile should fail PolicyNotApproved, got {other:?}"
        )),
    }
    let mut other_table = table.clone();
    other_table.id = TableId::new("dbo", "unlisted");
    let approved = spec(
        valid,
        vec![],
        PolicyState::Approved,
        EnvironmentTag::ProdAnalytics,
    );
    match PolicyCompiler::compile(&approved, &other_table, &cls) {
        Err(PolicyError::TableNotInPolicy { .. }) => {}
        other => fail(format!("unlisted table should fail, got {other:?}")),
    }

    for n in 0..256 {
        let choices = decode_choices(n);
        let row_variants: [Vec<RowRule>; 3] = [
            vec![],
            vec![RowRule::ExcludeWhen(
                RowPredicate::parse("status = 'dropme'").expect("pred"),
            )],
            vec![RowRule::ExcludeWhen(
                RowPredicate::parse("ssn = 'SYN-SSN-AAA'").expect("pred"),
            )],
        ];
        for (ri, rules) in row_variants.into_iter().enumerate() {
            let mut helpers = BTreeSet::new();
            if ri == 1 {
                helpers.insert("status".to_owned());
            } else if ri == 2 {
                helpers.insert("ssn".to_owned());
            }
            let approved = spec(
                choices,
                rules,
                PolicyState::Approved,
                EnvironmentTag::ProdAnalytics,
            );
            let label = format!("n={n} ri={ri} choices={choices:?}");
            match PolicyCompiler::compile(&approved, &table, &cls) {
                Ok(plan) => {
                    compiled_ok += 1;
                    check_plan(&label, choices, &helpers, &plan);
                    check_transform(&label, choices, ri, plan).await;
                    transformed += 1;
                }
                Err(_) => {
                    rejected += 1;
                    if !allowed_output(choices).is_empty() {
                        fail(format!("{label}: unexpected compile rejection"));
                    }
                }
            }
        }
    }

    let lower_keep = spec(
        [
            ListChoice::Keep,
            ListChoice::Keep,
            ListChoice::Omit,
            ListChoice::Omit,
        ],
        vec![],
        PolicyState::Approved,
        EnvironmentTag::LowerEnv,
    );
    match PolicyCompiler::compile(&lower_keep, &table, &cls) {
        Err(PolicyError::LowerEnvKeepForbidden { column, .. }) if column == "ssn" => {}
        other => fail(format!("lower-env keep on ssn should fail, got {other:?}")),
    }

    check_dateshift();
    check_dateshift_emit().await;
    check_truncate(&table, &cls);
    check_conditional(&table, &cls).await;

    if compiled_ok != 720 || rejected != 48 || transformed != 720 {
        fail(format!(
            "unexpected census compiled_ok={compiled_ok} rejected={rejected} transformed={transformed}"
        ));
    }

    println!(
        "deny-by-default check passed: compiled_ok={compiled_ok} rejected={rejected} transformed={transformed}"
    );
}
