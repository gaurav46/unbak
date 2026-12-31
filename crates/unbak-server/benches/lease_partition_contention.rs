//! Concurrent `InMemoryStore::get_run` reader throughput and latency benchmark alongside
//! idle `lease_next_partition` worker polls (20 and 100 concurrent pollers).
//!
//! Run with:
//! `cargo bench -p unbak-server --bench lease_partition_contention`

#![forbid(unsafe_code)]
#![expect(clippy::expect_used, clippy::cast_precision_loss)]

mod common;

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};

use jiff::{SignedDuration, Timestamp};
use serde_json::json;
use unbak_core::ClassificationLabel;
use unbak_server::models::{
    ApprovalDecisionRequest, ColumnAction, CreateConnectionRequest, CreatePipelineRequest,
    CreatePolicyRequest, CreatePolicyVersionRequest, CreateSinkRequest, LeasePartitionRequest,
    Pipeline, PolicyColumnRule, PolicyDefinition, PolicyEnvironment, PolicyTableRule, Role,
    StartRunRequest, TableMode, TargetMode,
};
use unbak_server::{
    AuthUser, InMemoryStore, MetadataStore, NewUser, hash_password_async, secret_string,
};

async fn run_benchmark() {
    let store = Arc::new(InMemoryStore::new());
    let (op, pipeline) = common::setup_bench_pipeline(
        &store,
        "s3://bucket/lease-contention-bench",
        "lease_next_partition contention benchmark",
    )
    .await;
    let run = store
        .start_run(
            &op,
            pipeline.id,
            StartRunRequest {
                snapshot_id: None,
                partition_count: Some(64),
                selected_tables: None,
                diagnostic_logging: false,
                diagnostic_reason: None,
            },
        )
        .await
        .expect("start run");

    let t0 = Timestamp::now();
    // Lease every partition with a long TTL so subsequent worker polls are idle.
    for i in 0..64 {
        let leased = store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: format!("worker-{i}"),
                    run_id: Some(run.id),
                    lease_ttl_secs: Some(3600),
                    default_memory_limit_bytes: None,
                    effective_memory_ceiling_bytes: None,
                    zone: None,
                },
                t0,
            )
            .await
            .expect("lease");
        assert!(leased.is_some());
    }

    let reader_tasks = 8usize;
    let reads_per_reader = 2_000usize;
    let poll_ts = t0 + SignedDuration::from_secs(5);

    for poller_count in [20usize, 100usize] {
        let stop = Arc::new(AtomicBool::new(false));
        let idle_polls = Arc::new(AtomicU64::new(0));
        let mut poller_handles = Vec::with_capacity(poller_count);
        for i in 0..poller_count {
            let st = Arc::clone(&store);
            let stop_flag = Arc::clone(&stop);
            let polls = Arc::clone(&idle_polls);
            let worker_id = format!("idle-poller-{i}");
            poller_handles.push(tokio::spawn(async move {
                while !stop_flag.load(Ordering::Relaxed) {
                    let res = st
                        .lease_next_partition(
                            LeasePartitionRequest {
                                worker_id: worker_id.clone(),
                                run_id: None,
                                lease_ttl_secs: Some(60),
                                default_memory_limit_bytes: None,
                                effective_memory_ceiling_bytes: None,
                                zone: None,
                            },
                            poll_ts,
                        )
                        .await
                        .expect("idle poll");
                    assert!(res.is_none());
                    polls.fetch_add(1, Ordering::Relaxed);
                    tokio::task::yield_now().await;
                }
            }));
        }

        // Let pollers warm up briefly before timing readers.
        tokio::time::sleep(Duration::from_millis(20)).await;

        let started = Instant::now();
        let mut reader_handles = Vec::with_capacity(reader_tasks);
        for _ in 0..reader_tasks {
            let st = Arc::clone(&store);
            let rid = run.id;
            reader_handles.push(tokio::spawn(async move {
                let mut samples_ns = Vec::with_capacity(reads_per_reader);
                for _ in 0..reads_per_reader {
                    let t = Instant::now();
                    let fetched = st.get_run(rid).await.expect("get_run");
                    assert_eq!(fetched.partitions.len(), 64);
                    let elapsed_ns = u64::try_from(t.elapsed().as_nanos()).unwrap_or(u64::MAX);
                    samples_ns.push(elapsed_ns);
                }
                samples_ns
            }));
        }

        let mut all_samples_ns = Vec::with_capacity(reader_tasks * reads_per_reader);
        for h in reader_handles {
            all_samples_ns.extend(h.await.expect("reader join"));
        }
        let wall = started.elapsed();

        stop.store(true, Ordering::Relaxed);
        for h in poller_handles {
            h.await.expect("poller join");
        }

        all_samples_ns.sort_unstable();
        let total_reads = all_samples_ns.len();
        let p50_us = all_samples_ns[(total_reads * 50) / 100] as f64 / 1_000.0;
        let p95_us = all_samples_ns[(total_reads * 95) / 100] as f64 / 1_000.0;
        let p99_us = all_samples_ns[(total_reads * 99) / 100] as f64 / 1_000.0;
        let max_us = *all_samples_ns.last().unwrap_or(&0) as f64 / 1_000.0;
        let throughput = total_reads as f64 / wall.as_secs_f64();
        let polls = idle_polls.load(Ordering::Relaxed);

        println!(
            "pollers={poller_count:>3} reads={total_reads} wall_ms={:.2} throughput={throughput:.0} reads/s p50={p50_us:.1}us p95={p95_us:.1}us p99={p99_us:.1}us max={max_us:.1}us idle_polls={polls}",
            wall.as_secs_f64() * 1_000.0
        );
    }
}

fn create_pipeline_req(
    name: &str,
    connection_id: uuid::Uuid,
    sink_id: uuid::Uuid,
    policy_id: uuid::Uuid,
    policy_version: u32,
    max_concurrent_partitions: Option<u32>,
) -> CreatePipelineRequest {
    CreatePipelineRequest {
        name: name.to_owned(),
        connection_id,
        sink_id,
        policy_id,
        policy_version,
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
        max_concurrent_partitions,
        run_timeout_secs: None,
        partition_timeout_secs: None,
        stall_timeout_secs: None,
        destination_namespace_mode: None,
        destination_namespace_format: None,
        destination_table_prefix: None,
        include_destination_metadata_columns: false,
        dead_letter_policy: None,
        tag_ids: Vec::new(),
        memory_limit_bytes: None,
        worker_zone: None,
    }
}

async fn mk_bench_user(
    store: &InMemoryStore,
    username: &str,
    roles: Vec<Role>,
    password_hash: String,
) -> AuthUser {
    let profile = store
        .create_user(NewUser {
            username: username.to_owned(),
            display_name: username.to_owned(),
            password_hash,
            roles,
        })
        .await
        .expect("create user");
    AuthUser::interactive(profile)
}

async fn setup_capped_and_uncapped_pipelines(
    store: &InMemoryStore,
) -> (AuthUser, Pipeline, Pipeline) {
    let pw = secret_string("synthetic-bench-pw");
    let hash = hash_password_async(pw).await.expect("hash");
    let steward = mk_bench_user(store, "cap-steward", vec![Role::DataSteward], hash.clone()).await;
    let approver = mk_bench_user(store, "cap-approver", vec![Role::Approver], hash.clone()).await;
    let op = mk_bench_user(store, "cap-op", vec![Role::Operator], hash).await;

    let conn = store
        .create_connection(
            &op,
            CreateConnectionRequest {
                name: "cap-src".to_owned(),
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
                name: "cap-dst".to_owned(),
                kind: "iceberg".to_owned(),
                config: json!({}),
                secret_id: None,
                ssh_tunnel_secret_id: None,
                object_store_url: Some("s3://bucket/capped-contention-bench".to_owned()),
                worker_zone: None,
            },
        )
        .await
        .expect("sink");
    let policy = store
        .create_policy(
            &steward,
            CreatePolicyRequest {
                name: "cap-policy".to_owned(),
                description: "capped pipeline 10k partition contention benchmark".to_owned(),
                connection_id: conn.id,
                sink_id: sink.id,
                environment: PolicyEnvironment::LowerEnv,
                target_mode: TargetMode::Lake,
            },
        )
        .await
        .expect("policy");
    // 10 tables * 1,000 partitions/table = 10,000 partitions for the capped pipeline run.
    let tables: Vec<PolicyTableRule> = (0..10)
        .map(|i| PolicyTableRule {
            schema_name: "dbo".to_owned(),
            table_name: format!("events_{i}"),
            mode: TableMode::DeIdentify,
            incremental: None,
            entity_type: None,
            entity_key_column: None,
            columns: vec![PolicyColumnRule {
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
            }],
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

    let capped_pipe = store
        .create_pipeline(
            &op,
            create_pipeline_req(
                "capped-10k-pipe",
                conn.id,
                sink.id,
                policy.id,
                pv.version,
                Some(8),
            ),
        )
        .await
        .expect("capped pipeline");
    let uncapped_pipe = store
        .create_pipeline(
            &op,
            create_pipeline_req(
                "uncapped-pipe",
                conn.id,
                sink.id,
                policy.id,
                pv.version,
                None,
            ),
        )
        .await
        .expect("uncapped pipeline");
    (op, capped_pipe, uncapped_pipe)
}

async fn run_capped_pipeline_benchmark() {
    let store = Arc::new(InMemoryStore::new());
    let (op, capped_pipe, uncapped_pipe) = setup_capped_and_uncapped_pipelines(&store).await;

    let capped_run = store
        .start_run(
            &op,
            capped_pipe.id,
            StartRunRequest {
                snapshot_id: None,
                partition_count: Some(1_000),
                selected_tables: None,
                diagnostic_logging: false,
                diagnostic_reason: None,
            },
        )
        .await
        .expect("start capped run");
    assert_eq!(capped_run.partitions.len(), 10_000);

    let uncapped_run = store
        .start_run(
            &op,
            uncapped_pipe.id,
            StartRunRequest {
                snapshot_id: None,
                partition_count: Some(64),
                selected_tables: Some(vec!["dbo.events_0".to_owned()]),
                diagnostic_logging: false,
                diagnostic_reason: None,
            },
        )
        .await
        .expect("start uncapped run");
    assert_eq!(uncapped_run.partitions.len(), 64);

    let t0 = Timestamp::now();
    // Fill capped pipeline to its concurrency cap (8 active leases, 9,992 queued).
    for i in 0..8 {
        let leased = store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: format!("cap-worker-{i}"),
                    run_id: Some(capped_run.id),
                    lease_ttl_secs: Some(3600),
                    default_memory_limit_bytes: None,
                    effective_memory_ceiling_bytes: None,
                    zone: None,
                },
                t0,
            )
            .await
            .expect("lease capped");
        assert!(leased.is_some());
    }

    // Measure unified lease_next_partition latency while capped pipeline has 9,992 queued
    // partitions and the uncapped pipeline has 64 ready partitions.
    let poll_ts = t0 + SignedDuration::from_secs(5);
    let mut lease_samples_ns = Vec::with_capacity(64);
    for i in 0..64 {
        let t = Instant::now();
        let leased = store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: format!("uncap-worker-{i}"),
                    run_id: None,
                    lease_ttl_secs: Some(3600),
                    default_memory_limit_bytes: None,
                    effective_memory_ceiling_bytes: None,
                    zone: None,
                },
                poll_ts,
            )
            .await
            .expect("lease uncapped")
            .expect("expected uncapped partition");
        let elapsed_ns = u64::try_from(t.elapsed().as_nanos()).unwrap_or(u64::MAX);
        assert_eq!(leased.run_id, uncapped_run.id);
        lease_samples_ns.push(elapsed_ns);
    }
    lease_samples_ns.sort_unstable();
    let lease_p50_us = lease_samples_ns[32] as f64 / 1_000.0;
    let lease_p99_us = lease_samples_ns[63] as f64 / 1_000.0;
    println!(
        "capped_10k_skip_to_uncapped leases=64 p50={lease_p50_us:.1}us p99={lease_p99_us:.1}us"
    );

    // Now all uncapped partitions are leased and capped pipeline is at cap with 9,992 pending.
    // Measure concurrent get_run throughput/latency alongside 20 unified pollers.
    let reader_tasks = 8usize;
    let reads_per_reader = 2_000usize;
    let poller_count = 20usize;
    let stop = Arc::new(AtomicBool::new(false));
    let idle_polls = Arc::new(AtomicU64::new(0));
    let mut poller_handles = Vec::with_capacity(poller_count);
    for i in 0..poller_count {
        let st = Arc::clone(&store);
        let stop_flag = Arc::clone(&stop);
        let polls = Arc::clone(&idle_polls);
        let worker_id = format!("cap-idle-poller-{i}");
        poller_handles.push(tokio::spawn(async move {
            while !stop_flag.load(Ordering::Relaxed) {
                let res = st
                    .lease_next_partition(
                        LeasePartitionRequest {
                            worker_id: worker_id.clone(),
                            run_id: None,
                            lease_ttl_secs: Some(60),
                            default_memory_limit_bytes: None,
                            effective_memory_ceiling_bytes: None,
                            zone: None,
                        },
                        poll_ts,
                    )
                    .await
                    .expect("capped idle poll");
                assert!(res.is_none());
                polls.fetch_add(1, Ordering::Relaxed);
                tokio::task::yield_now().await;
            }
        }));
    }

    tokio::time::sleep(Duration::from_millis(20)).await;

    let started = Instant::now();
    let mut reader_handles = Vec::with_capacity(reader_tasks);
    for _ in 0..reader_tasks {
        let st = Arc::clone(&store);
        let rid = uncapped_run.id;
        reader_handles.push(tokio::spawn(async move {
            let mut samples_ns = Vec::with_capacity(reads_per_reader);
            for _ in 0..reads_per_reader {
                let t = Instant::now();
                let fetched = st.get_run(rid).await.expect("get_run");
                assert_eq!(fetched.partitions.len(), 64);
                let elapsed_ns = u64::try_from(t.elapsed().as_nanos()).unwrap_or(u64::MAX);
                samples_ns.push(elapsed_ns);
            }
            samples_ns
        }));
    }

    let mut all_samples_ns = Vec::with_capacity(reader_tasks * reads_per_reader);
    for h in reader_handles {
        all_samples_ns.extend(h.await.expect("reader join"));
    }
    let wall = started.elapsed();

    stop.store(true, Ordering::Relaxed);
    for h in poller_handles {
        h.await.expect("poller join");
    }

    all_samples_ns.sort_unstable();
    let total_reads = all_samples_ns.len();
    let p50_us = all_samples_ns[(total_reads * 50) / 100] as f64 / 1_000.0;
    let p95_us = all_samples_ns[(total_reads * 95) / 100] as f64 / 1_000.0;
    let p99_us = all_samples_ns[(total_reads * 99) / 100] as f64 / 1_000.0;
    let max_us = *all_samples_ns.last().unwrap_or(&0) as f64 / 1_000.0;
    let throughput = total_reads as f64 / wall.as_secs_f64();
    let polls = idle_polls.load(Ordering::Relaxed);

    println!(
        "capped_10k_contention pollers={poller_count:>3} reads={total_reads} wall_ms={:.2} throughput={throughput:.0} reads/s p50={p50_us:.1}us p95={p95_us:.1}us p99={p99_us:.1}us max={max_us:.1}us idle_polls={polls}",
        wall.as_secs_f64() * 1_000.0
    );
}

fn main() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
        .enable_all()
        .build()
        .expect("tokio runtime");
    rt.block_on(async {
        run_benchmark().await;
        run_capped_pipeline_benchmark().await;
    });
}
