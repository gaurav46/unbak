//! Concurrent `InMemoryStore::get_run` metadata read and `lease_next_partition` latency benchmark
//! while active workers continuously push 200-entry partition log batches.
//!
//! Run with:
//! `cargo bench -p unbak-server --bench run_logs_contention`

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
    Pipeline, PolicyColumnRule, PolicyDefinition, PolicyEnvironment, PolicyTableRule,
    PushPartitionLogItem, PushPartitionLogsRequest, Role, RunLogLevel, StartRunRequest, TargetMode,
};
use unbak_server::store::MAX_RUN_LOG_BATCH_ENTRIES;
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
                object_store_url: Some("s3://bucket/run-logs-contention-bench".to_owned()),
            },
        )
        .await
        .expect("sink");
    let policy = store
        .create_policy(
            &steward,
            CreatePolicyRequest {
                name: "bench-policy".to_owned(),
                description: "run_logs contention benchmark".to_owned(),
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

fn build_synthetic_log_batch(worker_idx: usize, ts: Timestamp) -> Vec<PushPartitionLogItem> {
    (0..MAX_RUN_LOG_BATCH_ENTRIES)
        .map(|i| PushPartitionLogItem {
            timestamp: Some(ts),
            level: if i % 20 == 0 {
                RunLogLevel::Warn
            } else {
                RunLogLevel::Info
            },
            stage: format!("decode-stage-{worker_idx}"),
            message: format!(
                "processed batch {i} from postgres://synthetic_user:synthetic_pass@db.local:5432/app \
                 with Authorization: Bearer synthetic_tok_{i} api_key=synthetic_key_{i} \
                 and token unbak_pat_synthetic1234567890abcdef"
            ),
        })
        .collect()
}

fn print_latency_stats(label: &str, mut samples_ns: Vec<u64>, wall: Duration, extra: &str) {
    samples_ns.sort_unstable();
    let total = samples_ns.len();
    let p50_us = samples_ns[(total * 50) / 100] as f64 / 1_000.0;
    let p95_us = samples_ns[(total * 95) / 100] as f64 / 1_000.0;
    let p99_us = samples_ns[(total * 99) / 100] as f64 / 1_000.0;
    let max_us = samples_ns[total - 1] as f64 / 1_000.0;
    let ops_per_sec = total as f64 / wall.as_secs_f64();
    println!(
        "{label}: ops={total} wall={wall_ms:.1}ms throughput={ops_per_sec:.0}/s \
         p50={p50_us:.1}us p95={p95_us:.1}us p99={p99_us:.1}us max={max_us:.1}us {extra}",
        wall_ms = wall.as_secs_f64() * 1_000.0,
    );
}

async fn run_benchmark() {
    let store = Arc::new(InMemoryStore::new());
    let (op, pipeline) = setup_bench_pipeline(&store).await;
    let log_worker_count = 4usize;
    let lease_ops = 200usize;
    let total_partitions = log_worker_count + lease_ops;

    let run = store
        .start_run(
            &op,
            pipeline.id,
            StartRunRequest {
                snapshot_id: None,
                partition_count: Some(u32::try_from(total_partitions).expect("u32")),
            },
        )
        .await
        .expect("start run");

    let t0 = Timestamp::now();
    let mut leased_for_logs = Vec::with_capacity(log_worker_count);
    for i in 0..log_worker_count {
        let worker_id = format!("log-worker-{i}");
        let leased = store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: worker_id.clone(),
                    run_id: Some(run.id),
                    lease_ttl_secs: Some(3600),
                },
                t0,
            )
            .await
            .expect("lease")
            .expect("partition");
        leased_for_logs.push((worker_id, leased.id));
    }

    let stop = Arc::new(AtomicBool::new(false));
    let batches_pushed = Arc::new(AtomicU64::new(0));
    let mut shipper_handles = Vec::with_capacity(log_worker_count);
    for (idx, (worker_id, part_row_id)) in leased_for_logs.into_iter().enumerate() {
        let st = Arc::clone(&store);
        let stop_flag = Arc::clone(&stop);
        let counter = Arc::clone(&batches_pushed);
        let template_entries = build_synthetic_log_batch(idx, t0);
        shipper_handles.push(tokio::spawn(async move {
            while !stop_flag.load(Ordering::Relaxed) {
                let req = PushPartitionLogsRequest {
                    worker_id: worker_id.clone(),
                    entries: template_entries.clone(),
                };
                st.push_partition_logs(part_row_id, req, t0)
                    .await
                    .expect("push_partition_logs");
                counter.fetch_add(1, Ordering::Relaxed);
                tokio::time::sleep(Duration::from_millis(8)).await;
            }
        }));
    }

    // Let log shippers warm up before timing metadata operations.
    tokio::time::sleep(Duration::from_millis(40)).await;

    // 1. Measure concurrent `get_run` metadata read latency over a 400ms window.
    let reader_tasks = 4usize;
    let read_window = Duration::from_millis(400);
    let batches_before_reads = batches_pushed.load(Ordering::Relaxed);
    let started = Instant::now();
    let mut reader_handles = Vec::with_capacity(reader_tasks);
    for _ in 0..reader_tasks {
        let st = Arc::clone(&store);
        let rid = run.id;
        reader_handles.push(tokio::spawn(async move {
            let mut samples_ns = Vec::with_capacity(2_000);
            let deadline = Instant::now() + read_window;
            while Instant::now() < deadline {
                let t = Instant::now();
                let fetched = st.get_run(rid).await.expect("get_run");
                assert_eq!(fetched.partitions.len(), total_partitions);
                let elapsed_ns = u64::try_from(t.elapsed().as_nanos()).unwrap_or(u64::MAX);
                samples_ns.push(elapsed_ns);
                tokio::task::yield_now().await;
            }
            samples_ns
        }));
    }
    let mut read_samples = Vec::new();
    for h in reader_handles {
        read_samples.extend(h.await.expect("reader join"));
    }
    let read_wall = started.elapsed();
    let batches_during_reads = batches_pushed.load(Ordering::Relaxed) - batches_before_reads;
    print_latency_stats(
        "get_run (under 4x200-entry log shippers)",
        read_samples,
        read_wall,
        &format!("log_batches={batches_during_reads}"),
    );

    // 2. Measure concurrent `lease_next_partition` latency across 200 pending partitions.
    let lease_ts = t0 + SignedDuration::from_secs(5);
    let batches_before_leases = batches_pushed.load(Ordering::Relaxed);
    let lease_started = Instant::now();
    let mut lease_samples = Vec::with_capacity(lease_ops);
    for i in 0..lease_ops {
        let t = Instant::now();
        let leased = store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: format!("bench-leaser-{i}"),
                    run_id: Some(run.id),
                    lease_ttl_secs: Some(60),
                },
                lease_ts,
            )
            .await
            .expect("lease_next_partition");
        assert!(leased.is_some());
        let elapsed_ns = u64::try_from(t.elapsed().as_nanos()).unwrap_or(u64::MAX);
        lease_samples.push(elapsed_ns);
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
    let lease_wall = lease_started.elapsed();
    let batches_during_leases = batches_pushed.load(Ordering::Relaxed) - batches_before_leases;
    print_latency_stats(
        "lease_next_partition (under 4x200-entry log shippers)",
        lease_samples,
        lease_wall,
        &format!("log_batches={batches_during_leases}"),
    );

    stop.store(true, Ordering::Relaxed);
    for h in shipper_handles {
        h.await.expect("shipper join");
    }
}

fn main() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(8)
        .enable_all()
        .build()
        .expect("tokio runtime");
    rt.block_on(run_benchmark());
}
