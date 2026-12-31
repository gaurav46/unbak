//! In-process Tokio background cron scheduler for `unbak-server`.
//!
//! Periodically evaluates due UTC pipeline schedules through [`MetadataStore`], enforces
//! single-active-run overlap protection and approved-policy governance, records signed audit
//! entries, broadcasts [`RealtimeEventKind::RunStarted`] and [`RealtimeEventKind::PipelineUpdated`]
//! events through [`EventHub`], and exits cleanly when `shutdown_token` cancels.

#![forbid(unsafe_code)]

use std::sync::Arc;
use std::time::Duration;

use jiff::Timestamp;
use tokio::time::MissedTickBehavior;
use tokio_util::sync::CancellationToken;

use crate::error::Result;
use crate::events::{EventHub, EventSeverity, RealtimeEventDraft, RealtimeEventKind};
use crate::models::{
    Pipeline, PipelineFailureAlert, Run, ScheduledTickOutcome, TimeoutWatchdogOutcome,
    WorkerFleetTransition,
};
use crate::store::MetadataStore;

/// Default tick interval for the in-process pipeline cron scheduler (`15 s`).
pub const DEFAULT_SCHEDULER_TICK_INTERVAL: Duration = Duration::from_secs(15);

/// Default sweep interval for passive worker liveness transition detection (`5 s`).
pub const DEFAULT_WORKER_SWEEP_INTERVAL: Duration = Duration::from_secs(5);

const SCHEDULER_ACTOR: &str = "system:scheduler";

#[expect(clippy::too_many_arguments)]
fn publish_scheduler_event(
    events: &EventHub,
    workspace_id: uuid::Uuid,
    kind: RealtimeEventKind,
    resource_kind: &str,
    resource_id: String,
    parent_id: Option<String>,
    summary: String,
    severity: EventSeverity,
) {
    events.publish_in_workspace(
        Some(workspace_id),
        RealtimeEventDraft {
            kind,
            actor_id: None,
            actor_username: SCHEDULER_ACTOR.to_owned(),
            actor_role: SCHEDULER_ACTOR.to_owned(),
            resource_kind: resource_kind.to_owned(),
            resource_id,
            parent_id,
            route_context: None,
            summary,
            affected_user_ids: None,
            severity,
        },
    );
}

fn short_run_id(run_id: uuid::Uuid) -> String {
    let full = run_id.to_string();
    full.get(..8).unwrap_or(full.as_str()).to_owned()
}

fn pipeline_label<'a>(pipeline: Option<&'a Pipeline>, run: &'a Run) -> &'a str {
    pipeline
        .map(|p| p.name.as_str())
        .or(run.pipeline_name.as_deref())
        .unwrap_or("pipeline")
}

/// Publish a single `worker_fleet_updated` WebSocket event for a discrete worker state transition.
pub fn publish_worker_fleet_transition(events: &EventHub, transition: &WorkerFleetTransition) {
    let (worker_id, summary, severity) = match transition {
        WorkerFleetTransition::Joined { worker_id } => (
            worker_id.as_str(),
            format!("Worker \"{worker_id}\" is online"),
            EventSeverity::Success,
        ),
        WorkerFleetTransition::BecameStale { worker_id } => (
            worker_id.as_str(),
            format!("Worker \"{worker_id}\" heartbeat is stale (>15s)"),
            EventSeverity::Warning,
        ),
        WorkerFleetTransition::WentOffline { worker_id } => (
            worker_id.as_str(),
            format!("Worker \"{worker_id}\" went offline (>60s)"),
            EventSeverity::Warning,
        ),
        WorkerFleetTransition::Recovered { worker_id } => (
            worker_id.as_str(),
            format!("Worker \"{worker_id}\" recovered and is online"),
            EventSeverity::Success,
        ),
    };

    events.publish_global(RealtimeEventDraft {
        kind: RealtimeEventKind::WorkerFleetUpdated,
        actor_id: None,
        actor_username: "system:worker-registry".to_owned(),
        actor_role: "system:worker-registry".to_owned(),
        resource_kind: "worker".to_owned(),
        resource_id: worker_id.to_owned(),
        parent_id: None,
        route_context: None,
        summary,
        affected_user_ids: None,
        severity,
    });
}

/// Reconcile passive worker liveness transitions at `now` and publish one `worker_fleet_updated`
/// event per transition.
pub async fn sweep_worker_fleet(
    store: &dyn MetadataStore,
    events: &EventHub,
    now: Timestamp,
) -> Result<Vec<WorkerFleetTransition>> {
    let transitions = store.reconcile_worker_fleet(now).await?;
    for transition in &transitions {
        publish_worker_fleet_transition(events, transition);
    }
    Ok(transitions)
}

/// Spawn a lightweight background loop that reconciles worker liveness transitions every
/// `sweep_interval` (default [`DEFAULT_WORKER_SWEEP_INTERVAL`]) and exits cleanly on shutdown.
pub fn spawn_worker_fleet_sweeper(
    store: Arc<dyn MetadataStore>,
    events: EventHub,
    shutdown: CancellationToken,
    sweep_interval: Duration,
) -> tokio::task::JoinHandle<()> {
    let effective_interval = if sweep_interval.is_zero() {
        Duration::from_millis(1)
    } else {
        sweep_interval
    };

    tokio::spawn(async move {
        let mut interval = tokio::time::interval(effective_interval);
        interval.set_missed_tick_behavior(MissedTickBehavior::Skip);

        loop {
            tokio::select! {
                biased;
                () = shutdown.cancelled() => {
                    tracing::info!("worker fleet sweeper stopping on shutdown");
                    break;
                }
                _ = interval.tick() => {
                    if let Err(err) = sweep_worker_fleet(store.as_ref(), &events, Timestamp::now()).await {
                        tracing::warn!(error = %err, "worker fleet sweep failed");
                    }
                }
            }
        }
    })
}

/// Evaluate all due pipelines at `now` and publish corresponding real-time events.
pub async fn run_scheduler_tick(
    store: &dyn MetadataStore,
    events: &EventHub,
    now: Timestamp,
) -> Result<Vec<ScheduledTickOutcome>> {
    let _ = sweep_worker_fleet(store, events, now).await?;

    let reaped_discovery_jobs = store.reap_expired_pending_discovery_jobs(now).await?;
    for job in reaped_discovery_jobs {
        match store.get_connection(job.connection_id).await {
            Ok(conn) => {
                publish_scheduler_event(
                    events,
                    conn.workspace_id,
                    RealtimeEventKind::DiscoveryJobUpdated,
                    "discovery_job",
                    job.id.to_string(),
                    Some(job.connection_id.to_string()),
                    "Discovery scan timed out waiting for an active worker".to_owned(),
                    EventSeverity::Warning,
                );
            }
            Err(err) => {
                tracing::warn!(
                    job_id = %job.id,
                    connection_id = %job.connection_id,
                    error = %err,
                    "skipping discovery timeout event because owning connection could not be resolved"
                );
            }
        }
    }

    let timeout_outcomes = store.reap_timed_out_executions(now).await?;
    publish_timeout_watchdog_outcomes(events, &timeout_outcomes);

    let purged_diagnostic_runs = store.purge_expired_diagnostic_run_logs(now).await?;
    if purged_diagnostic_runs > 0 {
        tracing::info!(
            purged_runs = purged_diagnostic_runs,
            "purged expired diagnostic run log buffers"
        );
    }

    let outcomes = store.evaluate_scheduled_pipelines(now).await?;
    publish_scheduled_tick_outcomes(events, &outcomes);
    Ok(outcomes)
}

fn publish_pipeline_failure_alert(
    events: &EventHub,
    run_id: uuid::Uuid,
    alert: &PipelineFailureAlert,
) {
    let (kind, pipeline, summary) = match alert {
        PipelineFailureAlert::Warning { pipeline } => (
            RealtimeEventKind::PipelineFailureWarning,
            pipeline,
            format!(
                "Pipeline \"{}\" reached {} consecutive failures (warning threshold: {})",
                pipeline.name,
                pipeline.consecutive_failures,
                pipeline.failure_warning_count.unwrap_or(0),
            ),
        ),
        PipelineFailureAlert::AutoDisabled { pipeline } => (
            RealtimeEventKind::PipelineAutoDisabled,
            pipeline,
            format!(
                "Pipeline \"{}\" schedule auto-paused after {} consecutive failures",
                pipeline.name, pipeline.consecutive_failures,
            ),
        ),
    };
    publish_scheduler_event(
        events,
        pipeline.workspace_id,
        kind,
        "pipeline",
        pipeline.id.to_string(),
        Some(run_id.to_string()),
        summary,
        EventSeverity::Warning,
    );
}

/// Publish real-time control-plane events for runs and partitions terminated by the timeout watchdog.
pub fn publish_timeout_watchdog_outcomes(events: &EventHub, outcomes: &[TimeoutWatchdogOutcome]) {
    for outcome in outcomes {
        let (run, pipeline, pipeline_alert) = match outcome {
            TimeoutWatchdogOutcome::RunTimedOut {
                run,
                pipeline,
                pipeline_alert,
                ..
            }
            | TimeoutWatchdogOutcome::PartitionTimedOut {
                run,
                pipeline,
                pipeline_alert,
                ..
            } => (run, pipeline.as_ref(), pipeline_alert.as_ref()),
        };

        let short_prefix = short_run_id(run.id);
        let label = pipeline_label(pipeline, run);

        match outcome {
            TimeoutWatchdogOutcome::PartitionTimedOut {
                partition,
                timeout_secs,
                will_retry: true,
                ..
            } => {
                publish_scheduler_event(
                    events,
                    run.workspace_id,
                    RealtimeEventKind::RunUpdated,
                    "run",
                    run.id.to_string(),
                    Some(partition.id.to_string()),
                    format!(
                        "Partition {} on run {} (\"{}\") timed out after {}s; retry scheduled (attempt {}/{})",
                        partition.partition_id,
                        short_prefix,
                        label,
                        timeout_secs,
                        partition.attempts,
                        partition.max_attempts,
                    ),
                    EventSeverity::Warning,
                );
            }
            TimeoutWatchdogOutcome::RunTimedOut { reason, .. }
            | TimeoutWatchdogOutcome::PartitionTimedOut {
                will_retry: false,
                reason,
                ..
            } => {
                publish_scheduler_event(
                    events,
                    run.workspace_id,
                    RealtimeEventKind::RunFailed,
                    "run",
                    run.id.to_string(),
                    run.pipeline_id.map(|id| id.to_string()),
                    format!("Run {short_prefix} for \"{label}\" failed: {reason}"),
                    EventSeverity::Warning,
                );
            }
        }

        if let Some(pipe) = pipeline {
            let summary = match outcome {
                TimeoutWatchdogOutcome::RunTimedOut { timeout_secs, .. } => format!(
                    "Pipeline \"{}\" run {} exceeded {}s timeout",
                    pipe.name, short_prefix, timeout_secs
                ),
                TimeoutWatchdogOutcome::PartitionTimedOut {
                    partition,
                    timeout_secs,
                    will_retry: true,
                    ..
                } => format!(
                    "Pipeline \"{}\" partition {} timed out after {}s (retrying)",
                    pipe.name, partition.partition_id, timeout_secs
                ),
                TimeoutWatchdogOutcome::PartitionTimedOut {
                    partition,
                    timeout_secs,
                    will_retry: false,
                    ..
                } => format!(
                    "Pipeline \"{}\" failed after partition {} exceeded {}s timeout",
                    pipe.name, partition.partition_id, timeout_secs
                ),
            };
            publish_scheduler_event(
                events,
                pipe.workspace_id,
                RealtimeEventKind::PipelineUpdated,
                "pipeline",
                pipe.id.to_string(),
                Some(run.id.to_string()),
                summary,
                EventSeverity::Warning,
            );
        }

        if let Some(alert) = pipeline_alert {
            publish_pipeline_failure_alert(events, run.id, alert);
        }
    }
}

/// Publish real-time control-plane events for a batch of scheduled pipeline outcomes.
pub fn publish_scheduled_tick_outcomes(events: &EventHub, outcomes: &[ScheduledTickOutcome]) {
    for outcome in outcomes {
        match outcome {
            ScheduledTickOutcome::Started { pipeline, run } => {
                let short_prefix = short_run_id(run.id);
                publish_scheduler_event(
                    events,
                    run.workspace_id,
                    RealtimeEventKind::RunStarted,
                    "run",
                    run.id.to_string(),
                    Some(pipeline.id.to_string()),
                    format!(
                        "Scheduler started run {} for \"{}\" ({} partitions)",
                        short_prefix,
                        pipeline.name,
                        run.partitions.len()
                    ),
                    EventSeverity::Info,
                );
                publish_scheduler_event(
                    events,
                    pipeline.workspace_id,
                    RealtimeEventKind::PipelineUpdated,
                    "pipeline",
                    pipeline.id.to_string(),
                    None,
                    format!("Scheduler updated next run for \"{}\"", pipeline.name),
                    EventSeverity::Info,
                );
            }
            ScheduledTickOutcome::Skipped {
                pipeline, reason, ..
            } => {
                let summary = match *reason {
                    "active_run_overlap" => {
                        format!(
                            "Scheduler skipped overlapping run for \"{}\"",
                            pipeline.name
                        )
                    }
                    "policy_not_approved" => {
                        format!(
                            "Scheduler skipped \"{}\" because bound policy is not approved",
                            pipeline.name
                        )
                    }
                    "schema_drift_blocked" => {
                        format!(
                            "Scheduler skipped \"{}\" due to unresolved schema drift",
                            pipeline.name
                        )
                    }
                    "freshness_check_timed_out" => {
                        format!(
                            "Scheduler skipped \"{}\" because pre-run schema discovery timed out waiting for an active worker",
                            pipeline.name
                        )
                    }
                    "freshness_check_failed" => {
                        format!(
                            "Scheduler skipped \"{}\" because pre-run schema discovery failed",
                            pipeline.name
                        )
                    }
                    "freshness_check_cancelled" => {
                        format!(
                            "Scheduler skipped \"{}\" because pre-run schema discovery was cancelled",
                            pipeline.name
                        )
                    }
                    "discovery_queue_full" => {
                        format!(
                            "Scheduler skipped \"{}\" because the discovery job queue is at capacity",
                            pipeline.name
                        )
                    }
                    other => format!("Scheduler skipped \"{}\" ({other})", pipeline.name),
                };
                publish_scheduler_event(
                    events,
                    pipeline.workspace_id,
                    RealtimeEventKind::PipelineUpdated,
                    "pipeline",
                    pipeline.id.to_string(),
                    None,
                    summary,
                    EventSeverity::Warning,
                );
            }
            ScheduledTickOutcome::Deferred {
                pipeline,
                discovery_job,
                queued_new_job,
            } => {
                if *queued_new_job {
                    publish_scheduler_event(
                        events,
                        pipeline.workspace_id,
                        RealtimeEventKind::DiscoveryJobUpdated,
                        "discovery_job",
                        discovery_job.id.to_string(),
                        Some(discovery_job.connection_id.to_string()),
                        format!(
                            "Scheduler queued pre-run freshness discovery scan for \"{}\"",
                            pipeline.name
                        ),
                        EventSeverity::Info,
                    );
                }
                publish_scheduler_event(
                    events,
                    pipeline.workspace_id,
                    RealtimeEventKind::PipelineUpdated,
                    "pipeline",
                    pipeline.id.to_string(),
                    None,
                    format!(
                        "Scheduler deferred \"{}\" pending pre-run schema freshness check",
                        pipeline.name
                    ),
                    EventSeverity::Info,
                );
            }
        }
    }
}

/// Spawn the background Tokio cron scheduler loop.
///
/// The task ticks every `tick_interval` (default [`DEFAULT_SCHEDULER_TICK_INTERVAL`]) and exits
/// cleanly as soon as `shutdown` is cancelled.
pub fn spawn_scheduler(
    store: Arc<dyn MetadataStore>,
    events: EventHub,
    shutdown: CancellationToken,
    tick_interval: Duration,
) -> tokio::task::JoinHandle<()> {
    let effective_interval = if tick_interval.is_zero() {
        Duration::from_millis(1)
    } else {
        tick_interval
    };

    tokio::spawn(async move {
        let mut interval = tokio::time::interval(effective_interval);
        interval.set_missed_tick_behavior(MissedTickBehavior::Skip);

        loop {
            tokio::select! {
                biased;
                () = shutdown.cancelled() => {
                    tracing::info!("pipeline cron scheduler stopping on shutdown");
                    break;
                }
                _ = interval.tick() => {
                    if let Err(err) = run_scheduler_tick(store.as_ref(), &events, Timestamp::now()).await {
                        tracing::warn!(error = %err, "pipeline cron scheduler tick failed");
                    }
                }
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use jiff::Timestamp;
    use uuid::Uuid;

    use super::{
        SCHEDULER_ACTOR, pipeline_label, publish_timeout_watchdog_outcomes,
        publish_worker_fleet_transition, short_run_id,
    };
    use crate::events::{EventHub, EventSeverity, RealtimeEvent, RealtimeEventKind};
    use crate::models::{
        DestinationNamespaceMode, DriftPolicy, PartitionStatus, Pipeline, PipelineFailureAlert,
        PlannedReadMode, Run, RunPartition, RunStatus, TargetMode, TimeoutWatchdogOutcome,
        WorkerFleetTransition,
    };

    fn sample_pipeline(id: Uuid, name: &str) -> Pipeline {
        Pipeline {
            workspace_id: crate::models::DEFAULT_WORKSPACE_ID,
            id,
            name: name.to_owned(),
            connection_id: Uuid::new_v4(),
            sink_id: Uuid::new_v4(),
            policy_id: Uuid::new_v4(),
            policy_version: 1,
            target_mode: TargetMode::Raw,
            drift_policy: DriftPolicy::Warn,
            pre_run_freshness_check_enabled: false,
            pre_run_freshness_limit_secs: 900,
            backfill_new_columns: false,
            pending_freshness_discovery_job_id: None,
            pending_freshness_scheduled_for: None,
            pending_freshness_snapshot_at: None,
            schedule_cron: None,
            schedule_timezone: None,
            schedule_enabled: false,
            next_run_at: None,
            last_scheduled_at: None,
            schedules: Vec::new(),
            consecutive_failures: 3,
            first_failure_at: None,
            failure_warning_sent_at: None,
            auto_disabled_at: None,
            auto_disable_reason: None,
            failure_warning_count: Some(3),
            failure_warning_window_hours: 96,
            failure_auto_disable_count: Some(5),
            failure_auto_disable_window_hours: 168,
            post_job_scripts: Vec::new(),
            retry_max_attempts: 5,
            retry_initial_delay_secs: 10,
            retry_max_delay_secs: 300,
            retry_backoff_multiplier: 2.0,
            max_concurrent_partitions: None,
            run_timeout_secs: Some(300),
            partition_timeout_secs: Some(60),
            stall_timeout_secs: None,
            memory_limit_bytes: None,
            destination_namespace_mode: DestinationNamespaceMode::default(),
            destination_namespace_format: None,
            destination_table_prefix: None,
            include_destination_metadata_columns: false,
            dead_letter_policy: None,
            tags: Vec::new(),
            created_by: Uuid::new_v4(),
            created_at: Timestamp::UNIX_EPOCH,
            worker_zone: None,
            parent_pipeline_id: None,
            parent_policy_update_available: None,
        }
    }

    fn sample_run(id: Uuid, pipeline_id: Option<Uuid>, pipeline_name: Option<&str>) -> Run {
        Run {
            workspace_id: crate::models::DEFAULT_WORKSPACE_ID,
            id,
            pipeline_id,
            pipeline_name: pipeline_name.map(str::to_owned),
            connection_id: None,
            sink_id: None,
            policy_id: None,
            snapshot_id: None,
            policy_version_id: Uuid::new_v4(),
            status: RunStatus::Failed,
            read_mode: PlannedReadMode::Streaming,
            stage_id: None,
            commit_id: None,
            key_versions: BTreeMap::new(),
            rows_in: 0,
            rows_out: 0,
            rows_rejected: 0,
            rejection_reasons: std::collections::BTreeMap::new(),
            bytes_written: 0,
            triggered_by: Uuid::new_v4(),
            started_at: Timestamp::UNIX_EPOCH,
            finished_at: None,
            commit_started_at: None,
            commit_finished_at: None,
            post_job_started_at: None,
            wave_order: Vec::new(),
            partitions_total: 1,
            partitions_completed: 0,
            data_committed: false,
            post_job_results: Vec::new(),
            destination_namespace_mode: None,
            destination_namespace_format: None,
            destination_table_prefix: None,
            include_destination_metadata_columns: false,
            dead_letter_policy: None,
            destination_targets: Vec::new(),
            selected_tables: None,
            policy_tables_total: None,
            clear_only: false,
            failure_reason: None,
            diagnostic_logging: false,
            diagnostic_expires_at: None,
            diagnostic_reason: None,
            partitions: Vec::new(),
            worker_zone: None,
        }
    }

    fn sample_partition(id: Uuid, run_id: Uuid, attempts: u32, max_attempts: u32) -> RunPartition {
        RunPartition {
            id,
            run_id,
            partition_id: "part-0001".to_owned(),
            table_schema: "dbo".to_owned(),
            table_name: "orders".to_owned(),
            spec: serde_json::json!({}),
            status: PartitionStatus::Pending,
            lease_owner: None,
            lease_expires_at: None,
            next_attempt_at: None,
            attempts,
            max_attempts,
            checkpoint: None,
            write_manifest: None,
            error_kind: None,
            error_detail: None,
            failure_origin: None,
            error_category: None,
            started_at: None,
            finished_at: None,
            wave_index: None,
            attempt_history: Vec::new(),
            memory_limit_bytes: None,
            stall_timeout_secs: None,
            rows_rejected: 0,
            rejection_reasons: std::collections::BTreeMap::new(),
            dead_letter_artifacts: Vec::new(),
            dead_letter_policy: None,
        }
    }

    fn drain_events(
        rx: &mut tokio::sync::broadcast::Receiver<std::sync::Arc<crate::events::BroadcastEvent>>,
    ) -> Vec<RealtimeEvent> {
        let mut events = Vec::new();
        while let Ok(msg) = rx.try_recv() {
            events.push(msg.event.clone());
        }
        events
    }

    fn assert_scheduler_actor(event: &RealtimeEvent) {
        assert_eq!(event.actor_id, None);
        assert_eq!(event.actor_username, SCHEDULER_ACTOR);
        assert_eq!(event.actor_role, SCHEDULER_ACTOR);
        assert_eq!(event.route_context, None);
        assert_eq!(event.affected_user_ids, None);
    }

    #[test]
    fn short_run_id_returns_eight_char_prefix() {
        let id = Uuid::parse_str("12345678-9abc-def0-1234-56789abcdef0").unwrap();
        assert_eq!(short_run_id(id), "12345678");
    }

    #[test]
    fn pipeline_label_prefers_pipeline_then_run_snapshot_then_fallback() {
        let pipeline = sample_pipeline(Uuid::new_v4(), "live-pipeline");
        let run_with_name = sample_run(Uuid::new_v4(), Some(pipeline.id), Some("snapshot-name"));
        let run_without_name = sample_run(Uuid::new_v4(), None, None);

        assert_eq!(
            pipeline_label(Some(&pipeline), &run_with_name),
            "live-pipeline"
        );
        assert_eq!(pipeline_label(None, &run_with_name), "snapshot-name");
        assert_eq!(pipeline_label(None, &run_without_name), "pipeline");
    }

    #[test]
    fn publish_timeout_watchdog_run_timed_out_order_and_fields() {
        let hub = EventHub::new();
        let mut rx = hub.subscribe();

        let pipeline_id = Uuid::new_v4();
        let run_id = Uuid::parse_str("abcdef12-3456-7890-abcd-ef1234567890").unwrap();
        let pipeline = sample_pipeline(pipeline_id, "nightly-export");
        let run = sample_run(run_id, Some(pipeline_id), Some("nightly-export"));

        publish_timeout_watchdog_outcomes(
            &hub,
            &[TimeoutWatchdogOutcome::RunTimedOut {
                run,
                pipeline: Some(pipeline.clone()),
                pipeline_alert: Some(PipelineFailureAlert::Warning { pipeline }),
                timeout_secs: 300,
                reason: "run exceeded 300s timeout".to_owned(),
            }],
        );

        let events = drain_events(&mut rx);
        assert_eq!(events.len(), 3);
        for event in &events {
            assert_scheduler_actor(event);
            assert_eq!(event.severity, EventSeverity::Warning);
        }

        assert_eq!(events[0].kind, RealtimeEventKind::RunFailed);
        assert_eq!(events[0].resource_kind, "run");
        assert_eq!(events[0].resource_id, run_id.to_string());
        assert_eq!(events[0].parent_id, Some(pipeline_id.to_string()));
        assert_eq!(
            events[0].summary,
            "Run abcdef12 for \"nightly-export\" failed: run exceeded 300s timeout"
        );

        assert_eq!(events[1].kind, RealtimeEventKind::PipelineUpdated);
        assert_eq!(events[1].resource_kind, "pipeline");
        assert_eq!(events[1].resource_id, pipeline_id.to_string());
        assert_eq!(events[1].parent_id, Some(run_id.to_string()));
        assert_eq!(
            events[1].summary,
            "Pipeline \"nightly-export\" run abcdef12 exceeded 300s timeout"
        );

        assert_eq!(events[2].kind, RealtimeEventKind::PipelineFailureWarning);
        assert_eq!(events[2].resource_kind, "pipeline");
        assert_eq!(events[2].resource_id, pipeline_id.to_string());
        assert_eq!(events[2].parent_id, Some(run_id.to_string()));
        assert_eq!(
            events[2].summary,
            "Pipeline \"nightly-export\" reached 3 consecutive failures (warning threshold: 3)"
        );
    }

    #[test]
    fn publish_timeout_watchdog_partition_retrying_order_and_fields() {
        let hub = EventHub::new();
        let mut rx = hub.subscribe();

        let pipeline_id = Uuid::new_v4();
        let run_id = Uuid::parse_str("feedface-0000-1111-2222-333344445555").unwrap();
        let partition_id = Uuid::new_v4();
        let pipeline = sample_pipeline(pipeline_id, "hourly-sync");
        let run = sample_run(run_id, Some(pipeline_id), Some("hourly-sync"));
        let partition = sample_partition(partition_id, run_id, 2, 5);

        publish_timeout_watchdog_outcomes(
            &hub,
            &[TimeoutWatchdogOutcome::PartitionTimedOut {
                partition: Box::new(partition),
                run,
                pipeline: Some(pipeline),
                pipeline_alert: None,
                timeout_secs: 60,
                will_retry: true,
                reason: "partition timed out".to_owned(),
            }],
        );

        let events = drain_events(&mut rx);
        assert_eq!(events.len(), 2);
        for event in &events {
            assert_scheduler_actor(event);
            assert_eq!(event.severity, EventSeverity::Warning);
        }

        assert_eq!(events[0].kind, RealtimeEventKind::RunUpdated);
        assert_eq!(events[0].resource_kind, "run");
        assert_eq!(events[0].resource_id, run_id.to_string());
        assert_eq!(events[0].parent_id, Some(partition_id.to_string()));
        assert_eq!(
            events[0].summary,
            "Partition part-0001 on run feedface (\"hourly-sync\") timed out after 60s; retry scheduled (attempt 2/5)"
        );

        assert_eq!(events[1].kind, RealtimeEventKind::PipelineUpdated);
        assert_eq!(events[1].resource_kind, "pipeline");
        assert_eq!(events[1].resource_id, pipeline_id.to_string());
        assert_eq!(events[1].parent_id, Some(run_id.to_string()));
        assert_eq!(
            events[1].summary,
            "Pipeline \"hourly-sync\" partition part-0001 timed out after 60s (retrying)"
        );
    }

    #[test]
    fn publish_timeout_watchdog_partition_terminal_order_and_fields() {
        let hub = EventHub::new();
        let mut rx = hub.subscribe();

        let pipeline_id = Uuid::new_v4();
        let run_id = Uuid::parse_str("deadbeef-1111-2222-3333-444455556666").unwrap();
        let partition_id = Uuid::new_v4();
        let mut pipeline = sample_pipeline(pipeline_id, "daily-load");
        pipeline.consecutive_failures = 5;
        let run = sample_run(run_id, Some(pipeline_id), Some("daily-load"));
        let partition = sample_partition(partition_id, run_id, 5, 5);

        publish_timeout_watchdog_outcomes(
            &hub,
            &[TimeoutWatchdogOutcome::PartitionTimedOut {
                partition: Box::new(partition),
                run,
                pipeline: Some(pipeline.clone()),
                pipeline_alert: Some(PipelineFailureAlert::AutoDisabled { pipeline }),
                timeout_secs: 60,
                will_retry: false,
                reason: "partition exhausted retries".to_owned(),
            }],
        );

        let events = drain_events(&mut rx);
        assert_eq!(events.len(), 3);
        for event in &events {
            assert_scheduler_actor(event);
            assert_eq!(event.severity, EventSeverity::Warning);
        }

        assert_eq!(events[0].kind, RealtimeEventKind::RunFailed);
        assert_eq!(events[0].resource_kind, "run");
        assert_eq!(events[0].resource_id, run_id.to_string());
        assert_eq!(events[0].parent_id, Some(pipeline_id.to_string()));
        assert_eq!(
            events[0].summary,
            "Run deadbeef for \"daily-load\" failed: partition exhausted retries"
        );

        assert_eq!(events[1].kind, RealtimeEventKind::PipelineUpdated);
        assert_eq!(events[1].resource_kind, "pipeline");
        assert_eq!(events[1].resource_id, pipeline_id.to_string());
        assert_eq!(events[1].parent_id, Some(run_id.to_string()));
        assert_eq!(
            events[1].summary,
            "Pipeline \"daily-load\" failed after partition part-0001 exceeded 60s timeout"
        );

        assert_eq!(events[2].kind, RealtimeEventKind::PipelineAutoDisabled);
        assert_eq!(events[2].resource_kind, "pipeline");
        assert_eq!(events[2].resource_id, pipeline_id.to_string());
        assert_eq!(events[2].parent_id, Some(run_id.to_string()));
        assert_eq!(
            events[2].summary,
            "Pipeline \"daily-load\" schedule auto-paused after 5 consecutive failures"
        );
    }

    #[test]
    fn publish_worker_fleet_transition_keeps_worker_registry_actor() {
        let hub = EventHub::new();
        let mut rx = hub.subscribe();

        publish_worker_fleet_transition(
            &hub,
            &WorkerFleetTransition::Joined {
                worker_id: "worker-1".to_owned(),
            },
        );

        let events = drain_events(&mut rx);
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].actor_username, "system:worker-registry");
        assert_eq!(events[0].actor_role, "system:worker-registry");
    }
}
