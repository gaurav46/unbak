//! Concurrent read (`list_policies`) and worker-polling (`heartbeat_partition`) tail latency
//! benchmark during large policy mutations (`create_policy_version`,
//! `apply_schema_changes_to_draft`, `clone_policy`, `approve_policy_version`,
//! `sync_policy_with_parent`).
//!
//! Run with:
//! `cargo bench -p unbak-server --bench policy_mutation_contention`

#![forbid(unsafe_code)]
#![expect(clippy::expect_used, clippy::cast_precision_loss)]

mod common;

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use jiff::Timestamp;
use serde_json::json;
use unbak_core::ClassificationLabel;
use unbak_server::models::{
    ApplySchemaChangesToDraftRequest, ApprovalDecisionRequest, CatalogColumnDto, CatalogTableDto,
    ClonePolicyRequest, ColumnAction, CompleteDiscoveryJobRequest, CreateConnectionRequest,
    CreatePolicyRequest, CreatePolicyVersionRequest, CreateSinkRequest, HeartbeatRequest,
    LeaseDiscoveryJobRequest, LeasePartitionRequest, PolicyColumnRule, PolicyDefinition,
    PolicyEnvironment, PolicyInheritanceMode, PolicyTableRule, Role, StartRunRequest,
    SyncPolicyWithParentRequest, TableMode, TargetMode,
};
use unbak_server::store::{MAX_SCHEMA_CHANGES_PAGE_LIMIT, SchemaChangeListParams};
use unbak_server::{
    AuthUser, InMemoryStore, MetadataStore, NewUser, hash_password_async, secret_string,
};
use uuid::Uuid;

const BASE_TABLES: usize = 500;
const COLS_PER_TABLE: usize = 100;
const REMOVED_COLS_PER_TABLE: usize = 10;
const ADDED_COLS_PER_TABLE: usize = 10;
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
    store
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

async fn collect_snapshot_change_ids(
    store: &InMemoryStore,
    conn_id: Uuid,
    snapshot_id: Uuid,
) -> Vec<Uuid> {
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
        out.extend(page.into_iter().map(|c| c.id));
        if count < MAX_SCHEMA_CHANGES_PAGE_LIMIT {
            break;
        }
        offset += count;
    }
    out
}

fn percentile_ms(samples: &mut [Duration], pct: f64) -> f64 {
    if samples.is_empty() {
        return 0.0;
    }
    samples.sort_unstable();
    let idx = ((samples.len() - 1) as f64 * pct).round() as usize;
    samples[idx.min(samples.len() - 1)].as_secs_f64() * 1_000.0
}

fn max_ms(samples: &[Duration]) -> f64 {
    samples
        .iter()
        .copied()
        .max()
        .unwrap_or_default()
        .as_secs_f64()
        * 1_000.0
}

async fn measure_under_contention<F, Fut>(
    label: &str,
    store: &Arc<InMemoryStore>,
    leased_partition_id: Uuid,
    mutation_fn: F,
) where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = ()>,
{
    let stop = Arc::new(AtomicBool::new(false));

    let read_store = Arc::clone(store);
    let read_stop = Arc::clone(&stop);
    let reader_task = tokio::spawn(async move {
        let mut samples = Vec::new();
        while !read_stop.load(Ordering::Relaxed) {
            let start = Instant::now();
            let _ = read_store
                .list_policies(false)
                .await
                .expect("list_policies");
            samples.push(start.elapsed());
            tokio::task::yield_now().await;
        }
        samples
    });

    let hb_store = Arc::clone(store);
    let hb_stop = Arc::clone(&stop);
    let hb_task = tokio::spawn(async move {
        let mut samples = Vec::new();
        while !hb_stop.load(Ordering::Relaxed) {
            let start = Instant::now();
            let _ = hb_store
                .heartbeat_partition(
                    leased_partition_id,
                    HeartbeatRequest {
                        worker_id: "bench-hb-worker".to_owned(),
                        lease_ttl_secs: Some(3600),
                        checkpoint: None,
                    },
                    Timestamp::now(),
                )
                .await
                .expect("heartbeat_partition");
            samples.push(start.elapsed());
            tokio::task::yield_now().await;
        }
        samples
    });

    let mut_start = Instant::now();
    mutation_fn().await;
    let mut_elapsed = mut_start.elapsed();

    stop.store(true, Ordering::Relaxed);
    let mut read_samples = reader_task.await.expect("reader task");
    let mut hb_samples = hb_task.await.expect("heartbeat task");

    println!(
        "policy_mutation_contention [{label}]: mutation_total={:.2}ms | list_policies(n={}) p50={:.3}ms p99={:.3}ms max={:.3}ms | heartbeat_partition(n={}) p50={:.3}ms p99={:.3}ms max={:.3}ms",
        mut_elapsed.as_secs_f64() * 1_000.0,
        read_samples.len(),
        percentile_ms(&mut read_samples, 0.50),
        percentile_ms(&mut read_samples, 0.99),
        max_ms(&read_samples),
        hb_samples.len(),
        percentile_ms(&mut hb_samples, 0.50),
        percentile_ms(&mut hb_samples, 0.99),
        max_ms(&hb_samples),
    );
}

async fn run_benchmark() {
    let store = Arc::new(InMemoryStore::new());
    let (op, pipeline) = common::setup_bench_pipeline(
        &store,
        "s3://synthetic-bench/policy-mutation-contention",
        "Contention benchmark background pipeline",
    )
    .await;

    let run = store
        .start_run(
            &op,
            pipeline.id,
            StartRunRequest {
                snapshot_id: None,
                partition_count: Some(1),
                selected_tables: None,
                diagnostic_logging: false,
                diagnostic_reason: None,
            },
        )
        .await
        .expect("start run");
    let leased = store
        .lease_next_partition(
            LeasePartitionRequest {
                worker_id: "bench-hb-worker".to_owned(),
                lease_ttl_secs: Some(3600),
                run_id: Some(run.id),
                default_memory_limit_bytes: None,
                effective_memory_ceiling_bytes: None,
                zone: None,
            },
            Timestamp::now(),
        )
        .await
        .expect("lease partition")
        .expect("leased partition");
    let leased_partition_id = leased.id;

    let admin = mk_user(&store, "contention-admin", vec![Role::Admin]).await;
    let steward = mk_user(&store, "contention-steward", vec![Role::DataSteward]).await;
    let approver = mk_user(&store, "contention-approver", vec![Role::Approver]).await;

    let conn = store
        .create_connection(
            &admin,
            CreateConnectionRequest {
                name: "contention-wide-conn".to_owned(),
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
                name: "contention-wide-sink".to_owned(),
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
    let snap1_tables: Vec<CatalogTableDto> = (0..BASE_TABLES)
        .map(|t| make_catalog_table(format!("tbl_{t:04}"), &base_col_names))
        .collect();
    run_discovery(&store, &admin, &op, conn.id, "snap-1", snap1_tables).await;

    let policy = store
        .create_policy(
            &steward,
            CreatePolicyRequest {
                name: "contention-wide-policy".to_owned(),
                description: "Wide policy contention benchmark".to_owned(),
                connection_id: conn.id,
                sink_id: sink.id,
                environment: PolicyEnvironment::ProdAnalytics,
                target_mode: TargetMode::Lake,
            },
        )
        .await
        .expect("policy");

    let wide_definition = PolicyDefinition {
        tables: (0..BASE_TABLES)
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
            .collect(),
        subsetting: None,
        virtual_foreign_keys: Vec::new(),
    };

    // 1. create_policy_version under contention
    let mut created_versions = Vec::with_capacity(ITERATIONS);
    measure_under_contention(
        "create_policy_version",
        &store,
        leased_partition_id,
        || async {
            for _ in 0..ITERATIONS {
                let pv = store
                    .create_policy_version(
                        &steward,
                        policy.id,
                        CreatePolicyVersionRequest {
                            definition: wide_definition.clone(),
                            override_patch: None,
                        },
                    )
                    .await
                    .expect("create_policy_version");
                created_versions.push(pv.version);
            }
        },
    )
    .await;

    // Submit all created versions so we can benchmark approve_policy_version
    for &ver in &created_versions {
        store
            .submit_policy_version(&steward, policy.id, ver)
            .await
            .expect("submit");
    }

    // 2. approve_policy_version under contention
    measure_under_contention(
        "approve_policy_version",
        &store,
        leased_partition_id,
        || async {
            for &ver in &created_versions {
                store
                    .approve_policy_version(
                        &approver,
                        policy.id,
                        ver,
                        ApprovalDecisionRequest {
                            comment: format!("approve v{ver}"),
                        },
                    )
                    .await
                    .expect("approve_policy_version");
            }
        },
    )
    .await;

    // 3. clone_policy under contention
    measure_under_contention("clone_policy", &store, leased_partition_id, || async {
        for i in 0..ITERATIONS {
            store
                .clone_policy(
                    &steward,
                    policy.id,
                    ClonePolicyRequest {
                        name: format!("contention-clone-{i}"),
                        description: None,
                        sink_id: None,
                        environment: None,
                        target_mode: None,
                        copy_rules: true,
                        source_version: None,
                        inheritance_mode: Default::default(),
                    },
                )
                .await
                .expect("clone_policy");
        }
    })
    .await;

    // Seed drift for apply_schema_changes_to_draft
    let mut drifted_col_names: Vec<String> = Vec::with_capacity(COLS_PER_TABLE);
    drifted_col_names.push(base_col_names[0].clone());
    drifted_col_names.extend_from_slice(&base_col_names[1 + REMOVED_COLS_PER_TABLE..]);
    for a in 0..ADDED_COLS_PER_TABLE {
        drifted_col_names.push(format!("col_added_{a:02}"));
    }
    let snap2_tables: Vec<CatalogTableDto> = (0..BASE_TABLES)
        .map(|t| make_catalog_table(format!("tbl_{t:04}"), &drifted_col_names))
        .collect();
    let snap2_id = run_discovery(&store, &admin, &op, conn.id, "snap-2", snap2_tables).await;
    let change_ids = collect_snapshot_change_ids(&store, conn.id, snap2_id).await;

    // 4. apply_schema_changes_to_draft under contention
    measure_under_contention(
        "apply_schema_changes_to_draft",
        &store,
        leased_partition_id,
        || async {
            for _ in 0..ITERATIONS {
                store
                    .apply_schema_changes_to_draft(
                        &steward,
                        ApplySchemaChangesToDraftRequest {
                            policy_id: policy.id,
                            schema_change_ids: change_ids.clone(),
                            column_overrides: Vec::new(),
                        },
                    )
                    .await
                    .expect("apply_schema_changes_to_draft");
            }
        },
    )
    .await;

    // 5. sync_policy_with_parent under contention
    let child_policy = store
        .clone_policy(
            &steward,
            policy.id,
            ClonePolicyRequest {
                name: "contention-linked-child".to_owned(),
                description: None,
                sink_id: None,
                environment: None,
                target_mode: None,
                copy_rules: true,
                source_version: None,
                inheritance_mode: PolicyInheritanceMode::LinkedChild,
            },
        )
        .await
        .expect("clone linked child");

    #[cfg(feature = "test-support")]
    {
        let mut hold_ns_samples = Vec::with_capacity(ITERATIONS);
        for _ in 0..ITERATIONS {
            store.reset_inner_write_lock_hold_ns();
            store
                .sync_policy_with_parent(
                    &steward,
                    child_policy.id,
                    SyncPolicyWithParentRequest {
                        parent_version: None,
                    },
                )
                .await
                .expect("sync_policy_with_parent hold measurement");
            hold_ns_samples.push(store.inner_write_lock_hold_ns());
        }
        hold_ns_samples.sort_unstable();
        let median_ms = hold_ns_samples[hold_ns_samples.len() / 2] as f64 / 1_000_000.0;
        let max_hold_ms = *hold_ns_samples.last().unwrap_or(&0) as f64 / 1_000_000.0;
        println!(
            "policy_mutation_contention [sync_policy_with_parent write_lock_hold]: median={median_ms:.3}ms max={max_hold_ms:.3}ms"
        );
    }

    measure_under_contention(
        "sync_policy_with_parent",
        &store,
        leased_partition_id,
        || async {
            for _ in 0..ITERATIONS {
                store
                    .sync_policy_with_parent(
                        &steward,
                        child_policy.id,
                        SyncPolicyWithParentRequest {
                            parent_version: None,
                        },
                    )
                    .await
                    .expect("sync_policy_with_parent");
            }
        },
    )
    .await;
}

fn main() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
        .enable_all()
        .build()
        .expect("tokio runtime");
    rt.block_on(run_benchmark());
}
