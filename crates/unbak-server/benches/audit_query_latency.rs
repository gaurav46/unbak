//! Audit query (`list_audit`), export (`list_audit_export`), and concurrent `audited_write`
//! latency benchmark on a 50,000-entry audit log.
//!
//! Covers:
//! 1. Monotonic date-range `list_audit` (`from`/`to`, `Desc`, `limit=100`).
//! 2. Multi-bucket `action` prefix `list_audit` (`Asc` and `Desc`, `limit=100`).
//! 3. Date-range and `action` prefix `list_audit_export` (`max_rows=1000`).
//! 4. Workspace-scoped `list_audit` (`Asc` and `Desc`, `limit=100`) and `list_audit_export` (`max_rows=1000`).
//! 5. Concurrent `audited_write` (`upsert_doc`) latency while filtered `list_audit` queries run.
//!
//! Run with:
//! `cargo bench -p unbak-server --bench audit_query_latency`

#![forbid(unsafe_code)]
#![expect(clippy::expect_used, clippy::cast_precision_loss)]

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use jiff::{SignedDuration, Timestamp};
use serde_json::json;
use unbak_server::models::{AuditEntry, AuditStatus, DocObjectKind, Role, UpsertDocRequest};
use unbak_server::store::{AuditListParams, AuditSortOrder};
use unbak_server::{
    AuthUser, GENESIS_PREV_HASH, InMemoryStore, MetadataStore, NewUser, hash_password_async,
    secret_string,
};
use uuid::Uuid;

const SEED_ENTRIES: usize = 50_000;

const ACTIONS: [&str; 12] = [
    "policy.create",
    "policy.version.submit",
    "policy.version.approve",
    "policy.version.reject",
    "policy.archive",
    "run.start",
    "run.partition.lease",
    "run.partition.complete",
    "run.commit",
    "catalog.doc.upsert",
    "auth.login.succeeded",
    "auth.token.create",
];

const ROLES: [&str; 4] = ["admin", "operator", "data_steward", "approver"];

fn build_synthetic_entries(
    count: usize,
    base_ts: Timestamp,
    workspaces: &[Uuid],
) -> Vec<AuditEntry> {
    let actors = [
        Uuid::new_v4(),
        Uuid::new_v4(),
        Uuid::new_v4(),
        Uuid::new_v4(),
    ];
    let mut entries = Vec::with_capacity(count);
    let mut prev_hash = GENESIS_PREV_HASH.to_owned();
    for idx in 0..count {
        let seq = u64::try_from(idx + 1).expect("seq");
        let entry_hash = format!("synthetic-hash-{seq:08}");
        let occurred_at =
            base_ts + SignedDuration::from_millis(i64::try_from(idx * 10).expect("ms"));
        let action = ACTIONS[idx % ACTIONS.len()];
        let role = ROLES[idx % ROLES.len()];
        let actor_id = Some(actors[idx % actors.len()]);
        let workspace_id = workspaces[idx % workspaces.len()];
        entries.push(AuditEntry {
            workspace_id,
            seq,
            id: Uuid::new_v4(),
            occurred_at,
            actor_id,
            actor_role: role.to_owned(),
            action: action.to_owned(),
            status: AuditStatus::Succeeded,
            error_message: None,
            resource_kind: if action.starts_with("policy.") {
                "policy".to_owned()
            } else if action.starts_with("run.") {
                "run".to_owned()
            } else {
                "doc".to_owned()
            },
            resource_id: format!("res-{:05}", idx % 500),
            metadata: json!({
                "batch": idx / 64,
                "idx": idx,
                "tags": ["synthetic", "bench", "audit"],
            }),
            prev_hash: prev_hash.clone(),
            entry_hash: entry_hash.clone(),
            pqc_key_id: None,
            pqc_algorithm: None,
            pqc_signature_b64: None,
        });
        prev_hash = entry_hash;
    }
    entries
}

fn print_latency_stats(label: &str, mut samples_ns: Vec<u64>, wall: Duration, extra: &str) {
    if samples_ns.is_empty() {
        println!(
            "{label}: ops=0 wall={:.1}ms {extra}",
            wall.as_secs_f64() * 1_000.0
        );
        return;
    }
    samples_ns.sort_unstable();
    let total = samples_ns.len();
    let p50_us = samples_ns[(total * 50) / 100] as f64 / 1_000.0;
    let p95_us = samples_ns[(total * 95) / 100] as f64 / 1_000.0;
    let p99_us = samples_ns[(total * 99) / 100] as f64 / 1_000.0;
    let max_us = samples_ns[total - 1] as f64 / 1_000.0;
    let ops_per_sec = total as f64 / wall.as_secs_f64();
    println!(
        "{label}: ops={total} wall={wall_ms:.1}ms throughput={ops_per_sec:.1}/s \
         p50={p50_us:.1}us p95={p95_us:.1}us p99={p99_us:.1}us max={max_us:.1}us {extra}",
        wall_ms = wall.as_secs_f64() * 1_000.0,
    );
}

async fn mk_steward(store: &InMemoryStore) -> AuthUser {
    let pw = secret_string("synthetic-bench-pw-123");
    let hash = hash_password_async(pw).await.expect("hash password");
    let profile = store
        .create_user(NewUser {
            username: "audit-bench-steward".to_owned(),
            display_name: "Audit Bench Steward".to_owned(),
            password_hash: hash,
            roles: vec![Role::DataSteward],
        })
        .await
        .expect("create steward");
    AuthUser::interactive(profile)
}

async fn run_benchmark() {
    let base_ts = Timestamp::from_second(1_700_000_000).expect("valid base timestamp");
    let store = Arc::new(InMemoryStore::new());

    let workspaces = [
        unbak_server::models::DEFAULT_WORKSPACE_ID,
        Uuid::new_v4(),
        Uuid::new_v4(),
        Uuid::new_v4(),
    ];
    let target_workspace_id = workspaces[1];

    let seed_start = Instant::now();
    let entries = build_synthetic_entries(SEED_ENTRIES, base_ts, &workspaces);
    store
        .seed_audit_entries(entries)
        .expect("seed audit entries");
    println!(
        "Seeded {SEED_ENTRIES} audit entries across {} workspaces in {:.1}ms",
        workspaces.len(),
        seed_start.elapsed().as_secs_f64() * 1_000.0
    );

    let window_from = base_ts + SignedDuration::from_millis(50_000); // idx 5,000
    let window_to = base_ts + SignedDuration::from_millis(450_000); // idx 45,000

    // 1. Date-range `list_audit` (from/to, Desc, limit=100, offset=0).
    {
        let iters = 40usize;
        let mut samples_ns = Vec::with_capacity(iters);
        let wall_start = Instant::now();
        let mut last_total = 0u64;
        for _ in 0..iters {
            let t = Instant::now();
            let page = store
                .list_audit(AuditListParams {
                    from: Some(window_from),
                    to: Some(window_to),
                    order: AuditSortOrder::Desc,
                    limit: Some(100),
                    offset: Some(0),
                    ..Default::default()
                })
                .await
                .expect("date-range list_audit");
            assert_eq!(page.entries.len(), 100);
            last_total = page.total;
            samples_ns.push(u64::try_from(t.elapsed().as_nanos()).unwrap_or(u64::MAX));
        }
        print_latency_stats(
            "list_audit date-range (40k window, Desc, limit=100)",
            samples_ns,
            wall_start.elapsed(),
            &format!("total={last_total}"),
        );
    }

    // 2. Action-prefix `list_audit` (5 buckets under `policy.`, Asc & Desc, limit=100, offset=200).
    for order in [AuditSortOrder::Asc, AuditSortOrder::Desc] {
        let iters = 40usize;
        let mut samples_ns = Vec::with_capacity(iters);
        let wall_start = Instant::now();
        let mut last_total = 0u64;
        for _ in 0..iters {
            let t = Instant::now();
            let page = store
                .list_audit(AuditListParams {
                    action: Some("policy.".to_owned()),
                    order,
                    limit: Some(100),
                    offset: Some(200),
                    ..Default::default()
                })
                .await
                .expect("action-prefix list_audit");
            assert_eq!(page.entries.len(), 100);
            last_total = page.total;
            samples_ns.push(u64::try_from(t.elapsed().as_nanos()).unwrap_or(u64::MAX));
        }
        print_latency_stats(
            &format!("list_audit action-prefix (`policy.`, {order:?}, offset=200, limit=100)"),
            samples_ns,
            wall_start.elapsed(),
            &format!("total={last_total}"),
        );
    }

    // 3. Date-range & action-prefix `list_audit_export` (max_rows=1000).
    {
        let iters = 20usize;
        let mut samples_ns = Vec::with_capacity(iters);
        let wall_start = Instant::now();
        let mut last_total = 0u64;
        for _ in 0..iters {
            let t = Instant::now();
            let export = store
                .list_audit_export(
                    AuditListParams {
                        from: Some(window_from),
                        to: Some(window_to),
                        ..Default::default()
                    },
                    1_000,
                )
                .await
                .expect("date-range export");
            assert_eq!(export.entries.len(), 1_000);
            assert!(export.truncated);
            last_total = export.total_matching;
            samples_ns.push(u64::try_from(t.elapsed().as_nanos()).unwrap_or(u64::MAX));
        }
        print_latency_stats(
            "list_audit_export date-range (40k window, cap=1000)",
            samples_ns,
            wall_start.elapsed(),
            &format!("total_matching={last_total}"),
        );
    }
    {
        let iters = 20usize;
        let mut samples_ns = Vec::with_capacity(iters);
        let wall_start = Instant::now();
        let mut last_total = 0u64;
        for _ in 0..iters {
            let t = Instant::now();
            let export = store
                .list_audit_export(
                    AuditListParams {
                        action: Some("policy.".to_owned()),
                        ..Default::default()
                    },
                    1_000,
                )
                .await
                .expect("action-prefix export");
            assert_eq!(export.entries.len(), 1_000);
            assert!(export.truncated);
            last_total = export.total_matching;
            samples_ns.push(u64::try_from(t.elapsed().as_nanos()).unwrap_or(u64::MAX));
        }
        print_latency_stats(
            "list_audit_export action-prefix (`policy.`, cap=1000)",
            samples_ns,
            wall_start.elapsed(),
            &format!("total_matching={last_total}"),
        );
    }

    // 4. Workspace-scoped `list_audit` (Asc & Desc, limit=100, offset=200) and `list_audit_export` (max_rows=1000).
    let expected_ws_total = u64::try_from(SEED_ENTRIES / workspaces.len()).expect("ws total");
    for order in [AuditSortOrder::Asc, AuditSortOrder::Desc] {
        let iters = 40usize;
        let mut samples_ns = Vec::with_capacity(iters);
        let wall_start = Instant::now();
        let mut last_total = 0u64;
        for _ in 0..iters {
            let t = Instant::now();
            let page = store
                .list_audit(AuditListParams {
                    workspace_id: Some(target_workspace_id),
                    order,
                    limit: Some(100),
                    offset: Some(200),
                    ..Default::default()
                })
                .await
                .expect("workspace-scoped list_audit");
            assert_eq!(page.entries.len(), 100);
            assert_eq!(page.total, expected_ws_total);
            last_total = page.total;
            samples_ns.push(u64::try_from(t.elapsed().as_nanos()).unwrap_or(u64::MAX));
        }
        print_latency_stats(
            &format!("list_audit workspace-scoped ({order:?}, offset=200, limit=100)"),
            samples_ns,
            wall_start.elapsed(),
            &format!("total={last_total}"),
        );
    }
    {
        let iters = 20usize;
        let mut samples_ns = Vec::with_capacity(iters);
        let wall_start = Instant::now();
        let mut last_total = 0u64;
        for _ in 0..iters {
            let t = Instant::now();
            let export = store
                .list_audit_export(
                    AuditListParams {
                        workspace_id: Some(target_workspace_id),
                        ..Default::default()
                    },
                    1_000,
                )
                .await
                .expect("workspace-scoped export");
            assert_eq!(export.entries.len(), 1_000);
            assert!(export.truncated);
            assert_eq!(export.total_matching, expected_ws_total);
            last_total = export.total_matching;
            samples_ns.push(u64::try_from(t.elapsed().as_nanos()).unwrap_or(u64::MAX));
        }
        print_latency_stats(
            "list_audit_export workspace-scoped (cap=1000)",
            samples_ns,
            wall_start.elapsed(),
            &format!("total_matching={last_total}"),
        );
    }

    // 5. Multi-filter `list_audit` + concurrent `audited_write` (`upsert_doc`) contention.
    {
        let steward = mk_steward(&store).await;
        let stop = Arc::new(AtomicBool::new(false));

        let mut writers = Vec::with_capacity(2);
        for w in 0..2usize {
            let st = Arc::clone(&store);
            let actor = steward.clone();
            let stop_flag = Arc::clone(&stop);
            writers.push(tokio::spawn(async move {
                let mut samples_ns = Vec::with_capacity(128);
                let mut n = 0usize;
                while !stop_flag.load(Ordering::Relaxed) {
                    let t = Instant::now();
                    st.upsert_doc(
                        &actor,
                        UpsertDocRequest {
                            object_kind: DocObjectKind::Table,
                            object_ref: format!("dbo.bench_w{w}_{n}"),
                            description: format!("Concurrent audited write {w}-{n}"),
                            owner: None,
                            tags: vec![],
                        },
                    )
                    .await
                    .expect("concurrent upsert_doc");
                    samples_ns.push(u64::try_from(t.elapsed().as_nanos()).unwrap_or(u64::MAX));
                    n += 1;
                    tokio::time::sleep(Duration::from_millis(2)).await;
                }
                samples_ns
            }));
        }

        // Run concurrent filtered readers (date-range + multi-filter) while writers execute.
        let iters = 30usize;
        let mut reader_samples = Vec::with_capacity(iters);
        let wall_start = Instant::now();
        for idx in 0..iters {
            let t = Instant::now();
            let params = if idx.is_multiple_of(2) {
                AuditListParams {
                    from: Some(window_from),
                    to: Some(window_to),
                    order: AuditSortOrder::Desc,
                    limit: Some(100),
                    offset: Some(0),
                    ..Default::default()
                }
            } else {
                AuditListParams {
                    action: Some("policy.".to_owned()),
                    actor_role: Some("admin".to_owned()),
                    from: Some(window_from),
                    to: Some(window_to),
                    order: AuditSortOrder::Desc,
                    limit: Some(100),
                    offset: Some(0),
                    ..Default::default()
                }
            };
            let page = store
                .list_audit(params)
                .await
                .expect("concurrent list_audit");
            assert!(!page.entries.is_empty());
            reader_samples.push(u64::try_from(t.elapsed().as_nanos()).unwrap_or(u64::MAX));
        }
        let wall = wall_start.elapsed();

        stop.store(true, Ordering::Relaxed);
        let mut write_samples = Vec::new();
        for h in writers {
            write_samples.extend(h.await.expect("writer join"));
        }

        print_latency_stats(
            "concurrent list_audit (date-range & multi-filter)",
            reader_samples,
            wall,
            "",
        );
        print_latency_stats(
            "  concurrent audited_write (upsert_doc) during audit scans",
            write_samples,
            wall,
            "",
        );
    }
}

fn main() {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
        .enable_all()
        .build()
        .expect("tokio runtime");
    runtime.block_on(run_benchmark());
}
