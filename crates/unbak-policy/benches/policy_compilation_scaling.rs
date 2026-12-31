//! Release benchmark for multi-table and wide-table high-edge policy compilation scaling.
//!
//! Run with:
//! `cargo bench -p unbak-policy --bench policy_compilation_scaling`

#![forbid(unsafe_code)]
#![expect(clippy::expect_used)]

use std::collections::BTreeMap;
use std::hint::black_box;
use std::time::Instant;

use unbak_core::{Catalog, ColumnMeta, ForeignKeyMeta, TableId, TableMeta};
use unbak_policy::{
    ClassificationLabel, ColumnPolicy, ColumnRule, EmptyGroupFallback, EnvironmentTag,
    LookupTableMode, PolicyCompiler, PolicySpec, PolicyState, SubsetTarget, SubsettingConfig,
    TableMode, TablePolicy, VirtualForeignKey,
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
    let mut catalog_tables = Vec::with_capacity(table_count);
    let mut policy_tables = Vec::with_capacity(table_count);
    let mut classifications = BTreeMap::new();
    let mut virtual_fks = Vec::new();

    for idx in 0..table_count {
        let id = table_id(idx);
        let cap = columns_per_table as usize;
        let mut columns = Vec::with_capacity(cap);
        let mut col_policies = Vec::with_capacity(cap);
        let mut cls = BTreeMap::new();

        columns.push(col("id", 0, LogicalType::Int64, true));
        col_policies.push(ColumnPolicy {
            name: "id".to_owned(),
            output_name: None,
            rule: ColumnRule::Keep,
            entity_override: None,
            comment: None,
            fk_override: false,
        });
        cls.insert("id".to_owned(), ClassificationLabel::Public);

        for fk_i in 0..physical_fks_per_table {
            let cname = format!("pfk_{fk_i}");
            columns.push(col(&cname, 1 + fk_i, LogicalType::Int64, false));
            col_policies.push(ColumnPolicy {
                name: cname.clone(),
                output_name: None,
                rule: ColumnRule::Keep,
                entity_override: None,
                comment: None,
                fk_override: false,
            });
            cls.insert(cname, ClassificationLabel::Public);
        }
        for vfk_i in 0..virtual_fks_per_table {
            let cname = format!("vfk_{vfk_i}");
            columns.push(col(
                &cname,
                1 + physical_fks_per_table + vfk_i,
                LogicalType::Int64,
                false,
            ));
            col_policies.push(ColumnPolicy {
                name: cname.clone(),
                output_name: None,
                rule: ColumnRule::Keep,
                entity_override: None,
                comment: None,
                fk_override: false,
            });
            cls.insert(cname, ClassificationLabel::Public);
        }
        let next_ord = 1 + physical_fks_per_table + virtual_fks_per_table;
        for c in next_ord..columns_per_table {
            let cname = format!("col_{c:03}");
            columns.push(col(&cname, c, LogicalType::Utf8, false));
            col_policies.push(ColumnPolicy {
                name: cname.clone(),
                output_name: None,
                rule: ColumnRule::Keep,
                entity_override: None,
                comment: None,
                fk_override: false,
            });
            cls.insert(cname, ClassificationLabel::Public);
        }

        let mut foreign_keys = Vec::new();
        if idx > 0 {
            for fk_i in 0..physical_fks_per_table {
                let parent_idx = idx.saturating_sub(1 + (fk_i as usize));
                foreign_keys.push(ForeignKeyMeta {
                    name: format!("fk_t{idx:04}_{fk_i}"),
                    columns: vec![format!("pfk_{fk_i}")],
                    referenced_table: table_id(parent_idx),
                    referenced_columns: vec!["id".to_owned()],
                });
            }
            for vfk_i in 0..virtual_fks_per_table {
                let parent_idx = idx.saturating_sub(1 + (vfk_i as usize));
                virtual_fks.push(VirtualForeignKey {
                    name: format!("vfk_t{idx:04}_{vfk_i}"),
                    child_table: id.clone(),
                    child_columns: vec![format!("vfk_{vfk_i}")],
                    parent_table: table_id(parent_idx),
                    parent_columns: vec!["id".to_owned()],
                });
            }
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
        database_name: Some("wide_high_edge_bench".to_owned()),
        snapshot_id: Some("snap-wide".to_owned()),
        tables: catalog_tables,
    };
    let policy = PolicySpec {
        id: "pol-wide-high-edge".to_owned(),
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
            seed_ref: "seed-v1".to_owned(),
            lookup_mode: LookupTableMode::Full,
            out_of_subset_mode: unbak_policy::OutOfSubsetTableMode::Full,
            cycle_break_edges: vec![],
            virtual_foreign_keys: virtual_fks,
        }),
        virtual_foreign_keys: Vec::new(),
    };
    (catalog, policy, classifications)
}

fn build_fk_chain_with_rollup_catalog(
    table_count: usize,
) -> (
    Catalog,
    PolicySpec,
    BTreeMap<TableId, BTreeMap<String, ClassificationLabel>>,
) {
    assert!(
        table_count >= 2,
        "FK chain with rollup requires at least 2 tables"
    );
    let (mut catalog, mut policy, mut classifications) = build_synthetic_catalog(table_count, true);

    // Add a summed metric column on table_0000 and an amount column on table_0001.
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

fn main() {
    for &(label, with_fk_chain) in &[("flat", false), ("deep_fk_chain", true)] {
        for count in [200usize, 1_000, 2_000] {
            let (catalog, policy, classifications) = build_synthetic_catalog(count, with_fk_chain);
            let start = Instant::now();
            let plan = PolicyCompiler::compile_policy_preview(&policy, &catalog, &classifications)
                .expect("policy compilation should succeed");
            let elapsed = start.elapsed();
            let _ = black_box(&plan);
            println!(
                "policy_compilation_scaling[{label}] tables={count} waves={} elapsed_ms={:.3}",
                plan.waves.len(),
                elapsed.as_secs_f64() * 1_000.0
            );
        }
    }

    for count in [200usize, 500, 1_000] {
        let (catalog, policy, classifications) = build_fk_chain_with_rollup_catalog(count);
        let start = Instant::now();
        let plan = PolicyCompiler::compile_policy_preview(&policy, &catalog, &classifications)
            .expect("fk-chain with rollup compilation should succeed");
        let elapsed = start.elapsed();
        let _ = black_box(&plan);
        println!(
            "policy_compilation_scaling[deep_fk_chain_with_rollup] tables={count} waves={} elapsed_ms={:.3}",
            plan.waves.len(),
            elapsed.as_secs_f64() * 1_000.0
        );
    }

    const TABLES: usize = 200;
    const COLUMNS: u32 = 100;
    const PHYSICAL_FKS: u32 = 5;
    const VIRTUAL_FKS: u32 = 5;
    const MEASURED_ITERS: usize = 15;
    let (catalog, policy, classifications) =
        build_wide_high_edge_catalog(TABLES, COLUMNS, PHYSICAL_FKS, VIRTUAL_FKS);
    for _ in 0..2 {
        let _ = black_box(
            PolicyCompiler::compile_policy_preview(&policy, &catalog, &classifications)
                .expect("warmup"),
        );
    }
    let mut samples_ms = Vec::with_capacity(MEASURED_ITERS);
    for _ in 0..MEASURED_ITERS {
        let start = Instant::now();
        let plan = PolicyCompiler::compile_policy_preview(&policy, &catalog, &classifications)
            .expect("wide-table compilation");
        let elapsed_ms = start.elapsed().as_secs_f64() * 1_000.0;
        let _ = black_box(plan);
        samples_ms.push(elapsed_ms);
    }
    samples_ms.sort_by(f64::total_cmp);
    let median_ms = samples_ms[samples_ms.len() / 2];
    let p95_ms = samples_ms[(samples_ms.len() * 95) / 100];
    println!(
        "policy_compilation_scaling[wide_high_edge] tables={TABLES} cols={COLUMNS} phys_fks={PHYSICAL_FKS} virt_fks={VIRTUAL_FKS} iters={MEASURED_ITERS} median_ms={median_ms:.3} p95_ms={p95_ms:.3}"
    );
}
