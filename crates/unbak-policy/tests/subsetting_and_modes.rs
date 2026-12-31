//! Integration tests for `TableMode` (`DeIdentify` / `Truncate`) and multi-table FK-graph
//! percentage subsetting compilation in `unbak-policy`.

#![expect(clippy::expect_used)]

use std::collections::BTreeMap;

use unbak_core::{Catalog, ColumnMeta, ForeignKeyMeta, TableId, TableMeta};
use unbak_policy::{
    ClassificationLabel, ColumnPolicy, ColumnRule, CycleBreakEdge, EnvironmentTag, LookupTableMode,
    PolicyCompiler, PolicyError, PolicySpec, PolicyState, RowPredicate, SubsetTableRole,
    SubsetTarget, SubsettingConfig, TableMode, TablePolicy, VirtualForeignKey,
};
use unbak_types::{LogicalType, NativeType};

fn col(name: &str, ordinal: u32, lt: LogicalType, pk: bool) -> ColumnMeta {
    ColumnMeta {
        name: name.to_owned(),
        ordinal,
        native_type: NativeType::new("int"),
        logical_type: lt,
        nullable: !pk,
        is_primary_key: pk,
    }
}

fn ecommerce_catalog() -> Catalog {
    let customers = TableMeta {
        id: TableId::new("dbo", "customers"),
        columns: vec![
            col("customer_id", 0, LogicalType::Int64, true),
            col("email", 1, LogicalType::Utf8, false),
            col("region_code", 2, LogicalType::Utf8, false),
        ],
        primary_key: vec!["customer_id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: Some(1000),
        estimated_bytes: None,
    };

    let products = TableMeta {
        id: TableId::new("dbo", "products"),
        columns: vec![
            col("product_id", 0, LogicalType::Int64, true),
            col("sku", 1, LogicalType::Utf8, false),
        ],
        primary_key: vec!["product_id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: Some(100),
        estimated_bytes: None,
    };

    let orders = TableMeta {
        id: TableId::new("dbo", "orders"),
        columns: vec![
            col("order_id", 0, LogicalType::Int64, true),
            col("customer_id", 1, LogicalType::Int64, false),
            col("total_cents", 2, LogicalType::Int64, false),
        ],
        primary_key: vec!["order_id".to_owned()],
        foreign_keys: vec![ForeignKeyMeta {
            name: "fk_orders_customers".to_owned(),
            columns: vec!["customer_id".to_owned()],
            referenced_table: TableId::new("dbo", "customers"),
            referenced_columns: vec!["customer_id".to_owned()],
        }],
        estimated_rows: Some(5000),
        estimated_bytes: None,
    };

    let order_items = TableMeta {
        id: TableId::new("dbo", "order_items"),
        columns: vec![
            col("item_id", 0, LogicalType::Int64, true),
            col("order_id", 1, LogicalType::Int64, false),
            col("product_id", 2, LogicalType::Int64, false),
            col("qty", 3, LogicalType::Int32, false),
        ],
        primary_key: vec!["item_id".to_owned()],
        foreign_keys: vec![
            ForeignKeyMeta {
                name: "fk_items_orders".to_owned(),
                columns: vec!["order_id".to_owned()],
                referenced_table: TableId::new("dbo", "orders"),
                referenced_columns: vec!["order_id".to_owned()],
            },
            ForeignKeyMeta {
                name: "fk_items_products".to_owned(),
                columns: vec!["product_id".to_owned()],
                referenced_table: TableId::new("dbo", "products"),
                referenced_columns: vec!["product_id".to_owned()],
            },
        ],
        estimated_rows: Some(15000),
        estimated_bytes: None,
    };

    let audit_logs = TableMeta {
        id: TableId::new("dbo", "audit_logs"),
        columns: vec![
            col("log_id", 0, LogicalType::Int64, true),
            col("message", 1, LogicalType::Utf8, false),
        ],
        primary_key: vec!["log_id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: Some(500_000),
        estimated_bytes: None,
    };

    Catalog {
        source_kind: "synthetic".to_owned(),
        database_name: Some("shop".to_owned()),
        snapshot_id: Some("snap-1".to_owned()),
        tables: vec![customers, products, orders, order_items, audit_logs],
    }
}

fn ecommerce_classifications() -> BTreeMap<TableId, BTreeMap<String, ClassificationLabel>> {
    let mut all = BTreeMap::new();
    all.insert(
        TableId::new("dbo", "customers"),
        BTreeMap::from([
            ("customer_id".to_owned(), ClassificationLabel::Public),
            ("email".to_owned(), ClassificationLabel::Pii),
            ("region_code".to_owned(), ClassificationLabel::Public),
        ]),
    );
    all.insert(
        TableId::new("dbo", "products"),
        BTreeMap::from([
            ("product_id".to_owned(), ClassificationLabel::Public),
            ("sku".to_owned(), ClassificationLabel::Public),
        ]),
    );
    all.insert(
        TableId::new("dbo", "orders"),
        BTreeMap::from([
            ("order_id".to_owned(), ClassificationLabel::Public),
            ("customer_id".to_owned(), ClassificationLabel::Public),
            ("total_cents".to_owned(), ClassificationLabel::Public),
        ]),
    );
    all.insert(
        TableId::new("dbo", "order_items"),
        BTreeMap::from([
            ("item_id".to_owned(), ClassificationLabel::Public),
            ("order_id".to_owned(), ClassificationLabel::Public),
            ("product_id".to_owned(), ClassificationLabel::Public),
            ("qty".to_owned(), ClassificationLabel::Public),
        ]),
    );
    all.insert(
        TableId::new("dbo", "audit_logs"),
        BTreeMap::from([
            ("log_id".to_owned(), ClassificationLabel::Public),
            ("message".to_owned(), ClassificationLabel::Public),
        ]),
    );
    all
}

fn ecommerce_policy(lookup_mode: LookupTableMode) -> PolicySpec {
    PolicySpec {
        id: "pol-lower-staging".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![
            TablePolicy {
                table: TableId::new("dbo", "customers"),
                mode: TableMode::DeIdentify,
                columns: vec![
                    ColumnPolicy::new("customer_id", ColumnRule::Keep),
                    ColumnPolicy::new(
                        "email",
                        ColumnRule::Redact {
                            keep_last: 4,
                            mask_char: '*',
                        },
                    ),
                ],
                row_rules: vec![],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            },
            TablePolicy {
                table: TableId::new("dbo", "orders"),
                mode: TableMode::DeIdentify,
                columns: vec![
                    ColumnPolicy::new("order_id", ColumnRule::Keep),
                    ColumnPolicy::new("customer_id", ColumnRule::Keep),
                    ColumnPolicy::new("total_cents", ColumnRule::Keep),
                ],
                row_rules: vec![],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            },
            TablePolicy {
                table: TableId::new("dbo", "order_items"),
                mode: TableMode::DeIdentify,
                // Omit `order_id` from output columns to prove hidden FK helper injection!
                columns: vec![
                    ColumnPolicy::new("item_id", ColumnRule::Keep),
                    ColumnPolicy::new("product_id", ColumnRule::Keep),
                    ColumnPolicy::new("qty", ColumnRule::Keep),
                ],
                row_rules: vec![],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            },
            TablePolicy {
                table: TableId::new("dbo", "products"),
                mode: TableMode::DeIdentify,
                columns: vec![
                    ColumnPolicy::new("product_id", ColumnRule::Keep),
                    ColumnPolicy::new("sku", ColumnRule::Keep),
                ],
                row_rules: vec![],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            },
            TablePolicy {
                table: TableId::new("dbo", "audit_logs"),
                mode: TableMode::Truncate,
                columns: vec![
                    ColumnPolicy::new("log_id", ColumnRule::Keep),
                    ColumnPolicy::new("message", ColumnRule::Keep),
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
                target_table: TableId::new("dbo", "customers"),
                sample_percent: 10.0,
                root_predicate: Some(RowPredicate::parse("region_code = 'US'").expect("pred")),
            }],
            seed_ref: "staging-seed-2026".to_owned(),
            lookup_mode,
            out_of_subset_mode: unbak_policy::OutOfSubsetTableMode::Full,
            cycle_break_edges: vec![],
            virtual_foreign_keys: vec![],
        }),
        virtual_foreign_keys: Vec::new(),
    }
}

#[test]
fn truncate_table_compiles_exact_schema_with_no_helpers() {
    let catalog = ecommerce_catalog();
    let cls = ecommerce_classifications();
    let policy = ecommerce_policy(LookupTableMode::Full);

    let audit_meta = catalog
        .tables
        .iter()
        .find(|t| t.id == TableId::new("dbo", "audit_logs"))
        .unwrap();
    let plan = PolicyCompiler::compile(&policy, audit_meta, &cls[&audit_meta.id]).expect("compile");

    assert_eq!(plan.mode, TableMode::Truncate);
    assert!(plan.hidden_columns.is_empty());
    assert!(plan.exclude_predicates.is_empty());
    let schema = plan.output_schema().expect("schema");
    assert_eq!(schema.fields().len(), 2);
    assert_eq!(schema.field(0).name(), "log_id");
    assert_eq!(schema.field(1).name(), "message");
}

#[test]
fn multi_table_subsetting_full_lookup_produces_topological_waves_and_hidden_fk_helpers() {
    let catalog = ecommerce_catalog();
    let cls = ecommerce_classifications();
    let policy = ecommerce_policy(LookupTableMode::Full);

    let compiled = PolicyCompiler::compile_policy(&policy, &catalog, &cls).expect("compile_policy");

    // Wave 0: audit_logs (Truncate), customers (Root), products (Full lookup)
    // Wave 1: orders (Downstream of customers)
    // Wave 2: order_items (Downstream of orders)
    assert_eq!(compiled.waves.len(), 3);
    let wave_tables: Vec<Vec<String>> = compiled
        .waves
        .iter()
        .map(|w| w.tables.iter().map(|t| t.table.to_string()).collect())
        .collect();
    assert_eq!(
        wave_tables,
        vec![
            vec!["dbo.audit_logs", "dbo.customers", "dbo.products"],
            vec!["dbo.orders"],
            vec!["dbo.order_items"],
        ]
    );

    // `region_code` was referenced only in `root_predicate`, so it must be projected as hidden.
    let cust_plan = &compiled.tables[&TableId::new("dbo", "customers")];
    assert!(cust_plan.hidden_columns.contains(&"region_code".to_owned()));
    assert!(
        cust_plan
            .selection
            .projection
            .columns()
            .contains(&"region_code".to_owned())
    );
    assert!(
        !cust_plan
            .output_schema()
            .unwrap()
            .fields()
            .iter()
            .any(|f| f.name() == "region_code")
    );

    // `order_id` was omitted from `order_items` output columns, so it must be a hidden helper column.
    let items_plan = &compiled.tables[&TableId::new("dbo", "order_items")];
    assert!(items_plan.hidden_columns.contains(&"order_id".to_owned()));
    assert!(
        !items_plan
            .output_schema()
            .unwrap()
            .fields()
            .iter()
            .any(|f| f.name() == "order_id")
    );
}

#[test]
fn multi_table_subsetting_referenced_only_lookup_schedules_products_after_order_items() {
    let catalog = ecommerce_catalog();
    let cls = ecommerce_classifications();
    let policy = ecommerce_policy(LookupTableMode::ReferencedOnly);

    let compiled = PolicyCompiler::compile_policy(&policy, &catalog, &cls).expect("compile_policy");

    // Wave 0: audit_logs (Truncate), customers (Root)
    // Wave 1: orders (Downstream)
    // Wave 2: order_items (Downstream, exports product_id)
    // Wave 3: products (UpstreamLookup, filters by order_items.product_id)
    assert_eq!(compiled.waves.len(), 4);
    let wave_tables: Vec<Vec<String>> = compiled
        .waves
        .iter()
        .map(|w| w.tables.iter().map(|t| t.table.to_string()).collect())
        .collect();
    assert_eq!(
        wave_tables,
        vec![
            vec!["dbo.audit_logs", "dbo.customers"],
            vec!["dbo.orders"],
            vec!["dbo.order_items"],
            vec!["dbo.products"],
        ]
    );
    assert!(matches!(
        compiled.waves[3].tables[0].role,
        SubsetTableRole::UpstreamLookup { .. }
    ));
}

#[test]
fn cyclic_foreign_keys_are_rejected_until_broken_by_edge_or_truncate() {
    let a = TableMeta {
        id: TableId::new("dbo", "alpha"),
        columns: vec![
            col("id", 0, LogicalType::Int64, true),
            col("beta_id", 1, LogicalType::Int64, false),
        ],
        primary_key: vec!["id".to_owned()],
        foreign_keys: vec![ForeignKeyMeta {
            name: "fk_alpha_beta".to_owned(),
            columns: vec!["beta_id".to_owned()],
            referenced_table: TableId::new("dbo", "beta"),
            referenced_columns: vec!["id".to_owned()],
        }],
        estimated_rows: None,
        estimated_bytes: None,
    };
    let b = TableMeta {
        id: TableId::new("dbo", "beta"),
        columns: vec![
            col("id", 0, LogicalType::Int64, true),
            col("alpha_id", 1, LogicalType::Int64, false),
        ],
        primary_key: vec!["id".to_owned()],
        foreign_keys: vec![ForeignKeyMeta {
            name: "fk_beta_alpha".to_owned(),
            columns: vec!["alpha_id".to_owned()],
            referenced_table: TableId::new("dbo", "alpha"),
            referenced_columns: vec!["id".to_owned()],
        }],
        estimated_rows: None,
        estimated_bytes: None,
    };
    let catalog = Catalog {
        source_kind: "synthetic".to_owned(),
        database_name: None,
        snapshot_id: None,
        tables: vec![a, b],
    };
    let cls = BTreeMap::from([
        (
            TableId::new("dbo", "alpha"),
            BTreeMap::from([
                ("id".to_owned(), ClassificationLabel::Public),
                ("beta_id".to_owned(), ClassificationLabel::Public),
            ]),
        ),
        (
            TableId::new("dbo", "beta"),
            BTreeMap::from([
                ("id".to_owned(), ClassificationLabel::Public),
                ("alpha_id".to_owned(), ClassificationLabel::Public),
            ]),
        ),
    ]);

    let mut policy = PolicySpec {
        id: "pol-cycle".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![
            TablePolicy {
                table: TableId::new("dbo", "alpha"),
                mode: TableMode::DeIdentify,
                columns: vec![
                    ColumnPolicy::new("id", ColumnRule::Keep),
                    ColumnPolicy::new("beta_id", ColumnRule::Keep),
                ],
                row_rules: vec![],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            },
            TablePolicy {
                table: TableId::new("dbo", "beta"),
                mode: TableMode::DeIdentify,
                columns: vec![
                    ColumnPolicy::new("id", ColumnRule::Keep),
                    ColumnPolicy::new("alpha_id", ColumnRule::Keep),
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
                target_table: TableId::new("dbo", "alpha"),
                sample_percent: 25.0,
                root_predicate: None,
            }],
            seed_ref: "seed-1".to_owned(),
            lookup_mode: LookupTableMode::Full,
            out_of_subset_mode: unbak_policy::OutOfSubsetTableMode::Full,
            cycle_break_edges: vec![],
            virtual_foreign_keys: vec![],
        }),
        virtual_foreign_keys: Vec::new(),
    };

    // 1. Unresolved cycle fails with actionable ForeignKeyCycle error.
    let err = PolicyCompiler::compile_policy(&policy, &catalog, &cls).unwrap_err();
    assert!(matches!(err, PolicyError::ForeignKeyCycle { .. }));

    // 2. Marking a cycle-breaking edge resolves the cycle.
    policy
        .subsetting
        .as_mut()
        .unwrap()
        .cycle_break_edges
        .push(CycleBreakEdge {
            from_table: TableId::new("dbo", "alpha"),
            constraint_name: "fk_alpha_beta".to_owned(),
        });
    let resolved = PolicyCompiler::compile_policy(&policy, &catalog, &cls).expect("resolved");
    assert_eq!(resolved.waves.len(), 2);

    // 3. Alternatively, removing the break edge and setting `beta` to Truncate also resolves it.
    policy
        .subsetting
        .as_mut()
        .unwrap()
        .cycle_break_edges
        .clear();
    policy.tables[1].mode = TableMode::Truncate;
    let truncated = PolicyCompiler::compile_policy(&policy, &catalog, &cls).expect("truncated");
    assert_eq!(truncated.waves.len(), 1);
}

#[test]
fn invalid_subsetting_configs_are_rejected() {
    let catalog = ecommerce_catalog();
    let cls = ecommerce_classifications();

    // sample_percent = 0.0
    let mut p0 = ecommerce_policy(LookupTableMode::Full);
    p0.subsetting.as_mut().unwrap().targets[0].sample_percent = 0.0;
    assert!(matches!(
        PolicyCompiler::compile_policy(&p0, &catalog, &cls),
        Err(PolicyError::InvalidSubsetting { .. })
    ));

    // sample_percent = 101.0
    let mut p101 = ecommerce_policy(LookupTableMode::Full);
    p101.subsetting.as_mut().unwrap().targets[0].sample_percent = 101.0;
    assert!(matches!(
        PolicyCompiler::compile_policy(&p101, &catalog, &cls),
        Err(PolicyError::InvalidSubsetting { .. })
    ));

    // target table is Truncate
    let mut ptrunc = ecommerce_policy(LookupTableMode::Full);
    ptrunc.subsetting.as_mut().unwrap().targets[0].target_table = TableId::new("dbo", "audit_logs");
    assert!(matches!(
        PolicyCompiler::compile_policy(&ptrunc, &catalog, &cls),
        Err(PolicyError::InvalidSubsetting { .. })
    ));

    // missing target table
    let mut pmiss = ecommerce_policy(LookupTableMode::Full);
    pmiss.subsetting.as_mut().unwrap().targets[0].target_table = TableId::new("dbo", "nonexistent");
    assert!(matches!(
        PolicyCompiler::compile_policy(&pmiss, &catalog, &cls),
        Err(PolicyError::InvalidSubsetting { .. })
    ));

    // empty targets list
    let mut pempty = ecommerce_policy(LookupTableMode::Full);
    pempty.subsetting.as_mut().unwrap().targets.clear();
    assert!(matches!(
        PolicyCompiler::compile_policy(&pempty, &catalog, &cls),
        Err(PolicyError::InvalidSubsetting { .. })
    ));

    // duplicate target table
    let mut pdup = ecommerce_policy(LookupTableMode::Full);
    let first = pdup.subsetting.as_ref().unwrap().targets[0].clone();
    pdup.subsetting.as_mut().unwrap().targets.push(first);
    assert!(matches!(
        PolicyCompiler::compile_policy(&pdup, &catalog, &cls),
        Err(PolicyError::InvalidSubsetting { .. })
    ));

    // unknown column in second target root_predicate
    let mut pbadcol = ecommerce_policy(LookupTableMode::Full);
    pbadcol
        .subsetting
        .as_mut()
        .unwrap()
        .targets
        .push(SubsetTarget {
            target_table: TableId::new("dbo", "orders"),
            sample_percent: 50.0,
            root_predicate: Some(RowPredicate::parse("nonexistent_col = 'x'").expect("pred")),
        });
    assert!(matches!(
        PolicyCompiler::compile_policy(&pbadcol, &catalog, &cls),
        Err(PolicyError::UnknownColumn { .. })
    ));

    // JSON round-trip preserves mode & subsetting
    let orig = ecommerce_policy(LookupTableMode::ReferencedOnly);
    let json = serde_json::to_string_pretty(&orig).expect("to_json");
    assert_eq!(
        serde_json::from_str::<PolicySpec>(&json).expect("from_json"),
        orig
    );
}

#[test]
fn virtual_foreign_keys_compile_waves_on_bak_catalog_without_physical_fks() {
    // Strip all physical FKs to mirror a SQL Server `.bak` catalog.
    let mut bak_catalog = ecommerce_catalog();
    bak_catalog.source_kind = "mssql-bak".to_owned();
    for table in &mut bak_catalog.tables {
        table.foreign_keys.clear();
    }

    let cls = ecommerce_classifications();
    let mut policy = ecommerce_policy(LookupTableMode::ReferencedOnly);
    policy.subsetting.as_mut().unwrap().virtual_foreign_keys = vec![
        VirtualForeignKey {
            name: "vfk_orders_customers".to_owned(),
            child_table: TableId::new("dbo", "orders"),
            child_columns: vec!["customer_id".to_owned()],
            parent_table: TableId::new("dbo", "customers"),
            parent_columns: vec!["customer_id".to_owned()],
        },
        VirtualForeignKey {
            name: "vfk_items_orders".to_owned(),
            child_table: TableId::new("dbo", "order_items"),
            child_columns: vec!["order_id".to_owned()],
            parent_table: TableId::new("dbo", "orders"),
            parent_columns: vec!["order_id".to_owned()],
        },
        VirtualForeignKey {
            name: "vfk_items_products".to_owned(),
            child_table: TableId::new("dbo", "order_items"),
            child_columns: vec!["product_id".to_owned()],
            parent_table: TableId::new("dbo", "products"),
            parent_columns: vec!["product_id".to_owned()],
        },
    ];

    let plan = PolicyCompiler::compile_policy(&policy, &bak_catalog, &cls).expect("compile");
    let wave_tables: Vec<Vec<String>> = plan
        .waves
        .iter()
        .map(|w| w.tables.iter().map(|t| t.table.to_string()).collect())
        .collect();
    assert_eq!(
        wave_tables,
        vec![
            vec!["dbo.audit_logs".to_owned(), "dbo.customers".to_owned()],
            vec!["dbo.orders".to_owned()],
            vec!["dbo.order_items".to_owned()],
            vec!["dbo.products".to_owned()],
        ]
    );

    assert!(matches!(
        plan.waves[1].tables[0].role,
        SubsetTableRole::Downstream { .. }
    ));
    assert!(matches!(
        plan.waves[2].tables[0].role,
        SubsetTableRole::Downstream { .. }
    ));
    assert!(matches!(
        plan.waves[3].tables[0].role,
        SubsetTableRole::UpstreamLookup { .. }
    ));

    // JSON round-trip preserves virtual_foreign_keys.
    let json = serde_json::to_string_pretty(&policy).expect("to_json");
    assert_eq!(
        serde_json::from_str::<PolicySpec>(&json).expect("from_json"),
        policy
    );

    // Existing serialized JSON without `virtual_foreign_keys` deserializes cleanly.
    let mut raw_val: serde_json::Value = serde_json::from_str(&json).expect("parse json");
    raw_val["subsetting"]
        .as_object_mut()
        .unwrap()
        .remove("virtual_foreign_keys");
    let legacy_policy: PolicySpec =
        serde_json::from_str(&serde_json::to_string(&raw_val).unwrap()).expect("legacy");
    assert!(
        legacy_policy
            .subsetting
            .as_ref()
            .unwrap()
            .virtual_foreign_keys
            .is_empty()
    );
}

#[test]
fn composite_virtual_foreign_keys_and_validation_errors() {
    let parent = TableMeta {
        id: TableId::new("dbo", "tenants_users"),
        columns: vec![
            col("tenant_id", 0, LogicalType::Int64, true),
            col("user_id", 1, LogicalType::Int64, true),
        ],
        primary_key: vec!["tenant_id".to_owned(), "user_id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: Some(100),
        estimated_bytes: None,
    };
    let child = TableMeta {
        id: TableId::new("dbo", "tenant_events"),
        columns: vec![
            col("event_id", 0, LogicalType::Int64, true),
            col("tenant_id", 1, LogicalType::Int64, false),
            col("user_id", 2, LogicalType::Int64, false),
        ],
        primary_key: vec!["event_id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: Some(500),
        estimated_bytes: None,
    };
    let catalog = Catalog {
        source_kind: "mssql-bak".to_owned(),
        database_name: Some("multi".to_owned()),
        snapshot_id: Some("snap-2".to_owned()),
        tables: vec![parent, child],
    };
    let cls = BTreeMap::from([
        (
            TableId::new("dbo", "tenants_users"),
            BTreeMap::from([
                ("tenant_id".to_owned(), ClassificationLabel::Public),
                ("user_id".to_owned(), ClassificationLabel::Public),
            ]),
        ),
        (
            TableId::new("dbo", "tenant_events"),
            BTreeMap::from([
                ("event_id".to_owned(), ClassificationLabel::Public),
                ("tenant_id".to_owned(), ClassificationLabel::Public),
                ("user_id".to_owned(), ClassificationLabel::Public),
            ]),
        ),
    ]);
    let base_policy = PolicySpec {
        id: "pol-composite-vfk".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![
            TablePolicy {
                table: TableId::new("dbo", "tenants_users"),
                mode: TableMode::DeIdentify,
                columns: vec![
                    ColumnPolicy::new("tenant_id", ColumnRule::Keep),
                    ColumnPolicy::new("user_id", ColumnRule::Keep),
                ],
                row_rules: vec![],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            },
            TablePolicy {
                table: TableId::new("dbo", "tenant_events"),
                mode: TableMode::DeIdentify,
                columns: vec![ColumnPolicy::new("event_id", ColumnRule::Keep)],
                row_rules: vec![],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            },
        ],
        subsetting: Some(SubsettingConfig {
            targets: vec![SubsetTarget {
                target_table: TableId::new("dbo", "tenants_users"),
                sample_percent: 10.0,
                root_predicate: None,
            }],
            seed_ref: "seed-1".to_owned(),
            lookup_mode: LookupTableMode::Full,
            out_of_subset_mode: unbak_policy::OutOfSubsetTableMode::Full,
            cycle_break_edges: vec![],
            virtual_foreign_keys: vec![VirtualForeignKey {
                name: "vfk_events_users".to_owned(),
                child_table: TableId::new("dbo", "tenant_events"),
                child_columns: vec!["tenant_id".to_owned(), "user_id".to_owned()],
                parent_table: TableId::new("dbo", "tenants_users"),
                parent_columns: vec!["tenant_id".to_owned(), "user_id".to_owned()],
            }],
        }),
        virtual_foreign_keys: Vec::new(),
    };

    // Valid composite virtual FK compiles into 2 waves and injects hidden helper columns.
    let plan = PolicyCompiler::compile_policy(&base_policy, &catalog, &cls).expect("compile");
    assert_eq!(plan.waves.len(), 2);
    assert_eq!(
        plan.waves[0].tables[0].table,
        TableId::new("dbo", "tenants_users")
    );
    assert_eq!(
        plan.waves[1].tables[0].table,
        TableId::new("dbo", "tenant_events")
    );
    assert_eq!(
        plan.tables[&TableId::new("dbo", "tenant_events")].hidden_columns,
        vec!["tenant_id".to_owned(), "user_id".to_owned()]
    );

    // Mismatched column arity fails.
    let mut bad_arity = base_policy.clone();
    bad_arity.subsetting.as_mut().unwrap().virtual_foreign_keys[0]
        .parent_columns
        .pop();
    assert!(matches!(
        PolicyCompiler::compile_policy(&bad_arity, &catalog, &cls),
        Err(PolicyError::InvalidSubsetting { .. })
    ));

    // Missing column in catalog fails with UnknownColumn.
    let mut bad_col = base_policy.clone();
    bad_col.subsetting.as_mut().unwrap().virtual_foreign_keys[0].child_columns[1] =
        "missing_col".to_owned();
    assert!(matches!(
        PolicyCompiler::compile_policy(&bad_col, &catalog, &cls),
        Err(PolicyError::UnknownColumn { .. })
    ));

    // Duplicate edge name fails.
    let mut dup_name = base_policy.clone();
    let vfk_clone = dup_name.subsetting.as_ref().unwrap().virtual_foreign_keys[0].clone();
    dup_name
        .subsetting
        .as_mut()
        .unwrap()
        .virtual_foreign_keys
        .push(vfk_clone);
    assert!(matches!(
        PolicyCompiler::compile_policy(&dup_name, &catalog, &cls),
        Err(PolicyError::InvalidSubsetting { .. })
    ));

    // Unselected table fails.
    let mut bad_table = base_policy.clone();
    bad_table.subsetting.as_mut().unwrap().virtual_foreign_keys[0].parent_table =
        TableId::new("dbo", "not_in_policy");
    assert!(matches!(
        PolicyCompiler::compile_policy(&bad_table, &catalog, &cls),
        Err(PolicyError::InvalidSubsetting { .. })
    ));

    // Cycle introduced by a virtual FK fails with ForeignKeyCycle.
    let mut cyclic = base_policy;
    cyclic
        .subsetting
        .as_mut()
        .unwrap()
        .virtual_foreign_keys
        .push(VirtualForeignKey {
            name: "vfk_cycle_back".to_owned(),
            child_table: TableId::new("dbo", "tenants_users"),
            child_columns: vec!["tenant_id".to_owned()],
            parent_table: TableId::new("dbo", "tenant_events"),
            parent_columns: vec!["tenant_id".to_owned()],
        });
    assert!(matches!(
        PolicyCompiler::compile_policy(&cyclic, &catalog, &cls),
        Err(PolicyError::ForeignKeyCycle { .. })
    ));
}

#[test]
fn preserve_destination_table_compiles_without_helpers_excludes_fk_graph_and_rejects_root() {
    let catalog = ecommerce_catalog();
    let cls = ecommerce_classifications();
    let mut policy = ecommerce_policy(LookupTableMode::ReferencedOnly);

    // Switch audit_logs to PreserveDestination and add a row rule to verify compilation skips it.
    let audit = policy
        .tables
        .iter_mut()
        .find(|t| t.table == TableId::new("dbo", "audit_logs"))
        .unwrap();
    audit.mode = TableMode::PreserveDestination;
    audit.row_rules.push(unbak_policy::RowRule::ExcludeWhen(
        RowPredicate::parse("message = 'ignore'").expect("pred"),
    ));

    // Single-table compile skips row-rule/FK helpers and preserves mode.
    let audit_meta = catalog
        .tables
        .iter()
        .find(|t| t.id == TableId::new("dbo", "audit_logs"))
        .unwrap();
    let single =
        PolicyCompiler::compile(&policy, audit_meta, &cls[&audit_meta.id]).expect("compile");
    assert_eq!(single.mode, TableMode::PreserveDestination);
    assert!(single.hidden_columns.is_empty());
    assert!(single.exclude_predicates.is_empty());
    assert_eq!(single.mode.to_string(), "preserve_destination");

    // Multi-table compile assigns SubsetTableRole::PreserveDestination in Wave 0.
    let compiled = PolicyCompiler::compile_policy(&policy, &catalog, &cls).expect("compile_policy");
    let audit_step = compiled.waves[0]
        .tables
        .iter()
        .find(|s| s.table == TableId::new("dbo", "audit_logs"))
        .expect("audit_logs in wave 0");
    assert_eq!(audit_step.mode, TableMode::PreserveDestination);
    assert_eq!(audit_step.role, SubsetTableRole::PreserveDestination);
    assert!(audit_step.emit_key_sets.is_empty());

    // Setting a PreserveDestination table as the subsetting root is rejected.
    let mut bad_root = policy.clone();
    bad_root.subsetting.as_mut().unwrap().targets[0].target_table =
        TableId::new("dbo", "audit_logs");
    let err = PolicyCompiler::compile_policy(&bad_root, &catalog, &cls)
        .expect_err("preserve_destination root must fail");
    assert!(
        matches!(err, PolicyError::InvalidSubsetting { ref reason } if reason.contains("preserve_destination")),
        "unexpected error: {err:?}"
    );

    // Without subsetting, PreserveDestination also maps to SubsetTableRole::PreserveDestination.
    let mut no_sub = policy;
    no_sub.subsetting = None;
    let compiled_no_sub =
        PolicyCompiler::compile_policy(&no_sub, &catalog, &cls).expect("compile without subset");
    let step_no_sub = compiled_no_sub.waves[0]
        .tables
        .iter()
        .find(|s| s.table == TableId::new("dbo", "audit_logs"))
        .expect("audit_logs step");
    assert_eq!(step_no_sub.role, SubsetTableRole::PreserveDestination);
}

#[test]
fn legacy_single_target_json_deserializes_and_compiles_identically() {
    let catalog = ecommerce_catalog();
    let cls = ecommerce_classifications();
    let expected = ecommerce_policy(LookupTableMode::ReferencedOnly);

    // Replace the canonical `targets` array in serialized JSON with legacy scalar fields.
    let mut json_val: serde_json::Value =
        serde_json::from_str(&serde_json::to_string_pretty(&expected).expect("to_json"))
            .expect("parse json");
    let sub_obj = json_val["subsetting"].as_object_mut().unwrap();
    sub_obj.remove("targets");
    sub_obj.insert(
        "target_table".to_owned(),
        serde_json::json!("dbo.customers"),
    );
    sub_obj.insert("sample_percent".to_owned(), serde_json::json!(10));
    sub_obj.insert(
        "root_predicate".to_owned(),
        serde_json::json!("region_code = 'US'"),
    );
    let legacy_json = serde_json::to_string(&json_val).expect("serialize legacy json");

    let from_legacy_json: PolicySpec = serde_json::from_str(&legacy_json).expect("legacy json");
    assert_eq!(from_legacy_json, expected);
    let plan_legacy =
        PolicyCompiler::compile_policy(&from_legacy_json, &catalog, &cls).expect("compile legacy");
    let plan_new = PolicyCompiler::compile_policy(&expected, &catalog, &cls).expect("compile new");
    assert_eq!(plan_legacy.waves, plan_new.waves);
}

#[test]
fn multi_target_disconnected_roots_schedule_in_wave_zero_and_leave_unrelated_full() {
    let catalog = Catalog {
        source_kind: "synthetic".to_owned(),
        database_name: Some("multi_domain".to_owned()),
        snapshot_id: None,
        tables: vec![
            TableMeta {
                id: TableId::new("dbo", "customers"),
                columns: vec![col("id", 0, LogicalType::Int64, true)],
                primary_key: vec!["id".to_owned()],
                foreign_keys: vec![],
                estimated_rows: None,
                estimated_bytes: None,
            },
            TableMeta {
                id: TableId::new("dbo", "orders"),
                columns: vec![
                    col("id", 0, LogicalType::Int64, true),
                    col("customer_id", 1, LogicalType::Int64, false),
                ],
                primary_key: vec!["id".to_owned()],
                foreign_keys: vec![ForeignKeyMeta {
                    name: "fk_orders_customers".to_owned(),
                    columns: vec!["customer_id".to_owned()],
                    referenced_table: TableId::new("dbo", "customers"),
                    referenced_columns: vec!["id".to_owned()],
                }],
                estimated_rows: None,
                estimated_bytes: None,
            },
            TableMeta {
                id: TableId::new("dbo", "support_tickets"),
                columns: vec![
                    col("id", 0, LogicalType::Int64, true),
                    col("status", 1, LogicalType::Utf8, false),
                ],
                primary_key: vec!["id".to_owned()],
                foreign_keys: vec![],
                estimated_rows: None,
                estimated_bytes: None,
            },
            TableMeta {
                id: TableId::new("dbo", "ticket_comments"),
                columns: vec![
                    col("id", 0, LogicalType::Int64, true),
                    col("ticket_id", 1, LogicalType::Int64, false),
                ],
                primary_key: vec!["id".to_owned()],
                foreign_keys: vec![ForeignKeyMeta {
                    name: "fk_comments_tickets".to_owned(),
                    columns: vec!["ticket_id".to_owned()],
                    referenced_table: TableId::new("dbo", "support_tickets"),
                    referenced_columns: vec!["id".to_owned()],
                }],
                estimated_rows: None,
                estimated_bytes: None,
            },
            TableMeta {
                id: TableId::new("dbo", "app_config"),
                columns: vec![col("key", 0, LogicalType::Utf8, true)],
                primary_key: vec!["key".to_owned()],
                foreign_keys: vec![],
                estimated_rows: None,
                estimated_bytes: None,
            },
        ],
    };
    let mut cls = BTreeMap::new();
    for tbl in &catalog.tables {
        let mut m = BTreeMap::new();
        for c in &tbl.columns {
            m.insert(c.name.clone(), ClassificationLabel::Public);
        }
        cls.insert(tbl.id.clone(), m);
    }

    let policy = PolicySpec {
        id: "pol-multi-root".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: catalog
            .tables
            .iter()
            .map(|t| TablePolicy {
                table: t.id.clone(),
                mode: TableMode::DeIdentify,
                columns: t
                    .columns
                    .iter()
                    .map(|c| ColumnPolicy::new(&c.name, ColumnRule::Keep))
                    .collect(),
                row_rules: vec![],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            })
            .collect(),
        subsetting: Some(SubsettingConfig {
            targets: vec![
                SubsetTarget {
                    target_table: TableId::new("dbo", "customers"),
                    sample_percent: 10.0,
                    root_predicate: None,
                },
                SubsetTarget {
                    target_table: TableId::new("dbo", "support_tickets"),
                    sample_percent: 5.0,
                    root_predicate: Some(RowPredicate::parse("status = 'open'").expect("pred")),
                },
            ],
            seed_ref: "seed-multi".to_owned(),
            lookup_mode: LookupTableMode::Full,
            out_of_subset_mode: unbak_policy::OutOfSubsetTableMode::Full,
            cycle_break_edges: vec![],
            virtual_foreign_keys: vec![],
        }),
        virtual_foreign_keys: Vec::new(),
    };

    let plan = PolicyCompiler::compile_policy(&policy, &catalog, &cls).expect("compile");
    assert_eq!(plan.waves.len(), 2);

    // Wave 0 has both disconnected roots (customers, support_tickets) and unrelated app_config (Full).
    let w0: BTreeMap<&TableId, &SubsetTableRole> = plan.waves[0]
        .tables
        .iter()
        .map(|s| (&s.table, &s.role))
        .collect();
    assert_eq!(w0.len(), 3);
    assert!(matches!(
        w0[&TableId::new("dbo", "customers")],
        SubsetTableRole::Root {
            sample_percent,
            parent_filters,
            ..
        } if (*sample_percent - 10.0).abs() < f64::EPSILON && parent_filters.is_empty()
    ));
    assert!(matches!(
        w0[&TableId::new("dbo", "support_tickets")],
        SubsetTableRole::Root {
            sample_percent,
            parent_filters,
            ..
        } if (*sample_percent - 5.0).abs() < f64::EPSILON && parent_filters.is_empty()
    ));
    assert_eq!(
        w0[&TableId::new("dbo", "app_config")],
        &SubsetTableRole::Full
    );

    // Wave 1 has both downstream tables.
    let w1: BTreeMap<&TableId, &SubsetTableRole> = plan.waves[1]
        .tables
        .iter()
        .map(|s| (&s.table, &s.role))
        .collect();
    assert_eq!(w1.len(), 2);
    assert!(matches!(
        w1[&TableId::new("dbo", "orders")],
        SubsetTableRole::Downstream { .. }
    ));
    assert!(matches!(
        w1[&TableId::new("dbo", "ticket_comments")],
        SubsetTableRole::Downstream { .. }
    ));
}

#[test]
fn related_parent_and_child_targets_schedule_child_in_later_wave_with_parent_filters() {
    let catalog = ecommerce_catalog();
    let cls = ecommerce_classifications();
    let mut policy = ecommerce_policy(LookupTableMode::ReferencedOnly);
    policy
        .subsetting
        .as_mut()
        .unwrap()
        .targets
        .push(SubsetTarget {
            target_table: TableId::new("dbo", "orders"),
            sample_percent: 100.0,
            root_predicate: None,
        });

    let plan = PolicyCompiler::compile_policy(&policy, &catalog, &cls).expect("compile");
    // Wave 0: audit_logs (Truncate), customers (Root, no parent_filters)
    // Wave 1: orders (Root WITH parent_filters from customers)
    // Wave 2: order_items (Downstream from orders)
    // Wave 3: products (UpstreamLookup from order_items)
    assert_eq!(plan.waves.len(), 4);
    let orders_step = plan.waves[1]
        .tables
        .iter()
        .find(|s| s.table == TableId::new("dbo", "orders"))
        .expect("orders in wave 1");
    match &orders_step.role {
        SubsetTableRole::Root {
            sample_percent,
            parent_filters,
            ..
        } => {
            assert!((*sample_percent - 100.0).abs() < f64::EPSILON);
            assert_eq!(parent_filters.len(), 1);
            assert_eq!(
                parent_filters[0].referenced_key_set.source_table,
                TableId::new("dbo", "customers")
            );
        }
        other => panic!("expected Root with parent_filters, got {other:?}"),
    }
    assert!(
        plan.waves[2]
            .tables
            .iter()
            .any(|s| s.table == TableId::new("dbo", "order_items"))
    );
}

#[test]
fn decimal_and_sub_one_percent_sample_percent_validation() {
    let catalog = ecommerce_catalog();
    let cls = ecommerce_classifications();

    for valid in [0.01, 0.25, 0.5, 33.33, 100.0] {
        let mut policy = ecommerce_policy(LookupTableMode::Full);
        policy.subsetting.as_mut().unwrap().targets[0].sample_percent = valid;
        let plan = PolicyCompiler::compile_policy(&policy, &catalog, &cls)
            .unwrap_or_else(|err| panic!("expected {valid} to compile, got {err:?}"));
        let root_step = plan.waves[0]
            .tables
            .iter()
            .find(|s| s.table == TableId::new("dbo", "customers"))
            .expect("customers root step");
        match &root_step.role {
            SubsetTableRole::Root { sample_percent, .. } => {
                assert!((*sample_percent - valid).abs() < f64::EPSILON);
            }
            other => panic!("expected Root role, got {other:?}"),
        }

        // JSON round-trip preserves fractional sample_percent.
        let json = serde_json::to_string_pretty(&policy).expect("to_json");
        let from_json: PolicySpec = serde_json::from_str(&json).expect("from_json");
        assert_eq!(from_json, policy);
    }

    for invalid in [
        0.0,
        0.009,
        -1.0,
        100.1,
        f64::NAN,
        f64::INFINITY,
        f64::NEG_INFINITY,
    ] {
        let mut policy = ecommerce_policy(LookupTableMode::Full);
        policy.subsetting.as_mut().unwrap().targets[0].sample_percent = invalid;
        assert!(
            matches!(
                PolicyCompiler::compile_policy(&policy, &catalog, &cls),
                Err(PolicyError::InvalidSubsetting { .. })
            ),
            "expected {invalid} to be rejected"
        );
    }
}

#[test]
fn out_of_subset_mode_truncate_truncates_only_unconnected_tables_and_protects_transitive_lookups() {
    use unbak_policy::OutOfSubsetTableMode;

    // Schema:
    //   customers (target) <- orders (downstream) -> products (upstream lookup) -> categories (transitive upstream lookup)
    //   unrelated_logs (DeIdentify, unconnected)
    //   preserved_notes (PreserveDestination, unconnected)
    let mut catalog = ecommerce_catalog();
    catalog.tables.push(TableMeta {
        id: TableId::new("dbo", "categories"),
        columns: vec![
            col("category_id", 0, LogicalType::Int64, true),
            col("category_name", 1, LogicalType::Utf8, false),
        ],
        primary_key: vec!["category_id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: Some(20),
        estimated_bytes: None,
    });
    // Link products -> categories so categories is a transitive upstream lookup.
    let products_meta = catalog
        .tables
        .iter_mut()
        .find(|t| t.id == TableId::new("dbo", "products"))
        .unwrap();
    products_meta
        .columns
        .push(col("category_id", 2, LogicalType::Int64, false));
    products_meta.foreign_keys.push(ForeignKeyMeta {
        name: "fk_products_categories".to_owned(),
        columns: vec!["category_id".to_owned()],
        referenced_table: TableId::new("dbo", "categories"),
        referenced_columns: vec!["category_id".to_owned()],
    });
    catalog.tables.push(TableMeta {
        id: TableId::new("dbo", "unrelated_logs"),
        columns: vec![
            col("log_id", 0, LogicalType::Int64, true),
            col("payload", 1, LogicalType::Utf8, false),
        ],
        primary_key: vec!["log_id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: Some(1_000_000),
        estimated_bytes: None,
    });
    catalog.tables.push(TableMeta {
        id: TableId::new("dbo", "preserved_notes"),
        columns: vec![col("note_id", 0, LogicalType::Int64, true)],
        primary_key: vec!["note_id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: Some(500),
        estimated_bytes: None,
    });

    let mut cls = ecommerce_classifications();
    cls.insert(
        TableId::new("dbo", "categories"),
        BTreeMap::from([
            ("category_id".to_owned(), ClassificationLabel::Public),
            ("category_name".to_owned(), ClassificationLabel::Public),
        ]),
    );
    cls.get_mut(&TableId::new("dbo", "products"))
        .unwrap()
        .insert("category_id".to_owned(), ClassificationLabel::Public);
    cls.insert(
        TableId::new("dbo", "unrelated_logs"),
        BTreeMap::from([
            ("log_id".to_owned(), ClassificationLabel::Public),
            ("payload".to_owned(), ClassificationLabel::Public),
        ]),
    );
    cls.insert(
        TableId::new("dbo", "preserved_notes"),
        BTreeMap::from([("note_id".to_owned(), ClassificationLabel::Public)]),
    );

    let mut policy = ecommerce_policy(LookupTableMode::Full);
    policy.tables.push(TablePolicy {
        table: TableId::new("dbo", "categories"),
        mode: TableMode::DeIdentify,
        columns: vec![
            ColumnPolicy {
                name: "category_id".to_owned(),
                output_name: None,
                rule: ColumnRule::Keep,
                entity_override: None,
                comment: None,
                fk_override: false,
            },
            ColumnPolicy {
                name: "category_name".to_owned(),
                output_name: None,
                rule: ColumnRule::Keep,
                entity_override: None,
                comment: None,
                fk_override: false,
            },
        ],
        row_rules: vec![],
        entity_binding: None,
        extra_entity_keys: BTreeMap::new(),
        incremental: None,
        where_filter: None,
    });
    policy.tables.push(TablePolicy {
        table: TableId::new("dbo", "unrelated_logs"),
        mode: TableMode::DeIdentify,
        columns: vec![
            ColumnPolicy {
                name: "log_id".to_owned(),
                output_name: None,
                rule: ColumnRule::Keep,
                entity_override: None,
                comment: None,
                fk_override: false,
            },
            ColumnPolicy {
                name: "payload".to_owned(),
                output_name: None,
                rule: ColumnRule::Keep,
                entity_override: None,
                comment: None,
                fk_override: false,
            },
        ],
        row_rules: vec![],
        entity_binding: None,
        extra_entity_keys: BTreeMap::new(),
        incremental: None,
        where_filter: None,
    });
    policy.tables.push(TablePolicy {
        table: TableId::new("dbo", "preserved_notes"),
        mode: TableMode::PreserveDestination,
        columns: vec![ColumnPolicy {
            name: "note_id".to_owned(),
            output_name: None,
            rule: ColumnRule::Keep,
            entity_override: None,
            comment: None,
            fk_override: false,
        }],
        row_rules: vec![],
        entity_binding: None,
        extra_entity_keys: BTreeMap::new(),
        incremental: None,
        where_filter: None,
    });
    policy.subsetting.as_mut().unwrap().out_of_subset_mode = OutOfSubsetTableMode::Truncate;

    // 1. LookupTableMode::Full + OutOfSubsetTableMode::Truncate:
    //    - products and categories (transitive upstream lookups) stay Full
    //    - unrelated_logs (unconnected DeIdentify) becomes Truncate
    //    - preserved_notes keeps PreserveDestination
    //    - audit_logs keeps explicit Truncate
    let plan_full = PolicyCompiler::compile_policy(&policy, &catalog, &cls).expect("compile full");
    let roles_full: BTreeMap<&TableId, &SubsetTableRole> = plan_full
        .waves
        .iter()
        .flat_map(|w| w.tables.iter().map(|s| (&s.table, &s.role)))
        .collect();
    assert!(matches!(
        roles_full[&TableId::new("dbo", "customers")],
        SubsetTableRole::Root { .. }
    ));
    assert!(matches!(
        roles_full[&TableId::new("dbo", "orders")],
        SubsetTableRole::Downstream { .. }
    ));
    assert!(matches!(
        roles_full[&TableId::new("dbo", "order_items")],
        SubsetTableRole::Downstream { .. }
    ));
    assert_eq!(
        roles_full[&TableId::new("dbo", "products")],
        &SubsetTableRole::Full
    );
    assert_eq!(
        roles_full[&TableId::new("dbo", "categories")],
        &SubsetTableRole::Full
    );
    assert_eq!(
        roles_full[&TableId::new("dbo", "unrelated_logs")],
        &SubsetTableRole::Truncate
    );
    assert_eq!(
        roles_full[&TableId::new("dbo", "preserved_notes")],
        &SubsetTableRole::PreserveDestination
    );
    assert_eq!(
        roles_full[&TableId::new("dbo", "audit_logs")],
        &SubsetTableRole::Truncate
    );
    // Unconnected table retains intact output schema.
    let unrelated_plan = &plan_full.tables[&TableId::new("dbo", "unrelated_logs")];
    let schema = unrelated_plan.output_schema().expect("schema");
    assert_eq!(schema.fields().len(), 2);

    // 2. LookupTableMode::ReferencedOnly + OutOfSubsetTableMode::Truncate:
    //    - products and categories become UpstreamLookup
    //    - unrelated_logs still becomes Truncate
    policy.subsetting.as_mut().unwrap().lookup_mode = LookupTableMode::ReferencedOnly;
    let plan_ref =
        PolicyCompiler::compile_policy(&policy, &catalog, &cls).expect("compile ref_only");
    let roles_ref: BTreeMap<&TableId, &SubsetTableRole> = plan_ref
        .waves
        .iter()
        .flat_map(|w| w.tables.iter().map(|s| (&s.table, &s.role)))
        .collect();
    assert!(matches!(
        roles_ref[&TableId::new("dbo", "products")],
        SubsetTableRole::UpstreamLookup { .. }
    ));
    assert!(matches!(
        roles_ref[&TableId::new("dbo", "categories")],
        SubsetTableRole::UpstreamLookup { .. }
    ));
    assert_eq!(
        roles_ref[&TableId::new("dbo", "unrelated_logs")],
        &SubsetTableRole::Truncate
    );

    // 3. Deserializing legacy JSON without `out_of_subset_mode` defaults to `Full`.
    let legacy_json = r#"{
        "targets": [{ "target_table": "dbo.customers", "sample_percent": 10 }],
        "seed_ref": "legacy-seed",
        "lookup_mode": "full"
    }"#;
    let parsed: SubsettingConfig = serde_json::from_str(legacy_json).expect("legacy json");
    assert_eq!(parsed.out_of_subset_mode, OutOfSubsetTableMode::Full);
}

fn wide_table_fixture(
    name: &str,
    extra_cols: usize,
    fk_cols: &[&str],
    foreign_keys: Vec<ForeignKeyMeta>,
    mode: TableMode,
) -> (
    TableMeta,
    TablePolicy,
    BTreeMap<String, ClassificationLabel>,
) {
    let id = TableId::new("dbo", name);
    let mut columns = vec![col("id", 0, LogicalType::Int64, true)];
    let mut col_policies = vec![ColumnPolicy::new("id", ColumnRule::Keep)];
    let mut cls = BTreeMap::from([("id".to_owned(), ClassificationLabel::Public)]);
    let mut ordinal = 1u32;

    for &fk_col in fk_cols {
        columns.push(col(fk_col, ordinal, LogicalType::Int64, false));
        col_policies.push(ColumnPolicy::new(fk_col, ColumnRule::Keep));
        cls.insert(fk_col.to_owned(), ClassificationLabel::Public);
        ordinal += 1;
    }
    for i in 0..extra_cols {
        let attr = format!("attr_{i:03}");
        columns.push(col(&attr, ordinal, LogicalType::Utf8, false));
        col_policies.push(ColumnPolicy::new(attr.clone(), ColumnRule::Keep));
        cls.insert(attr, ClassificationLabel::Public);
        ordinal += 1;
    }

    let meta = TableMeta {
        id: id.clone(),
        columns,
        primary_key: vec!["id".to_owned()],
        foreign_keys,
        estimated_rows: Some(1_000),
        estimated_bytes: None,
    };
    let policy = TablePolicy {
        table: id,
        mode,
        columns: col_policies,
        row_rules: vec![],
        entity_binding: None,
        extra_entity_keys: BTreeMap::new(),
        incremental: None,
        where_filter: None,
    };
    (meta, policy, cls)
}

fn assert_identical_compile_error(
    policy: &PolicySpec,
    catalog: &Catalog,
    cls: &BTreeMap<TableId, BTreeMap<String, ClassificationLabel>>,
) -> PolicyError {
    let approved_err = PolicyCompiler::compile_policy(policy, catalog, cls)
        .expect_err("compile_policy should fail");
    let preview_err = PolicyCompiler::compile_policy_preview(policy, catalog, cls)
        .expect_err("compile_policy_preview should fail");
    assert_eq!(format!("{approved_err:?}"), format!("{preview_err:?}"));
    assert_eq!(approved_err.to_string(), preview_err.to_string());
    approved_err
}

fn assert_unknown_column(err: &PolicyError, expected_table: &str, expected_col: &str) {
    assert!(
        matches!(
            err,
            PolicyError::UnknownColumn { table, column }
                if table == expected_table && column == expected_col
        ),
        "expected UnknownColumn({expected_table}.{expected_col}), got {err:?}"
    );
}

#[test]
fn wide_tables_with_multiple_physical_and_virtual_fks_compile_identically() {
    let accounts_id = TableId::new("dbo", "accounts");
    let orders_id = TableId::new("dbo", "orders");
    let line_items_id = TableId::new("dbo", "line_items");

    let (acc_meta, acc_pol, acc_cls) =
        wide_table_fixture("accounts", 60, &[], vec![], TableMode::DeIdentify);
    let (ord_meta, ord_pol, ord_cls) = wide_table_fixture(
        "orders",
        60,
        &[
            "account_id",
            "billing_account_id",
            "v_owner_id",
            "v_sponsor_id",
        ],
        vec![
            ForeignKeyMeta {
                name: "fk_orders_account".to_owned(),
                columns: vec!["account_id".to_owned()],
                referenced_table: accounts_id.clone(),
                referenced_columns: vec!["id".to_owned()],
            },
            ForeignKeyMeta {
                name: "fk_orders_billing".to_owned(),
                columns: vec!["billing_account_id".to_owned()],
                referenced_table: accounts_id.clone(),
                referenced_columns: vec!["id".to_owned()],
            },
        ],
        TableMode::DeIdentify,
    );
    let (item_meta, item_pol, item_cls) = wide_table_fixture(
        "line_items",
        60,
        &["order_id", "account_id", "v_order_id", "v_account_id"],
        vec![
            ForeignKeyMeta {
                name: "fk_items_order".to_owned(),
                columns: vec!["order_id".to_owned()],
                referenced_table: orders_id.clone(),
                referenced_columns: vec!["id".to_owned()],
            },
            ForeignKeyMeta {
                name: "fk_items_account".to_owned(),
                columns: vec!["account_id".to_owned()],
                referenced_table: accounts_id.clone(),
                referenced_columns: vec!["id".to_owned()],
            },
        ],
        TableMode::DeIdentify,
    );

    let catalog = Catalog {
        source_kind: "synthetic".to_owned(),
        database_name: Some("wide_test".to_owned()),
        snapshot_id: Some("snap-wide".to_owned()),
        tables: vec![acc_meta, ord_meta, item_meta],
    };
    let cls = BTreeMap::from([
        (accounts_id.clone(), acc_cls),
        (orders_id.clone(), ord_cls),
        (line_items_id.clone(), item_cls),
    ]);
    let policy = PolicySpec {
        id: "pol-wide-fks".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![acc_pol, ord_pol, item_pol],
        subsetting: Some(SubsettingConfig {
            targets: vec![SubsetTarget {
                target_table: accounts_id.clone(),
                sample_percent: 25.0,
                root_predicate: Some(RowPredicate::parse("attr_000 = 'active'").expect("pred")),
            }],
            seed_ref: "seed-wide".to_owned(),
            lookup_mode: LookupTableMode::Full,
            out_of_subset_mode: unbak_policy::OutOfSubsetTableMode::Full,
            cycle_break_edges: vec![],
            virtual_foreign_keys: vec![
                VirtualForeignKey {
                    name: "vfk_orders_owner".to_owned(),
                    child_table: orders_id.clone(),
                    child_columns: vec!["v_owner_id".to_owned()],
                    parent_table: accounts_id.clone(),
                    parent_columns: vec!["id".to_owned()],
                },
                VirtualForeignKey {
                    name: "vfk_orders_sponsor".to_owned(),
                    child_table: orders_id.clone(),
                    child_columns: vec!["v_sponsor_id".to_owned()],
                    parent_table: accounts_id.clone(),
                    parent_columns: vec!["id".to_owned()],
                },
                VirtualForeignKey {
                    name: "vfk_items_order".to_owned(),
                    child_table: line_items_id.clone(),
                    child_columns: vec!["v_order_id".to_owned()],
                    parent_table: orders_id.clone(),
                    parent_columns: vec!["id".to_owned()],
                },
                VirtualForeignKey {
                    name: "vfk_items_account".to_owned(),
                    child_table: line_items_id.clone(),
                    child_columns: vec!["v_account_id".to_owned()],
                    parent_table: accounts_id.clone(),
                    parent_columns: vec!["id".to_owned()],
                },
            ],
        }),
        virtual_foreign_keys: Vec::new(),
    };

    let approved = PolicyCompiler::compile_policy(&policy, &catalog, &cls).expect("approved");
    let preview = PolicyCompiler::compile_policy_preview(&policy, &catalog, &cls).expect("preview");
    assert_eq!(approved, preview);
    assert_eq!(approved.waves.len(), 3);
    assert_eq!(approved.waves[0].tables[0].table, accounts_id);
    assert_eq!(approved.waves[1].tables[0].table, orders_id);
    assert_eq!(approved.waves[2].tables[0].table, line_items_id);

    match &approved.waves[1].tables[0].role {
        SubsetTableRole::Downstream { parent_filters } => {
            let names: Vec<&str> = parent_filters
                .iter()
                .map(|f| f.constraint_name.as_str())
                .collect();
            assert_eq!(
                names,
                vec![
                    "fk_orders_account",
                    "fk_orders_billing",
                    "vfk_orders_owner",
                    "vfk_orders_sponsor",
                ]
            );
        }
        other => panic!("expected Downstream role for orders, got {other:?}"),
    }
}

#[test]
fn self_referential_fks_validate_columns_and_match_preview() {
    let emp_id = TableId::new("dbo", "employees");
    let (emp_meta, emp_pol, emp_cls) = wide_table_fixture(
        "employees",
        40,
        &["manager_id", "mentor_id"],
        vec![ForeignKeyMeta {
            name: "fk_emp_manager".to_owned(),
            columns: vec!["manager_id".to_owned()],
            referenced_table: emp_id.clone(),
            referenced_columns: vec!["id".to_owned()],
        }],
        TableMode::DeIdentify,
    );
    let mut catalog = Catalog {
        source_kind: "synthetic".to_owned(),
        database_name: Some("self_ref".to_owned()),
        snapshot_id: Some("snap-self".to_owned()),
        tables: vec![emp_meta],
    };
    let cls = BTreeMap::from([(emp_id.clone(), emp_cls)]);
    let mut policy = PolicySpec {
        id: "pol-self-ref".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![emp_pol],
        subsetting: Some(SubsettingConfig {
            targets: vec![SubsetTarget {
                target_table: emp_id.clone(),
                sample_percent: 50.0,
                root_predicate: None,
            }],
            seed_ref: "seed-self".to_owned(),
            lookup_mode: LookupTableMode::Full,
            out_of_subset_mode: unbak_policy::OutOfSubsetTableMode::Full,
            cycle_break_edges: vec![CycleBreakEdge {
                from_table: emp_id.clone(),
                constraint_name: "fk_emp_manager".to_owned(),
            }],
            virtual_foreign_keys: vec![],
        }),
        virtual_foreign_keys: Vec::new(),
    };

    // Valid broken self-referential physical FK compiles identically in approved and preview modes.
    let approved = PolicyCompiler::compile_policy(&policy, &catalog, &cls).expect("approved");
    let preview = PolicyCompiler::compile_policy_preview(&policy, &catalog, &cls).expect("preview");
    assert_eq!(approved, preview);
    assert_eq!(approved.waves.len(), 1);

    // Self-referential physical FK with unknown child + parent columns reports child column first.
    policy
        .subsetting
        .as_mut()
        .unwrap()
        .cycle_break_edges
        .clear();
    catalog.tables[0].foreign_keys[0].columns = vec!["missing_mgr".to_owned()];
    catalog.tables[0].foreign_keys[0].referenced_columns = vec!["missing_pk".to_owned()];
    let err = assert_identical_compile_error(&policy, &catalog, &cls);
    assert_unknown_column(&err, "dbo.employees", "missing_mgr");

    // Self-referential virtual FK with unknown parent column fails with UnknownColumn.
    catalog.tables[0].foreign_keys.clear();
    policy.subsetting.as_mut().unwrap().virtual_foreign_keys = vec![VirtualForeignKey {
        name: "vfk_emp_mentor".to_owned(),
        child_table: emp_id.clone(),
        child_columns: vec!["mentor_id".to_owned()],
        parent_table: emp_id,
        parent_columns: vec!["missing_parent_col".to_owned()],
    }];
    let err = assert_identical_compile_error(&policy, &catalog, &cls);
    assert_unknown_column(&err, "dbo.employees", "missing_parent_col");
}

#[test]
fn virtual_fk_invalid_columns_rejected_for_active_and_inactive_tables() {
    let parent_id = TableId::new("dbo", "customers");
    let child_id = TableId::new("dbo", "orders");

    for (child_mode, parent_mode) in [
        (TableMode::DeIdentify, TableMode::DeIdentify),
        (TableMode::Truncate, TableMode::DeIdentify),
        (TableMode::PreserveDestination, TableMode::DeIdentify),
    ] {
        let (parent_meta, parent_pol, parent_cls) =
            wide_table_fixture("customers", 30, &[], vec![], parent_mode);
        let (child_meta, child_pol, child_cls) =
            wide_table_fixture("orders", 30, &["customer_id"], vec![], child_mode);
        let catalog = Catalog {
            source_kind: "synthetic".to_owned(),
            database_name: Some("vfk_err".to_owned()),
            snapshot_id: Some("snap-vfk-err".to_owned()),
            tables: vec![parent_meta, child_meta],
        };
        let cls = BTreeMap::from([
            (parent_id.clone(), parent_cls),
            (child_id.clone(), child_cls),
        ]);
        let mut policy = PolicySpec {
            id: "pol-vfk-err".to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::LowerEnv,
            tables: vec![parent_pol, child_pol],
            subsetting: Some(SubsettingConfig {
                targets: vec![SubsetTarget {
                    target_table: parent_id.clone(),
                    sample_percent: 10.0,
                    root_predicate: None,
                }],
                seed_ref: "seed-vfk".to_owned(),
                lookup_mode: LookupTableMode::Full,
                out_of_subset_mode: unbak_policy::OutOfSubsetTableMode::Full,
                cycle_break_edges: vec![],
                virtual_foreign_keys: vec![VirtualForeignKey {
                    name: "vfk_orders_customers".to_owned(),
                    child_table: child_id.clone(),
                    child_columns: vec!["no_such_child_col".to_owned()],
                    parent_table: parent_id.clone(),
                    parent_columns: vec!["id".to_owned()],
                }],
            }),
            virtual_foreign_keys: Vec::new(),
        };

        let err = assert_identical_compile_error(&policy, &catalog, &cls);
        assert_unknown_column(&err, "dbo.orders", "no_such_child_col");

        let vfk = &mut policy.subsetting.as_mut().unwrap().virtual_foreign_keys[0];
        vfk.child_columns = vec!["customer_id".to_owned()];
        vfk.parent_columns = vec!["no_such_parent_col".to_owned()];
        let err = assert_identical_compile_error(&policy, &catalog, &cls);
        assert_unknown_column(&err, "dbo.customers", "no_such_parent_col");

        let vfk = &mut policy.subsetting.as_mut().unwrap().virtual_foreign_keys[0];
        vfk.parent_columns = vec!["id".to_owned(), "attr_000".to_owned()];
        let err = assert_identical_compile_error(&policy, &catalog, &cls);
        assert!(
            matches!(err, PolicyError::InvalidSubsetting { ref reason } if reason.contains("mismatched or empty column lists")),
            "expected InvalidSubsetting for mismatched arity, got {err:?}"
        );
    }
}

#[test]
fn full_refresh_append_mode_serializes_compiles_without_incremental_and_maps_to_full_role() {
    let serialized = serde_json::to_string(&TableMode::FullRefreshAppend).expect("serialize");
    assert_eq!(serialized, "\"full_refresh_append\"");
    let round_trip: TableMode = serde_json::from_str(&serialized).expect("deserialize");
    assert_eq!(round_trip, TableMode::FullRefreshAppend);
    assert_eq!(
        TableMode::FullRefreshAppend.to_string(),
        "full_refresh_append"
    );
    assert!(TableMode::FullRefreshAppend.emits_source_rows());

    let catalog = ecommerce_catalog();
    let cls = ecommerce_classifications();
    let mut policy = ecommerce_policy(LookupTableMode::Full);
    policy.subsetting = None;
    policy.tables[0].mode = TableMode::FullRefreshAppend;
    policy.tables[0].incremental = None;

    let plan = PolicyCompiler::compile_policy(&policy, &catalog, &cls)
        .expect("full_refresh_append must compile without incremental config");
    let step = plan.waves[0]
        .tables
        .iter()
        .find(|s| s.table == policy.tables[0].table)
        .expect("table step present");
    assert_eq!(step.mode, TableMode::FullRefreshAppend);
    assert_eq!(step.role, SubsetTableRole::Full);
}
