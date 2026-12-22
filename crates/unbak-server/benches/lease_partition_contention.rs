//! Concurrent `InMemoryStore::get_run` reader throughput and latency benchmark alongside
//! idle `lease_next_partition` worker polls (20 and 100 concurrent pollers).
//!
//! Run with:
//! `cargo bench -p unbak-server --bench lease_partition_contention`

#![forbid(unsafe_code)]
#![allow(clippy::expect_used, clippy::cast_precision_loss)]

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
    StartRunRequest, TargetMode,
};
use unbak_server::{
    AuthUser, InMemoryStore, MetadataStore, NewUser, hash_password_async, secret_string,
};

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
    AuthUser { profile }
}

async fn setup_bench_pipeline(store: &InMemoryStore) -> (AuthUser, Pipeline) {
    let steward = mk_user(store, "bench-steward", vec![Role::DataSteward]).await;
    let approver = mk_user(store, "bench-approver", vec![Role::Approver]).await;
    let op = mk_user(store, "bench-op", vec![Role::Operator]).await;

    let conn = store
        .create_connection(
            &op,
            CreateConnectionRequest {
                name: "bench-src".to_owned(),
                kind: "mssql-bak".to_owned(),
                config: json!({}),
                secret_id: None,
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
                object_store_url: Some("s3://bucket/lease-contention-bench".to_owned()),
            },
        )
        .await
        .expect("sink");
    let policy = store
        .create_policy(
            &steward,
            CreatePolicyRequest {
                name: "bench-policy".to_owned(),
                description: "lease_next_partition contention benchmark".to_owned(),
                connection_id: conn.id,
                sink_id: sink.id,
                environment: PolicyEnvironment::LowerEnv,
                target_mode: TargetMode::Lake,
            },
        )
        .await
        .expect("policy");
    let tables = vec![PolicyTableRule {
        schema_name: "dbo".to_owned(),
        table_name: "events".to_owned(),
        mode: unbak_server::models::TableMode::DeIdentify,
        entity_type: None,
        entity_key_column: None,
        columns: vec![PolicyColumnRule {
            column: "id".to_owned(),
            classification: Some(ClassificationLabel::Public),
            action: ColumnAction::Keep,
            entity_type: None,
            key_name: None,
            transform_params: None,
            preset_id: None,
        }],
        rows: vec![],
    }];
    let pv = store
        .create_policy_version(
            &steward,
            policy.id,
            CreatePolicyVersionRequest {
                definition: PolicyDefinition {
                    tables,
                    subsetting: None,
                },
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
                name: "bench-pipe".to_owned(),
                connection_id: conn.id,
                sink_id: sink.id,
                policy_id: policy.id,
                policy_version: pv.version,
                target_mode: TargetMode::Lake,
                drift_policy: None,
                schedule_cron: None,
                schedule_timezone: None,
            },
        )
        .await
        .expect("pipeline");
    (op, pipeline)
}

async fn run_benchmark() {
    let store = Arc::new(InMemoryStore::new());
    let (op, pipeline) = setup_bench_pipeline(&store).await;
    let run = store
        .start_run(
            &op,
            pipeline.id,
            StartRunRequest {
                snapshot_id: None,
                partition_count: Some(64),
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

fn main() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
        .enable_all()
        .build()
        .expect("tokio runtime");
    rt.block_on(run_benchmark());
}
