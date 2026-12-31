//! Integration tests for compile-time primary-key generator propagation across physical and
//! policy-level virtual foreign keys.
#![allow(clippy::expect_used, clippy::unwrap_used)]

use std::collections::BTreeMap;

use unbak_core::{Catalog, ColumnMeta, ForeignKeyMeta, TableId, TableMeta};
use unbak_policy::{
    ClassificationLabel, ColumnPolicy, ColumnRule, EnvironmentTag, IncrementalTableConfig,
    IncrementalWriteStrategy, LookupTableMode, OutOfSubsetTableMode, PolicyCompiler, PolicyError,
    PolicySpec, PolicyState, SubsetTarget, SubsettingConfig, TableMode, TablePolicy,
    VirtualForeignKey,
};
use unbak_types::{LogicalType, NativeType};

fn col(name: &str, ordinal: u32, logical_type: LogicalType, is_primary_key: bool) -> ColumnMeta {
    ColumnMeta {
        name: name.to_owned(),
        ordinal,
        native_type: NativeType::new("varchar"),
        logical_type,
        nullable: !is_primary_key,
        is_primary_key,
    }
}

fn clinical_catalog() -> Catalog {
    let patients = TableMeta {
        id: TableId::new("dbo", "patients"),
        columns: vec![
            col("patient_id", 0, LogicalType::Utf8, true),
            col("mrn", 1, LogicalType::Utf8, false),
        ],
        primary_key: vec!["patient_id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: Some(100),
        estimated_bytes: None,
    };
    let encounters = TableMeta {
        id: TableId::new("dbo", "encounters"),
        columns: vec![
            col("encounter_id", 0, LogicalType::Utf8, true),
            col("patient_id", 1, LogicalType::Utf8, false),
            col("billing_patient_id", 2, LogicalType::Utf8, false),
            col("department_code", 3, LogicalType::Utf8, false),
        ],
        primary_key: vec!["encounter_id".to_owned()],
        foreign_keys: vec![ForeignKeyMeta {
            name: "fk_encounters_patients".to_owned(),
            columns: vec!["patient_id".to_owned()],
            referenced_table: TableId::new("dbo", "patients"),
            referenced_columns: vec!["patient_id".to_owned()],
        }],
        estimated_rows: Some(500),
        estimated_bytes: None,
    };
    let claims = TableMeta {
        id: TableId::new("dbo", "claims"),
        columns: vec![
            col("claim_id", 0, LogicalType::Utf8, true),
            col("encounter_id", 1, LogicalType::Utf8, false),
            col("patient_id", 2, LogicalType::Utf8, false),
        ],
        primary_key: vec!["claim_id".to_owned()],
        foreign_keys: vec![
            ForeignKeyMeta {
                name: "fk_claims_encounters".to_owned(),
                columns: vec!["encounter_id".to_owned()],
                referenced_table: TableId::new("dbo", "encounters"),
                referenced_columns: vec!["encounter_id".to_owned()],
            },
            ForeignKeyMeta {
                name: "fk_claims_encounters_patient".to_owned(),
                columns: vec!["patient_id".to_owned()],
                referenced_table: TableId::new("dbo", "encounters"),
                referenced_columns: vec!["patient_id".to_owned()],
            },
        ],
        estimated_rows: Some(1000),
        estimated_bytes: None,
    };
    Catalog {
        source_kind: "mssql-bak".to_owned(),
        database_name: Some("clinical".to_owned()),
        snapshot_id: Some("snap-1".to_owned()),
        tables: vec![patients, encounters, claims],
    }
}

fn clinical_classifications() -> BTreeMap<TableId, BTreeMap<String, ClassificationLabel>> {
    let mut cls = BTreeMap::new();
    cls.insert(
        TableId::new("dbo", "patients"),
        BTreeMap::from([
            ("patient_id".to_owned(), ClassificationLabel::PhiDirect),
            ("mrn".to_owned(), ClassificationLabel::PhiDirect),
        ]),
    );
    cls.insert(
        TableId::new("dbo", "encounters"),
        BTreeMap::from([
            ("encounter_id".to_owned(), ClassificationLabel::PhiDirect),
            ("patient_id".to_owned(), ClassificationLabel::PhiDirect),
            (
                "billing_patient_id".to_owned(),
                ClassificationLabel::PhiDirect,
            ),
            ("department_code".to_owned(), ClassificationLabel::Public),
        ]),
    );
    cls.insert(
        TableId::new("dbo", "claims"),
        BTreeMap::from([
            ("claim_id".to_owned(), ClassificationLabel::PhiDirect),
            ("encounter_id".to_owned(), ClassificationLabel::PhiDirect),
            ("patient_id".to_owned(), ClassificationLabel::PhiDirect),
        ]),
    );
    cls
}

fn find_col_rule<'a>(
    plan: &'a unbak_policy::CompiledPolicyPlan,
    table: &TableId,
    col_name: &str,
) -> &'a ColumnRule {
    &plan.tables[table]
        .output_columns
        .iter()
        .find(|c| c.name == col_name)
        .expect("compiled column")
        .rule
}

#[test]
fn non_subsetted_policy_propagates_tokenize_across_physical_and_virtual_fks_transitively() {
    let catalog = clinical_catalog();
    let cls = clinical_classifications();

    let patient_tokenize = ColumnRule::Tokenize {
        key_ref: "patient_hmac_v1".to_owned(),
        format_preserving: true,
    };
    let encounter_tokenize = ColumnRule::Tokenize {
        key_ref: "encounter_hmac_v1".to_owned(),
        format_preserving: false,
    };

    let policy = PolicySpec {
        id: "clinical-lower-env".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![
            TablePolicy {
                table: TableId::new("dbo", "patients"),
                mode: TableMode::DeIdentify,
                columns: vec![
                    ColumnPolicy::new("patient_id", patient_tokenize.clone()),
                    ColumnPolicy::new("mrn", ColumnRule::Null),
                ],
                row_rules: vec![],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            },
            TablePolicy {
                table: TableId::new("dbo", "encounters"),
                mode: TableMode::DeIdentify,
                columns: vec![
                    ColumnPolicy::new("encounter_id", encounter_tokenize.clone()),
                    // Unmasked child physical FK -> auto-inherits patient_tokenize!
                    ColumnPolicy::new("patient_id", ColumnRule::Keep),
                    // Unmasked child virtual FK -> auto-inherits patient_tokenize!
                    ColumnPolicy::new("billing_patient_id", ColumnRule::Keep),
                    ColumnPolicy::new("department_code", ColumnRule::Keep),
                ],
                row_rules: vec![],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            },
            TablePolicy {
                table: TableId::new("dbo", "claims"),
                mode: TableMode::DeIdentify,
                columns: vec![
                    ColumnPolicy::new("claim_id", ColumnRule::Null),
                    // Direct physical FK -> inherits encounter_tokenize!
                    ColumnPolicy::new("encounter_id", ColumnRule::Keep),
                    // Transitive 2-hop FK (patients -> encounters -> claims) -> inherits patient_tokenize!
                    ColumnPolicy::new("patient_id", ColumnRule::Keep),
                ],
                row_rules: vec![],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            },
        ],
        subsetting: None,
        virtual_foreign_keys: vec![VirtualForeignKey {
            name: "vfk_encounters_billing_patient".to_owned(),
            child_table: TableId::new("dbo", "encounters"),
            child_columns: vec!["billing_patient_id".to_owned()],
            parent_table: TableId::new("dbo", "patients"),
            parent_columns: vec!["patient_id".to_owned()],
        }],
    };

    let plan = PolicyCompiler::compile_policy(&policy, &catalog, &cls).expect("compile");

    assert_eq!(
        find_col_rule(&plan, &TableId::new("dbo", "encounters"), "patient_id"),
        &patient_tokenize
    );
    assert_eq!(
        find_col_rule(
            &plan,
            &TableId::new("dbo", "encounters"),
            "billing_patient_id"
        ),
        &patient_tokenize
    );
    assert_eq!(
        find_col_rule(&plan, &TableId::new("dbo", "claims"), "encounter_id"),
        &encounter_tokenize
    );
    assert_eq!(
        find_col_rule(&plan, &TableId::new("dbo", "claims"), "patient_id"),
        &patient_tokenize
    );

    // Check resolved provenance tracks root parent column and virtual flag.
    let enc_patient_inh =
        &plan.fk_inheritance[&(TableId::new("dbo", "encounters"), "patient_id".to_owned())];
    assert_eq!(
        enc_patient_inh.source_table,
        TableId::new("dbo", "patients")
    );
    assert_eq!(enc_patient_inh.source_column, "patient_id");
    assert!(!enc_patient_inh.is_virtual);

    let billing_inh = &plan.fk_inheritance[&(
        TableId::new("dbo", "encounters"),
        "billing_patient_id".to_owned(),
    )];
    assert_eq!(billing_inh.source_table, TableId::new("dbo", "patients"));
    assert!(billing_inh.is_virtual);

    let claims_patient_inh =
        &plan.fk_inheritance[&(TableId::new("dbo", "claims"), "patient_id".to_owned())];
    assert_eq!(
        claims_patient_inh.source_table,
        TableId::new("dbo", "patients")
    );
    assert_eq!(claims_patient_inh.source_column, "patient_id");

    // JSON/YAML round-trip preserves policy-level virtual_foreign_keys.
    let json = serde_json::to_string(&policy).expect("to_json");
    assert_eq!(
        serde_json::from_str::<PolicySpec>(&json).expect("from_json"),
        policy
    );
}

#[test]
fn explicit_override_detaches_child_while_siblings_remain_inherited() {
    let catalog = clinical_catalog();
    let cls = clinical_classifications();

    let patient_tokenize = ColumnRule::Tokenize {
        key_ref: "patient_hmac_v1".to_owned(),
        format_preserving: true,
    };
    let custom_redact = ColumnRule::Redact {
        mask_char: '*',
        keep_last: 4,
    };

    let policy = PolicySpec {
        id: "override-test".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![
            TablePolicy {
                table: TableId::new("dbo", "patients"),
                mode: TableMode::DeIdentify,
                columns: vec![ColumnPolicy::new("patient_id", patient_tokenize.clone())],
                row_rules: vec![],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            },
            TablePolicy {
                table: TableId::new("dbo", "encounters"),
                mode: TableMode::DeIdentify,
                columns: vec![
                    ColumnPolicy::new("encounter_id", ColumnRule::Null),
                    ColumnPolicy::new("patient_id", ColumnRule::Keep),
                    ColumnPolicy::new("billing_patient_id", custom_redact.clone())
                        .with_fk_override(true),
                ],
                row_rules: vec![],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            },
        ],
        subsetting: None,
        virtual_foreign_keys: vec![VirtualForeignKey {
            name: "vfk_encounters_billing_patient".to_owned(),
            child_table: TableId::new("dbo", "encounters"),
            child_columns: vec!["billing_patient_id".to_owned()],
            parent_table: TableId::new("dbo", "patients"),
            parent_columns: vec!["patient_id".to_owned()],
        }],
    };

    let plan = PolicyCompiler::compile_policy(&policy, &catalog, &cls).expect("compile");
    assert_eq!(
        find_col_rule(&plan, &TableId::new("dbo", "encounters"), "patient_id"),
        &patient_tokenize
    );
    assert_eq!(
        find_col_rule(
            &plan,
            &TableId::new("dbo", "encounters"),
            "billing_patient_id"
        ),
        &custom_redact
    );
}

#[test]
fn unflagged_conflicting_child_rule_fails_with_typed_error() {
    let catalog = clinical_catalog();
    let cls = clinical_classifications();

    let policy = PolicySpec {
        id: "conflict-test".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![
            TablePolicy {
                table: TableId::new("dbo", "patients"),
                mode: TableMode::DeIdentify,
                columns: vec![ColumnPolicy::new(
                    "patient_id",
                    ColumnRule::Tokenize {
                        key_ref: "patient_hmac_v1".to_owned(),
                        format_preserving: true,
                    },
                )],
                row_rules: vec![],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            },
            TablePolicy {
                table: TableId::new("dbo", "encounters"),
                mode: TableMode::DeIdentify,
                columns: vec![
                    ColumnPolicy::new("encounter_id", ColumnRule::Null),
                    ColumnPolicy::new(
                        "patient_id",
                        ColumnRule::Tokenize {
                            key_ref: "other_key_v2".to_owned(),
                            format_preserving: true,
                        },
                    ),
                ],
                row_rules: vec![],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            },
        ],
        subsetting: None,
        virtual_foreign_keys: vec![],
    };

    let err = PolicyCompiler::compile_policy(&policy, &catalog, &cls).unwrap_err();
    match &err {
        PolicyError::ForeignKeyRuleConflict {
            parent_table,
            parent_column,
            child_table,
            child_column,
            constraint_name,
            ..
        } => {
            assert_eq!(parent_table.as_ref(), "dbo.patients");
            assert_eq!(parent_column.as_ref(), "patient_id");
            assert_eq!(child_table.as_ref(), "dbo.encounters");
            assert_eq!(child_column.as_ref(), "patient_id");
            assert_eq!(constraint_name.as_ref(), "fk_encounters_patients");
        }
        other => panic!("expected ForeignKeyRuleConflict, got {other:?}"),
    }
}

#[test]
fn diamond_fk_conflict_fails_with_typed_error() {
    let parent_a = TableMeta {
        id: TableId::new("dbo", "parent_a"),
        columns: vec![col("id", 0, LogicalType::Utf8, true)],
        primary_key: vec!["id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: None,
        estimated_bytes: None,
    };
    let parent_b = TableMeta {
        id: TableId::new("dbo", "parent_b"),
        columns: vec![col("id", 0, LogicalType::Utf8, true)],
        primary_key: vec!["id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: None,
        estimated_bytes: None,
    };
    let child = TableMeta {
        id: TableId::new("dbo", "child"),
        columns: vec![col("shared_id", 0, LogicalType::Utf8, false)],
        primary_key: vec![],
        foreign_keys: vec![
            ForeignKeyMeta {
                name: "fk_child_a".to_owned(),
                columns: vec!["shared_id".to_owned()],
                referenced_table: TableId::new("dbo", "parent_a"),
                referenced_columns: vec!["id".to_owned()],
            },
            ForeignKeyMeta {
                name: "fk_child_b".to_owned(),
                columns: vec!["shared_id".to_owned()],
                referenced_table: TableId::new("dbo", "parent_b"),
                referenced_columns: vec!["id".to_owned()],
            },
        ],
        estimated_rows: None,
        estimated_bytes: None,
    };
    let catalog = Catalog {
        source_kind: "mssql-bak".to_owned(),
        database_name: None,
        snapshot_id: None,
        tables: vec![parent_a, parent_b, child],
    };
    let cls = BTreeMap::from([
        (
            TableId::new("dbo", "parent_a"),
            BTreeMap::from([("id".to_owned(), ClassificationLabel::PhiDirect)]),
        ),
        (
            TableId::new("dbo", "parent_b"),
            BTreeMap::from([("id".to_owned(), ClassificationLabel::PhiDirect)]),
        ),
        (
            TableId::new("dbo", "child"),
            BTreeMap::from([("shared_id".to_owned(), ClassificationLabel::PhiDirect)]),
        ),
    ]);
    let policy = PolicySpec {
        id: "diamond-test".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![
            TablePolicy {
                table: TableId::new("dbo", "parent_a"),
                mode: TableMode::DeIdentify,
                columns: vec![ColumnPolicy::new(
                    "id",
                    ColumnRule::Tokenize {
                        key_ref: "key_a".to_owned(),
                        format_preserving: false,
                    },
                )],
                row_rules: vec![],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            },
            TablePolicy {
                table: TableId::new("dbo", "parent_b"),
                mode: TableMode::DeIdentify,
                columns: vec![ColumnPolicy::new(
                    "id",
                    ColumnRule::Tokenize {
                        key_ref: "key_b".to_owned(),
                        format_preserving: false,
                    },
                )],
                row_rules: vec![],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            },
            TablePolicy {
                table: TableId::new("dbo", "child"),
                mode: TableMode::DeIdentify,
                columns: vec![ColumnPolicy::new("shared_id", ColumnRule::Keep)],
                row_rules: vec![],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            },
        ],
        subsetting: None,
        virtual_foreign_keys: vec![],
    };

    let err = PolicyCompiler::compile_policy(&policy, &catalog, &cls).unwrap_err();
    match &err {
        PolicyError::DiamondForeignKeyConflict {
            child_table,
            child_column,
            first_parent_table,
            first_parent_column,
            second_parent_table,
            second_parent_column,
        } => {
            assert_eq!(child_table.as_ref(), "dbo.child");
            assert_eq!(child_column.as_ref(), "shared_id");
            assert_eq!(first_parent_table.as_ref(), "dbo.parent_a");
            assert_eq!(first_parent_column.as_ref(), "id");
            assert_eq!(second_parent_table.as_ref(), "dbo.parent_b");
            assert_eq!(second_parent_column.as_ref(), "id");
        }
        other => panic!("expected DiamondForeignKeyConflict, got {other:?}"),
    }
}

#[test]
fn positional_composite_keys_and_consistent_character_scramble_propagate() {
    let parent = TableMeta {
        id: TableId::new("dbo", "tenant_patients"),
        columns: vec![
            col("tenant_code", 0, LogicalType::Utf8, true),
            col("patient_code", 1, LogicalType::Utf8, true),
        ],
        primary_key: vec!["tenant_code".to_owned(), "patient_code".to_owned()],
        foreign_keys: vec![],
        estimated_rows: None,
        estimated_bytes: None,
    };
    let child = TableMeta {
        id: TableId::new("dbo", "tenant_visits"),
        columns: vec![
            col("visit_id", 0, LogicalType::Utf8, true),
            col("t_code", 1, LogicalType::Utf8, false),
            col("p_code", 2, LogicalType::Utf8, false),
        ],
        primary_key: vec!["visit_id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: None,
        estimated_bytes: None,
    };
    let catalog = Catalog {
        source_kind: "mssql-bak".to_owned(),
        database_name: None,
        snapshot_id: None,
        tables: vec![parent, child],
    };
    let cls = BTreeMap::from([
        (
            TableId::new("dbo", "tenant_patients"),
            BTreeMap::from([
                ("tenant_code".to_owned(), ClassificationLabel::PhiDirect),
                ("patient_code".to_owned(), ClassificationLabel::PhiDirect),
            ]),
        ),
        (
            TableId::new("dbo", "tenant_visits"),
            BTreeMap::from([
                ("visit_id".to_owned(), ClassificationLabel::Public),
                ("t_code".to_owned(), ClassificationLabel::PhiDirect),
                ("p_code".to_owned(), ClassificationLabel::PhiDirect),
            ]),
        ),
    ]);

    let tenant_rule = ColumnRule::CharacterScramble {
        preserve_case: true,
        consistent: true,
        key_ref: Some("tenant_scramble_v1".to_owned()),
        consistent_with: None,
    };
    let patient_rule = ColumnRule::Tokenize {
        key_ref: "patient_tok_v1".to_owned(),
        format_preserving: false,
    };

    let policy = PolicySpec {
        id: "composite-test".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![
            TablePolicy {
                table: TableId::new("dbo", "tenant_patients"),
                mode: TableMode::DeIdentify,
                columns: vec![
                    ColumnPolicy::new("tenant_code", tenant_rule.clone()),
                    ColumnPolicy::new("patient_code", patient_rule.clone()),
                ],
                row_rules: vec![],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            },
            TablePolicy {
                table: TableId::new("dbo", "tenant_visits"),
                mode: TableMode::DeIdentify,
                columns: vec![
                    ColumnPolicy::new("visit_id", ColumnRule::Keep),
                    ColumnPolicy::new("t_code", ColumnRule::Keep),
                    ColumnPolicy::new("p_code", ColumnRule::Keep),
                ],
                row_rules: vec![],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            },
        ],
        subsetting: None,
        virtual_foreign_keys: vec![VirtualForeignKey {
            name: "vfk_composite".to_owned(),
            child_table: TableId::new("dbo", "tenant_visits"),
            child_columns: vec!["t_code".to_owned(), "p_code".to_owned()],
            parent_table: TableId::new("dbo", "tenant_patients"),
            parent_columns: vec!["tenant_code".to_owned(), "patient_code".to_owned()],
        }],
    };

    let plan = PolicyCompiler::compile_policy(&policy, &catalog, &cls).expect("compile");
    assert_eq!(
        find_col_rule(&plan, &TableId::new("dbo", "tenant_visits"), "t_code"),
        &tenant_rule
    );
    assert_eq!(
        find_col_rule(&plan, &TableId::new("dbo", "tenant_visits"), "p_code"),
        &patient_rule
    );
}

#[test]
fn truncate_and_preserve_destination_excluded_and_existing_identical_rules_pass() {
    let catalog = clinical_catalog();
    let cls = clinical_classifications();

    let patient_tokenize = ColumnRule::Tokenize {
        key_ref: "patient_hmac_v1".to_owned(),
        format_preserving: false,
    };

    let policy = PolicySpec {
        id: "modes-test".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::ProdAnalytics,
        tables: vec![
            TablePolicy {
                table: TableId::new("dbo", "patients"),
                mode: TableMode::DeIdentify,
                columns: vec![ColumnPolicy::new("patient_id", patient_tokenize.clone())],
                row_rules: vec![],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            },
            TablePolicy {
                table: TableId::new("dbo", "encounters"),
                mode: TableMode::DeIdentify,
                columns: vec![
                    ColumnPolicy::new("encounter_id", ColumnRule::Keep),
                    // Existing identical explicit rule compiles without error.
                    ColumnPolicy::new("patient_id", patient_tokenize.clone()),
                ],
                row_rules: vec![],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            },
            TablePolicy {
                table: TableId::new("dbo", "claims"),
                mode: TableMode::Truncate,
                columns: vec![
                    ColumnPolicy::new("claim_id", ColumnRule::Keep),
                    // Truncate table excluded from propagation (stays Keep).
                    ColumnPolicy::new("patient_id", ColumnRule::Keep),
                ],
                row_rules: vec![],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            },
        ],
        subsetting: Some(SubsettingConfig {
            targets: vec![SubsetTarget {
                target_table: TableId::new("dbo", "patients"),
                sample_percent: 10.0,
                root_predicate: None,
            }],
            seed_ref: "seed-1".to_owned(),
            lookup_mode: LookupTableMode::Full,
            out_of_subset_mode: OutOfSubsetTableMode::Full,
            cycle_break_edges: vec![],
            virtual_foreign_keys: vec![],
        }),
        virtual_foreign_keys: vec![],
    };

    let plan = PolicyCompiler::compile_policy(&policy, &catalog, &cls).expect("compile");
    assert_eq!(
        find_col_rule(&plan, &TableId::new("dbo", "encounters"), "patient_id"),
        &patient_tokenize
    );
    assert_eq!(
        find_col_rule(&plan, &TableId::new("dbo", "claims"), "patient_id"),
        &ColumnRule::Keep
    );
}

fn incremental_clinical_catalog() -> Catalog {
    let patients = TableMeta {
        id: TableId::new("dbo", "patients"),
        columns: vec![
            col("patient_id", 0, LogicalType::Utf8, true),
            col("mrn", 1, LogicalType::Utf8, false),
            col("updated_at", 2, LogicalType::Int64, false),
        ],
        primary_key: vec!["patient_id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: Some(100),
        estimated_bytes: None,
    };
    let encounters = TableMeta {
        id: TableId::new("dbo", "encounters"),
        columns: vec![
            col("encounter_id", 0, LogicalType::Utf8, true),
            col("patient_id", 1, LogicalType::Utf8, false),
            col("updated_at", 2, LogicalType::Int64, false),
        ],
        primary_key: vec!["encounter_id".to_owned()],
        foreign_keys: vec![ForeignKeyMeta {
            name: "fk_encounters_patients".to_owned(),
            columns: vec!["patient_id".to_owned()],
            referenced_table: TableId::new("dbo", "patients"),
            referenced_columns: vec!["patient_id".to_owned()],
        }],
        estimated_rows: Some(500),
        estimated_bytes: None,
    };
    Catalog {
        source_kind: "mssql-bak".to_owned(),
        database_name: Some("clinical".to_owned()),
        snapshot_id: Some("snap-inc-1".to_owned()),
        tables: vec![patients, encounters],
    }
}

fn incremental_clinical_classifications() -> BTreeMap<TableId, BTreeMap<String, ClassificationLabel>>
{
    let mut cls = BTreeMap::new();
    cls.insert(
        TableId::new("dbo", "patients"),
        BTreeMap::from([
            ("patient_id".to_owned(), ClassificationLabel::PhiDirect),
            ("mrn".to_owned(), ClassificationLabel::PhiDirect),
            ("updated_at".to_owned(), ClassificationLabel::Public),
        ]),
    );
    cls.insert(
        TableId::new("dbo", "encounters"),
        BTreeMap::from([
            ("encounter_id".to_owned(), ClassificationLabel::PhiDirect),
            ("patient_id".to_owned(), ClassificationLabel::PhiDirect),
            ("updated_at".to_owned(), ClassificationLabel::Public),
        ]),
    );
    cls
}

fn inc_cfg(mode: TableMode) -> Option<IncrementalTableConfig> {
    (mode == TableMode::Incremental).then(|| IncrementalTableConfig {
        replication_method: unbak_policy::IncrementalReplicationMethod::Watermark,
        watermark_column: "updated_at".to_owned(),
        write_strategy: IncrementalWriteStrategy::Upsert,
        lookback_seconds: 0,
        delete_mode: unbak_policy::WalDeleteMode::Tombstone,
    })
}

#[test]
fn table_mode_emits_source_rows_matches_row_emitting_variants() {
    assert!(TableMode::DeIdentify.emits_source_rows());
    assert!(TableMode::Incremental.emits_source_rows());
    assert!(!TableMode::Truncate.emits_source_rows());
    assert!(!TableMode::PreserveDestination.emits_source_rows());
}

#[test]
fn incremental_tables_participate_in_fk_propagation_across_all_row_emitting_pairs() {
    let catalog = incremental_clinical_catalog();
    let cls = incremental_clinical_classifications();
    let patient_tokenize = ColumnRule::Tokenize {
        key_ref: "patient_hmac_v1".to_owned(),
        format_preserving: true,
    };

    for (parent_mode, child_mode) in [
        (TableMode::DeIdentify, TableMode::Incremental),
        (TableMode::Incremental, TableMode::DeIdentify),
        (TableMode::Incremental, TableMode::Incremental),
    ] {
        let policy = PolicySpec {
            id: format!("inc-fk-{parent_mode}-{child_mode}"),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::LowerEnv,
            tables: vec![
                TablePolicy {
                    table: TableId::new("dbo", "patients"),
                    mode: parent_mode,
                    columns: vec![
                        ColumnPolicy::new("patient_id", patient_tokenize.clone()),
                        ColumnPolicy::new("mrn", ColumnRule::Null),
                        ColumnPolicy::new("updated_at", ColumnRule::Keep),
                    ],
                    row_rules: vec![],
                    entity_binding: None,
                    extra_entity_keys: BTreeMap::new(),
                    incremental: inc_cfg(parent_mode),
                    where_filter: None,
                },
                TablePolicy {
                    table: TableId::new("dbo", "encounters"),
                    mode: child_mode,
                    columns: vec![
                        ColumnPolicy::new("encounter_id", ColumnRule::Null),
                        // Unmasked child FK must inherit parent's Tokenize rule.
                        ColumnPolicy::new("patient_id", ColumnRule::Keep),
                        ColumnPolicy::new("updated_at", ColumnRule::Keep),
                    ],
                    row_rules: vec![],
                    entity_binding: None,
                    extra_entity_keys: BTreeMap::new(),
                    incremental: inc_cfg(child_mode),
                    where_filter: None,
                },
            ],
            subsetting: None,
            virtual_foreign_keys: vec![],
        };

        let plan = PolicyCompiler::compile_policy(&policy, &catalog, &cls)
            .expect("compile_policy should propagate FK rule for incremental tables");
        assert_eq!(
            find_col_rule(&plan, &TableId::new("dbo", "encounters"), "patient_id"),
            &patient_tokenize,
            "failed for parent={parent_mode}, child={child_mode}"
        );
        let inh = plan
            .fk_inheritance
            .get(&(TableId::new("dbo", "encounters"), "patient_id".to_owned()))
            .expect("fk_inheritance provenance recorded");
        assert_eq!(inh.source_table, TableId::new("dbo", "patients"));
        assert_eq!(inh.source_column, "patient_id");
        assert_eq!(inh.rule, patient_tokenize);

        let mut draft_policy = policy.clone();
        draft_policy.state = PolicyState::Draft;
        let preview_plan = PolicyCompiler::compile_policy_preview(&draft_policy, &catalog, &cls)
            .expect("compile_policy_preview should propagate FK rule for incremental tables");
        assert_eq!(
            find_col_rule(
                &preview_plan,
                &TableId::new("dbo", "encounters"),
                "patient_id"
            ),
            &patient_tokenize,
            "preview failed for parent={parent_mode}, child={child_mode}"
        );
    }
}

#[test]
fn incremental_child_fk_override_opts_out_and_incompatible_rule_conflicts() {
    let catalog = incremental_clinical_catalog();
    let cls = incremental_clinical_classifications();
    let patient_tokenize = ColumnRule::Tokenize {
        key_ref: "patient_hmac_v1".to_owned(),
        format_preserving: true,
    };

    // 1. Explicit fk_override: true opts out of inherited generator on Incremental child.
    let override_policy = PolicySpec {
        id: "inc-fk-override".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::ProdAnalytics,
        tables: vec![
            TablePolicy {
                table: TableId::new("dbo", "patients"),
                mode: TableMode::DeIdentify,
                columns: vec![
                    ColumnPolicy::new("patient_id", patient_tokenize.clone()),
                    ColumnPolicy::new("mrn", ColumnRule::Null),
                ],
                row_rules: vec![],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            },
            TablePolicy {
                table: TableId::new("dbo", "encounters"),
                mode: TableMode::Incremental,
                columns: vec![
                    ColumnPolicy::new("encounter_id", ColumnRule::Null),
                    ColumnPolicy::new("patient_id", ColumnRule::Null).with_fk_override(true),
                    ColumnPolicy::new("updated_at", ColumnRule::Keep),
                ],
                row_rules: vec![],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: inc_cfg(TableMode::Incremental),
                where_filter: None,
            },
        ],
        subsetting: None,
        virtual_foreign_keys: vec![],
    };

    let plan = PolicyCompiler::compile_policy(&override_policy, &catalog, &cls)
        .expect("fk_override should allow explicit child rule on incremental table");
    assert_eq!(
        find_col_rule(&plan, &TableId::new("dbo", "encounters"), "patient_id"),
        &ColumnRule::Null
    );
    assert!(
        !plan
            .fk_inheritance
            .contains_key(&(TableId::new("dbo", "encounters"), "patient_id".to_owned()))
    );

    // 2. Incompatible explicit child rule without fk_override raises ForeignKeyRuleConflict.
    let conflict_policy = PolicySpec {
        id: "inc-fk-conflict".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::ProdAnalytics,
        tables: vec![
            TablePolicy {
                table: TableId::new("dbo", "patients"),
                mode: TableMode::DeIdentify,
                columns: vec![
                    ColumnPolicy::new("patient_id", patient_tokenize),
                    ColumnPolicy::new("mrn", ColumnRule::Null),
                ],
                row_rules: vec![],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            },
            TablePolicy {
                table: TableId::new("dbo", "encounters"),
                mode: TableMode::Incremental,
                columns: vec![
                    ColumnPolicy::new("encounter_id", ColumnRule::Null),
                    ColumnPolicy::new("patient_id", ColumnRule::Null),
                    ColumnPolicy::new("updated_at", ColumnRule::Keep),
                ],
                row_rules: vec![],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: inc_cfg(TableMode::Incremental),
                where_filter: None,
            },
        ],
        subsetting: None,
        virtual_foreign_keys: vec![],
    };

    let err = PolicyCompiler::compile_policy(&conflict_policy, &catalog, &cls)
        .expect_err("incompatible explicit rule on incremental child must conflict");
    assert!(
        matches!(err, PolicyError::ForeignKeyRuleConflict { .. }),
        "expected ForeignKeyRuleConflict, got {err:?}"
    );
}
