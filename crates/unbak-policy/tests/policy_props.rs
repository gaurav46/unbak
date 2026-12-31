//! Unit and property tests for `unbak-policy` compilation, deny-by-default, lower-env guards,
//! JSON round-tripping, and row-predicate parsing & Arrow evaluation.

use std::collections::BTreeMap;
use std::sync::Arc;

use arrow_array::{BooleanArray, Float64Array, Int32Array, Int64Array, RecordBatch, StringArray};
use arrow_schema::{DataType, Field, Schema};
use proptest::prelude::*;
use unbak_core::{ColumnMeta, TableId, TableMeta};
use unbak_policy::{
    ClassificationLabel, ColumnPolicy, ColumnRule, EntityBinding, EntityType, EnvironmentTag,
    FakeKind, GeneralizeMode, PolicyCompiler, PolicyError, PolicySpec, PolicyState, RowPredicate,
    RowRule, TablePolicy,
};
use unbak_types::{LogicalType, NativeType};

fn col(ordinal: u32, name: &str, logical_type: LogicalType, nullable: bool) -> ColumnMeta {
    ColumnMeta {
        name: name.to_owned(),
        ordinal,
        native_type: NativeType::new(logical_type.to_string()),
        logical_type,
        nullable,
        is_primary_key: ordinal == 0,
    }
}

fn patients_table_meta() -> TableMeta {
    TableMeta {
        id: TableId::new("dbo", "patients"),
        columns: vec![
            col(0, "patient_id", LogicalType::Int32, false),
            col(1, "member_id", LogicalType::Int32, false),
            col(2, "first_name", LogicalType::Utf8, false),
            col(3, "ssn", LogicalType::Utf8, true),
            col(4, "dob", LogicalType::Date32, false),
            col(5, "zip_code", LogicalType::Utf8, true),
            col(6, "notes", LogicalType::Utf8, true),
            col(7, "api_secret", LogicalType::Utf8, true),
            col(8, "category", LogicalType::Utf8, true),
        ],
        primary_key: vec!["patient_id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: Some(1000),
        estimated_bytes: None,
    }
}

fn default_classifications() -> BTreeMap<String, ClassificationLabel> {
    BTreeMap::from([
        ("patient_id".to_owned(), ClassificationLabel::Pii),
        ("member_id".to_owned(), ClassificationLabel::Pii),
        ("first_name".to_owned(), ClassificationLabel::PhiDirect),
        ("ssn".to_owned(), ClassificationLabel::PhiDirect),
        ("dob".to_owned(), ClassificationLabel::PhiQuasi),
        ("zip_code".to_owned(), ClassificationLabel::PhiQuasi),
        ("notes".to_owned(), ClassificationLabel::Confidential),
        ("api_secret".to_owned(), ClassificationLabel::Secret),
        ("category".to_owned(), ClassificationLabel::Public),
    ])
}

proptest! {
    #[test]
    fn lower_env_rejects_keep_on_every_phi_direct_or_secret_column(
        col_name in "[a-z][a-z0-9_]{1,20}",
        is_secret in any::<bool>(),
    ) {
        let table = TableMeta {
            id: TableId::new("dbo", "records"),
            columns: vec![
                col(0, "id", LogicalType::Int32, false),
                col(1, &col_name, LogicalType::Utf8, true),
            ],
            primary_key: vec!["id".to_owned()],
            foreign_keys: vec![],
            estimated_rows: None,
            estimated_bytes: None,
        };
        let label = if is_secret {
            ClassificationLabel::Secret
        } else {
            ClassificationLabel::PhiDirect
        };
        let classifications = BTreeMap::from([
            ("id".to_owned(), ClassificationLabel::Public),
            (col_name.clone(), label),
        ]);
        let policy = PolicySpec {
            subsetting: None,
            id: "pol-lower".to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::LowerEnv,
            tables: vec![TablePolicy {
                mode: unbak_policy::TableMode::DeIdentify,
                table: table.id.clone(),
                columns: vec![
                    ColumnPolicy::new("id", ColumnRule::Keep),
                    ColumnPolicy::new(col_name.clone(), ColumnRule::Keep),
                ],
                row_rules: vec![],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            }],
            virtual_foreign_keys: Vec::new(),
        };

        let res = PolicyCompiler::compile(&policy, &table, &classifications);
        let is_forbidden = matches!(
            res,
            Err(PolicyError::LowerEnvKeepForbidden { column, label: got, .. })
                if column == col_name && got == label
        );
        prop_assert!(is_forbidden);
    }
}

#[test]
fn deny_by_default_excludes_unlisted_tables_and_columns_and_tracks_hidden_helpers() {
    let table = patients_table_meta();
    let classifications = default_classifications();

    // Notice `patient_id` and `category` are NOT in `columns`, yet `dob` needs `patient_id`
    // (entity key) and `ExcludeWhen` needs `category`! Both must be projected as hidden helpers
    // and omitted from `output_columns`.
    let policy = PolicySpec {
        subsetting: None,
        id: "pol-1".to_owned(),
        version: 2,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            mode: unbak_policy::TableMode::DeIdentify,
            table: table.id.clone(),
            columns: vec![
                ColumnPolicy::new(
                    "dob",
                    ColumnRule::DateShift {
                        key_ref: "shift-key".to_owned(),
                        max_days: 180,
                        entity_type: None,
                        generalize_over_89: true,
                        consistent_with: None,
                    },
                ),
                ColumnPolicy::new(
                    "zip_code",
                    ColumnRule::Generalize {
                        mode: GeneralizeMode::Zip3SafeHarbor,
                    },
                ),
                ColumnPolicy::new("notes", ColumnRule::Drop),
            ],
            row_rules: vec![RowRule::ExcludeWhen(
                RowPredicate::parse("category = 'internal'").expect("pred"),
            )],
            entity_binding: Some(EntityBinding {
                table: table.id.clone(),
                primary_entity: EntityType::Patient,
                key_column: "patient_id".to_owned(),
                link_entity: None,
            }),
            extra_entity_keys: BTreeMap::new(),
            incremental: None,
            where_filter: None,
        }],
        virtual_foreign_keys: Vec::new(),
    };

    let plan = PolicyCompiler::compile(&policy, &table, &classifications).expect("compile");

    let out_names: Vec<&str> = plan
        .output_columns
        .iter()
        .map(|c| c.name.as_str())
        .collect();
    assert_eq!(out_names, vec!["dob", "zip_code"]);
    assert!(!out_names.contains(&"notes"));
    assert!(!out_names.contains(&"ssn"));
    assert!(!out_names.contains(&"patient_id"));
    assert!(!out_names.contains(&"category"));

    // Selection MUST include hidden helper columns, and NOT `ssn` or `notes` or `api_secret`.
    let proj = plan.selection.projection.columns();
    assert_eq!(proj, &["dob", "zip_code", "category", "patient_id"]);
    assert_eq!(plan.hidden_columns, vec!["category", "patient_id"]);
    assert!(plan.required_key_refs.contains("shift-key"));
    assert_eq!(plan.output_schema().expect("schema").fields().len(), 2);

    // Unlisted table is denied.
    let mut other_table = table;
    other_table.id = TableId::new("dbo", "unlisted");
    assert!(matches!(
        PolicyCompiler::compile(&policy, &other_table, &classifications),
        Err(PolicyError::TableNotInPolicy { .. })
    ));
}

#[test]
fn requires_approved_state_and_classifications_and_blocks_conditional_keep_in_lower_env() {
    let table = patients_table_meta();
    let mut classifications = default_classifications();

    let mut policy = PolicySpec {
        subsetting: None,
        id: "pol-check".to_owned(),
        version: 1,
        state: PolicyState::Draft,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            mode: unbak_policy::TableMode::DeIdentify,
            table: table.id.clone(),
            columns: vec![ColumnPolicy::new(
                "ssn",
                ColumnRule::Redact {
                    mask_char: '*',
                    keep_last: 4,
                },
            )],
            row_rules: vec![],
            entity_binding: None,
            extra_entity_keys: BTreeMap::new(),
            incremental: None,
            where_filter: None,
        }],
        virtual_foreign_keys: Vec::new(),
    };

    // Draft rejected by compile, allowed by compile_preview.
    assert!(matches!(
        PolicyCompiler::compile(&policy, &table, &classifications),
        Err(PolicyError::PolicyNotApproved {
            state: PolicyState::Draft,
            ..
        })
    ));
    assert!(PolicyCompiler::compile_preview(&policy, &table, &classifications).is_ok());

    // Missing classification rejected.
    policy.state = PolicyState::Approved;
    classifications.remove("ssn");
    assert!(matches!(
        PolicyCompiler::compile(&policy, &table, &classifications),
        Err(PolicyError::UnclassifiedColumn { column, .. }) if column == "ssn"
    ));

    // ConditionalColumn attempting `Keep` on `phi.direct` in lower-env MUST be rejected!
    classifications.insert("ssn".to_owned(), ClassificationLabel::PhiDirect);
    policy.tables[0].row_rules.push(RowRule::ConditionalColumn {
        when: RowPredicate::parse("category = 'bypass'").expect("pred"),
        column: "ssn".to_owned(),
        rule: ColumnRule::Keep,
    });
    assert!(matches!(
        PolicyCompiler::compile(&policy, &table, &classifications),
        Err(PolicyError::LowerEnvKeepForbidden { column, .. }) if column == "ssn"
    ));
}

#[test]
fn policy_spec_round_trips_json() {
    let policy = PolicySpec {
        subsetting: None,
        id: "healthcare-lowerenv".to_owned(),
        version: 3,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            mode: unbak_policy::TableMode::DeIdentify,
            table: TableId::new("dbo", "patients"),
            columns: vec![
                ColumnPolicy::new(
                    "patient_id",
                    ColumnRule::Tokenize {
                        key_ref: "tok-2026".to_owned(),
                        format_preserving: false,
                    },
                ),
                ColumnPolicy::new(
                    "member_id",
                    ColumnRule::Tokenize {
                        key_ref: "tok-2026".to_owned(),
                        format_preserving: false,
                    },
                )
                .with_entity(EntityType::Member),
                ColumnPolicy::new(
                    "first_name",
                    ColumnRule::Fake {
                        key_ref: "fake-2026".to_owned(),
                        kind: FakeKind::FirstName,
                        link_group: None,
                        consistent_with: None,
                        email_domain: None,
                    },
                ),
                ColumnPolicy::new(
                    "ssn",
                    ColumnRule::Tokenize {
                        key_ref: "tok-2026".to_owned(),
                        format_preserving: true,
                    },
                ),
                ColumnPolicy::new(
                    "dob",
                    ColumnRule::DateShift {
                        key_ref: "shift-2026".to_owned(),
                        max_days: 180,
                        entity_type: Some(EntityType::Patient),
                        generalize_over_89: true,
                        consistent_with: None,
                    },
                ),
                ColumnPolicy::new(
                    "zip_code",
                    ColumnRule::Generalize {
                        mode: GeneralizeMode::Zip3SafeHarbor,
                    },
                ),
                ColumnPolicy::new("notes", ColumnRule::Null),
                ColumnPolicy::new("category", ColumnRule::Cast(LogicalType::LargeUtf8)),
            ],
            row_rules: vec![
                RowRule::ExcludeWhen(
                    RowPredicate::parse("category RLIKE '(?i)(secret|password|token)'")
                        .expect("rlike"),
                ),
                RowRule::ConditionalColumn {
                    when: RowPredicate::parse("category = 'integration'").expect("eq"),
                    column: "notes".to_owned(),
                    rule: ColumnRule::Redact {
                        mask_char: '#',
                        keep_last: 2,
                    },
                },
            ],
            entity_binding: Some(EntityBinding {
                table: TableId::new("dbo", "patients"),
                primary_entity: EntityType::Patient,
                key_column: "patient_id".to_owned(),
                link_entity: Some(EntityType::Member),
            }),
            extra_entity_keys: BTreeMap::from([(EntityType::Member, "member_id".to_owned())]),
            incremental: None,
            where_filter: None,
        }],
        virtual_foreign_keys: Vec::new(),
    };

    let json = serde_json::to_string_pretty(&policy).expect("to_json");
    let from_json: PolicySpec = serde_json::from_str(&json).expect("from_json");
    assert_eq!(from_json, policy);
}

#[test]
fn predicate_parser_and_arrow_evaluator_cover_all_operators_and_null_logic() {
    let schema = Arc::new(Schema::new(vec![
        Field::new("id", DataType::Int32, false),
        Field::new("key_name", DataType::Utf8, true),
        Field::new("category", DataType::Utf8, true),
        Field::new("active", DataType::Boolean, true),
    ]));
    let batch = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(Int32Array::from(vec![1, 2, 3, 4, 5])),
            Arc::new(StringArray::from(vec![
                Some("db_password"),
                Some("feature_flag"),
                Some("API_KEY_v2"),
                None,
                Some("ui_theme"),
            ])),
            Arc::new(StringArray::from(vec![
                Some("auth"),
                Some("integration"),
                Some("integration"),
                Some("public"),
                None,
            ])),
            Arc::new(BooleanArray::from(vec![
                Some(true),
                Some(true),
                Some(false),
                Some(true),
                None,
            ])),
        ],
    )
    .expect("batch");

    let rlike = RowPredicate::parse("key_name RLIKE '(?i)(secret|password|token|api[_-]?key)'")
        .expect("rlike");
    let mask = rlike.evaluate_mask(&batch).expect("eval");
    assert_eq!(
        (0..5).map(|i| mask.value(i)).collect::<Vec<_>>(),
        vec![true, false, true, false, false]
    );

    let compound = RowPredicate::parse(
        "(id >= 2 AND id <= 4) AND category IN ('integration', 'public') AND NOT active = false",
    )
    .expect("compound");
    let mask2 = compound.evaluate_mask(&batch).expect("eval compound");
    assert_eq!(
        (0..5).map(|i| mask2.value(i)).collect::<Vec<_>>(),
        vec![false, true, false, true, false]
    );

    let null_check = RowPredicate::parse("key_name IS NULL OR category IS NULL").expect("is null");
    let mask3 = null_check.evaluate_mask(&batch).expect("eval null");
    assert_eq!(
        (0..5).map(|i| mask3.value(i)).collect::<Vec<_>>(),
        vec![false, false, false, true, true]
    );

    let not_in = RowPredicate::parse("id NOT IN (1, 5) AND category IS NOT NULL").expect("not in");
    let mask4 = not_in.evaluate_mask(&batch).expect("eval not in");
    assert_eq!(
        (0..5).map(|i| mask4.value(i)).collect::<Vec<_>>(),
        vec![false, true, true, true, false]
    );

    // Oversized regex is rejected to prevent memory/ReDoS abuse.
    let huge = RowPredicate::parse("key_name RLIKE '[a-z]{100000}'");
    assert!(matches!(huge, Err(PolicyError::InvalidRegex { .. })));

    // Deeply nested parens are rejected safely without stack overflow.
    let deep = format!("{}id = 1{}", "(".repeat(80), ")".repeat(80));
    assert!(matches!(
        RowPredicate::parse(deep),
        Err(PolicyError::InvalidPredicate { .. })
    ));

    // Oversized predicate exceeding MAX_PREDICATE_BYTES is rejected before tokenization.
    let huge_pred = format!(
        "category = '{}'",
        "a".repeat(unbak_policy::MAX_PREDICATE_BYTES + 1)
    );
    assert!(matches!(
        RowPredicate::parse(huge_pred),
        Err(PolicyError::InvalidPredicate { .. })
    ));
}

#[test]
fn lower_env_rejects_cast_on_phi_direct_and_secret_and_redact_on_secret() {
    let table = patients_table_meta();
    let classifications = default_classifications();

    // 1. Top-level Cast(Utf8) on PhiDirect (`ssn`) MUST be rejected in LowerEnv.
    let cast_phi = PolicySpec {
        subsetting: None,
        id: "pol-cast-phi".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            mode: unbak_policy::TableMode::DeIdentify,
            table: table.id.clone(),
            columns: vec![ColumnPolicy::new(
                "ssn",
                ColumnRule::Cast(LogicalType::Utf8),
            )],
            row_rules: vec![],
            entity_binding: None,
            extra_entity_keys: BTreeMap::new(),
            incremental: None,
            where_filter: None,
        }],
        virtual_foreign_keys: Vec::new(),
    };
    assert!(matches!(
        PolicyCompiler::compile(&cast_phi, &table, &classifications),
        Err(PolicyError::LowerEnvKeepForbidden {
            column,
            label: ClassificationLabel::PhiDirect,
            ..
        }) if column == "ssn"
    ));

    // 2. Top-level Cast(LargeUtf8) on Secret (`api_secret`) MUST be rejected in LowerEnv.
    let cast_secret = PolicySpec {
        subsetting: None,
        id: "pol-cast-secret".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            mode: unbak_policy::TableMode::DeIdentify,
            table: table.id.clone(),
            columns: vec![ColumnPolicy::new(
                "api_secret",
                ColumnRule::Cast(LogicalType::LargeUtf8),
            )],
            row_rules: vec![],
            entity_binding: None,
            extra_entity_keys: BTreeMap::new(),
            incremental: None,
            where_filter: None,
        }],
        virtual_foreign_keys: Vec::new(),
    };
    assert!(matches!(
        PolicyCompiler::compile(&cast_secret, &table, &classifications),
        Err(PolicyError::LowerEnvKeepForbidden {
            column,
            label: ClassificationLabel::Secret,
            ..
        }) if column == "api_secret"
    ));

    // 3. Top-level Redact on Secret (`api_secret`) MUST be rejected in LowerEnv.
    let redact_secret = PolicySpec {
        subsetting: None,
        id: "pol-redact-secret".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            mode: unbak_policy::TableMode::DeIdentify,
            table: table.id.clone(),
            columns: vec![ColumnPolicy::new(
                "api_secret",
                ColumnRule::Redact {
                    mask_char: '*',
                    keep_last: 4,
                },
            )],
            row_rules: vec![],
            entity_binding: None,
            extra_entity_keys: BTreeMap::new(),
            incremental: None,
            where_filter: None,
        }],
        virtual_foreign_keys: Vec::new(),
    };
    assert!(matches!(
        PolicyCompiler::compile(&redact_secret, &table, &classifications),
        Err(PolicyError::LowerEnvKeepForbidden {
            column,
            label: ClassificationLabel::Secret,
            ..
        }) if column == "api_secret"
    ));

    // 4. ConditionalColumn Cast(Utf8) on PhiDirect MUST also be rejected in LowerEnv.
    let cond_cast = PolicySpec {
        subsetting: None,
        id: "pol-cond-cast".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            mode: unbak_policy::TableMode::DeIdentify,
            table: table.id.clone(),
            columns: vec![ColumnPolicy::new("ssn", ColumnRule::Null)],
            row_rules: vec![RowRule::ConditionalColumn {
                when: RowPredicate::parse("category = 'bypass'").expect("pred"),
                column: "ssn".to_owned(),
                rule: ColumnRule::Cast(LogicalType::Utf8),
            }],
            entity_binding: None,
            extra_entity_keys: BTreeMap::new(),
            incremental: None,
            where_filter: None,
        }],
        virtual_foreign_keys: Vec::new(),
    };
    assert!(matches!(
        PolicyCompiler::compile(&cond_cast, &table, &classifications),
        Err(PolicyError::LowerEnvKeepForbidden { column, .. }) if column == "ssn"
    ));
}

#[test]
fn conditional_null_propagates_nullability_and_3vl_coalesce_and_entity_binding_checks() {
    let table = patients_table_meta();
    let classifications = default_classifications();

    // `first_name` is non-null in catalog, but a ConditionalColumn sets it to Null on matching rows.
    let policy = PolicySpec {
        subsetting: None,
        id: "pol-cond-null".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            mode: unbak_policy::TableMode::DeIdentify,
            table: table.id.clone(),
            columns: vec![ColumnPolicy::new(
                "first_name",
                ColumnRule::Fake {
                    key_ref: "fake-k".to_owned(),
                    kind: FakeKind::FirstName,
                    link_group: None,
                    consistent_with: None,
                    email_domain: None,
                },
            )],
            row_rules: vec![
                RowRule::ExcludeWhen(RowPredicate::parse("category = 'drop'").expect("p1")),
                RowRule::ConditionalColumn {
                    when: RowPredicate::parse("category = 'nullify'").expect("p2"),
                    column: "first_name".to_owned(),
                    rule: ColumnRule::Null,
                },
            ],
            entity_binding: Some(EntityBinding {
                table: table.id.clone(),
                primary_entity: EntityType::Patient,
                key_column: "patient_id".to_owned(),
                link_entity: None,
            }),
            extra_entity_keys: BTreeMap::new(),
            incremental: None,
            where_filter: None,
        }],
        virtual_foreign_keys: Vec::new(),
    };
    let plan = PolicyCompiler::compile(&policy, &table, &classifications).expect("compile");
    assert!(plan.output_columns[0].nullable);
    assert!(plan.output_schema().expect("schema").field(0).is_nullable());
    assert_eq!(
        plan.selection.row_predicate.as_deref(),
        Some("NOT COALESCE((category = 'drop'), FALSE)")
    );

    // Mismatched entity_binding.table is rejected.
    let mut bad_table_binding = policy.clone();
    bad_table_binding.tables[0]
        .entity_binding
        .as_mut()
        .unwrap()
        .table = TableId::new("dbo", "wrong_table");
    assert!(matches!(
        PolicyCompiler::compile(&bad_table_binding, &table, &classifications),
        Err(PolicyError::InvalidRule { .. })
    ));

    // Duplicate extra_entity_keys colliding with primary_entity is rejected.
    let mut dup_entity = policy;
    dup_entity.tables[0]
        .extra_entity_keys
        .insert(EntityType::Patient, "patient_id".to_owned());
    assert!(matches!(
        PolicyCompiler::compile(&dup_entity, &table, &classifications),
        Err(PolicyError::InvalidRule { .. })
    ));
}

#[test]
fn lower_env_rejects_identity_bucket_generalize_on_sensitive_and_unbounded_redact() {
    let table = TableMeta {
        id: TableId::new("dbo", "sensitive_records"),
        columns: vec![
            col(0, "id", LogicalType::Int32, false),
            col(1, "secret_pin", LogicalType::Int64, true),
            col(2, "api_secret", LogicalType::Utf8, true),
            col(3, "ssn", LogicalType::Utf8, true),
            col(4, "phi_num", LogicalType::Int64, true),
            col(5, "zip_code", LogicalType::Utf8, true),
            col(6, "age", LogicalType::Int32, true),
            col(7, "category", LogicalType::Utf8, true),
            col(8, "notes", LogicalType::Utf8, true),
        ],
        primary_key: vec!["id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: None,
        estimated_bytes: None,
    };
    let classifications = BTreeMap::from([
        ("id".to_owned(), ClassificationLabel::Public),
        ("secret_pin".to_owned(), ClassificationLabel::Secret),
        ("api_secret".to_owned(), ClassificationLabel::Secret),
        ("ssn".to_owned(), ClassificationLabel::PhiDirect),
        ("phi_num".to_owned(), ClassificationLabel::PhiDirect),
        ("zip_code".to_owned(), ClassificationLabel::PhiQuasi),
        ("age".to_owned(), ClassificationLabel::PhiQuasi),
        ("category".to_owned(), ClassificationLabel::Public),
        ("notes".to_owned(), ClassificationLabel::Confidential),
    ]);

    let single_column_policy =
        |id: &str, env: EnvironmentTag, col_name: &str, rule: ColumnRule| PolicySpec {
            subsetting: None,
            id: id.to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment: env,
            tables: vec![TablePolicy {
                mode: unbak_policy::TableMode::DeIdentify,
                table: table.id.clone(),
                columns: vec![ColumnPolicy::new(col_name, rule)],
                row_rules: vec![],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            }],
            virtual_foreign_keys: Vec::new(),
        };

    let cond_column_policy = |id: &str, col_name: &str, override_rule: ColumnRule| PolicySpec {
        subsetting: None,
        id: id.to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            mode: unbak_policy::TableMode::DeIdentify,
            table: table.id.clone(),
            columns: vec![ColumnPolicy::new(col_name, ColumnRule::Null)],
            row_rules: vec![RowRule::ConditionalColumn {
                when: RowPredicate::parse("category = 'bypass'").expect("pred"),
                column: col_name.to_owned(),
                rule: override_rule,
            }],
            entity_binding: None,
            extra_entity_keys: BTreeMap::new(),
            incremental: None,
            where_filter: None,
        }],
        virtual_foreign_keys: Vec::new(),
    };

    // 1. Bucket(1) is an exact identity transform on integers and MUST be rejected everywhere.
    let p_bucket_secret = single_column_policy(
        "pol-bucket-1-secret",
        EnvironmentTag::LowerEnv,
        "secret_pin",
        ColumnRule::Generalize {
            mode: GeneralizeMode::Bucket(1),
        },
    );
    assert!(matches!(
        PolicyCompiler::compile(&p_bucket_secret, &table, &classifications),
        Err(PolicyError::InvalidRule { column, .. }) if column == "secret_pin"
    ));
    assert!(PolicyCompiler::compile_preview(&p_bucket_secret, &table, &classifications).is_err());

    let p_bucket_phi = single_column_policy(
        "pol-bucket-1-phi",
        EnvironmentTag::LowerEnv,
        "phi_num",
        ColumnRule::Generalize {
            mode: GeneralizeMode::Bucket(1),
        },
    );
    assert!(matches!(
        PolicyCompiler::compile(&p_bucket_phi, &table, &classifications),
        Err(PolicyError::InvalidRule { column, .. }) if column == "phi_num"
    ));

    let p_bucket_prod = single_column_policy(
        "pol-bucket-1-prod",
        EnvironmentTag::ProdAnalytics,
        "age",
        ColumnRule::Generalize {
            mode: GeneralizeMode::Bucket(1),
        },
    );
    assert!(matches!(
        PolicyCompiler::compile(&p_bucket_prod, &table, &classifications),
        Err(PolicyError::InvalidRule { column, .. }) if column == "age"
    ));

    // 2. Generalize on Secret and PhiDirect MUST be rejected in LowerEnv (top-level & conditional).
    let p_zip3_secret = single_column_policy(
        "pol-zip3-secret",
        EnvironmentTag::LowerEnv,
        "api_secret",
        ColumnRule::Generalize {
            mode: GeneralizeMode::Zip3SafeHarbor,
        },
    );
    assert!(matches!(
        PolicyCompiler::compile(&p_zip3_secret, &table, &classifications),
        Err(PolicyError::LowerEnvKeepForbidden {
            column,
            label: ClassificationLabel::Secret,
            ..
        }) if column == "api_secret"
    ));

    let p_bucket10_secret = single_column_policy(
        "pol-bucket10-secret",
        EnvironmentTag::LowerEnv,
        "secret_pin",
        ColumnRule::Generalize {
            mode: GeneralizeMode::Bucket(10),
        },
    );
    assert!(matches!(
        PolicyCompiler::compile(&p_bucket10_secret, &table, &classifications),
        Err(PolicyError::LowerEnvKeepForbidden {
            column,
            label: ClassificationLabel::Secret,
            ..
        }) if column == "secret_pin"
    ));

    let p_zip3_phi = single_column_policy(
        "pol-zip3-phi",
        EnvironmentTag::LowerEnv,
        "ssn",
        ColumnRule::Generalize {
            mode: GeneralizeMode::Zip3SafeHarbor,
        },
    );
    assert!(matches!(
        PolicyCompiler::compile(&p_zip3_phi, &table, &classifications),
        Err(PolicyError::LowerEnvKeepForbidden {
            column,
            label: ClassificationLabel::PhiDirect,
            ..
        }) if column == "ssn"
    ));

    let p_cond_zip3_secret = cond_column_policy(
        "pol-cond-zip3-secret",
        "api_secret",
        ColumnRule::Generalize {
            mode: GeneralizeMode::Zip3SafeHarbor,
        },
    );
    assert!(matches!(
        PolicyCompiler::compile(&p_cond_zip3_secret, &table, &classifications),
        Err(PolicyError::LowerEnvKeepForbidden {
            column,
            label: ClassificationLabel::Secret,
            ..
        }) if column == "api_secret"
    ));

    let p_cond_bucket1_phi = cond_column_policy(
        "pol-cond-bucket1-phi",
        "phi_num",
        ColumnRule::Generalize {
            mode: GeneralizeMode::Bucket(1),
        },
    );
    assert!(matches!(
        PolicyCompiler::compile(&p_cond_bucket1_phi, &table, &classifications),
        Err(PolicyError::InvalidRule { column, .. }) if column == "phi_num"
    ));

    let p_cond_bucket10_phi = cond_column_policy(
        "pol-cond-bucket10-phi",
        "phi_num",
        ColumnRule::Generalize {
            mode: GeneralizeMode::Bucket(10),
        },
    );
    assert!(matches!(
        PolicyCompiler::compile(&p_cond_bucket10_phi, &table, &classifications),
        Err(PolicyError::LowerEnvKeepForbidden {
            column,
            label: ClassificationLabel::PhiDirect,
            ..
        }) if column == "phi_num"
    ));

    // 3. Redact keep_last bounds: > 4 on PhiDirect in LowerEnv rejected; > global max rejected everywhere.
    let p_redact_10 = single_column_policy(
        "pol-redact-10",
        EnvironmentTag::LowerEnv,
        "ssn",
        ColumnRule::Redact {
            mask_char: '*',
            keep_last: 10,
        },
    );
    assert!(matches!(
        PolicyCompiler::compile(&p_redact_10, &table, &classifications),
        Err(PolicyError::InvalidRule { column, .. }) if column == "ssn"
    ));

    let p_redact_5_phi = single_column_policy(
        "pol-redact-5-phi",
        EnvironmentTag::LowerEnv,
        "ssn",
        ColumnRule::Redact {
            mask_char: '*',
            keep_last: unbak_policy::MAX_LOWER_ENV_PHI_DIRECT_KEEP_LAST + 1,
        },
    );
    assert!(matches!(
        PolicyCompiler::compile(&p_redact_5_phi, &table, &classifications),
        Err(PolicyError::LowerEnvKeepForbidden {
            column,
            label: ClassificationLabel::PhiDirect,
            ..
        }) if column == "ssn"
    ));

    let p_cond_redact_10 = cond_column_policy(
        "pol-cond-redact-10",
        "ssn",
        ColumnRule::Redact {
            mask_char: '*',
            keep_last: 10,
        },
    );
    assert!(PolicyCompiler::compile(&p_cond_redact_10, &table, &classifications).is_err());

    let p_cond_redact_5 = cond_column_policy(
        "pol-cond-redact-5",
        "ssn",
        ColumnRule::Redact {
            mask_char: '*',
            keep_last: unbak_policy::MAX_LOWER_ENV_PHI_DIRECT_KEEP_LAST + 1,
        },
    );
    assert!(matches!(
        PolicyCompiler::compile(&p_cond_redact_5, &table, &classifications),
        Err(PolicyError::LowerEnvKeepForbidden {
            column,
            label: ClassificationLabel::PhiDirect,
            ..
        }) if column == "ssn"
    ));

    let p_redact_global_exceed = single_column_policy(
        "pol-redact-global",
        EnvironmentTag::ProdAnalytics,
        "notes",
        ColumnRule::Redact {
            mask_char: '*',
            keep_last: unbak_policy::MAX_REDACT_KEEP_LAST + 1,
        },
    );
    assert!(matches!(
        PolicyCompiler::compile(&p_redact_global_exceed, &table, &classifications),
        Err(PolicyError::InvalidRule { column, .. }) if column == "notes"
    ));

    // 4. Legitimate LowerEnv rules continue to compile: Redact(keep_last <= 4) on PhiDirect,
    //    and Generalize(Zip3SafeHarbor / Bucket(10)) on PhiQuasi.
    let p_valid_lower = PolicySpec {
        subsetting: None,
        id: "pol-valid-lower".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            mode: unbak_policy::TableMode::DeIdentify,
            table: table.id.clone(),
            columns: vec![
                ColumnPolicy::new(
                    "ssn",
                    ColumnRule::Redact {
                        mask_char: '*',
                        keep_last: unbak_policy::MAX_LOWER_ENV_PHI_DIRECT_KEEP_LAST,
                    },
                ),
                ColumnPolicy::new(
                    "zip_code",
                    ColumnRule::Generalize {
                        mode: GeneralizeMode::Zip3SafeHarbor,
                    },
                ),
                ColumnPolicy::new(
                    "age",
                    ColumnRule::Generalize {
                        mode: GeneralizeMode::Bucket(10),
                    },
                ),
            ],
            row_rules: vec![],
            entity_binding: None,
            extra_entity_keys: BTreeMap::new(),
            incremental: None,
            where_filter: None,
        }],
        virtual_foreign_keys: Vec::new(),
    };
    PolicyCompiler::compile(&p_valid_lower, &table, &classifications)
        .expect("valid lower-env redact(4) and phi.quasi generalize must compile");
}

#[test]
fn lower_env_forbids_unsafe_rules_on_free_text_possible_phi() {
    let table = TableMeta {
        id: TableId::new("dbo", "clinical_notes"),
        columns: vec![
            col(0, "id", LogicalType::Int32, false),
            col(1, "notes", LogicalType::Utf8, true),
        ],
        primary_key: vec!["id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: None,
        estimated_bytes: None,
    };
    let classifications = BTreeMap::from([
        ("id".to_owned(), ClassificationLabel::Public),
        ("notes".to_owned(), ClassificationLabel::FreeTextPossiblePhi),
    ]);

    let make_policy = |env: EnvironmentTag, rule: ColumnRule| PolicySpec {
        subsetting: None,
        id: "pol-free-text".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: env,
        tables: vec![TablePolicy {
            mode: unbak_policy::TableMode::DeIdentify,
            table: table.id.clone(),
            columns: vec![
                ColumnPolicy::new("id", ColumnRule::Keep),
                ColumnPolicy::new("notes", rule),
            ],
            row_rules: vec![],
            entity_binding: None,
            extra_entity_keys: BTreeMap::new(),
            incremental: None,
            where_filter: None,
        }],
        virtual_foreign_keys: Vec::new(),
    };

    let forbidden_rules = [
        ColumnRule::Keep,
        ColumnRule::Cast(LogicalType::LargeUtf8),
        ColumnRule::Generalize {
            mode: GeneralizeMode::Zip3SafeHarbor,
        },
        ColumnRule::Redact {
            mask_char: '*',
            keep_last: unbak_policy::MAX_LOWER_ENV_PHI_DIRECT_KEEP_LAST + 1,
        },
    ];

    for rule in forbidden_rules {
        let policy = make_policy(EnvironmentTag::LowerEnv, rule.clone());
        assert!(
            matches!(
                PolicyCompiler::compile(&policy, &table, &classifications),
                Err(PolicyError::LowerEnvKeepForbidden {
                    column,
                    label: ClassificationLabel::FreeTextPossiblePhi,
                    ..
                }) if column == "notes"
            ),
            "expected LowerEnvKeepForbidden for top-level rule {rule:?}"
        );

        let cond_policy = PolicySpec {
            subsetting: None,
            id: "pol-free-text-cond".to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::LowerEnv,
            tables: vec![TablePolicy {
                mode: unbak_policy::TableMode::DeIdentify,
                table: table.id.clone(),
                columns: vec![
                    ColumnPolicy::new("id", ColumnRule::Keep),
                    ColumnPolicy::new("notes", ColumnRule::Null),
                ],
                row_rules: vec![RowRule::ConditionalColumn {
                    when: RowPredicate::parse("id > 0").expect("parse predicate"),
                    column: "notes".to_owned(),
                    rule: rule.clone(),
                }],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            }],
            virtual_foreign_keys: Vec::new(),
        };
        assert!(
            matches!(
                PolicyCompiler::compile(&cond_policy, &table, &classifications),
                Err(PolicyError::LowerEnvKeepForbidden {
                    column,
                    label: ClassificationLabel::FreeTextPossiblePhi,
                    ..
                }) if column == "notes"
            ),
            "expected LowerEnvKeepForbidden for conditional rule {rule:?}"
        );
    }

    // Safe lower-env rules on FreeTextPossiblePhi must compile.
    for safe_rule in [
        ColumnRule::Drop,
        ColumnRule::Null,
        ColumnRule::Redact {
            mask_char: '*',
            keep_last: unbak_policy::MAX_LOWER_ENV_PHI_DIRECT_KEEP_LAST,
        },
    ] {
        let policy = make_policy(EnvironmentTag::LowerEnv, safe_rule.clone());
        PolicyCompiler::compile(&policy, &table, &classifications)
            .expect("safe lower-env rule on free_text_possible_phi must compile");
    }

    // ProdAnalytics allows Keep on FreeTextPossiblePhi.
    let prod_keep = make_policy(EnvironmentTag::ProdAnalytics, ColumnRule::Keep);
    PolicyCompiler::compile(&prod_keep, &table, &classifications)
        .expect("prod-analytics allows keep on free_text_possible_phi");
}

proptest! {
    #[test]
    fn in_list_matches_or_and_chains_for_strings(
        rows in prop::collection::vec(prop::option::of("[a-d]{0,3}"), 0..24),
        lits in prop::collection::vec("[a-d]{0,3}", 1..16),
        negated in any::<bool>(),
    ) {
        let schema = Arc::new(Schema::new(vec![Field::new("s", DataType::Utf8, true)]));
        let batch = RecordBatch::try_new(schema, vec![Arc::new(StringArray::from(rows))])
            .expect("batch");

        let lit_sql: Vec<String> = lits.iter().map(|s| format!("'{s}'")).collect();
        let in_expr = if negated {
            format!("s NOT IN ({})", lit_sql.join(", "))
        } else {
            format!("s IN ({})", lit_sql.join(", "))
        };
        let ref_expr = if negated {
            lit_sql.iter().map(|s| format!("s != {s}")).collect::<Vec<_>>().join(" AND ")
        } else {
            lit_sql.iter().map(|s| format!("s = {s}")).collect::<Vec<_>>().join(" OR ")
        };

        let p_in = RowPredicate::parse(&in_expr).expect("parse in");
        let p_ref = RowPredicate::parse(&ref_expr).expect("parse ref");
        prop_assert_eq!(p_in.evaluate(&batch).expect("eval in"), p_ref.evaluate(&batch).expect("eval ref"));
        prop_assert_eq!(p_in.evaluate_mask(&batch).expect("mask in"), p_ref.evaluate_mask(&batch).expect("mask ref"));
    }

    #[test]
    fn in_list_matches_or_and_chains_for_mixed_numeric_i64_and_f64(
        int_rows in prop::collection::vec(prop::option::of(-10_i64..=10), 0..24),
        float_rows in prop::collection::vec(
            prop::option::of(prop_oneof![
                Just(-0.0_f64),
                Just(0.0_f64),
                Just(f64::NAN),
                (-10_i32..=10).prop_map(|x| f64::from(x) * 0.5),
            ]),
            0..24,
        ),
        lits in prop::collection::vec(
            prop_oneof![
                (-10_i64..=10).prop_map(|i| i.to_string()),
                Just("-0.0".to_owned()),
                Just("0.0".to_owned()),
                (-10_i32..=10).prop_map(|x| format!("{:.1}", f64::from(x) * 0.5)),
            ],
            1..16,
        ),
        negated in any::<bool>(),
    ) {
        let len = int_rows.len().min(float_rows.len());
        let schema = Arc::new(Schema::new(vec![
            Field::new("i", DataType::Int64, true),
            Field::new("f", DataType::Float64, true),
        ]));
        let batch = RecordBatch::try_new(
            schema,
            vec![
                Arc::new(Int64Array::from(int_rows[..len].to_vec())),
                Arc::new(Float64Array::from(float_rows[..len].to_vec())),
            ],
        )
        .expect("batch");

        for col_name in ["i", "f"] {
            let in_expr = if negated {
                format!("{col_name} NOT IN ({})", lits.join(", "))
            } else {
                format!("{col_name} IN ({})", lits.join(", "))
            };
            let ref_expr = if negated {
                lits.iter().map(|s| format!("{col_name} != {s}")).collect::<Vec<_>>().join(" AND ")
            } else {
                lits.iter().map(|s| format!("{col_name} = {s}")).collect::<Vec<_>>().join(" OR ")
            };

            let p_in = RowPredicate::parse(&in_expr).expect("parse in");
            let p_ref = RowPredicate::parse(&ref_expr).expect("parse ref");
            prop_assert_eq!(p_in.evaluate(&batch).expect("eval in"), p_ref.evaluate(&batch).expect("eval ref"));
            prop_assert_eq!(p_in.evaluate_mask(&batch).expect("mask in"), p_ref.evaluate_mask(&batch).expect("mask ref"));
        }
    }

    #[test]
    fn in_list_matches_or_and_chains_for_booleans(
        rows in prop::collection::vec(prop::option::of(any::<bool>()), 0..24),
        lits in prop::collection::vec(any::<bool>(), 1..8),
        negated in any::<bool>(),
    ) {
        let schema = Arc::new(Schema::new(vec![Field::new("b", DataType::Boolean, true)]));
        let batch = RecordBatch::try_new(schema, vec![Arc::new(BooleanArray::from(rows))])
            .expect("batch");

        let lit_sql: Vec<&str> = lits.iter().map(|&b| if b { "TRUE" } else { "FALSE" }).collect();
        let in_expr = if negated {
            format!("b NOT IN ({})", lit_sql.join(", "))
        } else {
            format!("b IN ({})", lit_sql.join(", "))
        };
        let ref_expr = if negated {
            lit_sql.iter().map(|s| format!("b != {s}")).collect::<Vec<_>>().join(" AND ")
        } else {
            lit_sql.iter().map(|s| format!("b = {s}")).collect::<Vec<_>>().join(" OR ")
        };

        let p_in = RowPredicate::parse(&in_expr).expect("parse in");
        let p_ref = RowPredicate::parse(&ref_expr).expect("parse ref");
        prop_assert_eq!(p_in.evaluate(&batch).expect("eval in"), p_ref.evaluate(&batch).expect("eval ref"));
        prop_assert_eq!(p_in.evaluate_mask(&batch).expect("mask in"), p_ref.evaluate_mask(&batch).expect("mask ref"));
    }
}
