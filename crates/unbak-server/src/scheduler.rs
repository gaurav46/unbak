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
use crate::models::{ScheduledTickOutcome, WorkerFleetTransition};
use crate::store::MetadataStore;

/// Default tick interval for the in-process pipeline cron scheduler (`15 s`).
pub const DEFAULT_SCHEDULER_TICK_INTERVAL: Duration = Duration::from_secs(15);

/// Default sweep interval for passive worker liveness transition detection (`5 s`).
pub const DEFAULT_WORKER_SWEEP_INTERVAL: Duration = Duration::from_secs(5);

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

    events.publish(RealtimeEventDraft {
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
        events.publish(RealtimeEventDraft {
            kind: RealtimeEventKind::DiscoveryJobUpdated,
            actor_id: None,
            actor_username: "system:scheduler".to_owned(),
            actor_role: "system:scheduler".to_owned(),
            resource_kind: "discovery_job".to_owned(),
            resource_id: job.id.to_string(),
            parent_id: Some(job.connection_id.to_string()),
            route_context: None,
            summary: "Discovery scan timed out waiting for an active worker".to_owned(),
            affected_user_ids: None,
            severity: EventSeverity::Warning,
        });
    }

    let outcomes = store.evaluate_scheduled_pipelines(now).await?;
    for outcome in &outcomes {

/// Publish real-time control-plane events for a batch of scheduled pipeline outcomes.
pub fn publish_scheduled_tick_outcomes(events: &EventHub, outcomes: &[ScheduledTickOutcome]) {
    for outcome in outcomes {
        match outcome {
            ScheduledTickOutcome::Started { pipeline, run } => {
                let run_short = run.id.to_string();
                let short_prefix = run_short.get(..8).unwrap_or(run_short.as_str());
                events.publish(RealtimeEventDraft {
                    kind: RealtimeEventKind::RunStarted,
                    actor_id: None,
                    actor_username: "system:scheduler".to_owned(),
                    actor_role: "system:scheduler".to_owned(),
                    resource_kind: "run".to_owned(),
                    resource_id: run.id.to_string(),
                    parent_id: Some(pipeline.id.to_string()),
                    route_context: None,
                    summary: format!(
                        "Scheduler started run {} for \"{}\" ({} partitions)",
                        short_prefix,
                        pipeline.name,
                        run.partitions.len()
                    ),
                    affected_user_ids: None,
                    severity: EventSeverity::Info,
                });
                events.publish(RealtimeEventDraft {
                    kind: RealtimeEventKind::PipelineUpdated,
                    actor_id: None,
                    actor_username: "system:scheduler".to_owned(),
                    actor_role: "system:scheduler".to_owned(),
                    resource_kind: "pipeline".to_owned(),
                    resource_id: pipeline.id.to_string(),
                    parent_id: None,
                    route_context: None,
                    summary: format!("Scheduler updated next run for \"{}\"", pipeline.name),
                    affected_user_ids: None,
                    severity: EventSeverity::Info,
                });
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
                events.publish(RealtimeEventDraft {
                    kind: RealtimeEventKind::PipelineUpdated,
                    actor_id: None,
                    actor_username: "system:scheduler".to_owned(),
                    actor_role: "system:scheduler".to_owned(),
                    resource_kind: "pipeline".to_owned(),
                    resource_id: pipeline.id.to_string(),
                    parent_id: None,
                    route_context: None,
                    summary,
                    affected_user_ids: None,
                    severity: EventSeverity::Warning,
                });
            }
            ScheduledTickOutcome::Deferred {
                pipeline,
                discovery_job,
                queued_new_job,
            } => {
                if *queued_new_job {
                    events.publish(RealtimeEventDraft {
                        kind: RealtimeEventKind::DiscoveryJobUpdated,
                        actor_id: None,
                        actor_username: "system:scheduler".to_owned(),
                        actor_role: "system:scheduler".to_owned(),
                        resource_kind: "discovery_job".to_owned(),
                        resource_id: discovery_job.id.to_string(),
                        parent_id: Some(discovery_job.connection_id.to_string()),
                        route_context: None,
                        summary: format!(
                            "Scheduler queued pre-run freshness discovery scan for \"{}\"",
                            pipeline.name
                        ),
                        affected_user_ids: None,
                        severity: EventSeverity::Info,
                    });
                }
                events.publish(RealtimeEventDraft {
                    kind: RealtimeEventKind::PipelineUpdated,
                    actor_id: None,
                    actor_username: "system:scheduler".to_owned(),
                    actor_role: "system:scheduler".to_owned(),
                    resource_kind: "pipeline".to_owned(),
                    resource_id: pipeline.id.to_string(),
                    parent_id: None,
                    route_context: None,
                    summary: format!(
                        "Scheduler deferred \"{}\" pending pre-run schema freshness check",
                        pipeline.name
                    ),
                    affected_user_ids: None,
                    severity: EventSeverity::Info,
                });
            }
        }
    }
}

/// Evaluate all due pipelines at `now` and publish corresponding real-time events.
pub async fn run_scheduler_tick(
    store: &dyn MetadataStore,
    events: &EventHub,
    now: Timestamp,
) -> Result<Vec<ScheduledTickOutcome>> {
    let reaped_discovery_jobs = store.reap_expired_pending_discovery_jobs(now).await?;
    for job in reaped_discovery_jobs {
        events.publish(RealtimeEventDraft {
            kind: RealtimeEventKind::DiscoveryJobUpdated,
            actor_id: None,
            actor_username: "system:scheduler".to_owned(),
            actor_role: "system:scheduler".to_owned(),
            resource_kind: "discovery_job".to_owned(),
            resource_id: job.id.to_string(),
            parent_id: Some(job.connection_id.to_string()),
            route_context: None,
            summary: "Discovery scan timed out waiting for an active worker".to_owned(),
            affected_user_ids: None,
            severity: EventSeverity::Warning,
        });
    }

    let outcomes = store.evaluate_scheduled_pipelines(now).await?;
    publish_scheduled_tick_outcomes(events, &outcomes);
    Ok(outcomes)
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
