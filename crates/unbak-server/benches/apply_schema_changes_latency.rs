//! `InMemoryStore::apply_schema_changes_to_draft` latency benchmark over wide schemas.
//!
//! Measures two bulk drift reconciliation workloads against a 500-table × 100-column approved
//! policy:
//! 1. Bulk mixed drift: 5,000 `ColumnRemoved` + 5,000 `ColumnAdded` + 100 `TableAdded`
//!    (10,100 schema changes across 600 catalog tables).
//! 2. Bulk `TableAdded` merge: 50 `TableAdded` events merging 100-column catalog definitions
//!    into already-present policy tables.
//!
//! Run with:
//! `cargo bench -p unbak-server --bench apply_schema_changes_latency`

#![forbid(unsafe_code)]
#![expect(clippy::expect_used, clippy::cast_precision_loss)]

use std::hint::black_box;
use std::time::{Duration, Instant};

use jiff::Timestamp;
use serde_json::json;
use unbak_core::ClassificationLabel;
use unbak_server::models::{
    ApplySchemaChangesToDraftRequest, ApprovalDecisionRequest, CatalogColumnDto, CatalogTableDto,
    ColumnAction, CompleteDiscoveryJobRequest, CreateConnectionRequest, CreatePolicyRequest,
    CreatePolicyVersionRequest, CreateSinkRequest, LeaseDiscoveryJobRequest, PolicyColumnRule,
    PolicyDefinition, PolicyEnvironment, PolicyTableRule, Role, SchemaChangeKind, TableMode,
    TargetMode,
};
use unbak_server::store::{MAX_SCHEMA_CHANGES_PAGE_LIMIT, SchemaChangeListParams};
use unbak_server::{
    AuthUser, InMemoryStore, MetadataStore, NewUser, hash_password_async, secret_string,
};
use uuid::Uuid;

const BASE_TABLES: usize = 500;
const COLS_PER_TABLE: usize = 100;
const ADDED_TABLES: usize = 100;
const REMOVED_COLS_PER_TABLE: usize = 10;
const ADDED_COLS_PER_TABLE: usize = 10;
const MERGE_TABLES: usize = 50;
const ITERATIONS: usize = 5;

async fn mk_user(store: &InMemoryStore, username: &str, roles: Vec<Role>) -> AuthUser {
    let raw_pw = format!("pw-{}", Uuid::new_v4());
    let pw = secret_string(&raw_pw);
    let hash = hash_password_async(pw).await.expect("hash");
    let profile = store
        .create_user(NewUser {
            username: username.to_owned(),
            display_name: username.to_owned(),
            password_hash: hash,
            roles,
        })
        .await
        .expect("create user");
    AuthUser::interactive(profile)
}

fn make_catalog_col(ordinal: u32, name: String) -> CatalogColumnDto {
    CatalogColumnDto {
        id: Uuid::new_v4(),
        ordinal,
        name,
        native_type: "varchar(64)".to_owned(),
        logical_type: "utf8".to_owned(),
        nullable: true,
        is_primary_key: ordinal == 1,
        unsupported_reason: None,
        classification_label: Some("public".to_owned()),
        description: None,
    }
}

fn make_catalog_table(table_name: String, col_names: &[String]) -> CatalogTableDto {
    let columns = col_names
        .iter()
        .enumerate()
        .map(|(i, name)| make_catalog_col(u32::try_from(i + 1).expect("ordinal"), name.clone()))
        .collect();
    CatalogTableDto {
        id: Uuid::new_v4(),
        schema_name: "dbo".to_owned(),
        table_name,
        primary_key: vec![col_names[0].clone()],
        estimated_rows: Some(1_000),
        estimated_bytes: Some(65_536),
        description: None,
        columns,
        foreign_keys: Vec::new(),
    }
}

async fn run_discovery(
    store: &InMemoryStore,
    admin: &AuthUser,
    op: &AuthUser,
    conn_id: Uuid,
    snapshot_key: &str,
    tables: Vec<CatalogTableDto>,
) -> Uuid {
    let job = store
        .enqueue_discovery_job(admin, conn_id)
        .await
        .expect("enqueue discovery");
    let leased = store
        .lease_next_discovery_job(
            LeaseDiscoveryJobRequest {
                worker_id: "bench-worker".to_owned(),
                lease_ttl_secs: Some(120),
                zone: None,
            },
            Timestamp::now(),
        )
        .await
        .expect("lease discovery")
        .expect("leased job");
    assert_eq!(leased.job.id, job.id);
    let completed = store
        .complete_discovery_job(
            op,
            job.id,
            CompleteDiscoveryJobRequest {
                worker_id: "bench-worker".to_owned(),
                snapshot_key: snapshot_key.to_owned(),
                database_name: Some("SyntheticWideDb".to_owned()),
                backup_lsn: Some(format!("lsn-{snapshot_key}")),
                tables,
                suggestions: Vec::new(),
                table_samples: Vec::new(),
                json_schemas: Vec::new(),
            },
        )
        .await
        .expect("complete discovery");
    completed.snapshot.id
}

async fn collect_snapshot_changes(
    store: &InMemoryStore,
    conn_id: Uuid,
    snapshot_id: Uuid,
) -> Vec<(Uuid, SchemaChangeKind)> {
    let mut out = Vec::new();
    let mut offset = 0usize;
    loop {
        let page = store
            .list_schema_changes(
                unbak_server::models::DEFAULT_WORKSPACE_ID,
                SchemaChangeListParams {
                    connection_id: Some(conn_id),
                    snapshot_id: Some(snapshot_id),
                    status: None,
                    severity: None,
                    limit: Some(MAX_SCHEMA_CHANGES_PAGE_LIMIT),
                    offset: Some(offset),
                },
            )
            .await
            .expect("list schema changes");
        let count = page.len();
        out.extend(page.into_iter().map(|c| (c.id, c.change_kind)));
        if count < MAX_SCHEMA_CHANGES_PAGE_LIMIT {
            break;
        }
        offset += count;
    }
    out
}

async fn run_benchmark() {
    let store = InMemoryStore::new();
    let admin = mk_user(&store, "bench-admin", vec![Role::Admin]).await;
    let steward = mk_user(&store, "bench-steward", vec![Role::DataSteward]).await;
    let approver = mk_user(&store, "bench-approver", vec![Role::Approver]).await;
    let op = mk_user(&store, "bench-op", vec![Role::Operator]).await;

    let conn = store
        .create_connection(
            &admin,
            CreateConnectionRequest {
                name: "bench-drift-conn".to_owned(),
                kind: "mssql_bak".to_owned(),
                config: json!({ "path": "/backups/wide.bak" }),
                secret_id: None,
                ssh_tunnel_secret_id: None,
                worker_zone: None,
            },
        )
        .await
        .expect("conn");
    let sink = store
        .create_sink(
            &admin,
            CreateSinkRequest {
                name: "bench-drift-sink".to_owned(),
                kind: "clickhouse".to_owned(),
                config: json!({ "endpoint": "http://127.0.0.1:8123", "database": "wide_deid" }),
                secret_id: None,
                ssh_tunnel_secret_id: None,
                object_store_url: None,
                worker_zone: None,
            },
        )
        .await
        .expect("sink");

    let base_col_names: Vec<String> = (0..COLS_PER_TABLE).map(|c| format!("col_{c:03}")).collect();

    // Snapshot 1: BASE_TABLES x COLS_PER_TABLE
    let snap1_tables: Vec<CatalogTableDto> = (0..BASE_TABLES)
        .map(|t| make_catalog_table(format!("tbl_{t:04}"), &base_col_names))
        .collect();
    run_discovery(&store, &admin, &op, conn.id, "snap-1", snap1_tables).await;

    // Create and approve base policy v1 covering all BASE_TABLES x COLS_PER_TABLE
    let policy = store
        .create_policy(
            &steward,
            CreatePolicyRequest {
                name: "bench-wide-policy".to_owned(),
                description: "Wide schema drift reconciliation benchmark".to_owned(),
                connection_id: conn.id,
                sink_id: sink.id,
                environment: PolicyEnvironment::ProdAnalytics,
                target_mode: TargetMode::Lake,
            },
        )
        .await
        .expect("policy");
    let policy_tables: Vec<PolicyTableRule> = (0..BASE_TABLES)
        .map(|t| PolicyTableRule {
            schema_name: "dbo".to_owned(),
            table_name: format!("tbl_{t:04}"),
            mode: TableMode::DeIdentify,
            incremental: None,
            entity_type: None,
            entity_key_column: None,
            columns: base_col_names
                .iter()
                .map(|c| PolicyColumnRule {
                    column: c.clone(),
                    output_name: None,
                    classification: Some(ClassificationLabel::Public),
                    action: ColumnAction::Keep,
                    entity_type: None,
                    key_name: None,
                    transform_params: None,
                    preset_id: None,
                    comment: None,
                    fk_override: false,
                    locked_for_children: false,
                })
                .collect(),
            rows: Vec::new(),
            where_filter: None,
        })
        .collect();
    let pv1 = store
        .create_policy_version(
            &steward,
            policy.id,
            CreatePolicyVersionRequest {
                definition: PolicyDefinition {
                    tables: policy_tables,
                    subsetting: None,
                    virtual_foreign_keys: Vec::new(),
                },
                override_patch: None,
            },
        )
        .await
        .expect("pv1");
    store
        .submit_policy_version(&steward, policy.id, pv1.version)
        .await
        .expect("submit pv1");
    store
        .approve_policy_version(
            &approver,
            policy.id,
            pv1.version,
            ApprovalDecisionRequest {
                comment: "approved base v1".to_owned(),
            },
        )
        .await
        .expect("approve pv1");

    // Snapshot 2: remove REMOVED_COLS_PER_TABLE and add ADDED_COLS_PER_TABLE on every base table,
    // plus ADDED_TABLES new tables each with COLS_PER_TABLE columns.
    let mut drifted_col_names: Vec<String> = Vec::with_capacity(COLS_PER_TABLE);
    drifted_col_names.push(base_col_names[0].clone());
    drifted_col_names.extend_from_slice(&base_col_names[1 + REMOVED_COLS_PER_TABLE..]);
    for a in 0..ADDED_COLS_PER_TABLE {
        drifted_col_names.push(format!("col_added_{a:02}"));
    }

    let mut snap2_tables: Vec<CatalogTableDto> = Vec::with_capacity(BASE_TABLES + ADDED_TABLES);
    for t in 0..BASE_TABLES {
        snap2_tables.push(make_catalog_table(
            format!("tbl_{t:04}"),
            &drifted_col_names,
        ));
    }
    for t in 0..ADDED_TABLES {
        snap2_tables.push(make_catalog_table(
            format!("tbl_new_{t:04}"),
            &base_col_names,
        ));
    }
    let snap2_id = run_discovery(&store, &admin, &op, conn.id, "snap-2", snap2_tables).await;
    let bulk_change_ids: Vec<Uuid> = collect_snapshot_changes(&store, conn.id, snap2_id)
        .await
        .into_iter()
        .map(|(id, _)| id)
        .collect();
    let expected_changes =
        BASE_TABLES * (REMOVED_COLS_PER_TABLE + ADDED_COLS_PER_TABLE) + ADDED_TABLES;
    assert_eq!(bulk_change_ids.len(), expected_changes);

    // Snapshot 3 drops MERGE_TABLES, Snapshot 4 re-adds them so we get TableAdded events for
    // tables that already exist in approved policy v1 (exercising the TableAdded merge path).
    let snap3_tables: Vec<CatalogTableDto> = (MERGE_TABLES..BASE_TABLES)
        .map(|t| make_catalog_table(format!("tbl_{t:04}"), &base_col_names))
        .collect();
    run_discovery(&store, &admin, &op, conn.id, "snap-3", snap3_tables).await;

    let mut merged_col_names = base_col_names.clone();
    merged_col_names.push("col_merge_extra".to_owned());
    let snap4_tables: Vec<CatalogTableDto> = (0..BASE_TABLES)
        .map(|t| {
            let cols = if t < MERGE_TABLES {
                &merged_col_names
            } else {
                &base_col_names
            };
            make_catalog_table(format!("tbl_{t:04}"), cols)
        })
        .collect();
    let snap4_id = run_discovery(&store, &admin, &op, conn.id, "snap-4", snap4_tables).await;
    let merge_change_ids: Vec<Uuid> = collect_snapshot_changes(&store, conn.id, snap4_id)
        .await
        .into_iter()
        .filter(|(_, kind)| *kind == SchemaChangeKind::TableAdded)
        .map(|(id, _)| id)
        .collect();
    assert_eq!(merge_change_ids.len(), MERGE_TABLES);

    // Workload 1: Bulk mixed drift (ColumnRemoved + ColumnAdded + TableAdded)
    let warmup_bulk = store
        .apply_schema_changes_to_draft(
            &steward,
            ApplySchemaChangesToDraftRequest {
                policy_id: policy.id,
                schema_change_ids: bulk_change_ids.clone(),
                column_overrides: Vec::new(),
            },
        )
        .await
        .expect("warmup bulk apply");
    assert_eq!(
        warmup_bulk.draft_version.definition.tables.len(),
        BASE_TABLES + ADDED_TABLES
    );

    let mut bulk_samples = Vec::with_capacity(ITERATIONS);
    for _ in 0..ITERATIONS {
        let start = Instant::now();
        let resp = black_box(
            store
                .apply_schema_changes_to_draft(
                    &steward,
                    ApplySchemaChangesToDraftRequest {
                        policy_id: policy.id,
                        schema_change_ids: bulk_change_ids.clone(),
                        column_overrides: Vec::new(),
                    },
                )
                .await
                .expect("bulk apply"),
        );
        bulk_samples.push(start.elapsed());
        assert_eq!(
            resp.draft_version.definition_hash,
            warmup_bulk.draft_version.definition_hash
        );
    }

    let bulk_total: Duration = bulk_samples.iter().copied().sum();
    let bulk_avg_ms = bulk_total.as_secs_f64() * 1_000.0 / ITERATIONS as f64;
    let bulk_min_ms = bulk_samples
        .iter()
        .copied()
        .min()
        .unwrap_or_default()
        .as_secs_f64()
        * 1_000.0;
    let bulk_max_ms = bulk_samples
        .iter()
        .copied()
        .max()
        .unwrap_or_default()
        .as_secs_f64()
        * 1_000.0;

    println!(
        "apply_schema_changes_latency [bulk_mixed] ({BASE_TABLES} base tables x {COLS_PER_TABLE} cols, {expected_changes} changes, {ITERATIONS} iters): avg={bulk_avg_ms:.2}ms min={bulk_min_ms:.2}ms max={bulk_max_ms:.2}ms hash={}",
        warmup_bulk.draft_version.definition_hash
    );

    // Workload 2: Bulk TableAdded merge into existing wide tables
    let warmup_merge = store
        .apply_schema_changes_to_draft(
            &steward,
            ApplySchemaChangesToDraftRequest {
                policy_id: policy.id,
                schema_change_ids: merge_change_ids.clone(),
                column_overrides: Vec::new(),
            },
        )
        .await
        .expect("warmup merge apply");
    assert_eq!(
        warmup_merge.draft_version.definition.tables.len(),
        BASE_TABLES
    );

    let mut merge_samples = Vec::with_capacity(ITERATIONS);
    for _ in 0..ITERATIONS {
        let start = Instant::now();
        let resp = black_box(
            store
                .apply_schema_changes_to_draft(
                    &steward,
                    ApplySchemaChangesToDraftRequest {
                        policy_id: policy.id,
                        schema_change_ids: merge_change_ids.clone(),
                        column_overrides: Vec::new(),
                    },
                )
                .await
                .expect("merge apply"),
        );
        merge_samples.push(start.elapsed());
        assert_eq!(
            resp.draft_version.definition_hash,
            warmup_merge.draft_version.definition_hash
        );
    }

    let merge_total: Duration = merge_samples.iter().copied().sum();
    let merge_avg_ms = merge_total.as_secs_f64() * 1_000.0 / ITERATIONS as f64;
    let merge_min_ms = merge_samples
        .iter()
        .copied()
        .min()
        .unwrap_or_default()
        .as_secs_f64()
        * 1_000.0;
    let merge_max_ms = merge_samples
        .iter()
        .copied()
        .max()
        .unwrap_or_default()
        .as_secs_f64()
        * 1_000.0;

    println!(
        "apply_schema_changes_latency [table_added_merge] ({BASE_TABLES} base tables x {COLS_PER_TABLE} cols, {MERGE_TABLES} merged tables, {ITERATIONS} iters): avg={merge_avg_ms:.2}ms min={merge_min_ms:.2}ms max={merge_max_ms:.2}ms hash={}",
        warmup_merge.draft_version.definition_hash
    );
}

fn main() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");
    rt.block_on(run_benchmark());
}
