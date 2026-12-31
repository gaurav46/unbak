//! Integration tests for `ColumnRule::Algebraic` and `ColumnRule::CrossTableSum` compilation,
//! dependency ordering, lower-env guardrails, cycle rejection, and wave scheduling.

use std::collections::BTreeMap;

use unbak_core::{Catalog, ColumnMeta, ForeignKeyMeta, TableId, TableMeta};
use unbak_policy::{
    AlgebraicNullPolicy, ClassificationLabel, ColumnPolicy, ColumnRule, DivisionByZeroBehavior,
    EmptyGroupFallback, EnvironmentTag, FiniteF64, LookupTableMode, NoiseMode,
    OutOfSubsetTableMode, PolicyCompiler, PolicyError, PolicySpec, PolicyState, SubsetTarget,
    SubsettingConfig, TableMode, TablePolicy,
};
use unbak_types::{LogicalType, NativeType};

fn col_meta(
    ordinal: u32,
    name: &str,
    logical_type: LogicalType,
    nullable: bool,
    is_pk: bool,
) -> ColumnMeta {
    ColumnMeta {
        name: name.to_owned(),
        ordinal,
        logical_type,
        nullable,
        native_type: NativeType::new("numeric"),
        is_primary_key: is_pk,
    }
}

fn col_policy(name: &str, rule: ColumnRule) -> ColumnPolicy {
    ColumnPolicy {
        name: name.to_owned(),
        output_name: None,
        rule,
        entity_override: None,
        fk_override: false,
        comment: None,
    }
}

fn invoices_table_meta() -> TableMeta {
    TableMeta {
        id: TableId::new("dbo", "invoices"),
        columns: vec![
            col_meta(0, "invoice_id", LogicalType::Int64, false, true),
            col_meta(
                1,
                "total",
                LogicalType::Decimal {
                    precision: 12,
                    scale: 2,
                },
                true,
                false,
            ),
            col_meta(
                2,
                "subtotal",
                LogicalType::Decimal {
                    precision: 12,
                    scale: 2,
                },
                true,
                false,
            ),
            col_meta(
                3,
                "tax",
                LogicalType::Decimal {
                    precision: 12,
                    scale: 2,
                },
                true,
                false,
            ),
            col_meta(
                4,
                "discount",
                LogicalType::Decimal {
                    precision: 12,
                    scale: 2,
                },
                true,
                false,
            ),
            col_meta(5, "notes", LogicalType::Utf8, true, false),
        ],
        primary_key: vec!["invoice_id".to_owned()],
        foreign_keys: Vec::new(),
        estimated_rows: Some(100),
        estimated_bytes: None,
    }
}

#[test]
fn algebraic_schedules_siblings_before_target_in_evaluation_order() {
    let table_meta = invoices_table_meta();
    let policy = PolicySpec {
        id: "pol-alg".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            table: table_meta.id.clone(),
            mode: TableMode::DeIdentify,
            entity_binding: None,
            extra_entity_keys: BTreeMap::new(),
            columns: vec![
                // Put `total` BEFORE `subtotal`, `tax`, `discount` to prove topological reordering.
                col_policy(
                    "total",
                    ColumnRule::Algebraic {
                        expression: "subtotal + tax - discount".to_owned(),
                        preserve_nulls: true,
                        on_null_reference: AlgebraicNullPolicy::PropagateNull,
                        on_divide_by_zero: DivisionByZeroBehavior::Null,
                    },
                ),
                col_policy(
                    "subtotal",
                    ColumnRule::Noise {
                        mode: NoiseMode::Additive,
                        scale: FiniteF64::new(5.0).unwrap(),
                        min: None,
                        max: None,
                        consistent: false,
                        key_ref: None,
                        preserve_nulls: true,
                        consistent_with: None,
                    },
                ),
                col_policy(
                    "tax",
                    ColumnRule::Noise {
                        mode: NoiseMode::Additive,
                        scale: FiniteF64::new(1.0).unwrap(),
                        min: None,
                        max: None,
                        consistent: false,
                        key_ref: None,
                        preserve_nulls: true,
                        consistent_with: None,
                    },
                ),
                col_policy("discount", ColumnRule::Keep),
            ],
            row_rules: Vec::new(),
            incremental: None,
            where_filter: None,
        }],
        virtual_foreign_keys: Vec::new(),
        subsetting: None,
    };

    let cls = BTreeMap::from([
        ("total".to_owned(), ClassificationLabel::Confidential),
        ("subtotal".to_owned(), ClassificationLabel::Confidential),
        ("tax".to_owned(), ClassificationLabel::Confidential),
        ("discount".to_owned(), ClassificationLabel::Confidential),
    ]);

    let compiled = PolicyCompiler::compile(&policy, &table_meta, &cls)
        .expect("valid algebraic policy should compile");

    let pos = |name: &str| {
        let idx = compiled
            .output_columns
            .iter()
            .position(|c| c.name == name)
            .unwrap();
        compiled
            .evaluation_order
            .iter()
            .position(|&i| i == idx)
            .unwrap()
    };

    assert!(pos("subtotal") < pos("total"));
    assert!(pos("tax") < pos("total"));
    assert!(pos("discount") < pos("total"));
}

#[test]
fn algebraic_rejects_cycles_non_numeric_and_dropped_columns() {
    let table_meta = invoices_table_meta();
    let cls = BTreeMap::from([
        ("total".to_owned(), ClassificationLabel::Confidential),
        ("subtotal".to_owned(), ClassificationLabel::Confidential),
        ("tax".to_owned(), ClassificationLabel::Confidential),
        ("notes".to_owned(), ClassificationLabel::Confidential),
    ]);

    // 1. Cycle: total -> subtotal -> total
    let cyclic = PolicySpec {
        id: "pol-cyc".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            table: table_meta.id.clone(),
            mode: TableMode::DeIdentify,
            entity_binding: None,
            extra_entity_keys: BTreeMap::new(),
            columns: vec![
                col_policy(
                    "total",
                    ColumnRule::Algebraic {
                        expression: "subtotal + 1".to_owned(),
                        preserve_nulls: true,
                        on_null_reference: AlgebraicNullPolicy::PropagateNull,
                        on_divide_by_zero: DivisionByZeroBehavior::Null,
                    },
                ),
                col_policy(
                    "subtotal",
                    ColumnRule::Algebraic {
                        expression: "total - 1".to_owned(),
                        preserve_nulls: true,
                        on_null_reference: AlgebraicNullPolicy::PropagateNull,
                        on_divide_by_zero: DivisionByZeroBehavior::Null,
                    },
                ),
            ],
            row_rules: Vec::new(),
            incremental: None,
            where_filter: None,
        }],
        virtual_foreign_keys: Vec::new(),
        subsetting: None,
    };
    let err = PolicyCompiler::compile(&cyclic, &table_meta, &cls).unwrap_err();
    assert!(
        matches!(err, PolicyError::InvalidRule { .. }),
        "got {err:?}"
    );

    // 2. Non-numeric target (`notes` is Utf8)
    let non_num_target = PolicySpec {
        id: "pol-nonnum".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            table: table_meta.id.clone(),
            mode: TableMode::DeIdentify,
            entity_binding: None,
            extra_entity_keys: BTreeMap::new(),
            columns: vec![
                col_policy("subtotal", ColumnRule::Keep),
                col_policy(
                    "notes",
                    ColumnRule::Algebraic {
                        expression: "subtotal + 1".to_owned(),
                        preserve_nulls: true,
                        on_null_reference: AlgebraicNullPolicy::PropagateNull,
                        on_divide_by_zero: DivisionByZeroBehavior::Null,
                    },
                ),
            ],
            row_rules: Vec::new(),
            incremental: None,
            where_filter: None,
        }],
        virtual_foreign_keys: Vec::new(),
        subsetting: None,
    };
    let err = PolicyCompiler::compile(&non_num_target, &table_meta, &cls).unwrap_err();
    assert!(
        matches!(err, PolicyError::InvalidRule { .. }),
        "got {err:?}"
    );

    // 3. Dropped sibling reference
    let dropped_ref = PolicySpec {
        id: "pol-drop".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            table: table_meta.id.clone(),
            mode: TableMode::DeIdentify,
            entity_binding: None,
            extra_entity_keys: BTreeMap::new(),
            columns: vec![
                col_policy("subtotal", ColumnRule::Drop),
                col_policy(
                    "total",
                    ColumnRule::Algebraic {
                        expression: "subtotal + 1".to_owned(),
                        preserve_nulls: true,
                        on_null_reference: AlgebraicNullPolicy::PropagateNull,
                        on_divide_by_zero: DivisionByZeroBehavior::Null,
                    },
                ),
            ],
            row_rules: Vec::new(),
            incremental: None,
            where_filter: None,
        }],
        virtual_foreign_keys: Vec::new(),
        subsetting: None,
    };
    let err = PolicyCompiler::compile(&dropped_ref, &table_meta, &cls).unwrap_err();
    assert!(
        matches!(err, PolicyError::InvalidRule { .. }),
        "got {err:?}"
    );
}

fn customers_and_transactions_catalog() -> Catalog {
    let customers = TableMeta {
        id: TableId::new("dbo", "customers"),
        columns: vec![
            col_meta(0, "customer_id", LogicalType::Int64, false, true),
            col_meta(
                1,
                "total_sales",
                LogicalType::Decimal {
                    precision: 12,
                    scale: 2,
                },
                true,
                false,
            ),
        ],
        primary_key: vec!["customer_id".to_owned()],
        foreign_keys: Vec::new(),
        estimated_rows: Some(100),
        estimated_bytes: None,
    };
    let transactions = TableMeta {
        id: TableId::new("dbo", "transactions"),
        columns: vec![
            col_meta(0, "tx_id", LogicalType::Int64, false, true),
            col_meta(1, "customer_id", LogicalType::Int64, false, false),
            col_meta(
                2,
                "amount",
                LogicalType::Decimal {
                    precision: 12,
                    scale: 2,
                },
                true,
                false,
            ),
        ],
        primary_key: vec!["tx_id".to_owned()],
        foreign_keys: vec![ForeignKeyMeta {
            name: "fk_tx_customer".to_owned(),
            columns: vec!["customer_id".to_owned()],
            referenced_table: TableId::new("dbo", "customers"),
            referenced_columns: vec!["customer_id".to_owned()],
        }],
        estimated_rows: Some(500),
        estimated_bytes: None,
    };
    Catalog {
        source_kind: "test-src".to_owned(),
        database_name: Some("test-db".to_owned()),
        snapshot_id: Some("snap-1".to_owned()),
        tables: vec![customers, transactions],
    }
}

#[test]
fn cross_table_sum_orders_child_before_parent_without_subsetting() {
    let catalog = customers_and_transactions_catalog();
    let policy = PolicySpec {
        id: "pol-cts".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![
            TablePolicy {
                table: TableId::new("dbo", "customers"),
                mode: TableMode::DeIdentify,
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                columns: vec![
                    col_policy("customer_id", ColumnRule::Keep),
                    col_policy(
                        "total_sales",
                        ColumnRule::CrossTableSum {
                            child_table: TableId::new("dbo", "transactions"),
                            child_column: "amount".to_owned(),
                            child_key_columns: vec!["customer_id".to_owned()],
                            parent_key_columns: vec!["customer_id".to_owned()],
                            foreign_key_name: Some("fk_tx_customer".to_owned()),
                            on_empty_group: EmptyGroupFallback::Zero,
                            preserve_nulls: false,
                        },
                    ),
                ],
                row_rules: Vec::new(),
                incremental: None,
                where_filter: None,
            },
            TablePolicy {
                table: TableId::new("dbo", "transactions"),
                mode: TableMode::DeIdentify,
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                columns: vec![
                    col_policy("tx_id", ColumnRule::Keep),
                    col_policy("customer_id", ColumnRule::Keep),
                    col_policy(
                        "amount",
                        ColumnRule::Noise {
                            mode: NoiseMode::Additive,
                            scale: FiniteF64::new(2.0).unwrap(),
                            min: None,
                            max: None,
                            consistent: false,
                            key_ref: None,
                            preserve_nulls: true,
                            consistent_with: None,
                        },
                    ),
                ],
                row_rules: Vec::new(),
                incremental: None,
                where_filter: None,
            },
        ],
        virtual_foreign_keys: Vec::new(),
        subsetting: None,
    };

    let cls = BTreeMap::from([
        (
            TableId::new("dbo", "customers"),
            BTreeMap::from([
                ("customer_id".to_owned(), ClassificationLabel::Confidential),
                ("total_sales".to_owned(), ClassificationLabel::Confidential),
            ]),
        ),
        (
            TableId::new("dbo", "transactions"),
            BTreeMap::from([
                ("tx_id".to_owned(), ClassificationLabel::Confidential),
                ("customer_id".to_owned(), ClassificationLabel::Confidential),
                ("amount".to_owned(), ClassificationLabel::Confidential),
            ]),
        ),
    ]);

    let compiled = PolicyCompiler::compile_policy(&policy, &catalog, &cls)
        .expect("cross-table sum policy should compile");

    assert_eq!(compiled.waves.len(), 2);
    assert_eq!(compiled.waves[0].tables.len(), 1);
    assert_eq!(
        compiled.waves[0].tables[0].table,
        TableId::new("dbo", "transactions")
    );
    assert!(!compiled.waves[0].tables[0].key_scan_only);
    assert_eq!(compiled.waves[0].tables[0].emit_aggregates.len(), 1);
    assert_eq!(compiled.waves[1].tables.len(), 1);
    assert_eq!(
        compiled.waves[1].tables[0].table,
        TableId::new("dbo", "customers")
    );
    assert!(!compiled.waves[1].tables[0].key_scan_only);
    assert_eq!(compiled.waves[1].tables[0].import_aggregates.len(), 1);
}

#[test]
fn cross_table_sum_with_subsetting_schedules_key_scan_pass_then_child_then_parent() {
    let catalog = customers_and_transactions_catalog();
    let policy = PolicySpec {
        id: "pol-cts-sub".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![
            TablePolicy {
                table: TableId::new("dbo", "customers"),
                mode: TableMode::DeIdentify,
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                columns: vec![
                    col_policy("customer_id", ColumnRule::Keep),
                    col_policy(
                        "total_sales",
                        ColumnRule::CrossTableSum {
                            child_table: TableId::new("dbo", "transactions"),
                            child_column: "amount".to_owned(),
                            child_key_columns: vec!["customer_id".to_owned()],
                            parent_key_columns: vec!["customer_id".to_owned()],
                            foreign_key_name: Some("fk_tx_customer".to_owned()),
                            on_empty_group: EmptyGroupFallback::Zero,
                            preserve_nulls: false,
                        },
                    ),
                ],
                row_rules: Vec::new(),
                incremental: None,
                where_filter: None,
            },
            TablePolicy {
                table: TableId::new("dbo", "transactions"),
                mode: TableMode::DeIdentify,
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                columns: vec![
                    col_policy("tx_id", ColumnRule::Keep),
                    col_policy("customer_id", ColumnRule::Keep),
                    col_policy("amount", ColumnRule::Keep),
                ],
                row_rules: Vec::new(),
                incremental: None,
                where_filter: None,
            },
        ],
        virtual_foreign_keys: Vec::new(),
        subsetting: Some(SubsettingConfig {
            targets: vec![SubsetTarget {
                target_table: TableId::new("dbo", "customers"),
                sample_percent: 10.0,
                root_predicate: None,
            }],
            seed_ref: "seed-1".to_owned(),
            lookup_mode: LookupTableMode::Full,
            out_of_subset_mode: OutOfSubsetTableMode::Full,
            cycle_break_edges: Vec::new(),
            virtual_foreign_keys: Vec::new(),
        }),
    };

    let cls = BTreeMap::from([
        (
            TableId::new("dbo", "customers"),
            BTreeMap::from([
                ("customer_id".to_owned(), ClassificationLabel::Confidential),
                ("total_sales".to_owned(), ClassificationLabel::Confidential),
            ]),
        ),
        (
            TableId::new("dbo", "transactions"),
            BTreeMap::from([
                ("tx_id".to_owned(), ClassificationLabel::Confidential),
                ("customer_id".to_owned(), ClassificationLabel::Confidential),
                ("amount".to_owned(), ClassificationLabel::Confidential),
            ]),
        ),
    ]);

    let compiled = PolicyCompiler::compile_policy(&policy, &catalog, &cls)
        .expect("subsetting + cross-table sum should compile");

    assert_eq!(compiled.waves.len(), 3);
    // Wave 0: customers key-scan pass
    assert_eq!(
        compiled.waves[0].tables[0].table,
        TableId::new("dbo", "customers")
    );
    assert!(compiled.waves[0].tables[0].key_scan_only);
    assert_eq!(compiled.waves[0].tables[0].emit_key_sets.len(), 1);
    assert!(compiled.waves[0].tables[0].import_aggregates.is_empty());
    // Wave 1: transactions filtered by kept keys, exporting aggregates
    assert_eq!(
        compiled.waves[1].tables[0].table,
        TableId::new("dbo", "transactions")
    );
    assert!(!compiled.waves[1].tables[0].key_scan_only);
    assert_eq!(compiled.waves[1].tables[0].emit_aggregates.len(), 1);
    // Wave 2: customers atomic write importing aggregates
    assert_eq!(
        compiled.waves[2].tables[0].table,
        TableId::new("dbo", "customers")
    );
    assert!(!compiled.waves[2].tables[0].key_scan_only);
    assert!(compiled.waves[2].tables[0].emit_key_sets.is_empty());
    assert_eq!(compiled.waves[2].tables[0].import_aggregates.len(), 1);
}

#[test]
fn cross_table_sum_rejects_rollup_cycles() {
    let catalog = customers_and_transactions_catalog();
    let policy = PolicySpec {
        id: "pol-cts-cyc".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![
            TablePolicy {
                table: TableId::new("dbo", "customers"),
                mode: TableMode::DeIdentify,
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                columns: vec![
                    col_policy("customer_id", ColumnRule::Keep),
                    col_policy(
                        "total_sales",
                        ColumnRule::CrossTableSum {
                            child_table: TableId::new("dbo", "transactions"),
                            child_column: "amount".to_owned(),
                            child_key_columns: vec!["customer_id".to_owned()],
                            parent_key_columns: vec!["customer_id".to_owned()],
                            foreign_key_name: None,
                            on_empty_group: EmptyGroupFallback::Zero,
                            preserve_nulls: false,
                        },
                    ),
                ],
                row_rules: Vec::new(),
                incremental: None,
                where_filter: None,
            },
            TablePolicy {
                table: TableId::new("dbo", "transactions"),
                mode: TableMode::DeIdentify,
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                columns: vec![
                    col_policy("tx_id", ColumnRule::Keep),
                    col_policy("customer_id", ColumnRule::Keep),
                    col_policy(
                        "amount",
                        ColumnRule::CrossTableSum {
                            child_table: TableId::new("dbo", "customers"),
                            child_column: "total_sales".to_owned(),
                            child_key_columns: vec!["customer_id".to_owned()],
                            parent_key_columns: vec!["customer_id".to_owned()],
                            foreign_key_name: None,
                            on_empty_group: EmptyGroupFallback::Zero,
                            preserve_nulls: false,
                        },
                    ),
                ],
                row_rules: Vec::new(),
                incremental: None,
                where_filter: None,
            },
        ],
        virtual_foreign_keys: Vec::new(),
        subsetting: None,
    };

    let cls = BTreeMap::from([
        (
            TableId::new("dbo", "customers"),
            BTreeMap::from([
                ("customer_id".to_owned(), ClassificationLabel::Confidential),
                ("total_sales".to_owned(), ClassificationLabel::Confidential),
            ]),
        ),
        (
            TableId::new("dbo", "transactions"),
            BTreeMap::from([
                ("tx_id".to_owned(), ClassificationLabel::Confidential),
                ("customer_id".to_owned(), ClassificationLabel::Confidential),
                ("amount".to_owned(), ClassificationLabel::Confidential),
            ]),
        ),
    ]);

    let err = PolicyCompiler::compile_policy(&policy, &catalog, &cls).unwrap_err();
    match err {
        PolicyError::InvalidRule { reason, .. } => {
            assert!(reason.contains("cycle"), "unexpected reason: {reason}");
        }
        other => panic!("expected InvalidRule, got {other:?}"),
    }
}
