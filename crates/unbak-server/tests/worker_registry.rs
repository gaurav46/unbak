//! Passive worker registry, `/api/system/status` fleet metrics, `/api/system/workers`,
//! transition-only `worker_fleet_updated` WebSocket broadcasts, and bounded eviction tests.

#![expect(clippy::expect_used)]

use std::sync::Arc;

use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use jiff::{SignedDuration, Timestamp};
use serde_json::{Value, json};
use tower::ServiceExt;
use unbak_server::events::{EventHub, RealtimeEventKind};
use unbak_server::models::{
    LoginResponse, Role, SystemStatusResponse, WorkerActivityKind, WorkerFleetStatus,
    WorkerFleetTransition, WorkerHealthStatus, WorkerStatus,
};
use unbak_server::store::{
    MAX_TRACKED_WORKERS, WORKER_EVICTION_TTL_SECS, WORKER_ONLINE_THRESHOLD_SECS,
    WORKER_STALE_THRESHOLD_SECS,
};
use unbak_server::{
    AppState, InMemoryStore, MetadataStore, NewUser, build_router, hash_password_async,
    run_scheduler_tick, secret_string,
};
use uuid::Uuid;

async fn send_json(
    app: &Router,
    method: Method,
    uri: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut builder = Request::builder().method(method).uri(uri);
    if let Some(tok) = token {
        builder = builder.header(header::AUTHORIZATION, format!("Bearer {tok}"));
    }
    let req = match body {
        Some(val) => builder
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(val.to_string()))
            .expect("request"),
        None => builder.body(Body::empty()).expect("request"),
    };

    let resp = app.clone().oneshot(req).await.expect("oneshot");
    let status = resp.status();
    let bytes = axum::body::to_bytes(resp.into_body(), 4 * 1024 * 1024)
        .await
        .expect("read body");
    let json_val = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes)
            .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).into_owned()))
    };
    (status, json_val)
}

async fn create_and_login(
    app: &Router,
    store: &InMemoryStore,
    username: &str,
    roles: Vec<Role>,
) -> String {
    let raw_pw = format!("Unbak-Test-{}-Aa1!", Uuid::new_v4());
    let hash = hash_password_async(secret_string(&raw_pw))
        .await
        .expect("hash password");
    store
        .create_user(NewUser {
            username: username.to_owned(),
            display_name: format!("Synthetic {username}"),
            password_hash: hash,
            roles,
        })
        .await
        .expect("create user");

    let (status, body) = send_json(
        app,
        Method::POST,
        "/api/auth/login",
        None,
        Some(json!({ "username": username, "password": raw_pw })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let login: LoginResponse = serde_json::from_value(body).expect("login response");
    login.access_token
}

#[tokio::test]
async fn passive_worker_tracking_updates_system_status_and_workers_endpoint() {
    let store = Arc::new(InMemoryStore::new());
    let events = EventHub::new();
    let mut rx = events.subscribe();
    let app = build_router(
        AppState::new(Arc::clone(&store) as Arc<dyn MetadataStore>).with_events(events.clone()),
    );

    // Unauthenticated access to /api/system/workers is rejected.
    let (unauth_status, _) = send_json(&app, Method::GET, "/api/system/workers", None, None).await;
    assert_eq!(unauth_status, StatusCode::UNAUTHORIZED);

    let viewer_tok = create_and_login(&app, &store, "viewer.fleet", vec![Role::Viewer]).await;
    let worker_tok = create_and_login(&app, &store, "worker.svc", vec![Role::Operator]).await;

    // Initial state: zero workers, fleet offline.
    let (status, body) = send_json(
        &app,
        Method::GET,
        "/api/system/status",
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let initial: SystemStatusResponse = serde_json::from_value(body).expect("system status");
    assert_eq!(initial.active_workers_count, 0);
    assert_eq!(initial.stale_workers_count, 0);
    assert_eq!(initial.fleet_status, WorkerFleetStatus::Offline);
    assert!(initial.last_worker_seen_at.is_none());

    let (status, body) = send_json(
        &app,
        Method::GET,
        "/api/system/workers",
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let workers: Vec<WorkerStatus> = serde_json::from_value(body).expect("workers list");
    assert!(workers.is_empty());

    // First poll on POST /api/worker/work/lease passively registers the worker and emits one event.
    let (status, _) = send_json(
        &app,
        Method::POST,
        "/api/worker/work/lease",
        Some(&worker_tok),
        Some(json!({ "worker_id": "worker-prod-east-1" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Second steady-state poll from the same worker must NOT emit a duplicate event.
    let (status, _) = send_json(
        &app,
        Method::POST,
        "/api/worker/lease",
        Some(&worker_tok),
        Some(json!({ "worker_id": "worker-prod-east-1" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Drain broadcast channel and verify exactly one worker_fleet_updated event was emitted.
    let mut fleet_events = Vec::new();
    while let Ok(shared) = rx.try_recv() {
        if shared.event.kind == RealtimeEventKind::WorkerFleetUpdated {
            fleet_events.push(shared.event.clone());
        }
    }
    assert_eq!(fleet_events.len(), 1);
    assert_eq!(fleet_events[0].resource_id, "worker-prod-east-1");
    assert_eq!(fleet_events[0].screen, "security");

    // GET /api/system/status now reports 1 active worker and healthy fleet.
    let (status, body) = send_json(
        &app,
        Method::GET,
        "/api/system/status",
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let live: SystemStatusResponse = serde_json::from_value(body).expect("system status");
    assert_eq!(live.active_workers_count, 1);
    assert_eq!(live.stale_workers_count, 0);
    assert_eq!(live.fleet_status, WorkerFleetStatus::Healthy);
    assert!(live.last_worker_seen_at.is_some());

    // GET /api/system/workers returns the worker record with online status and idle activity.
    let (status, body) = send_json(
        &app,
        Method::GET,
        "/api/system/workers",
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let workers: Vec<WorkerStatus> = serde_json::from_value(body).expect("workers list");
    assert_eq!(workers.len(), 1);
    assert_eq!(workers[0].worker_id, "worker-prod-east-1");
    assert_eq!(workers[0].status, WorkerHealthStatus::Online);
    assert_eq!(workers[0].activity_kind, WorkerActivityKind::Idle);
    assert!(workers[0].active_job_id.is_none());
    assert!(workers[0].default_memory_limit_bytes.is_none());
    assert!(workers[0].effective_memory_ceiling_bytes.is_none());
}

#[tokio::test]
async fn worker_memory_telemetry_is_stored_exposed_and_omitted_for_legacy_workers() {
    let store = Arc::new(InMemoryStore::new());
    let app = build_router(AppState::new(Arc::clone(&store) as Arc<dyn MetadataStore>));

    let viewer_tok = create_and_login(&app, &store, "viewer.mem", vec![Role::Viewer]).await;
    let worker_tok = create_and_login(&app, &store, "worker.mem", vec![Role::Operator]).await;

    // 1. Modern worker reporting 64 MiB default and 512 MiB ceiling on /api/worker/work/lease.
    let (status, _) = send_json(
        &app,
        Method::POST,
        "/api/worker/work/lease",
        Some(&worker_tok),
        Some(json!({
            "worker_id": "worker-modern-1",
            "default_memory_limit_bytes": 67_108_864u64,
            "effective_memory_ceiling_bytes": 536_870_912u64,
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // 2. Second modern worker reporting 128 MiB default/ceiling on legacy /api/worker/lease.
    let (status, _) = send_json(
        &app,
        Method::POST,
        "/api/worker/lease",
        Some(&worker_tok),
        Some(json!({
            "worker_id": "worker-modern-2",
            "default_memory_limit_bytes": 134_217_728u64,
            "effective_memory_ceiling_bytes": 134_217_728u64,
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // 3. Legacy worker polling without telemetry fields.
    let (status, _) = send_json(
        &app,
        Method::POST,
        "/api/worker/lease",
        Some(&worker_tok),
        Some(json!({
            "worker_id": "worker-legacy-1",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // GET /api/system/workers exposes memory limits for modern workers and omits them for legacy.
    let (status, raw_body) = send_json(
        &app,
        Method::GET,
        "/api/system/workers",
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let raw_arr = raw_body.as_array().expect("workers json array");
    assert_eq!(raw_arr.len(), 3);

    let legacy_json = raw_arr
        .iter()
        .find(|w| w["worker_id"] == "worker-legacy-1")
        .expect("legacy worker");
    assert!(
        legacy_json.get("default_memory_limit_bytes").is_none(),
        "legacy worker must omit default_memory_limit_bytes: {legacy_json}"
    );
    assert!(
        legacy_json.get("effective_memory_ceiling_bytes").is_none(),
        "legacy worker must omit effective_memory_ceiling_bytes: {legacy_json}"
    );

    let workers: Vec<WorkerStatus> = serde_json::from_value(raw_body).expect("workers list");
    let w1 = workers
        .iter()
        .find(|w| w.worker_id == "worker-modern-1")
        .expect("worker-modern-1");
    assert_eq!(w1.default_memory_limit_bytes, Some(67_108_864));
    assert_eq!(w1.effective_memory_ceiling_bytes, Some(536_870_912));

    let w2 = workers
        .iter()
        .find(|w| w.worker_id == "worker-modern-2")
        .expect("worker-modern-2");
    assert_eq!(w2.default_memory_limit_bytes, Some(134_217_728));
    assert_eq!(w2.effective_memory_ceiling_bytes, Some(134_217_728));
}

#[tokio::test]
async fn worker_health_transitions_and_single_event_per_transition() {
    let store = InMemoryStore::new();
    let events = EventHub::new();
    let mut rx = events.subscribe();

    let t0 = Timestamp::from_second(1_800_000_000).expect("t0");

    // Join at t0.
    let joined = store
        .record_worker_activity(
            "worker-alpha",
            WorkerActivityKind::Discovery,
            Some("job-123".to_owned()),
            t0,
        )
        .await
        .expect("record join");
    assert_eq!(
        joined,
        Some(WorkerFleetTransition::Joined {
            worker_id: "worker-alpha".to_owned(),
        })
    );

    // Steady-state poll at t0 + 5s emits no transition.
    let t5 = t0 + SignedDuration::from_secs(5);
    let steady = store
        .record_worker_activity(
            "worker-alpha",
            WorkerActivityKind::Discovery,
            Some("job-123".to_owned()),
            t5,
        )
        .await
        .expect("record steady");
    assert_eq!(steady, None);

    // At t5 + 15s (boundary), still online.
    let at_online_edge = t5 + SignedDuration::from_secs(WORKER_ONLINE_THRESHOLD_SECS);
    let summary = store
        .worker_fleet_summary(at_online_edge)
        .await
        .expect("summary");
    assert_eq!(summary.active_workers_count, 1);
    assert_eq!(summary.stale_workers_count, 0);
    assert_eq!(summary.fleet_status, WorkerFleetStatus::Healthy);

    // At t5 + 16s (> 15s), transitions to stale and scheduler tick emits exactly one event.
    let t_stale = t5 + SignedDuration::from_secs(WORKER_ONLINE_THRESHOLD_SECS + 1);
    let _ = run_scheduler_tick(&store, &events, t_stale)
        .await
        .expect("tick stale");
    let summary = store.worker_fleet_summary(t_stale).await.expect("summary");
    assert_eq!(summary.active_workers_count, 0);
    assert_eq!(summary.stale_workers_count, 1);
    assert_eq!(summary.fleet_status, WorkerFleetStatus::Degraded);

    // Repeated tick while still stale emits zero additional events.
    let _ = run_scheduler_tick(&store, &events, t_stale + SignedDuration::from_secs(5))
        .await
        .expect("tick still stale");

    // At t5 + 61s (> 60s), transitions to offline and emits exactly one event.
    let t_offline = t5 + SignedDuration::from_secs(WORKER_STALE_THRESHOLD_SECS + 1);
    let _ = run_scheduler_tick(&store, &events, t_offline)
        .await
        .expect("tick offline");
    let summary = store
        .worker_fleet_summary(t_offline)
        .await
        .expect("summary");
    assert_eq!(summary.active_workers_count, 0);
    assert_eq!(summary.stale_workers_count, 0);
    assert_eq!(summary.fleet_status, WorkerFleetStatus::Offline);

    let list = store.list_workers(t_offline).await.expect("list");
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].status, WorkerHealthStatus::Offline);
    assert_eq!(list[0].uptime_secs, 0);
    assert!(list[0].active_job_id.is_none());

    // Repeated tick while offline emits zero additional events.
    let _ = run_scheduler_tick(&store, &events, t_offline + SignedDuration::from_secs(10))
        .await
        .expect("tick still offline");

    let mut emitted = Vec::new();
    while let Ok(shared) = rx.try_recv() {
        if shared.event.kind == RealtimeEventKind::WorkerFleetUpdated {
            emitted.push(shared.event.summary.clone());
        }
    }
    assert_eq!(
        emitted.len(),
        2,
        "expected exactly 1 stale and 1 offline event, got: {emitted:?}"
    );
    assert!(emitted[0].contains("stale"));
    assert!(emitted[1].contains("offline"));

    // Worker recovers at t_offline + 30s -> emits Recovered transition and resets uptime.
    let t_recover = t_offline + SignedDuration::from_secs(30);
    let recovered = store
        .record_worker_activity("worker-alpha", WorkerActivityKind::Idle, None, t_recover)
        .await
        .expect("recover");
    assert_eq!(
        recovered,
        Some(WorkerFleetTransition::Recovered {
            worker_id: "worker-alpha".to_owned(),
        })
    );
    let list = store
        .list_workers(t_recover + SignedDuration::from_secs(4))
        .await
        .expect("list after recover");
    assert_eq!(list[0].status, WorkerHealthStatus::Online);
    assert_eq!(list[0].uptime_secs, 4);
}

#[tokio::test]
async fn worker_registry_enforces_capacity_cap_and_24h_eviction() {
    let store = InMemoryStore::new();
    let t0 = Timestamp::from_second(1_800_000_000).expect("t0");

    for i in 0..(MAX_TRACKED_WORKERS + 10) {
        let ts = t0 + SignedDuration::from_secs(i64::try_from(i).unwrap());
        let _ = store
            .record_worker_activity(
                &format!("worker-{i:04}"),
                WorkerActivityKind::Idle,
                None,
                ts,
            )
            .await
            .expect("record worker");
    }

    let t_after = t0 + SignedDuration::from_secs(i64::try_from(MAX_TRACKED_WORKERS + 10).unwrap());
    let listed = store.list_workers(t_after).await.expect("list workers");
    assert_eq!(listed.len(), MAX_TRACKED_WORKERS);

    // After > 24h without heartbeats, reconcile evicts all expired offline workers.
    let t_evict = t_after + SignedDuration::from_secs(WORKER_EVICTION_TTL_SECS + 1);
    let _ = store
        .reconcile_worker_fleet(t_evict)
        .await
        .expect("reconcile evict");
    let listed_after_evict = store
        .list_workers(t_evict)
        .await
        .expect("list after eviction");
    assert!(listed_after_evict.is_empty());
}

#[tokio::test]
async fn worker_registry_bounds_memory_telemetry_and_clears_on_offline_reconcile() {
    let store = InMemoryStore::new();
    let t0 = Timestamp::from_second(1_800_000_000).expect("t0");

    // Values exceeding MAX_BUDGET_CAPACITY are ignored (not stored).
    let over_cap = (unbak_core::MAX_BUDGET_CAPACITY as u64) + 1;
    let _ = store
        .record_worker_activity_with_telemetry(
            "worker-mem-bounds",
            WorkerActivityKind::Idle,
            None,
            unbak_server::models::WorkerMemoryTelemetry {
                default_memory_limit_bytes: Some(over_cap),
                effective_memory_ceiling_bytes: Some(over_cap),
            },
            t0,
        )
        .await
        .expect("record over-cap telemetry");

    let listed = store.list_workers(t0).await.expect("list after over-cap");
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].default_memory_limit_bytes, None);
    assert_eq!(listed[0].effective_memory_ceiling_bytes, None);

    // Valid values within [1, MAX_BUDGET_CAPACITY] are recorded.
    let t1 = t0 + SignedDuration::from_secs(5);
    let _ = store
        .record_worker_activity_with_telemetry(
            "worker-mem-bounds",
            WorkerActivityKind::Idle,
            None,
            unbak_server::models::WorkerMemoryTelemetry {
                default_memory_limit_bytes: Some(64 * 1024 * 1024),
                effective_memory_ceiling_bytes: Some(unbak_core::MAX_BUDGET_CAPACITY as u64),
            },
            t1,
        )
        .await
        .expect("record valid telemetry");

    let listed = store.list_workers(t1).await.expect("list after valid");
    assert_eq!(listed[0].default_memory_limit_bytes, Some(64 * 1024 * 1024));
    assert_eq!(
        listed[0].effective_memory_ceiling_bytes,
        Some(unbak_core::MAX_BUDGET_CAPACITY as u64)
    );

    // Reconciling to Offline clears memory telemetry immediately.
    let t_offline = t1 + SignedDuration::from_secs(WORKER_STALE_THRESHOLD_SECS + 1);
    let transitions = store
        .reconcile_worker_fleet(t_offline)
        .await
        .expect("reconcile offline");
    assert_eq!(
        transitions,
        vec![WorkerFleetTransition::WentOffline {
            worker_id: "worker-mem-bounds".to_owned(),
        }]
    );

    let listed = store
        .list_workers(t_offline)
        .await
        .expect("list after offline reconcile");
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].status, WorkerHealthStatus::Offline);
    assert_eq!(listed[0].default_memory_limit_bytes, None);
    assert_eq!(listed[0].effective_memory_ceiling_bytes, None);
}
