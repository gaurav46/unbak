//! Integration tests for `TableMode` (`DeIdentify` / `Truncate`) and multi-table FK-graph
//! percentage subsetting compilation in `unbak-policy`.

#![allow(clippy::expect_used, clippy::unwrap_used)]

use std::collections::BTreeMap;

use unbak_core::{Catalog, ColumnMeta, ForeignKeyMeta, TableId, TableMeta};
use unbak_policy::{
    ClassificationLabel, ColumnPolicy, ColumnRule, CycleBreakEdge, EnvironmentTag, LookupTableMode,
    PolicyCompiler, PolicyError, PolicySpec, PolicyState, RowPredicate, SubsetTableRole,
    SubsettingConfig, TableMode, TablePolicy,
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
            },
        ],
        subsetting: Some(SubsettingConfig {
            target_table: TableId::new("dbo", "customers"),
            sample_percent: 10,
            root_predicate: Some(RowPredicate::parse("region_code = 'US'").expect("pred")),
            seed_ref: "staging-seed-2026".to_owned(),
            lookup_mode,
            cycle_break_edges: vec![],
        }),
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
            },
        ],
        subsetting: Some(SubsettingConfig {
            target_table: TableId::new("dbo", "alpha"),
            sample_percent: 25,
            root_predicate: None,
            seed_ref: "seed-1".to_owned(),
            lookup_mode: LookupTableMode::Full,
            cycle_break_edges: vec![],
        }),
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

    // sample_percent = 0
    let mut p0 = ecommerce_policy(LookupTableMode::Full);
    p0.subsetting.as_mut().unwrap().sample_percent = 0;
    assert!(matches!(
        PolicyCompiler::compile_policy(&p0, &catalog, &cls),
        Err(PolicyError::InvalidSubsetting { .. })
    ));

    // sample_percent = 101
    let mut p101 = ecommerce_policy(LookupTableMode::Full);
    p101.subsetting.as_mut().unwrap().sample_percent = 101;
    assert!(matches!(
        PolicyCompiler::compile_policy(&p101, &catalog, &cls),
        Err(PolicyError::InvalidSubsetting { .. })
    ));

    // target table is Truncate
    let mut ptrunc = ecommerce_policy(LookupTableMode::Full);
    ptrunc.subsetting.as_mut().unwrap().target_table = TableId::new("dbo", "audit_logs");
    assert!(matches!(
        PolicyCompiler::compile_policy(&ptrunc, &catalog, &cls),
        Err(PolicyError::InvalidSubsetting { .. })
    ));

    // missing target table
    let mut pmiss = ecommerce_policy(LookupTableMode::Full);
    pmiss.subsetting.as_mut().unwrap().target_table = TableId::new("dbo", "nonexistent");
    assert!(matches!(
        PolicyCompiler::compile_policy(&pmiss, &catalog, &cls),
        Err(PolicyError::InvalidSubsetting { .. })
    ));

    // JSON/YAML round-trip preserves mode & subsetting
    let orig = ecommerce_policy(LookupTableMode::ReferencedOnly);
    let json = orig.to_json().expect("to_json");
    assert_eq!(PolicySpec::from_json(&json).expect("from_json"), orig);
    let yaml = orig.to_yaml().expect("to_yaml");
    assert_eq!(PolicySpec::from_yaml(&yaml).expect("from_yaml"), orig);
}
