//! Scaling regression tests for multi-table policy compilation and wave scheduling.

use std::collections::BTreeMap;

use unbak_core::{Catalog, ColumnMeta, ForeignKeyMeta, TableId, TableMeta};
use unbak_policy::{
    ClassificationLabel, ColumnPolicy, ColumnRule, EmptyGroupFallback, EnvironmentTag,
    LookupTableMode, PolicyCompiler, PolicySpec, PolicyState, SubsetTableRole, SubsetTarget,
    SubsettingConfig, TableMode, TablePolicy, VirtualForeignKey,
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

fn table_id(idx: usize) -> TableId {
    TableId::new("dbo", format!("table_{idx:04}"))
}

fn build_synthetic_catalog(
    table_count: usize,
    with_fk_chain: bool,
) -> (
    Catalog,
    PolicySpec,
    BTreeMap<TableId, BTreeMap<String, ClassificationLabel>>,
) {
    let mut catalog_tables = Vec::with_capacity(table_count);
    let mut policy_tables = Vec::with_capacity(table_count);
    let mut classifications = BTreeMap::new();

    for idx in 0..table_count {
        let id = table_id(idx);
        let mut columns = vec![
            col("id", 0, LogicalType::Int64, true),
            col("label", 1, LogicalType::Utf8, false),
        ];
        let mut foreign_keys = Vec::new();
        let mut col_policies = vec![
            ColumnPolicy {
                name: "id".to_owned(),
                output_name: None,
                rule: ColumnRule::Keep,
                entity_override: None,
                comment: None,
                fk_override: false,
            },
            ColumnPolicy {
                name: "label".to_owned(),
                output_name: None,
                rule: ColumnRule::Keep,
                entity_override: None,
                comment: None,
                fk_override: false,
            },
        ];
        let mut cls = BTreeMap::from([
            ("id".to_owned(), ClassificationLabel::Public),
            ("label".to_owned(), ClassificationLabel::Public),
        ]);

        if with_fk_chain && idx > 0 {
            columns.push(col("parent_id", 2, LogicalType::Int64, false));
            foreign_keys.push(ForeignKeyMeta {
                name: format!("fk_table_{idx:04}_parent"),
                columns: vec!["parent_id".to_owned()],
                referenced_table: table_id(idx - 1),
                referenced_columns: vec!["id".to_owned()],
            });
            col_policies.push(ColumnPolicy {
                name: "parent_id".to_owned(),
                output_name: None,
                rule: ColumnRule::Keep,
                entity_override: None,
                comment: None,
                fk_override: false,
            });
            cls.insert("parent_id".to_owned(), ClassificationLabel::Public);
        }

        catalog_tables.push(TableMeta {
            id: id.clone(),
            columns,
            primary_key: vec!["id".to_owned()],
            foreign_keys,
            estimated_rows: Some(1000),
            estimated_bytes: None,
        });

        policy_tables.push(TablePolicy {
            table: id.clone(),
            mode: TableMode::DeIdentify,
            entity_binding: None,
            extra_entity_keys: BTreeMap::new(),
            columns: col_policies,
            row_rules: vec![],
            incremental: None,
            where_filter: None,
        });

        classifications.insert(id, cls);
    }

    let subsetting = with_fk_chain.then(|| SubsettingConfig {
        targets: vec![SubsetTarget {
            target_table: table_id(0),
            sample_percent: 10.0,
            root_predicate: None,
        }],
        seed_ref: "seed-v1".to_owned(),
        lookup_mode: LookupTableMode::Full,
        out_of_subset_mode: unbak_policy::OutOfSubsetTableMode::Full,
        cycle_break_edges: vec![],
        virtual_foreign_keys: vec![],
    });

    let catalog = Catalog {
        source_kind: "synthetic".to_owned(),
        database_name: Some("scaling_bench".to_owned()),
        snapshot_id: Some("snap-1".to_owned()),
        tables: catalog_tables,
    };

    let policy = PolicySpec {
        id: "pol-scaling".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: policy_tables,
        subsetting,
        virtual_foreign_keys: Vec::new(),
    };

    (catalog, policy, classifications)
}

#[test]
fn flat_catalog_200_and_1000_tables_compile_deterministically() {
    for count in [200usize, 1_000] {
        let (catalog, policy, classifications) = build_synthetic_catalog(count, false);

        let approved = PolicyCompiler::compile_policy(&policy, &catalog, &classifications)
            .expect("flat approved policy compilation should succeed");
        let preview = PolicyCompiler::compile_policy_preview(&policy, &catalog, &classifications)
            .expect("flat preview policy compilation should succeed");

        assert_eq!(approved, preview);
        assert_eq!(approved.tables.len(), count);
        assert_eq!(approved.waves.len(), 1);
        assert_eq!(approved.waves[0].index, 0);
        assert_eq!(approved.waves[0].tables.len(), count);

        for (idx, step) in approved.waves[0].tables.iter().enumerate() {
            assert_eq!(step.table, table_id(idx));
            assert_eq!(step.role, SubsetTableRole::Full);
        }
    }
}

#[test]
fn deep_fk_chain_200_and_1000_tables_compile_deterministically() {
    for count in [200usize, 1_000] {
        let (catalog, policy, classifications) = build_synthetic_catalog(count, true);

        let approved = PolicyCompiler::compile_policy(&policy, &catalog, &classifications)
            .expect("chain approved policy compilation should succeed");
        let preview = PolicyCompiler::compile_policy_preview(&policy, &catalog, &classifications)
            .expect("chain preview policy compilation should succeed");

        assert_eq!(approved, preview);
        assert_eq!(approved.tables.len(), count);
        assert_eq!(approved.waves.len(), count);

        for (idx, wave) in approved.waves.iter().enumerate() {
            assert_eq!(wave.index, idx);
            assert_eq!(wave.tables.len(), 1);
            assert_eq!(wave.tables[0].table, table_id(idx));
            if idx == 0 {
                assert!(matches!(wave.tables[0].role, SubsetTableRole::Root { .. }));
            } else {
                assert!(matches!(
                    wave.tables[0].role,
                    SubsetTableRole::Downstream { .. }
                ));
            }
        }
    }
}

#[test]
fn scaling_200_1000_2000_tables_produces_expected_waves() {
    for &(label, with_fk_chain) in &[("flat", false), ("deep_fk_chain", true)] {
        for count in [200usize, 1_000, 2_000] {
            let (catalog, policy, classifications) = build_synthetic_catalog(count, with_fk_chain);

            let plan = PolicyCompiler::compile_policy_preview(&policy, &catalog, &classifications)
                .unwrap_or_else(|err| {
                    panic!("policy compilation should succeed for {label} ({count}): {err}")
                });

            let expected_waves = if with_fk_chain { count } else { 1 };
            assert_eq!(plan.waves.len(), expected_waves);
            assert_eq!(plan.tables.len(), count);
        }
    }
}

fn wide_table_columns(
    columns_per_table: u32,
    physical_fks_per_table: u32,
    virtual_fks_per_table: u32,
) -> (
    Vec<ColumnMeta>,
    Vec<ColumnPolicy>,
    BTreeMap<String, ClassificationLabel>,
) {
    let cap = columns_per_table as usize;
    let mut columns = Vec::with_capacity(cap);
    let mut col_policies = Vec::with_capacity(cap);
    let mut cls = BTreeMap::new();

    for ordinal in 0..columns_per_table {
        let name = if ordinal == 0 {
            "id".to_owned()
        } else if ordinal <= physical_fks_per_table {
            format!("phys_fk_{}", ordinal - 1)
        } else if ordinal <= physical_fks_per_table + virtual_fks_per_table {
            format!("virt_fk_{}", ordinal - 1 - physical_fks_per_table)
        } else {
            format!("attr_{ordinal:03}")
        };
        let lt = if ordinal <= physical_fks_per_table + virtual_fks_per_table {
            LogicalType::Int64
        } else {
            LogicalType::Utf8
        };
        columns.push(col(&name, ordinal, lt, ordinal == 0));
        col_policies.push(ColumnPolicy::new(name.clone(), ColumnRule::Keep));
        cls.insert(name, ClassificationLabel::Public);
    }

    (columns, col_policies, cls)
}

fn build_wide_high_edge_catalog(
    table_count: usize,
    columns_per_table: u32,
    physical_fks_per_table: u32,
    virtual_fks_per_table: u32,
) -> (
    Catalog,
    PolicySpec,
    BTreeMap<TableId, BTreeMap<String, ClassificationLabel>>,
) {
    assert!(
        columns_per_table >= 1 + physical_fks_per_table + virtual_fks_per_table,
        "columns_per_table must accommodate pk plus physical and virtual FK columns"
    );

    let mut catalog_tables = Vec::with_capacity(table_count);
    let mut policy_tables = Vec::with_capacity(table_count);
    let mut classifications = BTreeMap::new();
    let mut virtual_foreign_keys = Vec::new();
    let phys_fks = physical_fks_per_table as usize;
    let virt_fks = virtual_fks_per_table as usize;

    for idx in 0..table_count {
        let id = table_id(idx);
        let (columns, col_policies, cls) = wide_table_columns(
            columns_per_table,
            physical_fks_per_table,
            virtual_fks_per_table,
        );

        let mut foreign_keys = Vec::new();
        for k in 0..phys_fks.min(idx) {
            foreign_keys.push(ForeignKeyMeta {
                name: format!("fk_table_{idx:04}_phys_{k}"),
                columns: vec![format!("phys_fk_{k}")],
                referenced_table: table_id(idx - 1 - k),
                referenced_columns: vec!["id".to_owned()],
            });
        }
        for k in 0..virt_fks.min(idx) {
            virtual_foreign_keys.push(VirtualForeignKey {
                name: format!("vfk_table_{idx:04}_virt_{k}"),
                child_table: id.clone(),
                child_columns: vec![format!("virt_fk_{k}")],
                parent_table: table_id(idx - 1 - k),
                parent_columns: vec!["id".to_owned()],
            });
        }

        catalog_tables.push(TableMeta {
            id: id.clone(),
            columns,
            primary_key: vec!["id".to_owned()],
            foreign_keys,
            estimated_rows: Some(1_000),
            estimated_bytes: None,
        });
        policy_tables.push(TablePolicy {
            table: id.clone(),
            mode: TableMode::DeIdentify,
            entity_binding: None,
            extra_entity_keys: BTreeMap::new(),
            columns: col_policies,
            row_rules: vec![],
            incremental: None,
            where_filter: None,
        });
        classifications.insert(id, cls);
    }

    let catalog = Catalog {
        source_kind: "synthetic".to_owned(),
        database_name: Some("wide_scaling_bench".to_owned()),
        snapshot_id: Some("snap-wide-1".to_owned()),
        tables: catalog_tables,
    };
    let policy = PolicySpec {
        id: "pol-wide-scaling".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: policy_tables,
        subsetting: Some(SubsettingConfig {
            targets: vec![SubsetTarget {
                target_table: table_id(0),
                sample_percent: 10.0,
                root_predicate: None,
            }],
            seed_ref: "seed-wide-v1".to_owned(),
            lookup_mode: LookupTableMode::Full,
            out_of_subset_mode: unbak_policy::OutOfSubsetTableMode::Full,
            cycle_break_edges: vec![],
            virtual_foreign_keys,
        }),
        virtual_foreign_keys: Vec::new(),
    };

    (catalog, policy, classifications)
}

#[test]
fn wide_table_high_edge_scaling_produces_expected_waves() {
    const TABLES: usize = 200;
    const COLUMNS: u32 = 100;
    const PHYSICAL_FKS: u32 = 5;
    const VIRTUAL_FKS: u32 = 5;

    let (catalog, policy, classifications) =
        build_wide_high_edge_catalog(TABLES, COLUMNS, PHYSICAL_FKS, VIRTUAL_FKS);

    let plan = PolicyCompiler::compile_policy_preview(&policy, &catalog, &classifications)
        .expect("wide-table compilation should succeed");
    assert_eq!(plan.tables.len(), TABLES);
    assert_eq!(plan.waves.len(), TABLES);
}

fn build_fk_chain_with_rollup_catalog(
    table_count: usize,
) -> (
    Catalog,
    PolicySpec,
    BTreeMap<TableId, BTreeMap<String, ClassificationLabel>>,
) {
    assert!(
        table_count >= 3,
        "FK chain with rollup scaling test requires at least 3 tables"
    );
    let (mut catalog, mut policy, mut classifications) = build_synthetic_catalog(table_count, true);

    let root_id = table_id(0);
    let child_id = table_id(1);

    catalog.tables[0]
        .columns
        .push(col("total_amount", 2, LogicalType::Int64, false));
    policy.tables[0].columns.push(ColumnPolicy {
        name: "total_amount".to_owned(),
        output_name: None,
        rule: ColumnRule::CrossTableSum {
            child_table: child_id.clone(),
            child_column: "amount".to_owned(),
            child_key_columns: vec!["parent_id".to_owned()],
            parent_key_columns: vec!["id".to_owned()],
            foreign_key_name: Some("fk_table_0001_parent".to_owned()),
            on_empty_group: EmptyGroupFallback::Zero,
            preserve_nulls: false,
        },
        entity_override: None,
        comment: None,
        fk_override: false,
    });
    classifications
        .entry(root_id)
        .or_default()
        .insert("total_amount".to_owned(), ClassificationLabel::Public);

    catalog.tables[1]
        .columns
        .push(col("amount", 3, LogicalType::Int64, false));
    policy.tables[1].columns.push(ColumnPolicy {
        name: "amount".to_owned(),
        output_name: None,
        rule: ColumnRule::Keep,
        entity_override: None,
        comment: None,
        fk_override: false,
    });
    classifications
        .entry(child_id)
        .or_default()
        .insert("amount".to_owned(), ClassificationLabel::Public);

    (catalog, policy, classifications)
}

#[test]
fn deep_fk_chain_with_rollup_200_and_1000_tables_compile_deterministically() {
    for count in [200usize, 1_000] {
        let (catalog, policy, classifications) = build_fk_chain_with_rollup_catalog(count);

        let approved = PolicyCompiler::compile_policy(&policy, &catalog, &classifications)
            .expect("chain+rollup approved policy compilation should succeed");
        let preview = PolicyCompiler::compile_policy_preview(&policy, &catalog, &classifications)
            .expect("chain+rollup preview policy compilation should succeed");

        assert_eq!(approved, preview);
        assert_eq!(approved.tables.len(), count);
        // Wave 0: KeyScan(table_0000); Wave 1: Write(table_0001);
        // Wave 2: Write(table_0000) + Write(table_0002); Waves 3..count-1: Write(table_i).
        assert_eq!(approved.waves.len(), count);
        let total_steps: usize = approved.waves.iter().map(|w| w.tables.len()).sum();
        assert_eq!(total_steps, count + 1);

        assert_eq!(approved.waves[0].tables.len(), 1);
        assert_eq!(approved.waves[0].tables[0].table, table_id(0));
        assert!(approved.waves[0].tables[0].key_scan_only);
        assert_eq!(approved.waves[0].tables[0].emit_key_sets.len(), 1);
        assert_eq!(approved.waves[0].tables[0].import_aggregates.len(), 0);

        assert_eq!(approved.waves[1].tables.len(), 1);
        assert_eq!(approved.waves[1].tables[0].table, table_id(1));
        assert!(!approved.waves[1].tables[0].key_scan_only);
        assert_eq!(approved.waves[1].tables[0].emit_aggregates.len(), 1);
        assert_eq!(approved.waves[1].tables[0].emit_key_sets.len(), 1);

        assert_eq!(approved.waves[2].tables.len(), 2);
        assert_eq!(approved.waves[2].tables[0].table, table_id(0));
        assert!(!approved.waves[2].tables[0].key_scan_only);
        assert_eq!(approved.waves[2].tables[0].emit_key_sets.len(), 0);
        assert_eq!(approved.waves[2].tables[0].import_aggregates.len(), 1);
        assert_eq!(approved.waves[2].tables[1].table, table_id(2));
        assert!(!approved.waves[2].tables[1].key_scan_only);
    }
}
