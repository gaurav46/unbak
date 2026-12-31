//! `InMemoryStore::complete_partition` throughput and concurrent `get_run` p99 latency benchmark
//! across 64, 1,024, and 4,096 partitions.
//!
//! Run with:
//! `cargo bench -p unbak-server --bench complete_partition_contention`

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
    ApprovalDecisionRequest, ColumnAction, CompletePartitionRequest, CreateConnectionRequest,
    CreatePipelineRequest, CreatePolicyRequest, CreatePolicyVersionRequest, CreateSinkRequest,
    LeasePartitionRequest, PartitionWriteManifest, Pipeline, PolicyColumnRule, PolicyDefinition,
    PolicyEnvironment, PolicyTableRule, Role, StartRunRequest, TableMode, TargetMode,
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
    AuthUser::interactive(profile)
}

async fn setup_multi_table_pipeline(
    store: &InMemoryStore,
    op: &AuthUser,
    table_count: usize,
) -> Pipeline {
    let steward = mk_user(store, "bench-steward-multi", vec![Role::DataSteward]).await;
    let approver = mk_user(store, "bench-approver-multi", vec![Role::Approver]).await;

    let conn = store
        .create_connection(
            op,
            CreateConnectionRequest {
                name: "bench-src-multi".to_owned(),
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
            op,
            CreateSinkRequest {
                name: "bench-dst-multi".to_owned(),
                kind: "iceberg".to_owned(),
                config: json!({}),
                secret_id: None,
                ssh_tunnel_secret_id: None,
                object_store_url: Some("s3://bucket/complete-partition-multi".to_owned()),
                worker_zone: None,
            },
        )
        .await
        .expect("sink");
    let policy = store
        .create_policy(
            &steward,
            CreatePolicyRequest {
                name: "bench-policy-multi".to_owned(),
                description: "multi-table complete_partition benchmark".to_owned(),
                connection_id: conn.id,
                sink_id: sink.id,
                environment: PolicyEnvironment::LowerEnv,
                target_mode: TargetMode::Lake,
            },
        )
        .await
        .expect("policy");

    let tables = (0..table_count)
        .map(|idx| PolicyTableRule {
            schema_name: "dbo".to_owned(),
            table_name: format!("events_{idx}"),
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
    store
        .create_pipeline(
            op,
            CreatePipelineRequest {
                name: "bench-pipe-multi".to_owned(),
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
        .expect("pipeline")
}

fn percentile_us(sorted_ns: &[u64], pct: usize) -> f64 {
    if sorted_ns.is_empty() {
        return 0.0;
    }
    let idx = ((sorted_ns.len() * pct) / 100).min(sorted_ns.len() - 1);
    sorted_ns[idx] as f64 / 1_000.0
}

async fn bench_case(table_count: usize, partitions_per_table: u32) {
    let total_partitions = table_count * usize::try_from(partitions_per_table).expect("usize");
    let store = Arc::new(InMemoryStore::new());

    // Keep a separate small run for concurrent `get_run` readers so reader latency isolates
    // `StoreInner` write-lock contention from `complete_partition` rather than O(P) run cloning.
    let (small_op, small_pipeline) = common::setup_bench_pipeline(
        &store,
        "s3://bucket/complete-partition-reader-bench",
        "companion reader run",
    )
    .await;
    let reader_run = store
        .start_run(
            &small_op,
            small_pipeline.id,
            StartRunRequest {
                snapshot_id: None,
                partition_count: Some(8),
                selected_tables: None,
                diagnostic_logging: false,
                diagnostic_reason: None,
            },
        )
        .await
        .expect("start reader run");

    let (op, pipeline) = if table_count == 1 {
        (small_op, small_pipeline)
    } else {
        let pipe = setup_multi_table_pipeline(&store, &small_op, table_count).await;
        (small_op, pipe)
    };

    let run = store
        .start_run(
            &op,
            pipeline.id,
            StartRunRequest {
                snapshot_id: None,
                partition_count: Some(partitions_per_table),
                selected_tables: None,
                diagnostic_logging: false,
                diagnostic_reason: None,
            },
        )
        .await
        .expect("start run");
    assert_eq!(run.partitions.len(), total_partitions);

    let t0 = Timestamp::now();
    let mut leased_parts = Vec::with_capacity(total_partitions);
    for i in 0..total_partitions {
        let worker_id = format!("worker-{i}");
        let leased = store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: worker_id.clone(),
                    run_id: Some(run.id),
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
        leased_parts.push((leased.id, leased.partition_id, worker_id));
    }

    // Spawn concurrent `get_run` readers while workers complete all leased partitions.
    let reader_tasks = 4usize;
    let stop = Arc::new(AtomicBool::new(false));
    let mut reader_handles = Vec::with_capacity(reader_tasks);
    for _ in 0..reader_tasks {
        let st = Arc::clone(&store);
        let stop_flag = Arc::clone(&stop);
        let rid = reader_run.id;
        reader_handles.push(tokio::spawn(async move {
            let mut samples_ns = Vec::with_capacity(4_096);
            while !stop_flag.load(Ordering::Relaxed) {
                let t = Instant::now();
                let fetched = st.get_run(rid).await.expect("get_run");
                assert_eq!(fetched.partitions.len(), 8);
                let elapsed_ns = u64::try_from(t.elapsed().as_nanos()).unwrap_or(u64::MAX);
                samples_ns.push(elapsed_ns);
                tokio::task::yield_now().await;
            }
            samples_ns
        }));
    }

    tokio::time::sleep(Duration::from_millis(10)).await;

    let complete_started = Instant::now();
    let mut complete_samples_ns = Vec::with_capacity(total_partitions);
    for (part_row_id, partition_id, worker_id) in leased_parts {
        let req = CompletePartitionRequest {
            worker_id,
            write_manifest: PartitionWriteManifest {
                partition_id,
                rows_in: 1_000,
                rows_out: 1_000,
                bytes_written: 65_536,
                artifact_ids: vec!["part-0001.parquet".to_owned()],
                rows_rejected: 0,
                rejection_reasons: Default::default(),
                dead_letter_artifacts: Vec::new(),
            },
            lineage_edges: vec![],
            log_entries: Vec::new(),
        };
        let t = Instant::now();
        store
            .complete_partition(part_row_id, req)
            .await
            .expect("complete_partition");
        let elapsed_ns = u64::try_from(t.elapsed().as_nanos()).unwrap_or(u64::MAX);
        complete_samples_ns.push(elapsed_ns);
    }
    let complete_wall = complete_started.elapsed();

    stop.store(true, Ordering::Relaxed);
    let mut reader_samples_ns = Vec::new();
    for h in reader_handles {
        reader_samples_ns.extend(h.await.expect("reader join"));
    }

    complete_samples_ns.sort_unstable();
    reader_samples_ns.sort_unstable();

    let comp_throughput = total_partitions as f64 / complete_wall.as_secs_f64();
    let comp_p50 = percentile_us(&complete_samples_ns, 50);
    let comp_p99 = percentile_us(&complete_samples_ns, 99);
    let comp_max = percentile_us(&complete_samples_ns, 100);

    let read_p50 = percentile_us(&reader_samples_ns, 50);
    let read_p99 = percentile_us(&reader_samples_ns, 99);
    let read_max = percentile_us(&reader_samples_ns, 100);

    println!(
        "partitions={total_partitions:>4} (tables={table_count}x{partitions_per_table:<4}) \
         complete: wall={wall_ms:>7.2}ms throughput={comp_throughput:>9.0}/s p50={comp_p50:>6.1}us p99={comp_p99:>7.1}us max={comp_max:>7.1}us | \
         get_run: reads={reads:>6} p50={read_p50:>6.1}us p99={read_p99:>7.1}us max={read_max:>7.1}us",
        wall_ms = complete_wall.as_secs_f64() * 1_000.0,
        reads = reader_samples_ns.len(),
    );
}

async fn run_benchmark() {
    for (tables, per_table) in [(1usize, 64u32), (1usize, 1_024u32), (4usize, 1_024u32)] {
        bench_case(tables, per_table).await;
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
