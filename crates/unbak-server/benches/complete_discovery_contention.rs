//! `InMemoryStore::complete_discovery_job` concurrent `list_connections` and
//! `heartbeat_partition` p99 latency benchmark across wide discovery completions
//! (200 tables, 2,000 columns, 500 suggestions, 25 sample rows per table), plus a
//! concurrent policy-approval retry case.
//!
//! Run with:
//! `cargo bench -p unbak-server --bench complete_discovery_contention`

#![forbid(unsafe_code)]
#![expect(clippy::expect_used, clippy::cast_precision_loss)]

mod common;

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use jiff::Timestamp;
use unbak_core::ClassificationLabel;
use unbak_server::models::{
    ApprovalDecisionRequest, CatalogColumnDto, CatalogTableDto, ColumnAction,
    CompleteDiscoveryJobRequest, CreatePolicyRequest, CreatePolicyVersionRequest, HeartbeatRequest,
    LeaseDiscoveryJobRequest, LeasePartitionRequest, MAX_PREVIEW_ROWS, PolicyColumnRule,
    PolicyDefinition, PolicyEnvironment, PolicyTableRule, ReportedClassificationSuggestion,
    ReportedTableSampleRows, Role, StartRunRequest, TableMode, TargetMode,
};
use unbak_server::{
    AuthUser, InMemoryStore, MetadataStore, NewUser, hash_password_async, secret_string,
};
use uuid::Uuid;

async fn mk_user(store: &InMemoryStore, username: &str, roles: Vec<Role>) -> AuthUser {
    let pw = secret_string("synthetic-pw-123");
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

fn build_wide_catalog(
    table_count: usize,
    cols_per_table: usize,
    seed_offset: usize,
) -> Vec<CatalogTableDto> {
    let mut tables = Vec::with_capacity(table_count);
    for t in 0..table_count {
        let mut columns = Vec::with_capacity(cols_per_table);
        for c in 0..cols_per_table {
            let col_name = match c {
                0 => "id".to_owned(),
                1 => "email".to_owned(),
                2 => "ssn".to_owned(),
                3 => "phone".to_owned(),
                4 => "dob".to_owned(),
                _ => format!("col_{c}"),
            };
            let native_type = if c == 0 { "bigint" } else { "nvarchar(128)" };
            let logical_type = if c == 0 { "Int64" } else { "Utf8" };
            columns.push(CatalogColumnDto {
                id: Uuid::new_v4(),
                ordinal: u32::try_from(c).expect("col ordinal"),
                name: col_name,
                native_type: native_type.to_owned(),
                logical_type: logical_type.to_owned(),
                nullable: c != 0,
                is_primary_key: c == 0,
                unsupported_reason: None,
                classification_label: None,
                description: Some(format!("synthetic column {t}:{c}:{seed_offset}")),
            });
        }
        tables.push(CatalogTableDto {
            id: Uuid::new_v4(),
            schema_name: "dbo".to_owned(),
            table_name: format!("synth_table_{t}"),
            primary_key: vec!["id".to_owned()],
            estimated_rows: Some(10_000),
            estimated_bytes: Some(2_000_000),
            description: Some(format!("synthetic table {t}")),
            columns,
            foreign_keys: Vec::new(),
        });
    }
    tables
}

fn build_suggestions(
    tables: &[CatalogTableDto],
    target_count: usize,
) -> Vec<ReportedClassificationSuggestion> {
    let labels = [
        ClassificationLabel::Pii,
        ClassificationLabel::PhiDirect,
        ClassificationLabel::PhiQuasi,
        ClassificationLabel::Secret,
        ClassificationLabel::Confidential,
    ];
    let mut suggestions = Vec::with_capacity(target_count);
    for table in tables {
        let table_ref = format!("{}.{}", table.schema_name, table.table_name);
        for (idx, col) in table.columns.iter().skip(1).enumerate() {
            if suggestions.len() >= target_count {
                return suggestions;
            }
            let label = labels[idx % labels.len()];
            suggestions.push(ReportedClassificationSuggestion {
                table_ref: table_ref.clone(),
                column_name: col.name.clone(),
                suggested_label: label,
                detector: "pattern-profiler".to_owned(),
                score: 0.92,
                match_rate: Some(0.95),
                masked_samples: vec!["***".to_owned()],
            });
        }
    }
    suggestions
}

fn build_table_samples(
    tables: &[CatalogTableDto],
    rows_per_table: usize,
) -> Vec<ReportedTableSampleRows> {
    let mut samples = Vec::with_capacity(tables.len());
    for (t_idx, table) in tables.iter().enumerate() {
        let table_ref = format!("{}.{}", table.schema_name, table.table_name);
        let columns: Vec<String> = table.columns.iter().map(|c| c.name.clone()).collect();
        let mut masked_rows = Vec::with_capacity(rows_per_table);
        for r in 0..rows_per_table {
            let mut row = Vec::with_capacity(columns.len());
            for c in 0..columns.len() {
                let val = match c {
                    0 => format!("{}", t_idx * 1000 + r),
                    1 => format!("user{r}@example.invalid"),
                    2 => format!("900-00-{:04}", (t_idx + r) % 10_000),
                    3 => format!("555-010-{:04}", (t_idx + r) % 10_000),
                    4 => "1990-01-15".to_owned(),
                    _ => format!("synthetic-val-{t_idx}-{r}-{c}"),
                };
                row.push(Some(val));
            }
            masked_rows.push(row);
        }
        samples.push(ReportedTableSampleRows {
            table_ref,
            columns,
            masked_rows,
        });
    }
    samples
}

fn percentile_us(sorted_ns: &[u64], pct: usize) -> f64 {
    if sorted_ns.is_empty() {
        return 0.0;
    }
    let idx = ((sorted_ns.len() * pct) / 100).min(sorted_ns.len() - 1);
    sorted_ns[idx] as f64 / 1_000.0
}

async fn bench_case(label: &str, iterations: usize, concurrent_policy_approvals: bool) {
    let table_count = 200usize;
    let cols_per_table = 10usize;
    let suggestion_count = 500usize;
    let rows_per_table = MAX_PREVIEW_ROWS;

    let store = Arc::new(InMemoryStore::new());
    let (op, pipeline) = common::setup_bench_pipeline(
        &store,
        "s3://bucket/complete-discovery-contention",
        "companion pipeline for discovery contention benchmark",
    )
    .await;
    let steward = mk_user(&store, "disc-steward", vec![Role::DataSteward]).await;
    let approver = mk_user(&store, "disc-approver", vec![Role::Approver]).await;

    // Seed an active run with a leased partition for concurrent `heartbeat_partition` probes.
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
    let leased_part = store
        .lease_next_partition(
            LeasePartitionRequest {
                worker_id: "hb-worker".to_owned(),
                run_id: Some(run.id),
                lease_ttl_secs: Some(3600),
                default_memory_limit_bytes: None,
                effective_memory_ceiling_bytes: None,
                zone: None,
            },
            Timestamp::now(),
        )
        .await
        .expect("lease partition")
        .expect("partition leased");

    // Seed an initial snapshot and an approved policy referencing all tables so subsequent
    // discovery completions exercise full `compute_schema_drift` + suggestion hashing + masking.
    let initial_tables = build_wide_catalog(table_count, cols_per_table, 0);
    store
        .register_snapshot(
            pipeline.connection_id,
            "snap-initial.bak".to_owned(),
            Some("synthetic_db".to_owned()),
            None,
            initial_tables,
        )
        .await
        .expect("register initial snapshot");

    let policy = store
        .create_policy(
            &steward,
            CreatePolicyRequest {
                name: "wide-discovery-policy".to_owned(),
                description: "policy covering wide catalog".to_owned(),
                connection_id: pipeline.connection_id,
                sink_id: pipeline.sink_id,
                environment: PolicyEnvironment::LowerEnv,
                target_mode: TargetMode::Lake,
            },
        )
        .await
        .expect("create policy");
    let policy_tables: Vec<PolicyTableRule> = (0..table_count)
        .map(|t| PolicyTableRule {
            schema_name: "dbo".to_owned(),
            table_name: format!("synth_table_{t}"),
            mode: TableMode::DeIdentify,
            incremental: None,
            entity_type: None,
            entity_key_column: None,
            columns: vec![
                PolicyColumnRule {
                    column: "id".to_owned(),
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
                },
                PolicyColumnRule {
                    column: "ssn".to_owned(),
                    output_name: None,
                    classification: Some(ClassificationLabel::PhiDirect),
                    action: ColumnAction::Redact,
                    entity_type: None,
                    key_name: None,
                    transform_params: None,
                    preset_id: None,
                    comment: None,
                    fk_override: false,
                    locked_for_children: false,
                },
            ],
            rows: vec![],
            where_filter: None,
        })
        .collect();
    let pv = store
        .create_policy_version(
            &steward,
            policy.id,
            CreatePolicyVersionRequest {
                definition: PolicyDefinition {
                    tables: policy_tables.clone(),
                    subsetting: None,
                    virtual_foreign_keys: Vec::new(),
                },
                override_patch: None,
            },
        )
        .await
        .expect("create pv");
    store
        .submit_policy_version(&steward, policy.id, pv.version)
        .await
        .expect("submit pv");
    store
        .approve_policy_version(
            &approver,
            policy.id,
            pv.version,
            ApprovalDecisionRequest {
                comment: "approved".to_owned(),
            },
        )
        .await
        .expect("approve pv");

    // Prebuild discovery requests outside the timed window.
    let mut requests = Vec::with_capacity(iterations);
    for iter in 0..iterations {
        let mut tables = build_wide_catalog(table_count, cols_per_table, iter + 1);
        // Introduce drift on every iteration by adding a new column on a subset of tables.
        for (t_idx, table) in tables.iter_mut().enumerate().take(20) {
            table.columns.push(CatalogColumnDto {
                id: Uuid::new_v4(),
                ordinal: u32::try_from(cols_per_table).expect("ordinal"),
                name: format!("drift_col_{iter}_{t_idx}"),
                native_type: "nvarchar(64)".to_owned(),
                logical_type: "Utf8".to_owned(),
                nullable: true,
                is_primary_key: false,
                unsupported_reason: None,
                classification_label: None,
                description: None,
            });
        }
        let suggestions = build_suggestions(&tables, suggestion_count);
        let table_samples = build_table_samples(&tables, rows_per_table);
        requests.push(CompleteDiscoveryJobRequest {
            worker_id: format!("disc-worker-{iter}"),
            snapshot_key: format!("snap-iter-{iter}.bak"),
            database_name: Some("synthetic_db".to_owned()),
            backup_lsn: Some(format!("lsn-{iter}")),
            tables,
            suggestions,
            table_samples,
            json_schemas: Vec::new(),
        });
    }

    let stop = Arc::new(AtomicBool::new(false));
    let measuring = Arc::new(AtomicBool::new(false));

    // Concurrent `list_connections` readers.
    let mut list_handles = Vec::with_capacity(2);
    for _ in 0..2 {
        let st = Arc::clone(&store);
        let stop_flag = Arc::clone(&stop);
        let measure_flag = Arc::clone(&measuring);
        list_handles.push(tokio::spawn(async move {
            let mut samples_ns = Vec::with_capacity(4_096);
            while !stop_flag.load(Ordering::Relaxed) {
                let t = Instant::now();
                let conns = st.list_connections().await.expect("list_connections");
                assert!(!conns.is_empty());
                if measure_flag.load(Ordering::Relaxed) {
                    samples_ns.push(u64::try_from(t.elapsed().as_nanos()).unwrap_or(u64::MAX));
                }
                tokio::time::sleep(Duration::from_micros(500)).await;
            }
            samples_ns
        }));
    }

    // Concurrent `heartbeat_partition` writers.
    let hb_handle = {
        let st = Arc::clone(&store);
        let stop_flag = Arc::clone(&stop);
        let measure_flag = Arc::clone(&measuring);
        let part_id = leased_part.id;
        tokio::spawn(async move {
            let mut samples_ns = Vec::with_capacity(4_096);
            while !stop_flag.load(Ordering::Relaxed) {
                let t = Instant::now();
                st.heartbeat_partition(
                    part_id,
                    HeartbeatRequest {
                        worker_id: "hb-worker".to_owned(),
                        lease_ttl_secs: Some(3600),
                        checkpoint: None,
                    },
                    Timestamp::now(),
                )
                .await
                .expect("heartbeat_partition");
                if measure_flag.load(Ordering::Relaxed) {
                    samples_ns.push(u64::try_from(t.elapsed().as_nanos()).unwrap_or(u64::MAX));
                }
                tokio::time::sleep(Duration::from_micros(500)).await;
            }
            samples_ns
        })
    };

    // Optional concurrent policy-approval loop to exercise Phase 2 drift revalidation retries.
    let approval_handle = if concurrent_policy_approvals {
        let st = Arc::clone(&store);
        let stop_flag = Arc::clone(&stop);
        let steward_bg = steward.clone();
        let approver_bg = approver.clone();
        let policy_id = policy.id;
        let tables_bg = policy_tables;
        Some(tokio::spawn(async move {
            let mut approvals = 0usize;
            while !stop_flag.load(Ordering::Relaxed) {
                let pv = st
                    .create_policy_version(
                        &steward_bg,
                        policy_id,
                        CreatePolicyVersionRequest {
                            definition: PolicyDefinition {
                                tables: tables_bg.clone(),
                                subsetting: None,
                                virtual_foreign_keys: Vec::new(),
                            },
                            override_patch: None,
                        },
                    )
                    .await
                    .expect("create bg pv");
                st.submit_policy_version(&steward_bg, policy_id, pv.version)
                    .await
                    .expect("submit bg pv");
                st.approve_policy_version(
                    &approver_bg,
                    policy_id,
                    pv.version,
                    ApprovalDecisionRequest {
                        comment: "concurrent bench approval".to_owned(),
                    },
                )
                .await
                .expect("approve bg pv");
                approvals += 1;
                tokio::time::sleep(Duration::from_millis(2)).await;
            }
            approvals
        }))
    } else {
        None
    };

    tokio::time::sleep(Duration::from_millis(10)).await;
    measuring.store(true, Ordering::Relaxed);

    let mut complete_samples_ns = Vec::with_capacity(iterations);
    for (iter, req) in requests.into_iter().enumerate() {
        let job = store
            .enqueue_discovery_job(&op, pipeline.connection_id)
            .await
            .expect("enqueue discovery");
        let leased = store
            .lease_next_discovery_job(
                LeaseDiscoveryJobRequest {
                    worker_id: format!("disc-worker-{iter}"),
                    lease_ttl_secs: Some(3600),
                    zone: None,
                },
                Timestamp::now(),
            )
            .await
            .expect("lease discovery")
            .expect("leased discovery");
        assert_eq!(leased.job.id, job.id);

        let t = Instant::now();
        let resp = store
            .complete_discovery_job(&op, job.id, req)
            .await
            .expect("complete_discovery_job");
        complete_samples_ns.push(u64::try_from(t.elapsed().as_nanos()).unwrap_or(u64::MAX));
        assert_eq!(
            resp.job.tables_discovered,
            u32::try_from(table_count).expect("u32")
        );
        assert_eq!(
            resp.job.suggestions_registered,
            u32::try_from(suggestion_count).expect("u32")
        );
    }

    stop.store(true, Ordering::Relaxed);
    let mut list_samples_ns = Vec::new();
    for h in list_handles {
        list_samples_ns.extend(h.await.expect("list join"));
    }
    let mut hb_samples_ns = hb_handle.await.expect("hb join");
    let approvals = match approval_handle {
        Some(h) => h.await.expect("approval join"),
        None => 0,
    };

    complete_samples_ns.sort_unstable();
    list_samples_ns.sort_unstable();
    hb_samples_ns.sort_unstable();

    println!(
        "{label:<26} (tables={table_count}, cols={total_cols}, sugs={suggestion_count}, rows={rows_per_table}, approvals={approvals:>2}) | \
         complete: p50={comp_p50:>7.1}us p99={comp_p99:>7.1}us | \
         list_connections: n={list_n:>6} p50={list_p50:>6.1}us p99={list_p99:>7.1}us max={list_max:>7.1}us | \
         heartbeat: n={hb_n:>6} p50={hb_p50:>6.1}us p99={hb_p99:>7.1}us max={hb_max:>7.1}us",
        total_cols = table_count * cols_per_table,
        comp_p50 = percentile_us(&complete_samples_ns, 50),
        comp_p99 = percentile_us(&complete_samples_ns, 99),
        list_n = list_samples_ns.len(),
        list_p50 = percentile_us(&list_samples_ns, 50),
        list_p99 = percentile_us(&list_samples_ns, 99),
        list_max = percentile_us(&list_samples_ns, 100),
        hb_n = hb_samples_ns.len(),
        hb_p50 = percentile_us(&hb_samples_ns, 50),
        hb_p99 = percentile_us(&hb_samples_ns, 99),
        hb_max = percentile_us(&hb_samples_ns, 100),
    );
}

async fn run_benchmark() {
    bench_case("wide_discovery", 8, false).await;
    bench_case("wide_discovery_retry", 8, true).await;
}

fn main() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
        .enable_all()
        .build()
        .expect("tokio runtime");
    rt.block_on(run_benchmark());
}
