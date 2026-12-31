//! Integration tests for pipeline UTC cron scheduling:
//! - HTTP 400 validation on `POST /api/pipelines` and `PATCH /api/pipelines/{id}/schedule`
//! - Pause, resume, edit, and clear-to-manual transitions
//! - RBAC enforcement (`pipelines:manage`)
//! - In-process scheduler execution (`Planned` run + partitions + `last_scheduled_at`/`next_run_at`)
//! - Single-active-run overlap protection (`planned`, `running`, `committing`)
//! - Signed ML-DSA-65 audit entries and real-time WebSocket `RunStarted` / `PipelineUpdated` events
//! - Clean scheduler task termination on `shutdown_token.cancel()`

#![forbid(unsafe_code)]
#![expect(clippy::expect_used)]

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
    AuditListResponse, AuditVerifyResponse, DEFAULT_FAILURE_AUTO_DISABLE_COUNT,
    DEFAULT_FAILURE_AUTO_DISABLE_WINDOW_HOURS, DEFAULT_FAILURE_WARNING_COUNT,
    DEFAULT_FAILURE_WARNING_WINDOW_HOURS, FailPartitionRequest, HeartbeatRequest,
    LeasePartitionRequest, LoginResponse, PartitionStatus, Pipeline, PipelineFailureAlert, Role,
    Run, RunListResponse, RunStatus, ScheduledTickOutcome,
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
    let is_worker = roles.contains(&Role::Operator);
    let user = store
        .create_user(NewUser {
            username: username.to_owned(),
            display_name: format!("Synthetic {username}"),
            password_hash: hash,
            roles,
        })
        .await
        .expect("create user");
    if is_worker {
        store
            .mark_service_account(user.id)
            .await
            .expect("mark worker service account");
    }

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

    let operator_pw = format!("pw-{}!Aa1", Uuid::new_v4());
    let approver_pw = format!("pw-{}!Aa1", Uuid::new_v4());
    let viewer_pw = format!("pw-{}!Aa1", Uuid::new_v4());
    let operator_tok = create_and_login(
        &app,
        &store,
        "operator.sched",
        &operator_pw,
        vec![Role::Operator, Role::DataSteward],
    )
    .await;
    let approver_tok = create_and_login(
        &app,
        &store,
        "approver.sched",
        &approver_pw,
        vec![Role::Approver],
    )
    .await;
    let viewer_tok =
        create_and_login(&app, &store, "viewer.sched", &viewer_pw, vec![Role::Viewer]).await;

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
            "object_store_url": "s3://synthetic-lake/warehouse",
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
            "pre_run_freshness_check_enabled": false,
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
async fn failure_thresholds_warning_auto_pause_commit_reset_and_resume() {
    let fx = setup_fixture().await;

    let (st, created_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "hourly-orders-sync",
            "connection_id": fx.connection_id,
            "sink_id": fx.sink_id,
            "policy_id": fx.policy_id,
            "policy_version": 1,
            "target_mode": "lake",
            "schedule_cron": "0 * * * *"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create: {created_body}");
    let pipe: Pipeline = serde_json::from_value(created_body).expect("pipeline");
    assert_eq!(pipe.consecutive_failures, 0);
    assert_eq!(
        pipe.failure_warning_count,
        Some(DEFAULT_FAILURE_WARNING_COUNT)
    );
    assert_eq!(
        pipe.failure_warning_window_hours,
        DEFAULT_FAILURE_WARNING_WINDOW_HOURS
    );
    assert_eq!(
        pipe.failure_auto_disable_count,
        Some(DEFAULT_FAILURE_AUTO_DISABLE_COUNT)
    );
    assert_eq!(
        pipe.failure_auto_disable_window_hours,
        DEFAULT_FAILURE_AUTO_DISABLE_WINDOW_HOURS
    );

    let t0 = jiff::Timestamp::from_second(1_800_000_000).expect("t0");

    // Helper: start a run, lease its first partition, and fail it at `ts`.
    async fn start_and_fail(
        fx: &TestFixture,
        pipeline_id: Uuid,
        ts: jiff::Timestamp,
        retryable: bool,
    ) -> unbak_server::models::FailPartitionOutcome {
        let (st, run_body) = send_json(
            &fx.app,
            Method::POST,
            &format!("/api/pipelines/{pipeline_id}/runs"),
            Some(&fx.operator_tok),
            Some(json!({})),
        )
        .await;
        assert_eq!(st, StatusCode::CREATED, "start run: {run_body}");
        let leased = fx
            .store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: "worker-test".to_owned(),
                    run_id: None,
                    lease_ttl_secs: Some(60),
                    default_memory_limit_bytes: None,
                    effective_memory_ceiling_bytes: None,
                    zone: None,
                },
                ts,
            )
            .await
            .expect("lease")
            .expect("expected pending partition");
        fx.store
            .fail_partition_at(
                leased.id,
                FailPartitionRequest {
                    worker_id: "worker-test".to_owned(),
                    error_kind: "source_connection_timeout".to_owned(),
                    error_detail: "connection timed out".to_owned(),
                    retryable,
                    failure_origin: None,
                    error_category: None,
                    log_entries: Vec::new(),
                    rows_rejected: 0,
                    rejection_reasons: Default::default(),
                    dead_letter_artifacts: Vec::new(),
                },
                ts,
            )
            .await
            .expect("fail_partition_at")
    }

    // 1. Non-terminal retryable failure and manual abort must NOT increment consecutive_failures.
    let retry_outcome = start_and_fail(&fx, pipe.id, t0, true).await;
    assert!(retry_outcome.pipeline_alert.is_none());
    let run_to_abort_id = retry_outcome.partition.run_id;
    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/runs/{run_to_abort_id}/abort"),
        Some(&fx.operator_tok),
        Some(json!({ "reason": "operator cancelled" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let fetched = fx
        .store
        .list_pipelines()
        .await
        .expect("list")
        .into_iter()
        .find(|p| p.id == pipe.id)
        .expect("pipeline");
    assert_eq!(fetched.consecutive_failures, 0);
    assert_eq!(fetched.first_failure_at, None);

    // 2. 19 consecutive terminal failures spanning 4 days -> no warning yet.
    for i in 0..19_i64 {
        let ts = t0 + SignedDuration::from_hours(i * 5);
        let outcome = start_and_fail(&fx, pipe.id, ts, false).await;
        assert!(
            outcome.pipeline_alert.is_none(),
            "unexpected alert on failure {}",
            i + 1
        );
    }

    // 3. 20th failure at >= 96h (4 days) -> emits Warning exactly once.
    let t_warn = t0 + SignedDuration::from_hours(96);
    let warn_outcome = start_and_fail(&fx, pipe.id, t_warn, false).await;
    match warn_outcome.pipeline_alert {
        Some(PipelineFailureAlert::Warning { pipeline }) => {
            assert_eq!(pipeline.consecutive_failures, 20);
            assert_eq!(pipeline.first_failure_at, Some(t0));
            assert_eq!(pipeline.failure_warning_sent_at, Some(t_warn));
            assert!(pipeline.schedule_enabled);
        }
        other => panic!("expected Warning alert at 20 failures / 4 days, got {other:?}"),
    }

    // 4. Failures 21..29 do NOT re-emit Warning and do NOT auto-disable yet.
    for i in 21..=29_i64 {
        let ts = t_warn + SignedDuration::from_hours((i - 20) * 6);
        let outcome = start_and_fail(&fx, pipe.id, ts, false).await;
        assert!(
            outcome.pipeline_alert.is_none(),
            "expected no repeat alert on failure {i}, got {:?}",
            outcome.pipeline_alert
        );
    }

    // 5. 30th failure at >= 168h (7 days) -> AutoDisabled, schedule_enabled = false, next_run_at = None.
    let t_disable = t0 + SignedDuration::from_hours(168);
    let disable_outcome = start_and_fail(&fx, pipe.id, t_disable, false).await;
    match disable_outcome.pipeline_alert {
        Some(PipelineFailureAlert::AutoDisabled { pipeline }) => {
            assert_eq!(pipeline.consecutive_failures, 30);
            assert!(!pipeline.schedule_enabled);
            assert_eq!(pipeline.next_run_at, None);
            assert_eq!(pipeline.auto_disabled_at, Some(t_disable));
            let reason = pipeline.auto_disable_reason.expect("auto_disable_reason");
            assert!(reason.contains("30 consecutive failures"));
            assert!(reason.contains("7 days"));
            assert!(reason.contains("source_connection_timeout"));
        }
        other => panic!("expected AutoDisabled alert at 30 failures / 7 days, got {other:?}"),
    }

    // 6. Scheduler stops firing the auto-disabled pipeline.
    let outcomes = fx
        .store
        .evaluate_scheduled_pipelines(t_disable + SignedDuration::from_hours(2))
        .await
        .expect("evaluate_scheduled_pipelines");
    assert!(outcomes.is_empty(), "auto-disabled pipeline must not fire");

    // 7. Reset & Resume via PATCH /api/pipelines/{id}/schedule clears streak and auto-disable state.
    let (st, resumed_body) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipelines/{}/schedule", pipe.id),
        Some(&fx.operator_tok),
        Some(json!({ "schedule_enabled": true })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "resume: {resumed_body}");
    let resumed: Pipeline = serde_json::from_value(resumed_body).expect("resumed");
    assert!(resumed.schedule_enabled);
    assert!(resumed.next_run_at.is_some());
    assert_eq!(resumed.consecutive_failures, 0);
    assert_eq!(resumed.first_failure_at, None);
    assert_eq!(resumed.failure_warning_sent_at, None);
    assert_eq!(resumed.auto_disabled_at, None);
    assert_eq!(resumed.auto_disable_reason, None);

    // 8. Fail twice, then commit a successful run -> resets streak to 0.
    start_and_fail(
        &fx,
        pipe.id,
        t_disable + SignedDuration::from_hours(1),
        false,
    )
    .await;
    start_and_fail(
        &fx,
        pipe.id,
        t_disable + SignedDuration::from_hours(2),
        false,
    )
    .await;
    let before_commit = fx
        .store
        .list_pipelines()
        .await
        .expect("list")
        .into_iter()
        .find(|p| p.id == pipe.id)
        .expect("pipeline");
    assert_eq!(before_commit.consecutive_failures, 2);
    assert!(before_commit.first_failure_at.is_some());

    let (st, run_body) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/pipelines/{}/runs", pipe.id),
        Some(&fx.operator_tok),
        Some(json!({})),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let ok_run: Run = serde_json::from_value(run_body).expect("run");
    for _ in 0..ok_run.partitions.len() {
        let leased = fx
            .store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: "worker-test".to_owned(),
                    run_id: Some(ok_run.id),
                    lease_ttl_secs: Some(60),
                    default_memory_limit_bytes: None,
                    effective_memory_ceiling_bytes: None,
                    zone: None,
                },
                jiff::Timestamp::now(),
            )
            .await
            .expect("lease")
            .expect("partition");
        let (st, complete_body) = send_json(
            &fx.app,
            Method::POST,
            &format!("/api/worker/partitions/{}/complete", leased.id),
            Some(&fx.operator_tok),
            Some(json!({
                "worker_id": "worker-test",
                "write_manifest": {
                    "partition_id": leased.partition_id,
                    "rows_in": 10,
                    "rows_out": 10,
                    "bytes_written": 128,
                    "artifact_ids": ["part-0.parquet"]
                },
                "lineage_edges": []
            })),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "complete: {complete_body}");
    }
    let (st, commit_body) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/runs/{}/commit", ok_run.id),
        Some(&fx.operator_tok),
        Some(json!({
            "commit_id": "commit-ok-1",
            "leak_scan_passed": true,
            "fuzzy_pages_measured": 0
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "commit: {commit_body}");
    let after_commit = fx
        .store
        .list_pipelines()
        .await
        .expect("list")
        .into_iter()
        .find(|p| p.id == pipe.id)
        .expect("pipeline");
    assert_eq!(after_commit.consecutive_failures, 0);
    assert_eq!(after_commit.first_failure_at, None);
    assert_eq!(after_commit.failure_warning_sent_at, None);
}

#[tokio::test]
async fn failure_thresholds_validation_explicit_disable_and_http_events() {
    let fx = setup_fixture().await;
    let mut rx = fx.events.subscribe();

    let (st, created_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "custom-threshold-pipe",
            "connection_id": fx.connection_id,
            "sink_id": fx.sink_id,
            "policy_id": fx.policy_id,
            "policy_version": 1,
            "target_mode": "lake",
            "schedule_cron": "0 * * * *"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let pipe: Pipeline = serde_json::from_value(created_body).expect("pipeline");

    // 1. Validation: warning count >= auto-disable count returns 422.
    let (st, _) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipelines/{}/schedule", pipe.id),
        Some(&fx.operator_tok),
        Some(json!({
            "failure_warning_count": 10,
            "failure_auto_disable_count": 10
        })),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);

    let (st, _) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipelines/{}/schedule", pipe.id),
        Some(&fx.operator_tok),
        Some(json!({ "failure_warning_count": 0 })),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);

    let (st, _) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipelines/{}/schedule", pipe.id),
        Some(&fx.operator_tok),
        Some(json!({ "failure_warning_window_hours": 0 })),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);

    // 2. Omitting threshold fields preserves existing values (never silently disables auto-pause).
    let (st, updated_body) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipelines/{}/schedule", pipe.id),
        Some(&fx.operator_tok),
        Some(json!({ "schedule_cron": "*/30 * * * *" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let updated: Pipeline = serde_json::from_value(updated_body).expect("updated");
    assert_eq!(updated.failure_warning_count, Some(20));
    assert_eq!(updated.failure_auto_disable_count, Some(30));

    // 3. Explicit null disables auto-pause.
    let (st, disabled_ap_body) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipelines/{}/schedule", pipe.id),
        Some(&fx.operator_tok),
        Some(json!({ "failure_auto_disable_count": null })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let disabled_ap: Pipeline = serde_json::from_value(disabled_ap_body).expect("disabled ap");
    assert_eq!(disabled_ap.failure_auto_disable_count, None);

    // 4. Lower thresholds (warn=2/1h, disable=3/1h) and verify HTTP fail_partition emits both events.
    let (st, _) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipelines/{}/schedule", pipe.id),
        Some(&fx.operator_tok),
        Some(json!({
            "failure_warning_count": 2,
            "failure_warning_window_hours": 1,
            "failure_auto_disable_count": 3,
            "failure_auto_disable_window_hours": 1
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Seed failure #1 at now - 2 hours so window criteria are satisfied on failures #2 and #3.
    let two_hours_ago = jiff::Timestamp::now() - SignedDuration::from_hours(2);
    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/pipelines/{}/runs", pipe.id),
        Some(&fx.operator_tok),
        Some(json!({})),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let p1 = fx
        .store
        .lease_next_partition(
            LeasePartitionRequest {
                worker_id: "worker-http".to_owned(),
                run_id: None,
                lease_ttl_secs: Some(60),
                default_memory_limit_bytes: None,
                effective_memory_ceiling_bytes: None,
                zone: None,
            },
            two_hours_ago,
        )
        .await
        .expect("lease")
        .expect("p1");
    fx.store
        .fail_partition_at(
            p1.id,
            FailPartitionRequest {
                worker_id: "worker-http".to_owned(),
                error_kind: "source_io".to_owned(),
                error_detail: "io error".to_owned(),
                retryable: false,
                failure_origin: None,
                error_category: None,
                log_entries: Vec::new(),
                rows_rejected: 0,
                rejection_reasons: Default::default(),
                dead_letter_artifacts: Vec::new(),
            },
            two_hours_ago,
        )
        .await
        .expect("fail 1");

    // Drain prior events.
    while rx.try_recv().is_ok() {}

    // Failure #2 via HTTP POST /api/worker/partitions/{id}/fail -> emits PipelineFailureWarning.
    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/pipelines/{}/runs", pipe.id),
        Some(&fx.operator_tok),
        Some(json!({})),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let p2 = fx
        .store
        .lease_next_partition(
            LeasePartitionRequest {
                worker_id: "worker-http".to_owned(),
                run_id: None,
                lease_ttl_secs: Some(60),
                default_memory_limit_bytes: None,
                effective_memory_ceiling_bytes: None,
                zone: None,
            },
            jiff::Timestamp::now(),
        )
        .await
        .expect("lease")
        .expect("p2");
    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/worker/partitions/{}/fail", p2.id),
        Some(&fx.operator_tok),
        Some(json!({
            "worker_id": "worker-http",
            "error_kind": "source_io",
            "error_detail": "io error",
            "retryable": false
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let mut kinds = Vec::new();
    while let Ok(ev) = rx.try_recv() {
        kinds.push(ev.event.kind);
    }
    assert!(
        kinds.contains(&RealtimeEventKind::PipelineFailureWarning),
        "expected PipelineFailureWarning event, got {kinds:?}"
    );

    // Failure #3 via HTTP POST /api/worker/partitions/{id}/fail -> emits PipelineAutoDisabled.
    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/pipelines/{}/runs", pipe.id),
        Some(&fx.operator_tok),
        Some(json!({})),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let p3 = fx
        .store
        .lease_next_partition(
            LeasePartitionRequest {
                worker_id: "worker-http".to_owned(),
                run_id: None,
                lease_ttl_secs: Some(60),
                default_memory_limit_bytes: None,
                effective_memory_ceiling_bytes: None,
                zone: None,
            },
            jiff::Timestamp::now(),
        )
        .await
        .expect("lease")
        .expect("p3");
    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/worker/partitions/{}/fail", p3.id),
        Some(&fx.operator_tok),
        Some(json!({
            "worker_id": "worker-http",
            "error_kind": "source_io",
            "error_detail": "io error",
            "retryable": false
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let mut kinds_after = Vec::new();
    while let Ok(ev) = rx.try_recv() {
        kinds_after.push(ev.event.kind);
    }
    assert!(
        kinds_after.contains(&RealtimeEventKind::PipelineAutoDisabled),
        "expected PipelineAutoDisabled event, got {kinds_after:?}"
    );

    // Clearing schedule_cron to null (manual mode) clears auto-disable state cleanly.
    let (st, cleared_body) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipelines/{}", pipe.id),
        Some(&fx.operator_tok),
        Some(json!({ "schedule_cron": null })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::OK,
        "clear auto-disabled cron: {cleared_body}"
    );
    let cleared: Pipeline = serde_json::from_value(cleared_body).expect("cleared pipeline");
    assert_eq!(cleared.schedule_cron, None);
    assert_eq!(cleared.schedule_timezone, None);
    assert!(!cleared.schedule_enabled);
    assert_eq!(cleared.next_run_at, None);
    assert_eq!(cleared.auto_disabled_at, None);
    assert_eq!(cleared.auto_disable_reason, None);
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

    // 1b. Control characters (checked before trim) return HTTP 400.
    let (status, ctrl_err) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "ctrl-tz-pipe",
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
    assert_eq!(status, StatusCode::BAD_REQUEST, "body: {ctrl_err}");
    assert_eq!(ctrl_err["error"]["code"], "bad_request");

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

    // 3. Invalid timezone on PATCH /api/pipelines/{id}/schedule returns HTTP 400.
    let (status, err_body) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipelines/{}/schedule", pipe.id),
        Some(&fx.operator_tok),
        Some(json!({ "schedule_timezone": "Not/A_Zone" })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "body: {err_body}");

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

#[tokio::test]
async fn pipeline_retry_policy_crud_validation_and_run_propagation() {
    let fx = setup_fixture().await;

    // 1. Creating a pipeline with explicit retry policy persists it; omitting uses defaults.
    let (status, body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "retry-policy-pipe",
            "connection_id": fx.connection_id,
            "sink_id": fx.sink_id,
            "policy_id": fx.policy_id,
            "policy_version": 1,
            "target_mode": "lake",
            "retry_max_attempts": 7,
            "retry_initial_delay_secs": 15,
            "retry_max_delay_secs": 600,
            "retry_backoff_multiplier": 2.5
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "body: {body}");
    let pipe: Pipeline = serde_json::from_value(body).expect("pipeline");
    assert_eq!(pipe.retry_max_attempts, 7);
    assert_eq!(pipe.retry_initial_delay_secs, 15);
    assert_eq!(pipe.retry_max_delay_secs, 600);
    assert!((pipe.retry_backoff_multiplier - 2.5).abs() < 1e-9);

    // 2. Starting a run copies pipeline.retry_max_attempts onto planned partitions.
    let (status, run_body) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/pipelines/{}/runs", pipe.id),
        Some(&fx.operator_tok),
        Some(json!({ "partition_count": 2 })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "run: {run_body}");
    let run: Run = serde_json::from_value(run_body).expect("run");
    assert!(!run.partitions.is_empty());
    for part in &run.partitions {
        assert_eq!(part.max_attempts, 7);
        assert!(part.next_attempt_at.is_none());
    }

    // 3. Invalid retry policy bounds via PATCH /api/pipelines/{id}/schedule return 422.
    for invalid in [
        json!({ "retry_max_attempts": 0 }),
        json!({ "retry_max_attempts": 21 }),
        json!({ "retry_initial_delay_secs": 0 }),
        json!({ "retry_initial_delay_secs": 500, "retry_max_delay_secs": 100 }),
        json!({ "retry_backoff_multiplier": 0.5 }),
        json!({ "retry_backoff_multiplier": 11.0 }),
    ] {
        let (st, err) = send_json(
            &fx.app,
            Method::PATCH,
            &format!("/api/pipelines/{}/schedule", pipe.id),
            Some(&fx.operator_tok),
            Some(invalid),
        )
        .await;
        assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY, "err: {err}");
    }

    // 4. Updating retry policy via PATCH /api/pipelines/{id}/schedule persists and preserves omitted fields.
    let (st, updated_body) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipelines/{}/schedule", pipe.id),
        Some(&fx.operator_tok),
        Some(json!({
            "retry_max_attempts": 9,
            "retry_initial_delay_secs": 20
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "updated: {updated_body}");
    let updated: Pipeline = serde_json::from_value(updated_body).expect("updated");
    assert_eq!(updated.retry_max_attempts, 9);
    assert_eq!(updated.retry_initial_delay_secs, 20);
    assert_eq!(updated.retry_max_delay_secs, 600);
    assert!((updated.retry_backoff_multiplier - 2.5).abs() < 1e-9);
}

#[tokio::test]
async fn pipeline_execution_limits_crud_validation_and_null_clearing() {
    let fx = setup_fixture().await;

    // 1. Default pipeline has unlimited (null) execution limits.
    let (status, default_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "unlimited-default-pipe",
            "connection_id": fx.connection_id,
            "sink_id": fx.sink_id,
            "policy_id": fx.policy_id,
            "policy_version": 1,
            "target_mode": "lake"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "body: {default_body}");
    let default_pipe: Pipeline = serde_json::from_value(default_body).expect("default pipeline");
    assert_eq!(default_pipe.max_concurrent_partitions, None);
    assert_eq!(default_pipe.run_timeout_secs, None);
    assert_eq!(default_pipe.partition_timeout_secs, None);

    // 2. Creating a pipeline with explicit valid execution limits persists them.
    let (status, body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "bounded-pipe",
            "connection_id": fx.connection_id,
            "sink_id": fx.sink_id,
            "policy_id": fx.policy_id,
            "policy_version": 1,
            "target_mode": "lake",
            "destination_table_prefix": "bounded_",
            "max_concurrent_partitions": 4,
            "run_timeout_secs": 3600,
            "partition_timeout_secs": 600
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "body: {body}");
    let pipe: Pipeline = serde_json::from_value(body).expect("bounded pipeline");
    assert_eq!(pipe.max_concurrent_partitions, Some(4));
    assert_eq!(pipe.run_timeout_secs, Some(3600));
    assert_eq!(pipe.partition_timeout_secs, Some(600));

    // 3. Invalid bounds and cross-field constraint return 422 on PATCH /schedule.
    for invalid in [
        json!({ "max_concurrent_partitions": 0 }),
        json!({ "max_concurrent_partitions": 1001 }),
        json!({ "run_timeout_secs": 59 }),
        json!({ "run_timeout_secs": 604_801 }),
        json!({ "partition_timeout_secs": 29 }),
        json!({ "partition_timeout_secs": 86_401 }),
        json!({ "run_timeout_secs": 300, "partition_timeout_secs": 600 }),
    ] {
        let (st, err) = send_json(
            &fx.app,
            Method::PATCH,
            &format!("/api/pipelines/{}/schedule", pipe.id),
            Some(&fx.operator_tok),
            Some(invalid),
        )
        .await;
        assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY, "err: {err}");
    }

    // 4. Omitting fields preserves existing limits; explicit null clears them to None.
    let (st, kept_body) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipelines/{}/schedule", pipe.id),
        Some(&fx.operator_tok),
        Some(json!({ "max_concurrent_partitions": 8 })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "kept: {kept_body}");
    let kept: Pipeline = serde_json::from_value(kept_body).expect("kept pipeline");
    assert_eq!(kept.max_concurrent_partitions, Some(8));
    assert_eq!(kept.run_timeout_secs, Some(3600));
    assert_eq!(kept.partition_timeout_secs, Some(600));

    let (st, cleared_body) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipelines/{}/schedule", pipe.id),
        Some(&fx.operator_tok),
        Some(json!({
            "max_concurrent_partitions": null,
            "run_timeout_secs": null,
            "partition_timeout_secs": null
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "cleared: {cleared_body}");
    let cleared: Pipeline = serde_json::from_value(cleared_body).expect("cleared pipeline");
    assert_eq!(cleared.max_concurrent_partitions, None);
    assert_eq!(cleared.run_timeout_secs, None);
    assert_eq!(cleared.partition_timeout_secs, None);

    // 5. PATCH /api/pipelines/{id} also validates and persists execution limits.
    let (st, err) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipelines/{}", pipe.id),
        Some(&fx.operator_tok),
        Some(json!({ "run_timeout_secs": 120, "partition_timeout_secs": 300 })),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY, "err: {err}");

    let (st, updated_body) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipelines/{}", pipe.id),
        Some(&fx.operator_tok),
        Some(json!({
            "max_concurrent_partitions": 2,
            "run_timeout_secs": 1800,
            "partition_timeout_secs": 300
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "updated: {updated_body}");
    let updated: Pipeline = serde_json::from_value(updated_body).expect("updated pipeline");
    assert_eq!(updated.max_concurrent_partitions, Some(2));
    assert_eq!(updated.run_timeout_secs, Some(1800));
    assert_eq!(updated.partition_timeout_secs, Some(300));
}

#[tokio::test]
async fn pipeline_concurrency_cap_allows_other_pipelines_to_lease_idle_workers() {
    let fx = setup_fixture().await;

    // Create a wide pipeline capped at 2 concurrent partitions and a small uncapped pipeline.
    let (st, wide_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "wide-capped-pipe",
            "connection_id": fx.connection_id,
            "sink_id": fx.sink_id,
            "policy_id": fx.policy_id,
            "policy_version": 1,
            "target_mode": "lake",
            "max_concurrent_partitions": 2
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "wide: {wide_body}");
    let wide_pipe: Pipeline = serde_json::from_value(wide_body).expect("wide pipe");

    let (st, small_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "small-uncapped-pipe",
            "connection_id": fx.connection_id,
            "sink_id": fx.sink_id,
            "policy_id": fx.policy_id,
            "policy_version": 1,
            "target_mode": "lake",
            "destination_table_prefix": "small_"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "small: {small_body}");
    let small_pipe: Pipeline = serde_json::from_value(small_body).expect("small pipe");

    // Start wide run with 5 partitions first, then small run with 2 partitions.
    let (st, wide_run_body) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/pipelines/{}/runs", wide_pipe.id),
        Some(&fx.operator_tok),
        Some(json!({ "partition_count": 5 })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "wide run: {wide_run_body}");
    let wide_run: Run = serde_json::from_value(wide_run_body).expect("wide run");
    assert_eq!(wide_run.partitions.len(), 5);

    let (st, small_run_body) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/pipelines/{}/runs", small_pipe.id),
        Some(&fx.operator_tok),
        Some(json!({ "partition_count": 2 })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "small run: {small_run_body}");
    let small_run: Run = serde_json::from_value(small_run_body).expect("small run");
    assert_eq!(small_run.partitions.len(), 2);

    let t0 = jiff::Timestamp::now();
    let mut wide_leased = 0usize;
    let mut small_leased = 0usize;

    // 4 workers lease from the shared pool: wide gets at most 2, small gets the next 2.
    for i in 1..=4 {
        let part = fx
            .store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: format!("worker-{i}"),
                    run_id: None,
                    lease_ttl_secs: Some(60),
                    default_memory_limit_bytes: None,
                    effective_memory_ceiling_bytes: None,
                    zone: None,
                },
                t0,
            )
            .await
            .expect("lease")
            .expect("expected partition");
        if part.run_id == wide_run.id {
            wide_leased += 1;
        } else if part.run_id == small_run.id {
            small_leased += 1;
        }
    }
    assert_eq!(wide_leased, 2, "wide pipeline must not exceed cap of 2");
    assert_eq!(
        small_leased, 2,
        "small pipeline must lease idle workers while wide is capped"
    );

    // 5th worker gets None while wide still holds 2 unexpired leases (despite 3 pending).
    let blocked = fx
        .store
        .lease_next_partition(
            LeasePartitionRequest {
                worker_id: "worker-5".to_owned(),
                run_id: None,
                lease_ttl_secs: Some(60),
                default_memory_limit_bytes: None,
                effective_memory_ceiling_bytes: None,
                zone: None,
            },
            t0,
        )
        .await
        .expect("lease");
    assert!(
        blocked.is_none(),
        "capped pipeline must not lease a 3rd concurrent partition"
    );

    // Once leases expire (t0 + 61s), workers can lease up to cap=2 again.
    let t1 = t0 + jiff::SignedDuration::from_secs(61);
    let mut resumed_wide = 0usize;
    for i in 6..=7 {
        let part = fx
            .store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: format!("worker-{i}"),
                    run_id: Some(wide_run.id),
                    lease_ttl_secs: Some(60),
                    default_memory_limit_bytes: None,
                    effective_memory_ceiling_bytes: None,
                    zone: None,
                },
                t1,
            )
            .await
            .expect("lease after expiry")
            .expect("partition available after lease expiry");
        assert_eq!(part.run_id, wide_run.id);
        resumed_wide += 1;
    }
    assert_eq!(resumed_wide, 2);
    let still_capped = fx
        .store
        .lease_next_partition(
            LeasePartitionRequest {
                worker_id: "worker-8".to_owned(),
                run_id: Some(wide_run.id),
                lease_ttl_secs: Some(60),
                default_memory_limit_bytes: None,
                effective_memory_ceiling_bytes: None,
                zone: None,
            },
            t1,
        )
        .await
        .expect("lease");
    assert!(still_capped.is_none());
}

#[tokio::test]
async fn scheduler_timeout_watchdog_reaps_partitions_and_runs_and_rejects_heartbeats() {
    let fx = setup_fixture().await;

    // --- Part A: Partition timeout -> retry with backoff -> exhaust -> run failed ---
    let (st, body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "part-timeout-pipe",
            "connection_id": fx.connection_id,
            "sink_id": fx.sink_id,
            "policy_id": fx.policy_id,
            "policy_version": 1,
            "target_mode": "lake",
            "retry_max_attempts": 2,
            "retry_initial_delay_secs": 10,
            "retry_max_delay_secs": 60,
            "retry_backoff_multiplier": 2.0,
            "partition_timeout_secs": 60
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "body: {body}");
    let part_pipe: Pipeline = serde_json::from_value(body).expect("part pipe");

    let (st, run_body) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/pipelines/{}/runs", part_pipe.id),
        Some(&fx.operator_tok),
        Some(json!({ "partition_count": 1 })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "run: {run_body}");
    let run_a: Run = serde_json::from_value(run_body).expect("run a");

    let t0 = jiff::Timestamp::now();
    let leased1 = fx
        .store
        .lease_next_partition(
            LeasePartitionRequest {
                worker_id: "worker-stuck".to_owned(),
                run_id: Some(run_a.id),
                lease_ttl_secs: Some(300),
                default_memory_limit_bytes: None,
                effective_memory_ceiling_bytes: None,
                zone: None,
            },
            t0,
        )
        .await
        .expect("lease")
        .expect("partition 1");
    assert_eq!(leased1.attempts, 1);

    // Before timeout (t0 + 30s): watchdog does nothing, heartbeat succeeds.
    run_scheduler_tick(
        fx.store.as_ref(),
        &fx.events,
        t0 + jiff::SignedDuration::from_secs(30),
    )
    .await
    .expect("scheduler tick before timeout");
    let hb_ok = fx
        .store
        .heartbeat_partition(
            leased1.id,
            HeartbeatRequest {
                worker_id: "worker-stuck".to_owned(),
                lease_ttl_secs: Some(300),
                checkpoint: None,
            },
            t0 + jiff::SignedDuration::from_secs(30),
        )
        .await;
    assert!(hb_ok.is_ok(), "heartbeat before timeout must succeed");

    // Past partition_timeout_secs (t0 + 61s): heartbeat is rejected with Conflict (lease lost).
    let t_expired = t0 + jiff::SignedDuration::from_secs(61);
    let hb_err = fx
        .store
        .heartbeat_partition(
            leased1.id,
            HeartbeatRequest {
                worker_id: "worker-stuck".to_owned(),
                lease_ttl_secs: Some(300),
                checkpoint: None,
            },
            t_expired,
        )
        .await
        .expect_err("heartbeat past partition timeout must fail");
    assert!(
        matches!(hb_err, unbak_server::error::ServerError::Conflict(_)),
        "expected Conflict (lease lost), got {hb_err:?}"
    );

    // Watchdog tick at t_expired reaps the timed-out partition and schedules retry (attempt 1 < 2).
    let mut rx = fx.events.subscribe();
    run_scheduler_tick(fx.store.as_ref(), &fx.events, t_expired)
        .await
        .expect("scheduler tick on partition timeout");

    let run_after_retry = fx.store.get_run(run_a.id).await.expect("get run");
    assert_eq!(run_after_retry.status, RunStatus::Running);
    let part_after_retry = &run_after_retry.partitions[0];
    assert_eq!(part_after_retry.status, PartitionStatus::Pending);
    assert!(part_after_retry.lease_owner.is_none());
    let next_at = part_after_retry
        .next_attempt_at
        .expect("timed-out partition with remaining attempts must have backoff");
    assert!(next_at > t_expired);
    assert_eq!(part_after_retry.error_kind.as_deref(), Some("timeout"));
    assert!(
        part_after_retry
            .error_detail
            .as_deref()
            .unwrap_or("")
            .contains("timed out"),
        "expected timed out in error_detail, got {:?}",
        part_after_retry.error_detail
    );

    let mut ev_kinds = Vec::new();
    while let Ok(ev) = rx.try_recv() {
        ev_kinds.push(ev.event.kind);
    }
    assert!(ev_kinds.contains(&RealtimeEventKind::RunUpdated));
    assert!(ev_kinds.contains(&RealtimeEventKind::PipelineUpdated));

    // Attempt 2 times out -> attempts exhausted -> run fails with explicit timeout reason.
    let leased2 = fx
        .store
        .lease_next_partition(
            LeasePartitionRequest {
                worker_id: "worker-stuck-2".to_owned(),
                run_id: Some(run_a.id),
                lease_ttl_secs: Some(300),
                default_memory_limit_bytes: None,
                effective_memory_ceiling_bytes: None,
                zone: None,
            },
            next_at,
        )
        .await
        .expect("lease attempt 2")
        .expect("partition attempt 2");
    assert_eq!(leased2.attempts, 2);

    let t_exhausted = next_at + jiff::SignedDuration::from_secs(61);
    run_scheduler_tick(fx.store.as_ref(), &fx.events, t_exhausted)
        .await
        .expect("scheduler tick on exhausted partition timeout");

    let failed_run_a = fx.store.get_run(run_a.id).await.expect("get failed run");
    assert_eq!(failed_run_a.status, RunStatus::Failed);
    assert_eq!(failed_run_a.partitions[0].status, PartitionStatus::Failed);
    assert!(
        failed_run_a
            .failure_reason
            .as_deref()
            .unwrap_or("")
            .contains("timed out"),
        "expected timeout failure_reason on exhausted run, got {:?}",
        failed_run_a.failure_reason
    );

    let mut ev_kinds_exhausted = Vec::new();
    while let Ok(ev) = rx.try_recv() {
        ev_kinds_exhausted.push(ev.event.kind);
    }
    assert!(ev_kinds_exhausted.contains(&RealtimeEventKind::RunFailed));

    // --- Part B: Run timeout -> fails active run, rejects heartbeats, triggers failure alert ---
    let (st, run_pipe_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "run-timeout-pipe",
            "connection_id": fx.connection_id,
            "sink_id": fx.sink_id,
            "policy_id": fx.policy_id,
            "policy_version": 1,
            "target_mode": "lake",
            "destination_table_prefix": "run_to_",
            "run_timeout_secs": 120,
            "partition_timeout_secs": 60
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "run pipe: {run_pipe_body}");
    let run_pipe: Pipeline = serde_json::from_value(run_pipe_body).expect("run pipe");

    // Set failure_warning_count = 1 so run timeout emits PipelineFailureWarning.
    let (st, _) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipelines/{}/schedule", run_pipe.id),
        Some(&fx.operator_tok),
        Some(json!({ "failure_warning_count": 1 })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, run_b_body) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/pipelines/{}/runs", run_pipe.id),
        Some(&fx.operator_tok),
        Some(json!({ "partition_count": 2 })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "run b: {run_b_body}");
    let run_b: Run = serde_json::from_value(run_b_body).expect("run b");

    let leased_b = fx
        .store
        .lease_next_partition(
            LeasePartitionRequest {
                worker_id: "worker-run-timeout".to_owned(),
                run_id: Some(run_b.id),
                lease_ttl_secs: Some(300),
                default_memory_limit_bytes: None,
                effective_memory_ceiling_bytes: None,
                zone: None,
            },
            run_b.started_at,
        )
        .await
        .expect("lease b")
        .expect("partition b");

    let t_run_expired = run_b.started_at + jiff::SignedDuration::from_secs(121);
    run_scheduler_tick(fx.store.as_ref(), &fx.events, t_run_expired)
        .await
        .expect("scheduler tick on run timeout");

    let failed_run_b = fx.store.get_run(run_b.id).await.expect("get failed run b");
    assert_eq!(failed_run_b.status, RunStatus::Failed);
    assert!(failed_run_b.finished_at.is_some());
    assert!(
        failed_run_b
            .failure_reason
            .as_deref()
            .unwrap_or("")
            .contains("timed out")
            && failed_run_b
                .failure_reason
                .as_deref()
                .unwrap_or("")
                .contains("120s"),
        "expected run timeout failure_reason, got {:?}",
        failed_run_b.failure_reason
    );
    for p in &failed_run_b.partitions {
        assert_eq!(p.status, PartitionStatus::Failed);
        assert!(p.lease_owner.is_none());
    }

    // Heartbeat for the previously leased partition fails with Conflict (lease lost).
    let hb_after_run_timeout = fx
        .store
        .heartbeat_partition(
            leased_b.id,
            HeartbeatRequest {
                worker_id: "worker-run-timeout".to_owned(),
                lease_ttl_secs: Some(300),
                checkpoint: None,
            },
            t_run_expired,
        )
        .await
        .expect_err("heartbeat after run timeout must fail");
    assert!(matches!(
        hb_after_run_timeout,
        unbak_server::error::ServerError::Conflict(_)
    ));

    let mut ev_kinds_b = Vec::new();
    while let Ok(ev) = rx.try_recv() {
        ev_kinds_b.push(ev.event.kind);
    }
    assert!(ev_kinds_b.contains(&RealtimeEventKind::RunFailed));
    assert!(ev_kinds_b.contains(&RealtimeEventKind::PipelineUpdated));

    let updated_run_pipe = fx
        .store
        .list_pipelines()
        .await
        .expect("list pipelines")
        .into_iter()
        .find(|p| p.id == run_pipe.id)
        .expect("run_pipe present");
    assert_eq!(updated_run_pipe.consecutive_failures, 1);
}

#[tokio::test]
async fn scheduler_run_timeout_auto_disables_schedule_and_records_audit() {
    let fx = setup_fixture().await;

    let (st, pipe_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "run-timeout-auto-disable-pipe",
            "connection_id": fx.connection_id,
            "sink_id": fx.sink_id,
            "policy_id": fx.policy_id,
            "policy_version": 1,
            "target_mode": "lake",
            "schedule_cron": "0 * * * *",
            "schedule_enabled": true,
            "run_timeout_secs": 120,
            "partition_timeout_secs": 60
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create pipe: {pipe_body}");
    let pipe: Pipeline = serde_json::from_value(pipe_body).expect("pipeline");
    assert!(pipe.schedule_enabled);
    assert!(pipe.next_run_at.is_some());

    let (st, patch_body) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipelines/{}/schedule", pipe.id),
        Some(&fx.operator_tok),
        Some(json!({
            "failure_warning_count": 1,
            "failure_warning_window_hours": 1,
            "failure_auto_disable_count": 2,
            "failure_auto_disable_window_hours": 1
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "patch schedule: {patch_body}");

    // First run times out -> increments consecutive_failures to 1, schedule stays enabled.
    let (st, run1_body) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/pipelines/{}/runs", pipe.id),
        Some(&fx.operator_tok),
        Some(json!({ "partition_count": 1 })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "run1: {run1_body}");
    let run1: Run = serde_json::from_value(run1_body).expect("run1");

    let t1 = run1.started_at + SignedDuration::from_secs(121);
    run_scheduler_tick(fx.store.as_ref(), &fx.events, t1)
        .await
        .expect("tick run1 timeout");

    let after_first = fx
        .store
        .list_pipelines()
        .await
        .expect("list pipelines")
        .into_iter()
        .find(|p| p.id == pipe.id)
        .expect("pipeline after first timeout");
    assert_eq!(after_first.consecutive_failures, 1);
    assert_eq!(after_first.first_failure_at, Some(t1));
    assert!(after_first.schedule_enabled);
    assert_eq!(after_first.auto_disabled_at, None);

    // Second run times out at least 1 hour later -> trips auto-disable.
    let (st, run2_body) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/pipelines/{}/runs", pipe.id),
        Some(&fx.operator_tok),
        Some(json!({ "partition_count": 1 })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "run2: {run2_body}");
    let run2: Run = serde_json::from_value(run2_body).expect("run2");

    let t2 = t1 + SignedDuration::from_hours(1);
    run_scheduler_tick(fx.store.as_ref(), &fx.events, t2)
        .await
        .expect("tick run2 timeout");

    let disabled = fx
        .store
        .list_pipelines()
        .await
        .expect("list pipelines")
        .into_iter()
        .find(|p| p.id == pipe.id)
        .expect("disabled pipeline");
    assert_eq!(disabled.consecutive_failures, 2);
    assert!(!disabled.schedule_enabled);
    assert_eq!(disabled.next_run_at, None);
    assert!(
        disabled
            .schedules
            .iter()
            .all(|s| !s.enabled && s.next_run_at.is_none()),
        "all schedule entries must be disabled"
    );
    assert_eq!(disabled.auto_disabled_at, Some(t2));
    let reason = disabled
        .auto_disable_reason
        .as_deref()
        .expect("auto_disable_reason");
    assert!(
        reason.contains("2 consecutive failures"),
        "reason: {reason}"
    );
    assert!(reason.contains("1 hour"), "reason: {reason}");
    assert!(reason.contains("timeout"), "reason: {reason}");

    // Audit log must contain pipeline.schedule.auto_disabled before run.timeout for run2.
    let verify: AuditVerifyResponse = fx.store.verify_audit_log().await.expect("verify audit");
    assert!(verify.chain_valid);
    assert!(verify.pqc_signatures_valid);
    let audit: AuditListResponse = fx
        .store
        .list_audit(unbak_server::AuditListParams {
            limit: Some(100),
            ..Default::default()
        })
        .await
        .expect("list audit");
    let auto_disable_entry = audit
        .entries
        .iter()
        .find(|e| {
            e.action == "pipeline.schedule.auto_disabled"
                && e.resource_id == pipe.id.to_string()
                && e.metadata.get("run_id") == Some(&json!(run2.id))
        })
        .expect("expected pipeline.schedule.auto_disabled audit entry");
    assert_eq!(auto_disable_entry.actor_role, "system:scheduler");
    assert_eq!(auto_disable_entry.resource_kind, "pipeline");
    assert_eq!(
        auto_disable_entry.metadata.get("pipeline_id"),
        Some(&json!(pipe.id))
    );
    assert_eq!(
        auto_disable_entry.metadata.get("consecutive_failures"),
        Some(&json!(2))
    );
    assert_eq!(
        auto_disable_entry.metadata.get("window_hours"),
        Some(&json!(1))
    );
    assert_eq!(
        auto_disable_entry.metadata.get("error_kind"),
        Some(&json!("timeout"))
    );
    assert_eq!(
        auto_disable_entry.metadata.get("reason"),
        Some(&json!(reason))
    );

    let run_timeout_entry = audit
        .entries
        .iter()
        .find(|e| e.action == "run.timeout" && e.resource_id == run2.id.to_string())
        .expect("expected run.timeout audit entry");
    assert!(
        auto_disable_entry.seq < run_timeout_entry.seq,
        "pipeline.schedule.auto_disabled (seq={}) must precede run.timeout (seq={})",
        auto_disable_entry.seq,
        run_timeout_entry.seq
    );

    // Schedule index parity: scheduler must not fire the auto-disabled pipeline.
    let scheduled_outcomes = fx
        .store
        .evaluate_scheduled_pipelines(t2 + SignedDuration::from_hours(2))
        .await
        .expect("evaluate_scheduled_pipelines");
    assert!(
        scheduled_outcomes.is_empty(),
        "auto-disabled pipeline must not fire on subsequent scheduler ticks"
    );
}

#[tokio::test]
async fn scheduler_partition_timeout_exhaustion_auto_disables_schedule_and_records_audit() {
    let fx = setup_fixture().await;

    let (st, pipe_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "part-timeout-auto-disable-pipe",
            "connection_id": fx.connection_id,
            "sink_id": fx.sink_id,
            "policy_id": fx.policy_id,
            "policy_version": 1,
            "target_mode": "lake",
            "schedule_cron": "0 * * * *",
            "schedule_enabled": true,
            "retry_max_attempts": 1,
            "partition_timeout_secs": 60
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create pipe: {pipe_body}");
    let pipe: Pipeline = serde_json::from_value(pipe_body).expect("pipeline");

    let (st, patch_body) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipelines/{}/schedule", pipe.id),
        Some(&fx.operator_tok),
        Some(json!({
            "failure_warning_count": 1,
            "failure_warning_window_hours": 1,
            "failure_auto_disable_count": 2,
            "failure_auto_disable_window_hours": 1
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "patch schedule: {patch_body}");

    // First run: partition times out and exhausts its single attempt.
    let (st, run1_body) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/pipelines/{}/runs", pipe.id),
        Some(&fx.operator_tok),
        Some(json!({ "partition_count": 1 })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "run1: {run1_body}");
    let run1: Run = serde_json::from_value(run1_body).expect("run1");

    let t0 = jiff::Timestamp::now();
    let _leased1 = fx
        .store
        .lease_next_partition(
            LeasePartitionRequest {
                worker_id: "worker-stuck-1".to_owned(),
                run_id: Some(run1.id),
                lease_ttl_secs: Some(300),
                default_memory_limit_bytes: None,
                effective_memory_ceiling_bytes: None,
                zone: None,
            },
            t0,
        )
        .await
        .expect("lease1")
        .expect("partition1");

    let t1 = t0 + SignedDuration::from_secs(61);
    run_scheduler_tick(fx.store.as_ref(), &fx.events, t1)
        .await
        .expect("tick partition1 timeout exhaustion");

    let after_first = fx
        .store
        .list_pipelines()
        .await
        .expect("list pipelines")
        .into_iter()
        .find(|p| p.id == pipe.id)
        .expect("pipeline after first partition exhaustion");
    assert_eq!(after_first.consecutive_failures, 1);
    assert_eq!(after_first.first_failure_at, Some(t1));
    assert!(after_first.schedule_enabled);
    assert_eq!(after_first.auto_disabled_at, None);

    // Second run: partition times out >= 1 hour later -> trips auto-disable.
    let (st, run2_body) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/pipelines/{}/runs", pipe.id),
        Some(&fx.operator_tok),
        Some(json!({ "partition_count": 1 })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "run2: {run2_body}");
    let run2: Run = serde_json::from_value(run2_body).expect("run2");

    let t_lease2 = t1 + SignedDuration::from_hours(1);
    let leased2 = fx
        .store
        .lease_next_partition(
            LeasePartitionRequest {
                worker_id: "worker-stuck-2".to_owned(),
                run_id: Some(run2.id),
                lease_ttl_secs: Some(300),
                default_memory_limit_bytes: None,
                effective_memory_ceiling_bytes: None,
                zone: None,
            },
            t_lease2,
        )
        .await
        .expect("lease2")
        .expect("partition2");

    let t2 = t_lease2 + SignedDuration::from_secs(61);
    run_scheduler_tick(fx.store.as_ref(), &fx.events, t2)
        .await
        .expect("tick partition2 timeout exhaustion");

    let disabled = fx
        .store
        .list_pipelines()
        .await
        .expect("list pipelines")
        .into_iter()
        .find(|p| p.id == pipe.id)
        .expect("disabled pipeline");
    assert_eq!(disabled.consecutive_failures, 2);
    assert!(!disabled.schedule_enabled);
    assert_eq!(disabled.next_run_at, None);
    assert!(
        disabled
            .schedules
            .iter()
            .all(|s| !s.enabled && s.next_run_at.is_none()),
        "all schedule entries must be disabled"
    );
    assert_eq!(disabled.auto_disabled_at, Some(t2));
    let reason = disabled
        .auto_disable_reason
        .as_deref()
        .expect("auto_disable_reason");
    assert!(
        reason.contains("2 consecutive failures"),
        "reason: {reason}"
    );
    assert!(reason.contains("1 hour"), "reason: {reason}");
    assert!(reason.contains("timeout"), "reason: {reason}");

    // Audit log must contain pipeline.schedule.auto_disabled before partition.timeout for run2.
    let verify: AuditVerifyResponse = fx.store.verify_audit_log().await.expect("verify audit");
    assert!(verify.chain_valid);
    assert!(verify.pqc_signatures_valid);
    let audit: AuditListResponse = fx
        .store
        .list_audit(unbak_server::AuditListParams {
            limit: Some(100),
            ..Default::default()
        })
        .await
        .expect("list audit");
    let auto_disable_entry = audit
        .entries
        .iter()
        .find(|e| {
            e.action == "pipeline.schedule.auto_disabled"
                && e.resource_id == pipe.id.to_string()
                && e.metadata.get("run_id") == Some(&json!(run2.id))
        })
        .expect("expected pipeline.schedule.auto_disabled audit entry");
    assert_eq!(auto_disable_entry.actor_role, "system:scheduler");
    assert_eq!(auto_disable_entry.resource_kind, "pipeline");
    assert_eq!(
        auto_disable_entry.metadata.get("pipeline_id"),
        Some(&json!(pipe.id))
    );
    assert_eq!(
        auto_disable_entry.metadata.get("consecutive_failures"),
        Some(&json!(2))
    );
    assert_eq!(
        auto_disable_entry.metadata.get("window_hours"),
        Some(&json!(1))
    );
    assert_eq!(
        auto_disable_entry.metadata.get("error_kind"),
        Some(&json!("timeout"))
    );
    assert_eq!(
        auto_disable_entry.metadata.get("reason"),
        Some(&json!(reason))
    );

    let part_timeout_entry = audit
        .entries
        .iter()
        .find(|e| e.action == "partition.timeout" && e.resource_id == leased2.id.to_string())
        .expect("expected partition.timeout audit entry");
    assert!(
        auto_disable_entry.seq < part_timeout_entry.seq,
        "pipeline.schedule.auto_disabled (seq={}) must precede partition.timeout (seq={})",
        auto_disable_entry.seq,
        part_timeout_entry.seq
    );

    // Schedule index parity: scheduler must not fire the auto-disabled pipeline.
    let scheduled_outcomes = fx
        .store
        .evaluate_scheduled_pipelines(t2 + SignedDuration::from_hours(2))
        .await
        .expect("evaluate_scheduled_pipelines");
    assert!(
        scheduled_outcomes.is_empty(),
        "auto-disabled pipeline must not fire on subsequent scheduler ticks"
    );
}

#[tokio::test]
async fn pipeline_memory_limit_bytes_validation_and_lifecycle() {
    let fx = setup_fixture().await;
    let min_bytes: u64 = 1_048_576;
    let max_bytes: u64 = u64::from(u32::MAX);

    for invalid in [0_u64, min_bytes - 1, max_bytes + 1] {
        let (st, body) = send_json(
            &fx.app,
            Method::POST,
            "/api/pipelines",
            Some(&fx.operator_tok),
            Some(json!({
                "name": format!("invalid-mem-{invalid}"),
                "connection_id": fx.connection_id,
                "sink_id": fx.sink_id,
                "policy_id": fx.policy_id,
                "policy_version": 1,
                "target_mode": "lake",
                "memory_limit_bytes": invalid
            })),
        )
        .await;
        assert_eq!(
            st,
            StatusCode::UNPROCESSABLE_ENTITY,
            "invalid {invalid}: {body}"
        );
    }

    let (st, created_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "mem-override-pipe",
            "connection_id": fx.connection_id,
            "sink_id": fx.sink_id,
            "policy_id": fx.policy_id,
            "policy_version": 1,
            "target_mode": "lake",
            "memory_limit_bytes": 268_435_456_u64
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create: {created_body}");
    let created: Pipeline = serde_json::from_value(created_body).expect("pipeline");
    assert_eq!(created.memory_limit_bytes, Some(268_435_456));

    let schedule_url = format!("/api/pipelines/{}/schedule", created.id);
    // Omitting memory_limit_bytes preserves the existing value; out-of-range is rejected.
    let (st, body) = send_json(
        &fx.app,
        Method::PATCH,
        &schedule_url,
        Some(&fx.operator_tok),
        Some(json!({ "max_concurrent_partitions": 2 })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "preserve: {body}");
    assert_eq!(
        serde_json::from_value::<Pipeline>(body)
            .expect("pipeline")
            .memory_limit_bytes,
        Some(268_435_456)
    );

    let (st, _) = send_json(
        &fx.app,
        Method::PATCH,
        &schedule_url,
        Some(&fx.operator_tok),
        Some(json!({ "memory_limit_bytes": max_bytes + 1 })),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);

    // Update to 512 MiB, verify export, and clear back to null.
    let (st, body) = send_json(
        &fx.app,
        Method::PATCH,
        &schedule_url,
        Some(&fx.operator_tok),
        Some(json!({ "memory_limit_bytes": 536_870_912_u64 })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "update: {body}");
    assert_eq!(
        serde_json::from_value::<Pipeline>(body)
            .expect("pipeline")
            .memory_limit_bytes,
        Some(536_870_912)
    );

    let (st, export_body) = send_json(
        &fx.app,
        Method::GET,
        &format!("/api/pipelines/{}/export", created.id),
        Some(&fx.operator_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "export: {export_body}");
    assert_eq!(
        export_body["pipeline"]["memory_limit_bytes"],
        json!(536_870_912_u64)
    );

    let (st, body) = send_json(
        &fx.app,
        Method::PATCH,
        &schedule_url,
        Some(&fx.operator_tok),
        Some(json!({ "memory_limit_bytes": null })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "clear: {body}");
    assert_eq!(
        serde_json::from_value::<Pipeline>(body)
            .expect("pipeline")
            .memory_limit_bytes,
        None
    );
}

#[tokio::test]
async fn pipeline_memory_limit_bytes_propagated_on_partition_lease() {
    let fx = setup_fixture().await;

    let (st, body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "lease-mem-override-pipe",
            "connection_id": fx.connection_id,
            "sink_id": fx.sink_id,
            "policy_id": fx.policy_id,
            "policy_version": 1,
            "target_mode": "lake",
            "memory_limit_bytes": 268_435_456_u64
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create override pipe: {body}");
    let pipe_override: Pipeline = serde_json::from_value(body).expect("pipeline");

    let (st, run_body) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/pipelines/{}/runs", pipe_override.id),
        Some(&fx.operator_tok),
        Some(json!({})),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "start run: {run_body}");
    let run_override: Run = serde_json::from_value(run_body).expect("run");

    let (st, lease_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/worker/lease",
        Some(&fx.operator_tok),
        Some(json!({
            "worker_id": "worker-mem-1",
            "run_id": run_override.id,
            "lease_ttl_secs": 60
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "lease: {lease_body}");
    assert_eq!(
        lease_body["partition"]["memory_limit_bytes"],
        json!(268_435_456_u64)
    );

    let (st, default_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "lease-mem-default-pipe",
            "connection_id": fx.connection_id,
            "sink_id": fx.sink_id,
            "policy_id": fx.policy_id,
            "policy_version": 1,
            "target_mode": "lake",
            "destination_table_prefix": "mem_def_"
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::CREATED,
        "create default pipe: {default_body}"
    );
    let pipe_default: Pipeline = serde_json::from_value(default_body).expect("pipeline");

    let (st, run2_body) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/pipelines/{}/runs", pipe_default.id),
        Some(&fx.operator_tok),
        Some(json!({})),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "start run2: {run2_body}");
    let run_default: Run = serde_json::from_value(run2_body).expect("run");

    let (st, work_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/worker/work/lease",
        Some(&fx.operator_tok),
        Some(json!({
            "worker_id": "worker-mem-2",
            "run_id": run_default.id,
            "lease_ttl_secs": 60
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "work lease: {work_body}");
    assert_eq!(work_body["kind"], json!("partition"));
    assert!(work_body["partition"].get("memory_limit_bytes").is_none());
}
