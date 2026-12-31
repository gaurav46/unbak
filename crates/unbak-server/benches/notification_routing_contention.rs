//! Concurrent event publishing and notification routing contention benchmark comparing:
//! 1. Legacy path: unfiltered `EventHub` enqueueing all events + per-event
//!    `MetadataStore::list_notification_channels()` (acquiring global `StoreInner` read lock,
//!    cloning and sorting channels on every event).
//! 2. Snapshot + Hub Filter path: `EventHub::with_notification_filter` O(1) atomic mask lookup +
//!    lock-free `NotificationRoutingSubscription::current_snapshot()` pre-indexed lookup.
//!
//! Run with:
//! `cargo bench -p unbak-server --bench notification_routing_contention`

#![forbid(unsafe_code)]
#![expect(clippy::expect_used, clippy::cast_precision_loss)]

mod common;

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};

use jiff::Timestamp;
use unbak_server::models::{
    CreateNotificationChannelRequest, HeartbeatRequest, LeasePartitionRequest,
    NotificationChannelKind, StartRunRequest,
};
use unbak_server::{
    EventHub, EventSeverity, InMemoryStore, MetadataStore, RealtimeEventDraft, RealtimeEventKind,
};

fn make_draft(kind: RealtimeEventKind, seq_tag: usize) -> RealtimeEventDraft {
    RealtimeEventDraft {
        kind,
        actor_id: None,
        actor_username: "bench-worker".to_owned(),
        actor_role: "operator".to_owned(),
        resource_kind: "run".to_owned(),
        resource_id: format!("run-{seq_tag}"),
        parent_id: None,
        route_context: None,
        summary: format!("Synthetic benchmark event {seq_tag}"),
        affected_user_ids: None,
        severity: EventSeverity::Info,
    }
}

fn summarize(samples_ns: &mut [u64], wall: Duration) -> (f64, f64, f64, f64) {
    samples_ns.sort_unstable();
    let n = samples_ns.len().max(1);
    let p50_us = samples_ns[(n * 50) / 100] as f64 / 1_000.0;
    let p95_us = samples_ns[(n * 95) / 100] as f64 / 1_000.0;
    let p99_us = samples_ns[(n * 99) / 100] as f64 / 1_000.0;
    let throughput = n as f64 / wall.as_secs_f64();
    (throughput, p50_us, p95_us, p99_us)
}

async fn run_benchmark() {
    let store = Arc::new(InMemoryStore::new());
    let (op, pipeline) = common::setup_bench_pipeline(
        &store,
        "s3://bucket/notification-routing-bench",
        "notification routing contention benchmark",
    )
    .await;

    // Seed 64 notification channels (only 2 subscribed to RunFailed / PipelineAutoDisabled).
    for i in 0..64usize {
        let (events, enabled) = if i < 2 {
            (
                vec![
                    RealtimeEventKind::RunFailed,
                    RealtimeEventKind::PipelineAutoDisabled,
                ],
                true,
            )
        } else {
            (
                vec![RealtimeEventKind::PolicyVersionApproved],
                i.is_multiple_of(2),
            )
        };
        store
            .create_notification_channel(
                &op,
                CreateNotificationChannelRequest {
                    name: format!("bench-channel-{i:02}"),
                    kind: NotificationChannelKind::GenericWebhook,
                    url: format!("https://hooks.example.com/bench/{i}"),
                    recipients: Vec::new(),
                    events,
                    pipeline_ids: Vec::new(),
                    environments: Vec::new(),
                    enabled,
                    secret_id: None,
                    custom_headers: Vec::new(),
                    payload_properties: Vec::new(),
                },
            )
            .await
            .expect("create bench channel");
    }

    // Start a run with 16 leased partitions so background worker heartbeats continuously write to
    // StoreInner while we benchmark notification routing.
    let run = store
        .start_run(
            &op,
            pipeline.id,
            StartRunRequest {
                snapshot_id: None,
                partition_count: Some(16),
                selected_tables: None,
                diagnostic_logging: false,
                diagnostic_reason: None,
            },
        )
        .await
        .expect("start run");
    let t0 = Timestamp::now();
    let mut leased_parts = Vec::with_capacity(16);
    for i in 0..16 {
        let lease = store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: format!("bench-worker-{i}"),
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
            .expect("partition");
        leased_parts.push((lease.id, format!("bench-worker-{i}")));
    }

    let stop_writers = Arc::new(AtomicBool::new(false));
    let worker_writes = Arc::new(AtomicU64::new(0));
    let mut writer_handles = Vec::with_capacity(leased_parts.len());
    for (part_id, worker_id) in leased_parts {
        let st = Arc::clone(&store);
        let stop = Arc::clone(&stop_writers);
        let writes = Arc::clone(&worker_writes);
        writer_handles.push(tokio::spawn(async move {
            while !stop.load(Ordering::Relaxed) {
                let _ = st
                    .heartbeat_partition(
                        part_id,
                        HeartbeatRequest {
                            worker_id: worker_id.clone(),
                            lease_ttl_secs: Some(3600),
                            checkpoint: None,
                        },
                        Timestamp::now(),
                    )
                    .await;
                writes.fetch_add(1, Ordering::Relaxed);
                tokio::task::yield_now().await;
            }
        }));
    }

    tokio::time::sleep(Duration::from_millis(20)).await;

    let burst_events = 4_000usize;
    let alert_every = 200usize;
    let expected_alerts = burst_events / alert_every;
    let unsubscribed_kinds = [
        RealtimeEventKind::RunUpdated,
        RealtimeEventKind::WorkerFleetUpdated,
        RealtimeEventKind::ProbeJobUpdated,
    ];

    // -------------------------------------------------------------------------
    // 1. Legacy baseline: unfiltered EventHub + list_notification_channels() per event
    // -------------------------------------------------------------------------
    let legacy_hub = EventHub::new();
    let mut legacy_rx = legacy_hub.take_notification_receiver().expect("legacy rx");
    let legacy_read_locks_before = store.inner_read_lock_count();
    let legacy_start = Instant::now();
    let mut legacy_publish_ns = Vec::with_capacity(burst_events);
    let mut legacy_dispatch_ns = Vec::with_capacity(burst_events);
    let mut legacy_alerts_seen = 0usize;

    for i in 0..burst_events {
        let kind = if (i + 1).is_multiple_of(alert_every) {
            RealtimeEventKind::RunFailed
        } else {
            unsubscribed_kinds[i % unsubscribed_kinds.len()]
        };
        let t = Instant::now();
        legacy_hub.publish_in_workspace(
            Some(unbak_server::models::DEFAULT_WORKSPACE_ID),
            make_draft(kind, i),
        );
        legacy_publish_ns.push(u64::try_from(t.elapsed().as_nanos()).unwrap_or(u64::MAX));
    }
    while let Ok(ev) = legacy_rx.try_recv() {
        let t = Instant::now();
        let channels = store
            .list_notification_channels()
            .await
            .expect("list channels");
        let matched = channels
            .into_iter()
            .filter(|c| c.enabled && c.events.contains(&ev.kind))
            .count();
        legacy_dispatch_ns.push(u64::try_from(t.elapsed().as_nanos()).unwrap_or(u64::MAX));
        if ev.kind == RealtimeEventKind::RunFailed && matched == 2 {
            legacy_alerts_seen += 1;
        }
    }
    let legacy_wall = legacy_start.elapsed();
    let legacy_read_locks = store.inner_read_lock_count() - legacy_read_locks_before;
    let legacy_alerts_dropped = expected_alerts.saturating_sub(legacy_alerts_seen);

    // -------------------------------------------------------------------------
    // 2. Snapshot + Hub Filter path
    // -------------------------------------------------------------------------
    let routing = store.subscribe_notification_routing();
    let filtered_hub = EventHub::new().with_notification_filter(routing.filter());
    let mut filtered_rx = filtered_hub
        .take_notification_receiver()
        .expect("filtered rx");
    let filtered_read_locks_before = store.inner_read_lock_count();
    let filtered_start = Instant::now();
    let mut filtered_publish_ns = Vec::with_capacity(burst_events);
    let mut filtered_dispatch_ns = Vec::with_capacity(expected_alerts);
    let mut filtered_alerts_seen = 0usize;

    for i in 0..burst_events {
        let kind = if (i + 1).is_multiple_of(alert_every) {
            RealtimeEventKind::RunFailed
        } else {
            unsubscribed_kinds[i % unsubscribed_kinds.len()]
        };
        let t = Instant::now();
        filtered_hub.publish_in_workspace(
            Some(unbak_server::models::DEFAULT_WORKSPACE_ID),
            make_draft(kind, i),
        );
        filtered_publish_ns.push(u64::try_from(t.elapsed().as_nanos()).unwrap_or(u64::MAX));
    }
    while let Ok(ev) = filtered_rx.try_recv() {
        let t = Instant::now();
        let snap = routing.current_snapshot();
        let matched = snap.channels_for(ev.kind).len();
        filtered_dispatch_ns.push(u64::try_from(t.elapsed().as_nanos()).unwrap_or(u64::MAX));
        if ev.kind == RealtimeEventKind::RunFailed && matched == 2 {
            filtered_alerts_seen += 1;
        }
    }
    let filtered_wall = filtered_start.elapsed();
    let filtered_read_locks = store.inner_read_lock_count() - filtered_read_locks_before;
    let filtered_alerts_dropped = expected_alerts.saturating_sub(filtered_alerts_seen);

    stop_writers.store(true, Ordering::Relaxed);
    for h in writer_handles {
        h.await.expect("writer join");
    }

    let (leg_pub_tp, leg_pub_p50, leg_pub_p95, leg_pub_p99) =
        summarize(&mut legacy_publish_ns, legacy_wall);
    let (_, leg_dsp_p50, leg_dsp_p95, leg_dsp_p99) =
        summarize(&mut legacy_dispatch_ns, legacy_wall);
    let (flt_pub_tp, flt_pub_p50, flt_pub_p95, flt_pub_p99) =
        summarize(&mut filtered_publish_ns, filtered_wall);
    let (_, flt_dsp_p50, flt_dsp_p95, flt_dsp_p99) =
        summarize(&mut filtered_dispatch_ns, filtered_wall);

    println!(
        "mode=legacy   events={burst_events} wall_ms={:.2} throughput={leg_pub_tp:.0} ev/s pub_p50={leg_pub_p50:.2}us pub_p95={leg_pub_p95:.2}us pub_p99={leg_pub_p99:.2}us dispatch_p50={leg_dsp_p50:.2}us dispatch_p95={leg_dsp_p95:.2}us dispatch_p99={leg_dsp_p99:.2}us store_read_locks={legacy_read_locks} alerts_delivered={legacy_alerts_seen}/{expected_alerts} alerts_dropped={legacy_alerts_dropped}",
        legacy_wall.as_secs_f64() * 1_000.0
    );
    println!(
        "mode=snapshot events={burst_events} wall_ms={:.2} throughput={flt_pub_tp:.0} ev/s pub_p50={flt_pub_p50:.2}us pub_p95={flt_pub_p95:.2}us pub_p99={flt_pub_p99:.2}us dispatch_p50={flt_dsp_p50:.2}us dispatch_p95={flt_dsp_p95:.2}us dispatch_p99={flt_dsp_p99:.2}us store_read_locks={filtered_read_locks} alerts_delivered={filtered_alerts_seen}/{expected_alerts} alerts_dropped={filtered_alerts_dropped} worker_writes={}",
        filtered_wall.as_secs_f64() * 1_000.0,
        worker_writes.load(Ordering::Relaxed)
    );

    assert_eq!(
        filtered_read_locks, 0,
        "snapshot path must acquire zero StoreInner read locks"
    );
    assert_eq!(
        filtered_alerts_dropped, 0,
        "snapshot + hub filter path must drop zero subscribed alerts"
    );
}

fn main() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
        .enable_all()
        .build()
        .expect("tokio runtime");
    rt.block_on(run_benchmark());
}
