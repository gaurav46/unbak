//! Release benchmark for notification dispatcher per-channel isolation during a
//! 600-event burst when one webhook channel is slow/hanging and another is healthy.
//!
//! Run with:
//! `cargo bench -p unbak-server --bench notification_burst_isolation`

#![forbid(unsafe_code)]
#![expect(clippy::expect_used, clippy::cast_precision_loss)]

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use axum::Router;
use axum::http::StatusCode;
use axum::routing::post;
use jiff::Timestamp;
use tokio::net::TcpListener;
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;
use unbak_server::events::NOTIFICATION_QUEUE_CAPACITY;
use unbak_server::models::{NotificationChannel, NotificationChannelKind};
use unbak_server::notifications::{NotificationDispatcherConfig, spawn_notification_dispatcher};
use unbak_server::{
    EventHub, EventSeverity, InMemoryStore, MetadataStore, ProbePolicy, RealtimeEventDraft,
    RealtimeEventKind,
};
use uuid::Uuid;

fn make_channel(name: &str, url: String) -> NotificationChannel {
    let now = Timestamp::now();
    NotificationChannel {
        workspace_id: unbak_server::models::DEFAULT_WORKSPACE_ID,
        id: Uuid::new_v4(),
        name: name.to_owned(),
        kind: NotificationChannelKind::GenericWebhook,
        url,
        recipients: Vec::new(),
        events: vec![RealtimeEventKind::RunFailed],
        pipeline_ids: Vec::new(),
        environments: Vec::new(),
        enabled: true,
        auto_paused_reason: None,
        secret_id: None,
        custom_headers: Vec::new(),
        payload_properties: Vec::new(),
        created_at: now,
        updated_at: now,
    }
}

async fn run_benchmark() {
    const BURST_COUNT: usize = NOTIFICATION_QUEUE_CAPACITY + 88; // 600 events

    let healthy_count = Arc::new(AtomicUsize::new(0));
    let healthy_latencies = Arc::new(Mutex::new(Vec::<Duration>::with_capacity(BURST_COUNT)));
    let burst_start_cell: Arc<Mutex<Option<Instant>>> = Arc::new(Mutex::new(None));
    let slow_release = Arc::new(tokio::sync::Notify::new());

    let healthy_cnt = Arc::clone(&healthy_count);
    let healthy_lats = Arc::clone(&healthy_latencies);
    let start_ref = Arc::clone(&burst_start_cell);
    let healthy_router = Router::new().route(
        "/healthy",
        post(move || {
            let cnt = Arc::clone(&healthy_cnt);
            let lats = Arc::clone(&healthy_lats);
            let start_cell = Arc::clone(&start_ref);
            async move {
                let start = *start_cell.lock().await;
                if let Some(t0) = start {
                    lats.lock().await.push(t0.elapsed());
                }
                cnt.fetch_add(1, Ordering::SeqCst);
                StatusCode::OK
            }
        }),
    );
    let healthy_listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind healthy");
    let healthy_addr = healthy_listener.local_addr().expect("healthy addr");
    let healthy_server = tokio::spawn(async move {
        let _ = axum::serve(healthy_listener, healthy_router).await;
    });

    let slow_notify = Arc::clone(&slow_release);
    let slow_router = Router::new().route(
        "/slow",
        post(move || {
            let notify = Arc::clone(&slow_notify);
            async move {
                notify.notified().await;
                StatusCode::SERVICE_UNAVAILABLE
            }
        }),
    );
    let slow_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind slow");
    let slow_addr = slow_listener.local_addr().expect("slow addr");
    let slow_server = tokio::spawn(async move {
        let _ = axum::serve(slow_listener, slow_router).await;
    });

    let store = Arc::new(InMemoryStore::new());
    store.insert_test_notification_channel(make_channel(
        "Degraded Webhook",
        format!("http://{slow_addr}/slow"),
    ));
    store.insert_test_notification_channel(make_channel(
        "Healthy Webhook",
        format!("http://{healthy_addr}/healthy"),
    ));

    let routing = store.subscribe_notification_routing();
    let hub = EventHub::new().with_notification_filter(routing.filter());
    let rx = hub.take_notification_receiver().expect("rx");
    let shutdown = CancellationToken::new();

    let mut cfg = NotificationDispatcherConfig::production(ProbePolicy::allow_loopback_for_tests());
    cfg.allow_http_for_tests = true;
    let dispatcher = spawn_notification_dispatcher(
        Arc::clone(&store) as Arc<dyn MetadataStore>,
        hub.clone(),
        rx,
        shutdown.clone(),
        cfg,
    );

    let burst_start = Instant::now();
    *burst_start_cell.lock().await = Some(burst_start);

    for i in 0..BURST_COUNT {
        let _ = hub.publish_in_workspace(
            Some(unbak_server::models::DEFAULT_WORKSPACE_ID),
            RealtimeEventDraft {
                kind: RealtimeEventKind::RunFailed,
                actor_id: None,
                actor_username: "bench.user".to_owned(),
                actor_role: "operator".to_owned(),
                resource_kind: "run".to_owned(),
                resource_id: format!("run-burst-{i}"),
                parent_id: None,
                route_context: None,
                summary: format!("Burst alert #{i}"),
                affected_user_ids: None,
                severity: EventSeverity::Warning,
            },
        );
        if i % 64 == 63 {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
    }

    let wait_deadline = Instant::now() + Duration::from_secs(10);
    while healthy_count.load(Ordering::SeqCst) < BURST_COUNT && Instant::now() < wait_deadline {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    let total_elapsed = burst_start.elapsed();
    let delivered = healthy_count.load(Ordering::SeqCst);

    shutdown.cancel();
    let _ = tokio::time::timeout(Duration::from_secs(5), dispatcher).await;
    slow_release.notify_waiters();
    healthy_server.abort();
    slow_server.abort();

    let mut lats = healthy_latencies.lock().await.clone();
    lats.sort();
    let p50 = lats.get(lats.len() / 2).copied().unwrap_or_default();
    let p95_idx = ((lats.len() as f64) * 0.95).ceil() as usize;
    let p95 = lats
        .get(p95_idx.saturating_sub(1).min(lats.len().saturating_sub(1)))
        .copied()
        .unwrap_or_default();

    println!(
        "notification_burst_isolation (burst={BURST_COUNT}): delivered={delivered}/{BURST_COUNT} \
         p50={p50:?} p95={p95:?} total={total_elapsed:?}"
    );
    assert_eq!(delivered, BURST_COUNT);
}

fn main() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
        .enable_all()
        .build()
        .expect("build tokio runtime");
    rt.block_on(run_benchmark());
}
