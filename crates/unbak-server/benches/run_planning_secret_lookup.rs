//! Benchmark for `StoreInner::plan_and_index_run_partitions`, `InMemoryStore::start_run`, and
//! concurrent `heartbeat_partition` wait latency under large masked schemas and high stored secret
//! counts.
//!
//! Run with:
//! `cargo bench -p unbak-server --bench run_planning_secret_lookup`

#![forbid(unsafe_code)]
#![expect(clippy::expect_used, clippy::cast_precision_loss)]

use std::hint::black_box;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use jiff::{SignedDuration, Timestamp};
use serde_json::json;
use unbak_core::ClassificationLabel;
use unbak_server::models::{
    ApprovalDecisionRequest, ColumnAction, CreateConnectionRequest, CreatePipelineRequest,
    CreatePolicyRequest, CreatePolicyVersionRequest, CreateSinkRequest, HeartbeatRequest,
    LeasePartitionRequest, Pipeline, PolicyColumnRule, PolicyDefinition, PolicyEnvironment,
    PolicyTableRule, Role, StartRunRequest, TableMode, TargetMode,
};
use unbak_server::{
    AuthUser, InMemoryStore, MetadataStore, NewUser, hash_password_async, secret_string,
};

const NUM_TABLES: usize = 200;
const KEYED_COLS_PER_TABLE: usize = 5; // 200 * 5 = 1,000 keyed columns
const DISTINCT_KEYS: usize = 20;

async fn mk_user(store: &InMemoryStore, username: &str, roles: Vec<Role>) -> AuthUser {
    let pw = secret_string("synthetic-bench-pw");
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

async fn setup_large_masked_pipeline(
    store: &InMemoryStore,
    entry_count: usize,
) -> (AuthUser, Pipeline) {
    let steward = mk_user(store, "bench-steward", vec![Role::DataSteward]).await;
    let approver = mk_user(store, "bench-approver", vec![Role::Approver]).await;
    let op = mk_user(store, "bench-op", vec![Role::Operator]).await;

    // Seed stored secrets, placing the referenced key names near the end so a linear scan
    // visits the full secret catalog.
    let filler_count = entry_count.saturating_sub(DISTINCT_KEYS);
    for i in 0..filler_count {
        store
            .seed_prewrapped_secret(format!("filler-secret-{i:05}"), "hmac_key".to_owned(), 1)
            .expect("seed filler secret");
    }
    for k in 0..DISTINCT_KEYS {
        let version = u32::try_from((k % 5) + 1).expect("version");
        store
            .seed_prewrapped_secret(format!("mask-key-{k:02}"), "hmac_key".to_owned(), version)
            .expect("seed active secret");
    }

    let conn = store
        .create_connection(
            &op,
            CreateConnectionRequest {
                name: "bench-src".to_owned(),
                kind: "mssql-bak".to_owned(),
                config: json!({}),
                secret_id: None,
                ssh_tunnel_secret_id: None,
                worker_zone: None,
            },
        )
        .await
        .expect("conn");
    let sink = store
        .create_sink(
            &op,
            CreateSinkRequest {
                name: "bench-dst".to_owned(),
                kind: "iceberg".to_owned(),
                config: json!({}),
                secret_id: None,
                ssh_tunnel_secret_id: None,
                object_store_url: Some("s3://bucket/secret-lookup-bench".to_owned()),
                worker_zone: None,
            },
        )
        .await
        .expect("sink");
    let policy = store
        .create_policy(
            &steward,
            CreatePolicyRequest {
                name: "bench-large-masked-policy".to_owned(),
                description: "Large masked schema secret lookup benchmark".to_owned(),
                connection_id: conn.id,
                sink_id: sink.id,
                environment: PolicyEnvironment::LowerEnv,
                target_mode: TargetMode::Lake,
            },
        )
        .await
        .expect("policy");

    let mut tables = Vec::with_capacity(NUM_TABLES);
    for t in 0..NUM_TABLES {
        let mut columns = Vec::with_capacity(KEYED_COLS_PER_TABLE + 1);
        columns.push(PolicyColumnRule {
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
        });
        for c in 0..KEYED_COLS_PER_TABLE {
            let key_idx = (t * KEYED_COLS_PER_TABLE + c) % DISTINCT_KEYS;
            columns.push(PolicyColumnRule {
                column: format!("pii_col_{c}"),
                output_name: None,
                classification: Some(ClassificationLabel::Pii),
                action: ColumnAction::Tokenize,
                entity_type: None,
                key_name: Some(format!("mask-key-{key_idx:02}")),
                transform_params: None,
                preset_id: None,
                comment: None,
                fk_override: false,
                locked_for_children: false,
            });
        }
        tables.push(PolicyTableRule {
            schema_name: "dbo".to_owned(),
            table_name: format!("table_{t:03}"),
            mode: TableMode::DeIdentify,
            incremental: None,
            entity_type: None,
            entity_key_column: None,
            columns,
            rows: vec![],
            where_filter: None,
        });
    }

    let pv = store
        .create_policy_version(
            &steward,
            policy.id,
            CreatePolicyVersionRequest {
                definition: PolicyDefinition {
                    tables,
                    subsetting: None,
                    virtual_foreign_keys: Vec::new(),
                },
                override_patch: None,
            },
        )
        .await
        .expect("pv");
    store
        .submit_policy_version(&steward, policy.id, pv.version)
        .await
        .expect("submit");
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
        .expect("approve");
    let pipeline = store
        .create_pipeline(
            &op,
            CreatePipelineRequest {
                name: "bench-large-masked-pipe".to_owned(),
                connection_id: conn.id,
                sink_id: sink.id,
                policy_id: policy.id,
                policy_version: pv.version,
                target_mode: TargetMode::Lake,
                drift_policy: None,
                pre_run_freshness_check_enabled: None,
                pre_run_freshness_limit_secs: None,
                backfill_new_columns: false,
                schedule_cron: None,
                schedule_timezone: None,
                schedules: None,
                post_job_scripts: Vec::new(),
                retry_max_attempts: None,
                retry_initial_delay_secs: None,
                retry_max_delay_secs: None,
                retry_backoff_multiplier: None,
                max_concurrent_partitions: None,
                run_timeout_secs: None,
                partition_timeout_secs: None,
                stall_timeout_secs: None,
                memory_limit_bytes: None,
                destination_namespace_mode: None,
                destination_namespace_format: None,
                destination_table_prefix: None,
                include_destination_metadata_columns: false,
                dead_letter_policy: None,
                tag_ids: Vec::new(),
                worker_zone: None,
            },
        )
        .await
        .expect("pipeline");

    (op, pipeline)
}

fn percentile_us(sorted_ns: &[u64], pct: usize) -> f64 {
    if sorted_ns.is_empty() {
        return 0.0;
    }
    let idx = ((sorted_ns.len() - 1) * pct) / 100;
    sorted_ns[idx] as f64 / 1_000.0
}

async fn bench_plan_scaling() {
    let iters = 30usize;
    for entry_count in [50usize, 500usize, 5_000usize] {
        let store = InMemoryStore::new();
        let (_op, pipeline) = setup_large_masked_pipeline(&store, entry_count).await;

        // Warm up.
        let (parts, keys) = store
            .bench_plan_run_partitions(pipeline.id, 1)
            .expect("warmup plan");
        assert_eq!(parts, NUM_TABLES);
        assert_eq!(keys.len(), DISTINCT_KEYS);

        let mut samples_ns = Vec::with_capacity(iters);
        for _ in 0..iters {
            let t0 = Instant::now();
            let res = store
                .bench_plan_run_partitions(pipeline.id, 1)
                .expect("plan");
            let elapsed_ns = u64::try_from(t0.elapsed().as_nanos()).unwrap_or(u64::MAX);
            black_box(res);
            samples_ns.push(elapsed_ns);
        }
        samples_ns.sort_unstable();
        let mean_us =
            (samples_ns.iter().copied().sum::<u64>() as f64 / samples_ns.len() as f64) / 1_000.0;
        println!(
            "plan_and_index_run_partitions entries={entry_count:>5} tables={NUM_TABLES} keyed_cols={} distinct_keys={DISTINCT_KEYS} iters={iters} mean={mean_us:.1}us p50={:.1}us p95={:.1}us p99={:.1}us",
            NUM_TABLES * KEYED_COLS_PER_TABLE,
            percentile_us(&samples_ns, 50),
            percentile_us(&samples_ns, 95),
            percentile_us(&samples_ns, 99),
        );
    }
}

async fn bench_start_run_and_heartbeat_contention() {
    let entry_count = 5_000usize;
    let store = Arc::new(InMemoryStore::new());
    let (op, pipeline) = setup_large_masked_pipeline(&store, entry_count).await;

    // Seed an active run and lease one partition so a worker can continuously heartbeat it.
    let initial_run = store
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
        .expect("initial start_run");
    assert_eq!(initial_run.key_versions.len(), DISTINCT_KEYS);

    let t0 = Timestamp::now();
    let leased = store
        .lease_next_partition(
            LeasePartitionRequest {
                worker_id: "bench-worker-0".to_owned(),
                run_id: Some(initial_run.id),
                lease_ttl_secs: Some(3600),
                default_memory_limit_bytes: None,
                effective_memory_ceiling_bytes: None,
                zone: None,
            },
            t0,
        )
        .await
        .expect("lease")
        .expect("leased partition");
    let partition_row_id = leased.id;

    // Measure standalone `start_run` latency on the 5,000-secret workload.
    let start_iters = 10usize;
    let mut start_samples_ns = Vec::with_capacity(start_iters);
    for _ in 0..start_iters {
        let t = Instant::now();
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
            .expect("start_run");
        let elapsed_ns = u64::try_from(t.elapsed().as_nanos()).unwrap_or(u64::MAX);
        assert_eq!(run.key_versions.len(), DISTINCT_KEYS);
        start_samples_ns.push(elapsed_ns);
    }
    start_samples_ns.sort_unstable();
    let start_mean_us = (start_samples_ns.iter().copied().sum::<u64>() as f64
        / start_samples_ns.len() as f64)
        / 1_000.0;
    println!(
        "start_run entries={entry_count:>5} tables={NUM_TABLES} keyed_cols={} iters={start_iters} mean={start_mean_us:.1}us p50={:.1}us p95={:.1}us p99={:.1}us",
        NUM_TABLES * KEYED_COLS_PER_TABLE,
        percentile_us(&start_samples_ns, 50),
        percentile_us(&start_samples_ns, 95),
        percentile_us(&start_samples_ns, 99),
    );

    // Measure concurrent `heartbeat_partition` wait latency while background planning holds the
    // exclusive write lock repeatedly (simulating manual/scheduled run bursts).
    let stop = Arc::new(AtomicBool::new(false));
    let planner_store = Arc::clone(&store);
    let planner_stop = Arc::clone(&stop);
    let planner_pipeline_id = pipeline.id;
    let planner_handle = tokio::spawn(async move {
        let mut count = 0u64;
        while !planner_stop.load(Ordering::Relaxed) {
            let res = planner_store
                .bench_plan_run_partitions(planner_pipeline_id, 1)
                .expect("concurrent plan");
            black_box(res);
            count += 1;
            tokio::task::yield_now().await;
        }
        count
    });

    tokio::time::sleep(Duration::from_millis(10)).await;

    let hb_iters = 200usize;
    let mut hb_samples_ns = Vec::with_capacity(hb_iters);
    let hb_ts = t0 + SignedDuration::from_secs(5);
    for _ in 0..hb_iters {
        let t = Instant::now();
        let updated = store
            .heartbeat_partition(
                partition_row_id,
                HeartbeatRequest {
                    worker_id: "bench-worker-0".to_owned(),
                    lease_ttl_secs: Some(3600),
                    checkpoint: None,
                },
                hb_ts,
            )
            .await
            .expect("heartbeat_partition");
        let elapsed_ns = u64::try_from(t.elapsed().as_nanos()).unwrap_or(u64::MAX);
        black_box(updated);
        hb_samples_ns.push(elapsed_ns);
    }

    stop.store(true, Ordering::Relaxed);
    let plans_completed = planner_handle.await.expect("planner join");

    hb_samples_ns.sort_unstable();
    let hb_mean_us =
        (hb_samples_ns.iter().copied().sum::<u64>() as f64 / hb_samples_ns.len() as f64) / 1_000.0;
    let hb_max_us = *hb_samples_ns.last().unwrap_or(&0) as f64 / 1_000.0;
    println!(
        "heartbeat_partition_under_plan_contention entries={entry_count:>5} heartbeats={hb_iters} concurrent_plans={plans_completed} mean={hb_mean_us:.1}us p50={:.1}us p95={:.1}us p99={:.1}us max={hb_max_us:.1}us",
        percentile_us(&hb_samples_ns, 50),
        percentile_us(&hb_samples_ns, 95),
        percentile_us(&hb_samples_ns, 99),
    );
}

fn main() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
        .enable_all()
        .build()
        .expect("tokio runtime");
    rt.block_on(async {
        bench_plan_scaling().await;
        bench_start_run_and_heartbeat_contention().await;
    });
}
