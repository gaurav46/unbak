//! Before-and-after benchmark harness measuring wall-clock duration and HTTP POST count
//! for draining 100 (or `UNBAK_BENCH_PARTITIONS`) partitions against a local `unbak-server`
//! with 5 ms simulated RTT:
//! - Legacy waterfall (7 HTTP POSTs/partition: probe lease, discovery lease, partition lease,
//!   immediate heartbeat, startup log flush, completion log flush, complete).
//! - Unified work-claim + inline completion logs (2 HTTP POSTs/partition: `POST /api/worker/work/lease`
//!   and `POST /api/worker/partitions/{id}/complete`).

#![forbid(unsafe_code)]
#![expect(clippy::expect_used)]

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use axum::extract::Request;
use axum::middleware::{self, Next};
use axum::response::Response;
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;
use unbak_core::{Sensitive, Zeroizing};
use unbak_server::auth::AuthUser;
use unbak_server::models::{
    ApprovalDecisionRequest, CompletePartitionRequest, CreateConnectionRequest,
    CreatePipelineRequest, CreatePolicyRequest, CreatePolicyVersionRequest, CreateSinkRequest,
    HeartbeatRequest, LeaseDiscoveryJobRequest, LeasePartitionRequest, LeaseProbeJobRequest,
    PartitionWriteManifest, PolicyDefinition, PolicyEnvironment, PushPartitionLogItem,
    PushPartitionLogsRequest, Role, RunLogLevel, StartRunRequest, TargetMode,
};
use unbak_server::{
    AppState, InMemoryStore, MetadataStore, NewUser, build_router, hash_password_async,
    secret_string,
};
use unbak_worker::{HttpLeaseClient, WorkerConfig, WorkerRunner};
use uuid::Uuid;

const SIMULATED_RTT: Duration = Duration::from_millis(5);
const PARTITION_COUNT: u32 = 100;

async fn setup_run(store: &InMemoryStore, partitions: u32) -> (Uuid, String) {
    let password = format!("bench-pw-{}!Aa1", Uuid::new_v4());
    let password_hash = hash_password_async(secret_string(&password))
        .await
        .expect("hash password");
    let worker_profile = store
        .create_user(NewUser {
            username: "bench.worker".to_owned(),
            display_name: "Bench Worker".to_owned(),
            password_hash,
            roles: vec![Role::Operator, Role::DataSteward],
        })
        .await
        .expect("create worker user");
    store
        .mark_service_account(worker_profile.id)
        .await
        .expect("mark bench worker service account");
    let approver_pw = format!("bench-ap-{}!Aa1", Uuid::new_v4());
    let approver_hash = hash_password_async(secret_string(&approver_pw))
        .await
        .expect("hash approver password");
    let approver_profile = store
        .create_user(NewUser {
            username: "bench.approver".to_owned(),
            display_name: "Bench Approver".to_owned(),
            password_hash: approver_hash,
            roles: vec![Role::Approver, Role::Admin],
        })
        .await
        .expect("create approver user");

    let operator = AuthUser::interactive(worker_profile);
    let approver = AuthUser::interactive(approver_profile);

    let conn = store
        .create_connection(
            &operator,
            CreateConnectionRequest {
                name: "bench-src".to_owned(),
                kind: "mssql_bak".to_owned(),
                config: serde_json::json!({ "backup_path": "/tmp/bench.bak" }),
                secret_id: None,
                ssh_tunnel_secret_id: None,
                worker_zone: None,
            },
        )
        .await
        .expect("create connection");

    let sink = store
        .create_sink(
            &operator,
            CreateSinkRequest {
                name: "bench-sink".to_owned(),
                kind: "clickhouse".to_owned(),
                config: serde_json::json!({ "url": "http://127.0.0.1:8123", "database": "bench" }),
                object_store_url: None,
                secret_id: None,
                ssh_tunnel_secret_id: None,
                worker_zone: None,
            },
        )
        .await
        .expect("create sink");

    let policy = store
        .create_policy(
            &operator,
            CreatePolicyRequest {
                name: "bench-policy".to_owned(),
                description: "bench".to_owned(),
                connection_id: conn.id,
                sink_id: sink.id,
                environment: PolicyEnvironment::LowerEnv,
                target_mode: TargetMode::Raw,
            },
        )
        .await
        .expect("create policy");

    let definition: PolicyDefinition = serde_json::from_value(serde_json::json!({
        "tables": [{
            "schema_name": "dbo",
            "table_name": "Patients",
            "columns": [
                { "column": "PatientId", "action": "keep", "classification": "public" }
            ],
            "row_rules": []
        }]
    }))
    .expect("policy definition");
    let ver = store
        .create_policy_version(
            &operator,
            policy.id,
            CreatePolicyVersionRequest {
                definition,
                override_patch: None,
            },
        )
        .await
        .expect("create policy version");

    store
        .submit_policy_version(&operator, policy.id, ver.version)
        .await
        .expect("submit policy version");
    store
        .approve_policy_version(
            &approver,
            policy.id,
            ver.version,
            ApprovalDecisionRequest {
                comment: "bench approved".to_owned(),
            },
        )
        .await
        .expect("approve policy version");

    let pipeline = store
        .create_pipeline(
            &operator,
            CreatePipelineRequest {
                name: "bench-pipeline".to_owned(),
                connection_id: conn.id,
                sink_id: sink.id,
                policy_id: policy.id,
                policy_version: ver.version,
                target_mode: TargetMode::Raw,
                schedule_cron: None,
                schedule_timezone: None,
                schedules: None,
                drift_policy: None,
                pre_run_freshness_check_enabled: None,
                pre_run_freshness_limit_secs: None,
                backfill_new_columns: false,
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
        .expect("create pipeline");

    let run = store
        .start_run(
            &operator,
            pipeline.id,
            StartRunRequest {
                snapshot_id: None,
                partition_count: Some(partitions),
                selected_tables: None,
                diagnostic_logging: false,
                diagnostic_reason: None,
            },
        )
        .await
        .expect("start run");

    (run.id, password)
}

async fn spawn_server_with_rtt(
    store: Arc<InMemoryStore>,
    rtt: Duration,
) -> (String, Arc<AtomicUsize>, tokio::task::JoinHandle<()>) {
    let post_count = Arc::new(AtomicUsize::new(0));
    let post_count_mw = Arc::clone(&post_count);

    let app = build_router(AppState::new(store)).layer(middleware::from_fn(
        move |req: Request, next: Next| {
            let counter = Arc::clone(&post_count_mw);
            async move {
                if req.method() == axum::http::Method::POST
                    && req.uri().path().starts_with("/api/worker/")
                {
                    counter.fetch_add(1, Ordering::SeqCst);
                    tokio::time::sleep(rtt).await;
                }
                next.run(req).await
            }
        },
    ));

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("local addr");
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    (format!("http://{addr}"), post_count, handle)
}

async fn login_token(http: &reqwest::Client, base_url: &str, password: &str) -> String {
    let resp = http
        .post(format!("{base_url}/api/auth/login"))
        .json(&serde_json::json!({
            "username": "bench.worker",
            "password": password,
        }))
        .send()
        .await
        .expect("login request");
    assert!(
        resp.status().is_success(),
        "login failed: {}",
        resp.status()
    );
    let body: serde_json::Value = resp.json().await.expect("login json");
    body["access_token"]
        .as_str()
        .expect("access_token")
        .to_owned()
}

/// Simulates the legacy 7-POST-per-partition worker loop directly against the live server.
async fn run_legacy_loop(
    base_url: &str,
    token: &str,
    run_id: Uuid,
    worker_id: &str,
) -> (usize, Duration) {
    let http = reqwest::Client::new();
    let started = Instant::now();
    let mut completed = 0usize;

    loop {
        // 1. Poll probe queue
        let _: serde_json::Value = http
            .post(format!("{base_url}/api/worker/probes/lease"))
            .bearer_auth(token)
            .json(&LeaseProbeJobRequest {
                worker_id: worker_id.to_owned(),
                lease_ttl_secs: Some(60),
                zone: None,
            })
            .send()
            .await
            .expect("probe lease")
            .json()
            .await
            .expect("probe json");

        // 2. Poll discovery queue
        let _: serde_json::Value = http
            .post(format!("{base_url}/api/worker/discovery/lease"))
            .bearer_auth(token)
            .json(&LeaseDiscoveryJobRequest {
                worker_id: worker_id.to_owned(),
                lease_ttl_secs: Some(60),
                zone: None,
            })
            .send()
            .await
            .expect("discovery lease")
            .json()
            .await
            .expect("discovery json");

        // 3. Poll partition queue
        let lease_resp: unbak_server::models::LeasePartitionResponse = http
            .post(format!("{base_url}/api/worker/lease"))
            .bearer_auth(token)
            .json(&LeasePartitionRequest {
                worker_id: worker_id.to_owned(),
                run_id: Some(run_id),
                lease_ttl_secs: Some(60),
                default_memory_limit_bytes: None,
                effective_memory_ceiling_bytes: None,
                zone: None,
            })
            .send()
            .await
            .expect("partition lease")
            .json()
            .await
            .expect("partition json");

        let Some(part) = lease_resp.partition else {
            break;
        };

        // 4. Immediate pre-execution heartbeat
        let _: Response = {
            let r = http
                .post(format!(
                    "{base_url}/api/worker/partitions/{}/heartbeat",
                    part.id
                ))
                .bearer_auth(token)
                .json(&HeartbeatRequest {
                    worker_id: worker_id.to_owned(),
                    lease_ttl_secs: Some(60),
                    checkpoint: None,
                })
                .send()
                .await
                .expect("heartbeat");
            assert!(r.status().is_success());
            Response::new(axum::body::Body::empty())
        };

        // 5. Startup log flush
        let r = http
            .post(format!("{base_url}/api/worker/partitions/{}/logs", part.id))
            .bearer_auth(token)
            .json(&PushPartitionLogsRequest {
                worker_id: worker_id.to_owned(),
                entries: vec![
                    PushPartitionLogItem {
                        timestamp: None,
                        level: RunLogLevel::Info,
                        stage: "lease".to_owned(),
                        message: format!("leased {}", part.partition_id),
                    },
                    PushPartitionLogItem {
                        timestamp: None,
                        level: RunLogLevel::Info,
                        stage: "execute".to_owned(),
                        message: format!("starting {}", part.partition_id),
                    },
                ],
            })
            .send()
            .await
            .expect("startup logs");
        assert!(r.status().is_success());

        // 6. Completion log flush
        let r = http
            .post(format!("{base_url}/api/worker/partitions/{}/logs", part.id))
            .bearer_auth(token)
            .json(&PushPartitionLogsRequest {
                worker_id: worker_id.to_owned(),
                entries: vec![PushPartitionLogItem {
                    timestamp: None,
                    level: RunLogLevel::Info,
                    stage: "complete".to_owned(),
                    message: format!("completed {}", part.partition_id),
                }],
            })
            .send()
            .await
            .expect("complete logs");
        assert!(r.status().is_success());

        // 7. Complete partition
        let r = http
            .post(format!(
                "{base_url}/api/worker/partitions/{}/complete",
                part.id
            ))
            .bearer_auth(token)
            .json(&CompletePartitionRequest {
                worker_id: worker_id.to_owned(),
                write_manifest: PartitionWriteManifest {
                    partition_id: part.partition_id,
                    rows_in: 10,
                    rows_out: 10,
                    bytes_written: 128,
                    artifact_ids: vec!["bench-art".to_owned()],
                    rows_rejected: 0,
                    rejection_reasons: Default::default(),
                    dead_letter_artifacts: Vec::new(),
                },
                lineage_edges: vec![],
                log_entries: vec![],
            })
            .send()
            .await
            .expect("complete");
        assert!(r.status().is_success());
        completed += 1;
    }

    (completed, started.elapsed())
}

fn main() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");

    rt.block_on(async {
        let http = reqwest::Client::new();

        // --- Baseline (Legacy 7 POSTs / partition) ---
        let legacy_store = Arc::new(InMemoryStore::new());
        let (legacy_run_id, legacy_pw) = setup_run(&legacy_store, PARTITION_COUNT).await;
        let (legacy_url, legacy_posts, legacy_handle) =
            spawn_server_with_rtt(legacy_store, SIMULATED_RTT).await;
        let legacy_tok = login_token(&http, &legacy_url, &legacy_pw).await;

        let (legacy_completed, legacy_elapsed) =
            run_legacy_loop(&legacy_url, &legacy_tok, legacy_run_id, "bench-legacy").await;
        let legacy_post_count = legacy_posts.load(Ordering::SeqCst);
        legacy_handle.abort();

        // --- Optimized (Unified claim + inline completion logs: 2 POSTs / partition) ---
        let unified_store = Arc::new(InMemoryStore::new());
        let (unified_run_id, unified_pw) = setup_run(&unified_store, PARTITION_COUNT).await;
        let (unified_url, unified_posts, unified_handle) =
            spawn_server_with_rtt(unified_store, SIMULATED_RTT).await;
        let unified_tok = login_token(&http, &unified_url, &unified_pw).await;

        let client = HttpLeaseClient::new(
            &unified_url,
            Sensitive::new(Zeroizing::new(unified_tok)),
        )
        .expect("HttpLeaseClient");
        let mut cfg = WorkerConfig::new("bench-unified");
        cfg.poll_interval = Duration::from_millis(1);
        let runner = WorkerRunner::new(cfg).expect("WorkerRunner");

        let unified_started = Instant::now();
        let unified_completed = runner
            .run_lease_loop_with_checkpoints(
                &client,
                Some(unified_run_id),
                &CancellationToken::new(),
                Some(1),
                |part, _cancel, _tracker, _budget| async move {
                    Ok((
                        PartitionWriteManifest {
                            partition_id: part.partition_id,
                            rows_in: 10,
                            rows_out: 10,
                            bytes_written: 128,
                            artifact_ids: vec!["bench-art".to_owned()],
                            rows_rejected: 0,
                            rejection_reasons: Default::default(),
                            dead_letter_artifacts: Vec::new(),
                        },
                        vec![],
                    ))
                },
            )
            .await
            .expect("unified loop");
        let unified_elapsed = unified_started.elapsed();
        let unified_post_count = unified_posts.load(Ordering::SeqCst);
        unified_handle.abort();

        assert_eq!(legacy_completed, PARTITION_COUNT as usize);
        assert_eq!(unified_completed, PARTITION_COUNT as usize);
        assert!(
            legacy_post_count >= 700,
            "expected >= 700 legacy POST calls, got {legacy_post_count}"
        );
        assert_eq!(
            unified_post_count,
            2 * PARTITION_COUNT as usize + 1,
            "expected exactly 2*P + 1 unified POST calls (200 partition calls + 1 final idle claim)"
        );

        let speedup = legacy_elapsed.as_secs_f64() / unified_elapsed.as_secs_f64().max(1e-9);
        println!("=== work_claim_roundtrips ({PARTITION_COUNT} partitions, {} ms simulated RTT) ===", SIMULATED_RTT.as_millis());
        println!(
            "Legacy  (7 POSTs/part): {legacy_post_count} worker POSTs in {:.2} ms",
            legacy_elapsed.as_secs_f64() * 1000.0
        );
        println!(
            "Unified (2 POSTs/part): {unified_post_count} worker POSTs in {:.2} ms ({speedup:.2}x faster)",
            unified_elapsed.as_secs_f64() * 1000.0
        );
    });
}
