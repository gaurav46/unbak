//! Integration tests for pipeline UTC cron scheduling:
//! - HTTP 400 validation on `POST /api/pipelines` and `PATCH /api/pipelines/{id}/schedule`
//! - Pause, resume, edit, and clear-to-manual transitions
//! - RBAC enforcement (`pipelines:manage`)
//! - In-process scheduler execution (`Planned` run + partitions + `last_scheduled_at`/`next_run_at`)
//! - Single-active-run overlap protection (`planned`, `running`, `committing`)
//! - Signed ML-DSA-65 audit entries and real-time WebSocket `RunStarted` / `PipelineUpdated` events
//! - Clean scheduler task termination on `shutdown_token.cancel()`

#![forbid(unsafe_code)]
#![allow(clippy::expect_used, clippy::unwrap_used)]

use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use jiff::SignedDuration;
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;
use tower::ServiceExt;
use unbak_server::models::{
    AuditListResponse, AuditVerifyResponse, LoginResponse, Pipeline, Role, RunListResponse,
    RunStatus, ScheduledTickOutcome,
};
use unbak_server::{
    AppState, EventHub, InMemoryStore, MetadataStore, NewUser, RealtimeEventKind, build_router,
    hash_password_async, run_scheduler_tick, secret_string, spawn_scheduler,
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
    password: &str,
    roles: Vec<Role>,
) -> String {
    let hash = hash_password_async(secret_string(password))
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
        Some(json!({ "username": username, "password": password })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let login: LoginResponse = serde_json::from_value(body).expect("login response");
    login.access_token
}

struct TestFixture {
    store: Arc<InMemoryStore>,
    events: EventHub,
    app: Router,
    operator_tok: String,
    viewer_tok: String,
    connection_id: Uuid,
    sink_id: Uuid,
    policy_id: Uuid,
}

async fn setup_fixture() -> TestFixture {
    let store = Arc::new(InMemoryStore::new());
    let events = EventHub::new();
    let app = build_router(AppState::new(store.clone()).with_events(events.clone()));

    let operator_tok = create_and_login(
        &app,
        &store,
        "operator.sched",
        "SyntheticPass!1234",
        vec![Role::Operator, Role::DataSteward],
    )
    .await;
    let approver_tok = create_and_login(
        &app,
        &store,
        "approver.sched",
        "SyntheticPass!1234",
        vec![Role::Approver],
    )
    .await;
    let viewer_tok = create_and_login(
        &app,
        &store,
        "viewer.sched",
        "SyntheticPass!1234",
        vec![Role::Viewer],
    )
    .await;

    let (st, conn_body) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&operator_tok),
        Some(json!({
            "name": "sched-pg-src",
            "kind": "postgres",
            "config": { "host": "db.example.com", "port": 5432, "database": "synthetic_db" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create connection: {conn_body}");
    let connection_id: Uuid =
        serde_json::from_value(conn_body["id"].clone()).expect("connection_id");

    let (st, sink_body) = send_json(
        &app,
        Method::POST,
        "/api/sinks",
        Some(&operator_tok),
        Some(json!({
            "name": "sched-lake-sink",
            "kind": "iceberg",
            "config": { "warehouse": "s3://synthetic-lake/warehouse", "namespace": "deid" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create sink: {sink_body}");
    let sink_id: Uuid = serde_json::from_value(sink_body["id"].clone()).expect("sink_id");

    let (st, pol_body) = send_json(
        &app,
        Method::POST,
        "/api/policies",
        Some(&operator_tok),
        Some(json!({
            "name": "sched-policy",
            "environment": "lower-env",
            "connection_id": connection_id,
            "sink_id": sink_id,
            "target_mode": "lake"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create policy: {pol_body}");
    let policy_id: Uuid = serde_json::from_value(pol_body["id"].clone()).expect("policy_id");

    let (st, ver_body) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions"),
        Some(&operator_tok),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "public",
                    "table_name": "patients",
                    "columns": [
                        { "column": "id", "action": "keep", "classification": "public" },
                        { "column": "ssn", "action": "drop", "classification": "phi.direct" }
                    ],
                    "row_rules": []
                }]
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create version: {ver_body}");

    let (st, sub_body) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/submit"),
        Some(&operator_tok),
        Some(json!({ "comment": "ready for approval" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "submit version: {sub_body}");

    let (st, app_body) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/approve"),
        Some(&approver_tok),
        Some(json!({ "comment": "approved" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "approve version: {app_body}");

    TestFixture {
        store,
        events,
        app,
        operator_tok,
        viewer_tok,
        connection_id,
        sink_id,
        policy_id,
    }
}

#[tokio::test]
async fn create_and_patch_schedule_validate_cron_enforce_rbac_and_toggle_states() {
    let fx = setup_fixture().await;

    // 1. Invalid cron on POST /api/pipelines returns HTTP 400.
    let (status, err_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "bad-cron-pipe",
            "connection_id": fx.connection_id,
            "sink_id": fx.sink_id,
            "policy_id": fx.policy_id,
            "policy_version": 1,
            "target_mode": "lake",
            "schedule_cron": "99 25 * * *"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "body: {err_body}");
    assert_eq!(err_body["error"]["code"], "bad_request");

    // 2. Valid cron on POST /api/pipelines succeeds with schedule_enabled = true & next_run_at.
    let (status, body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "nightly-claims",
            "connection_id": fx.connection_id,
            "sink_id": fx.sink_id,
            "policy_id": fx.policy_id,
            "policy_version": 1,
            "target_mode": "lake",
            "schedule_cron": "0 2 * * *"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "body: {body}");
    let pipe: Pipeline = serde_json::from_value(body).expect("pipeline");
    assert_eq!(pipe.schedule_cron.as_deref(), Some("0 2 * * *"));
    assert!(pipe.schedule_enabled);
    assert!(pipe.next_run_at.is_some());
    assert!(pipe.last_scheduled_at.is_none());

    // 3. RBAC: Viewer lacks pipelines:manage -> 403 Forbidden on PATCH /api/pipelines/{id}/schedule.
    let (status, _) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipelines/{}/schedule", pipe.id),
        Some(&fx.viewer_tok),
        Some(json!({ "schedule_enabled": false })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // 4. Invalid cron on PATCH returns HTTP 400.
    let (status, err_body) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipelines/{}/schedule", pipe.id),
        Some(&fx.operator_tok),
        Some(json!({ "schedule_cron": "0 0 31 2 *" })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "body: {err_body}");

    // 5. Subscribe to EventHub, pause schedule (preserving cron, clearing next_run_at).
    let mut rx = fx.events.subscribe();
    let (status, body) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipelines/{}/schedule", pipe.id),
        Some(&fx.operator_tok),
        Some(json!({ "schedule_enabled": false })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "body: {body}");
    let paused: Pipeline = serde_json::from_value(body).expect("paused pipeline");
    assert_eq!(paused.schedule_cron.as_deref(), Some("0 2 * * *"));
    assert!(!paused.schedule_enabled);
    assert!(paused.next_run_at.is_none());

    let ev = rx.try_recv().expect("expected pipeline_updated event");
    assert_eq!(ev.event.kind, RealtimeEventKind::PipelineUpdated);
    assert_eq!(ev.event.resource_id, pipe.id.to_string());

    // 6. Resume schedule -> recomputes next_run_at.
    let (status, body) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipelines/{}/schedule", pipe.id),
        Some(&fx.operator_tok),
        Some(json!({ "schedule_enabled": true })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "body: {body}");
    let resumed: Pipeline = serde_json::from_value(body).expect("resumed pipeline");
    assert_eq!(resumed.schedule_cron.as_deref(), Some("0 2 * * *"));
    assert!(resumed.schedule_enabled);
    assert!(resumed.next_run_at.is_some());

    // 7. Update cron expression -> normalizes and recalculates next_run_at.
    let (status, body) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipelines/{}/schedule", pipe.id),
        Some(&fx.operator_tok),
        Some(json!({ "schedule_cron": "*/15 * * * *" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "body: {body}");
    let updated: Pipeline = serde_json::from_value(body).expect("updated pipeline");
    assert_eq!(updated.schedule_cron.as_deref(), Some("*/15 * * * *"));
    assert!(updated.schedule_enabled);
    assert!(updated.next_run_at.is_some());

    // 8. Clear schedule to manual-only via schedule_cron: null.
    let (status, body) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipelines/{}/schedule", pipe.id),
        Some(&fx.operator_tok),
        Some(json!({ "schedule_cron": null, "schedule_enabled": false })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "body: {body}");
    let manual: Pipeline = serde_json::from_value(body).expect("manual pipeline");
    assert!(manual.schedule_cron.is_none());
    assert!(!manual.schedule_enabled);
    assert!(manual.next_run_at.is_none());

    // 9. Enabling schedule without cron returns HTTP 400.
    let (status, _) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipelines/{}/schedule", pipe.id),
        Some(&fx.operator_tok),
        Some(json!({ "schedule_enabled": true })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn scheduler_starts_due_runs_skips_overlaps_writes_signed_audit_and_emits_events() {
    let fx = setup_fixture().await;

    let (status, body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "every-15m-pipeline",
            "connection_id": fx.connection_id,
            "sink_id": fx.sink_id,
            "policy_id": fx.policy_id,
            "policy_version": 1,
            "target_mode": "lake",
            "schedule_cron": "*/15 * * * *"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let pipe: Pipeline = serde_json::from_value(body).expect("pipeline");
    let first_slot = pipe.next_run_at.expect("initial next_run_at");

    // Subscribe to EventHub before running scheduler tick.
    let mut rx = fx.events.subscribe();

    // Tick 1 second before first_slot -> nothing due.
    let before_slot = first_slot
        .checked_sub(SignedDuration::from_secs(1))
        .expect("sub");
    let outcomes = run_scheduler_tick(fx.store.as_ref(), &fx.events, before_slot)
        .await
        .expect("tick before slot");
    assert!(outcomes.is_empty());

    // Tick at first_slot -> starts a Planned run with partitions, updates timestamps, emits events.
    let outcomes = run_scheduler_tick(fx.store.as_ref(), &fx.events, first_slot)
        .await
        .expect("tick at first slot");
    assert_eq!(outcomes.len(), 1);
    let (first_run_id, second_slot) = match &outcomes[0] {
        ScheduledTickOutcome::Started { pipeline, run } => {
            assert_eq!(run.status, RunStatus::Planned);
            assert!(!run.partitions.is_empty());
            assert_eq!(pipeline.last_scheduled_at, Some(first_slot));
            let next = pipeline.next_run_at.expect("advanced next_run_at");
            assert!(next > first_slot);
            (run.id, next)
        }
        other => panic!("expected Started outcome, got {other:?}"),
    };

    let ev1 = rx.try_recv().expect("expected RunStarted event");
    let ev2 = rx.try_recv().expect("expected PipelineUpdated event");
    assert_eq!(ev1.event.kind, RealtimeEventKind::RunStarted);
    assert_eq!(ev1.event.resource_id, first_run_id.to_string());
    assert_eq!(ev2.event.kind, RealtimeEventKind::PipelineUpdated);
    assert_eq!(ev2.event.resource_id, pipe.id.to_string());

    // Tick at second_slot while first_run_id is still Planned -> skipped due to overlap!
    let outcomes = run_scheduler_tick(fx.store.as_ref(), &fx.events, second_slot)
        .await
        .expect("tick at second slot");
    assert_eq!(outcomes.len(), 1);
    let third_slot = match &outcomes[0] {
        ScheduledTickOutcome::Skipped {
            pipeline,
            reason,
            active_run_id,
        } => {
            assert_eq!(*reason, "active_run_overlap");
            assert_eq!(*active_run_id, Some(first_run_id));
            // last_scheduled_at remains first_slot; next_run_at advanced past second_slot.
            assert_eq!(pipeline.last_scheduled_at, Some(first_slot));
            let next = pipeline.next_run_at.expect("advanced next_run_at");
            assert!(next > second_slot);
            next
        }
        other => panic!("expected Skipped outcome, got {other:?}"),
    };

    let skip_ev = rx.try_recv().expect("expected skip PipelineUpdated event");
    assert_eq!(skip_ev.event.kind, RealtimeEventKind::PipelineUpdated);

    // Abort the first run so the pipeline is no longer active.
    let (st, abort_body) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/runs/{first_run_id}/abort"),
        Some(&fx.operator_tok),
        Some(json!({ "reason": "clearing active run for next scheduled slot" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "abort: {abort_body}");

    // Tick at third_slot -> starts a second run now that no active run overlaps.
    let outcomes = run_scheduler_tick(fx.store.as_ref(), &fx.events, third_slot)
        .await
        .expect("tick at third slot");
    assert_eq!(outcomes.len(), 1);
    assert!(matches!(outcomes[0], ScheduledTickOutcome::Started { .. }));

    // Verify exactly 2 runs exist for this pipeline.
    let (st, runs_body) = send_json(
        &fx.app,
        Method::GET,
        &format!("/api/runs?pipeline_id={}", pipe.id),
        Some(&fx.operator_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let runs: RunListResponse = serde_json::from_value(runs_body).expect("runs");
    assert_eq!(runs.runs.len(), 2);
    assert_eq!(runs.total, 2);
    assert!(!runs.has_more);

    // Verify hash-chained ML-DSA-65 audit log integrity and presence of scheduled start + skip entries.
    let verify: AuditVerifyResponse = fx.store.verify_audit_log().await.expect("verify audit");
    assert!(verify.chain_valid, "audit hash chain must remain valid");
    assert!(
        verify.pqc_signatures_valid,
        "audit ML-DSA-65 signatures must remain valid"
    );
    let audit: AuditListResponse = fx
        .store
        .list_audit(unbak_server::AuditListParams::default())
        .await
        .expect("list audit");
    assert!(
        audit
            .entries
            .iter()
            .any(|e| e.action == "run.start"
                && e.metadata.get("trigger") == Some(&json!("schedule"))),
        "expected scheduled run.start audit entry"
    );
    assert!(
        audit
            .entries
            .iter()
            .any(|e| e.action == "pipeline.schedule.skipped"
                && e.metadata.get("reason") == Some(&json!("active_run_overlap"))),
        "expected active_run_overlap audit entry"
    );
}

#[tokio::test]
async fn spawn_scheduler_exits_cleanly_when_shutdown_token_cancels() {
    let store: Arc<dyn MetadataStore> = Arc::new(InMemoryStore::new());
    let events = EventHub::new();
    let shutdown = CancellationToken::new();

    let handle = spawn_scheduler(store, events, shutdown.clone(), Duration::from_secs(15));
    tokio::task::yield_now().await;
    shutdown.cancel();

    tokio::time::timeout(Duration::from_secs(2), handle)
        .await
        .expect("scheduler must stop promptly on cancellation")
        .expect("scheduler task must not panic");
}

#[tokio::test]
async fn patch_pipeline_validates_cron_and_recomputes_schedule_state() {
    let fx = setup_fixture().await;

    // 1. Create a manual pipeline (no cron schedule).
    let (st, created_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "patch-cron-pipe",
            "connection_id": fx.connection_id,
            "sink_id": fx.sink_id,
            "policy_id": fx.policy_id,
            "policy_version": 1,
            "target_mode": "lake"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create: {created_body}");
    let pipe: Pipeline = serde_json::from_value(created_body).expect("pipeline");
    assert_eq!(pipe.schedule_cron, None);
    assert!(!pipe.schedule_enabled);
    assert_eq!(pipe.next_run_at, None);

    // 2. PATCH /api/pipelines/{id} rejects malformed cron expressions with HTTP 400.
    let (st, bad_body) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipelines/{}", pipe.id),
        Some(&fx.operator_tok),
        Some(json!({ "schedule_cron": "99 25 * * *" })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST, "invalid cron: {bad_body}");

    // 3. PATCH /api/pipelines/{id} with a valid cron enables the schedule and computes next_run_at.
    let (st, enabled_body) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipelines/{}", pipe.id),
        Some(&fx.operator_tok),
        Some(json!({ "schedule_cron": "*/10   * * * *" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "enable via patch: {enabled_body}");
    let enabled: Pipeline = serde_json::from_value(enabled_body).expect("enabled pipeline");
    assert_eq!(enabled.schedule_cron.as_deref(), Some("*/10 * * * *"));
    assert!(enabled.schedule_enabled);
    assert!(enabled.next_run_at.is_some());

    // 4. Pause schedule, then PATCH schedule_cron -> stays paused with next_run_at cleared.
    let (st, paused_body) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipelines/{}/schedule", pipe.id),
        Some(&fx.operator_tok),
        Some(json!({ "schedule_enabled": false })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "pause: {paused_body}");

    let (st, updated_paused_body) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipelines/{}", pipe.id),
        Some(&fx.operator_tok),
        Some(json!({ "schedule_cron": "0 3 * * *" })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::OK,
        "patch while paused: {updated_paused_body}"
    );
    let updated_paused: Pipeline =
        serde_json::from_value(updated_paused_body).expect("updated paused pipeline");
    assert_eq!(updated_paused.schedule_cron.as_deref(), Some("0 3 * * *"));
    assert!(!updated_paused.schedule_enabled);
    assert_eq!(updated_paused.next_run_at, None);

    // 5. PATCH /api/pipelines/{id} with schedule_cron: null clears schedule state cleanly.
    let (st, cleared_body) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipelines/{}", pipe.id),
        Some(&fx.operator_tok),
        Some(json!({ "schedule_cron": null })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "clear via patch: {cleared_body}");
    let cleared: Pipeline = serde_json::from_value(cleared_body).expect("cleared pipeline");
    assert_eq!(cleared.schedule_cron, None);
    assert_eq!(cleared.schedule_timezone, None);
    assert!(!cleared.schedule_enabled);
    assert_eq!(cleared.next_run_at, None);
}

#[tokio::test]
async fn pipeline_schedule_supports_iana_timezones_and_clears_on_manual() {
    let fx = setup_fixture().await;

    // 1. Invalid IANA timezone on POST /api/pipelines returns HTTP 400.
    let (status, err_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "bad-tz-pipe",
            "connection_id": fx.connection_id,
            "sink_id": fx.sink_id,
            "policy_id": fx.policy_id,
            "policy_version": 1,
            "target_mode": "lake",
            "schedule_cron": "0 2 * * *",
            "schedule_timezone": "Mars/Olympus_Mons"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "body: {err_body}");
    assert_eq!(err_body["error"]["code"], "bad_request");

    // 1b. Trailing ASCII control characters (e.g. newline) are rejected before trim on POST.
    let (status, err_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "bad-ctrl-tz-pipe",
            "connection_id": fx.connection_id,
            "sink_id": fx.sink_id,
            "policy_id": fx.policy_id,
            "policy_version": 1,
            "target_mode": "lake",
            "schedule_cron": "0 2 * * *",
            "schedule_timezone": "America/New_York\n"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "body: {err_body}");
    assert_eq!(err_body["error"]["code"], "bad_request");

    // 2. Valid IANA timezone on POST /api/pipelines persists schedule_timezone.
    let (status, body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "ny-scheduled-pipe",
            "connection_id": fx.connection_id,
            "sink_id": fx.sink_id,
            "policy_id": fx.policy_id,
            "policy_version": 1,
            "target_mode": "lake",
            "schedule_cron": "0 2 * * *",
            "schedule_timezone": "America/New_York"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "body: {body}");
    let pipe: Pipeline = serde_json::from_value(body).expect("pipeline");
    assert_eq!(pipe.schedule_cron.as_deref(), Some("0 2 * * *"));
    assert_eq!(pipe.schedule_timezone.as_deref(), Some("America/New_York"));
    assert!(pipe.schedule_enabled);
    assert!(pipe.next_run_at.is_some());

    // 3. Invalid timezone (including control characters) on PATCH /api/pipelines/{id}/schedule returns HTTP 400.
    for bad_tz in ["Not/A_Zone", "America/New_York\n", "\n"] {
        let (status, err_body) = send_json(
            &fx.app,
            Method::PATCH,
            &format!("/api/pipelines/{}/schedule", pipe.id),
            Some(&fx.operator_tok),
            Some(json!({ "schedule_timezone": bad_tz })),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::BAD_REQUEST,
            "expected 400 for timezone {bad_tz:?}, body: {err_body}"
        );
    }

    // 4. Updating timezone via PATCH /api/pipelines/{id}/schedule updates timezone & event summary.
    let mut rx = fx.events.subscribe();
    let (status, body) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipelines/{}/schedule", pipe.id),
        Some(&fx.operator_tok),
        Some(json!({ "schedule_timezone": "Europe/London" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "body: {body}");
    let london: Pipeline = serde_json::from_value(body).expect("london pipeline");
    assert_eq!(london.schedule_timezone.as_deref(), Some("Europe/London"));
    assert!(london.schedule_enabled);
    assert!(london.next_run_at.is_some());
    let ev = rx.try_recv().expect("expected pipeline_updated event");
    assert!(
        ev.event.summary.contains("Europe/London"),
        "expected timezone in event summary, got: {}",
        ev.event.summary
    );

    // 5. Clearing schedule to manual-only clears schedule_timezone to null.
    let (status, body) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipelines/{}/schedule", pipe.id),
        Some(&fx.operator_tok),
        Some(json!({ "schedule_cron": null, "schedule_enabled": false })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "body: {body}");
    let manual: Pipeline = serde_json::from_value(body).expect("manual pipeline");
    assert_eq!(manual.schedule_cron, None);
    assert_eq!(manual.schedule_timezone, None);
    assert!(!manual.schedule_enabled);
    assert_eq!(manual.next_run_at, None);
}
