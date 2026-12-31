//! Release scaling benchmark for `InMemoryStore` indexed read paths:
//! - RBAC role/user listing and affected-user lookup (200 custom roles, 500 users)
//! - Pipeline sync summary aggregation (30 runs x 200 partitions)
//!
//! Run with:
//! `cargo bench -p unbak-server --bench store_memory_scaling`

#![forbid(unsafe_code)]
#![expect(clippy::expect_used, clippy::cast_precision_loss)]

mod common;

use std::collections::BTreeMap;
use std::hint::black_box;
use std::time::Instant;

use jiff::{SignedDuration, Timestamp};
use serde_json::json;
use unbak_server::models::{
    CreateRoleRequest, PartitionStatus, PartitionWriteManifest, Permission, PlannedReadMode, Role,
    Run, RunPartition, RunStatus, ScimFilterClause, ScimFilterOp, ScimGroupWriteInput,
    ScimTokenAuth,
};
use unbak_server::{InMemoryStore, MetadataStore, NewUser};
use uuid::Uuid;

fn summarize_us(samples_ns: &mut [u64]) -> (f64, f64) {
    samples_ns.sort_unstable();
    let n = samples_ns.len().max(1);
    let p50_us = samples_ns[(n * 50) / 100] as f64 / 1_000.0;
    let p95_us = samples_ns[(n * 95) / 100] as f64 / 1_000.0;
    (p50_us, p95_us)
}

async fn bench_rbac_scaling() {
    let store = InMemoryStore::new();
    let admin_profile = store
        .create_user(NewUser {
            username: "rbac-bench-admin".to_owned(),
            display_name: "RBAC Bench Admin".to_owned(),
            password_hash: "$argon2id$synthetic-placeholder".to_owned(),
            roles: vec![Role::Admin],
        })
        .await
        .expect("create admin");
    let admin = unbak_server::AuthUser::interactive(admin_profile);

    let mut role_names = Vec::with_capacity(200);
    for r in 0..200u32 {
        let name = format!("custom_role_{r:03}");
        store
            .create_role(
                &admin,
                CreateRoleRequest {
                    name: name.clone(),
                    display_name: format!("Custom Role {r:03}"),
                    description: format!("Benchmark role {r:03}"),
                    permissions: vec![Permission::CatalogRead, Permission::ConnectionsManage],
                },
            )
            .await
            .expect("create custom role");
        role_names.push(name);
    }

    for u in 0..500usize {
        let assigned = vec![
            role_names[u % 200].clone(),
            role_names[(u + 1) % 200].clone(),
            role_names[(u + 2) % 200].clone(),
        ];
        store
            .create_user_admin(
                &admin,
                format!("rbac-user-{u:04}"),
                format!("RBAC User {u:04}"),
                None,
                "$argon2id$synthetic-placeholder".to_owned(),
                assigned,
                vec![],
                "direct",
            )
            .await
            .expect("create bench user");
    }

    const ITERS: usize = 30;
    let mut roles_ns = Vec::with_capacity(ITERS);
    let mut users_ns = Vec::with_capacity(ITERS);
    let mut affected_ns = Vec::with_capacity(ITERS);
    let target_role = &role_names[42];

    for _ in 0..ITERS {
        let t0 = Instant::now();
        let roles = store.list_roles().await.expect("list_roles");
        roles_ns.push(u64::try_from(t0.elapsed().as_nanos()).unwrap_or(u64::MAX));
        assert_eq!(roles.len(), Role::ALL.len() + 200);
        black_box(roles);

        let t1 = Instant::now();
        let users = store.list_users().await.expect("list_users");
        users_ns.push(u64::try_from(t1.elapsed().as_nanos()).unwrap_or(u64::MAX));
        assert_eq!(users.len(), 501);
        black_box(users);

        let t2 = Instant::now();
        let affected = store
            .list_user_ids_for_role(target_role)
            .await
            .expect("list_user_ids_for_role");
        affected_ns.push(u64::try_from(t2.elapsed().as_nanos()).unwrap_or(u64::MAX));
        assert!(!affected.is_empty());
        black_box(affected);
    }

    let (roles_p50, roles_p95) = summarize_us(&mut roles_ns);
    let (users_p50, users_p95) = summarize_us(&mut users_ns);
    let (aff_p50, aff_p95) = summarize_us(&mut affected_ns);
    println!(
        "store_memory_scaling::rbac (500 users, 200 custom roles, {ITERS} iters): \
         list_roles p50={roles_p50:.1}us p95={roles_p95:.1}us | \
         list_users p50={users_p50:.1}us p95={users_p95:.1}us | \
         list_user_ids_for_role p50={aff_p50:.1}us p95={aff_p95:.1}us"
    );
}

async fn bench_pipeline_sync_summary() {
    let store = InMemoryStore::new();
    let (op, pipeline) = common::setup_bench_pipeline(
        &store,
        "s3://bucket/store-memory-scaling",
        "store_memory_scaling benchmark",
    )
    .await;

    let t0 = Timestamp::now() - SignedDuration::from_hours(1);
    let num_runs = 30usize;
    let num_tables = 10usize;
    let parts_per_table = 20usize;
    let parts_per_run = num_tables * parts_per_table;

    for run_idx in 0..num_runs {
        let run_id = Uuid::new_v4();
        let started_at = t0 + SignedDuration::from_mins(i64::try_from(run_idx).unwrap_or(0));
        let finished_at = started_at + SignedDuration::from_secs(45);
        let mut partitions = Vec::with_capacity(parts_per_run);
        for table_idx in 0..num_tables {
            let schema = if table_idx.is_multiple_of(2) {
                "dbo"
            } else {
                "analytics"
            };
            let table = format!("synthetic_table_{table_idx:02}");
            for part_idx in 0..parts_per_table {
                let partition_id = format!("{schema}.{table}:p{part_idx:03}");
                partitions.push(RunPartition {
                    id: Uuid::new_v4(),
                    run_id,
                    partition_id: partition_id.clone(),
                    table_schema: schema.to_owned(),
                    table_name: table.clone(),
                    spec: json!({"schema": schema, "table": table}),
                    status: PartitionStatus::Completed,
                    lease_owner: Some("bench-worker-01".to_owned()),
                    lease_expires_at: None,
                    next_attempt_at: None,
                    attempts: 1,
                    max_attempts: 3,
                    checkpoint: None,
                    write_manifest: Some(PartitionWriteManifest {
                        partition_id,
                        rows_in: 50_000,
                        rows_out: 50_000,
                        bytes_written: 4_194_304,
                        artifact_ids: vec!["part-000.parquet".to_owned()],
                        rows_rejected: 0,
                        rejection_reasons: Default::default(),
                        dead_letter_artifacts: Vec::new(),
                    }),
                    error_kind: None,
                    error_detail: None,
                    failure_origin: None,
                    error_category: None,
                    started_at: Some(started_at),
                    finished_at: Some(finished_at),
                    wave_index: None,
                    attempt_history: Vec::new(),
                    memory_limit_bytes: None,
                    stall_timeout_secs: None,
                    rows_rejected: 0,
                    rejection_reasons: BTreeMap::new(),
                    dead_letter_artifacts: Vec::new(),
                    dead_letter_policy: None,
                });
            }
        }
        store
            .seed_historical_run_for_bench(Run {
                workspace_id: unbak_server::models::DEFAULT_WORKSPACE_ID,
                id: run_id,
                pipeline_id: Some(pipeline.id),
                pipeline_name: Some(pipeline.name.clone()),
                connection_id: Some(pipeline.connection_id),
                sink_id: Some(pipeline.sink_id),
                policy_id: Some(pipeline.policy_id),
                snapshot_id: None,
                policy_version_id: Uuid::new_v4(),
                status: RunStatus::Committed,
                read_mode: PlannedReadMode::Selective,
                stage_id: Some(format!("stage-{run_idx}")),
                commit_id: Some(format!("commit-{run_idx}")),
                key_versions: BTreeMap::new(),
                rows_in: (parts_per_run as u64) * 50_000,
                rows_out: (parts_per_run as u64) * 50_000,
                rows_rejected: 0,
                rejection_reasons: BTreeMap::new(),
                bytes_written: (parts_per_run as u64) * 4_194_304,
                triggered_by: op.id(),
                started_at,
                finished_at: Some(finished_at),
                commit_started_at: None,
                commit_finished_at: None,
                post_job_started_at: None,
                wave_order: Vec::new(),
                partitions_total: u32::try_from(parts_per_run).unwrap_or(0),
                partitions_completed: u32::try_from(parts_per_run).unwrap_or(0),
                data_committed: true,
                post_job_results: Vec::new(),
                partitions,
                destination_namespace_mode: None,
                include_destination_metadata_columns: false,
                dead_letter_policy: None,
                destination_namespace_format: None,
                destination_table_prefix: None,
                destination_targets: Vec::new(),
                selected_tables: None,
                policy_tables_total: None,
                clear_only: false,
                failure_reason: None,
                diagnostic_logging: false,
                diagnostic_expires_at: None,
                diagnostic_reason: None,
                worker_zone: None,
            })
            .expect("seed historical run");
    }

    const ITERS: usize = 30;
    let mut samples_ns = Vec::with_capacity(ITERS);
    for _ in 0..ITERS {
        let t0 = Instant::now();
        let summary = store
            .get_pipeline_sync_summary(pipeline.id, Some(num_runs))
            .await
            .expect("get_pipeline_sync_summary");
        samples_ns.push(u64::try_from(t0.elapsed().as_nanos()).unwrap_or(u64::MAX));
        assert_eq!(summary.runs.len(), num_runs);
        assert_eq!(summary.tables.len(), num_tables);
        black_box(summary);
    }

    let (p50_us, p95_us) = summarize_us(&mut samples_ns);
    println!(
        "store_memory_scaling::pipeline_sync_summary (30 runs x 200 parts, {ITERS} iters): \
         p50={p50_us:.1}us p95={p95_us:.1}us"
    );
}

async fn bench_scim_list_scaling() {
    let store = InMemoryStore::new();
    let caller = ScimTokenAuth {
        token_id: Uuid::new_v4(),
        token_name: "bench-scim".to_owned(),
        token_prefix: "scim_live_bench".to_owned(),
    };

    let mut user_ids = Vec::with_capacity(2_000);
    for i in 0..2_000usize {
        let profile = store
            .create_user(NewUser {
                username: format!("scim.bench.{i:04}@example.com"),
                display_name: format!("SCIM Bench User {i:04}"),
                password_hash: "$argon2id$synthetic-placeholder".to_owned(),
                roles: vec![Role::Viewer],
            })
            .await
            .expect("create scim bench user");
        user_ids.push(profile.id);
    }
    for g in 0..200usize {
        let member_ids: Vec<Uuid> = (0..25).map(|m| user_ids[(g * 10 + m) % 2_000]).collect();
        store
            .scim_create_group(
                &caller,
                ScimGroupWriteInput {
                    display_name: format!("scim-bench-group-{g:04}"),
                    external_id: Some(format!("scim-bench-ext-{g:04}")),
                    member_ids,
                },
            )
            .await
            .expect("create scim bench group");
    }

    const ITERS: usize = 30;
    let user_eq_filter = [ScimFilterClause {
        attr: "username".to_owned(),
        op: ScimFilterOp::Eq,
        value: "scim.bench.1234@example.com".to_owned(),
    }];
    let group_eq_filter = [ScimFilterClause {
        attr: "displayname".to_owned(),
        op: ScimFilterOp::Eq,
        value: "scim-bench-group-0123".to_owned(),
    }];

    let mut user_eq_ns = Vec::with_capacity(ITERS);
    let mut group_eq_ns = Vec::with_capacity(ITERS);
    let mut user_page_ns = Vec::with_capacity(ITERS);
    let mut group_page_ns = Vec::with_capacity(ITERS);

    for _ in 0..ITERS {
        let t0 = Instant::now();
        let page = store
            .scim_list_users(&user_eq_filter, 0, 100)
            .await
            .expect("scim_list_users eq");
        user_eq_ns.push(u64::try_from(t0.elapsed().as_nanos()).unwrap_or(u64::MAX));
        assert_eq!(page.total, 1);
        black_box(page);

        let t1 = Instant::now();
        let page = store
            .scim_list_groups(&group_eq_filter, 0, 100)
            .await
            .expect("scim_list_groups eq");
        group_eq_ns.push(u64::try_from(t1.elapsed().as_nanos()).unwrap_or(u64::MAX));
        assert_eq!(page.total, 1);
        black_box(page);

        let t2 = Instant::now();
        let page = store
            .scim_list_users(&[], 0, 25)
            .await
            .expect("scim_list_users page");
        user_page_ns.push(u64::try_from(t2.elapsed().as_nanos()).unwrap_or(u64::MAX));
        assert_eq!(page.items.len(), 25);
        black_box(page);

        let t3 = Instant::now();
        let page = store
            .scim_list_groups(&[], 0, 25)
            .await
            .expect("scim_list_groups page");
        group_page_ns.push(u64::try_from(t3.elapsed().as_nanos()).unwrap_or(u64::MAX));
        assert_eq!(page.items.len(), 25);
        black_box(page);
    }

    let (u_eq_p50, u_eq_p95) = summarize_us(&mut user_eq_ns);
    let (g_eq_p50, g_eq_p95) = summarize_us(&mut group_eq_ns);
    let (u_pg_p50, u_pg_p95) = summarize_us(&mut user_page_ns);
    let (g_pg_p50, g_pg_p95) = summarize_us(&mut group_page_ns);
    println!(
        "store_memory_scaling::scim (2000 users, 200 groups, {ITERS} iters): \
         userName_eq p50={u_eq_p50:.1}us p95={u_eq_p95:.1}us | \
         displayName_eq p50={g_eq_p50:.1}us p95={g_eq_p95:.1}us | \
         users_page25 p50={u_pg_p50:.1}us p95={u_pg_p95:.1}us | \
         groups_page25 p50={g_pg_p50:.1}us p95={g_pg_p95:.1}us"
    );
}

fn main() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
        .enable_all()
        .build()
        .expect("build tokio runtime");
    rt.block_on(async {
        bench_rbac_scaling().await;
        bench_pipeline_sync_summary().await;
        bench_scim_list_scaling().await;
    });
}
