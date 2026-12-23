//! In-memory [`MetadataStore`] implementation with atomic partition leasing, four-eyes
//! governance enforcement, granular RBAC permissions, NIST PQC (`ML-KEM-768` + `ML-DSA-65`),
//! envelope-encrypted secret storage, and hash-chained + PQC-signed audit logging.

use std::borrow::Cow;
use std::cmp::Reverse;
use std::collections::btree_map::Entry as BTreeEntry;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::hash::{Hash, Hasher};
use std::ops::Bound;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex, RwLock, RwLockReadGuard, RwLockWriteGuard};
use std::time::Duration;

use async_trait::async_trait;
use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use jiff::tz::TimeZone;
use jiff::{SignedDuration, Timestamp};
use serde_json::json;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq as _;
use tokio::sync::{Mutex as AsyncMutex, OwnedSemaphorePermit, Semaphore, mpsc, oneshot};
use unbak_core::{
    PartitionId, PartitionSpec, Projection, SecretBytes, Selection, Sensitive, TableId, Zeroizing,
};
use unbak_keys::{
    EnvelopeCipher, FileKekProvider, KEK_LEN, KekMaterial, KekProvider, KeyError, MlDsa65Keypair,
    MlDsa65VerifyingKey, MlKem768Keypair, PQC_KEM_ALGORITHM, PQC_SIG_ALGORITHM, WrappedSecret,
    decapsulate_open,
};
use uuid::Uuid;

use crate::audit::{
    AuditEvent, GENESIS_PREV_HASH, build_signed_entry, verify_chain_segment_with_pqc_decoded,
    verify_chain_with_pqc_decoded,
};
use crate::auth::{
    Argon2Limiter, AuthUser, ZeroizingSecret, dummy_password_hash_async, enforce_four_eyes,
    hash_bearer_token, mint_pqc_bearer_token, resolve_effective_permissions, secret_string,
    token_hashes_equal, verify_pqc_bearer_token_decoded,
};
use crate::cron::{CronSchedule, parse_timezone};
use crate::error::{Result, ServerError};
use crate::events::RealtimeEventRouteContext;
use crate::models::{
    AbortRunRequest, ApiTokenStatus, ApiTokenSummary, ApprovalDecision, ApprovalDecisionRequest,
    ApprovalQueueEntry, ApprovalRecord, AuditEntry, AuditListResponse, AuditVerifyResponse,
    BulkPipelineScheduleError, BulkPipelineScheduleRequest, BulkPipelineScheduleResponse,
    BulkPipelineScheduleSkipped, CatalogResponse, CatalogTableDto, ClassificationLabel,
    ClassificationRecord, ClassificationRulePackRecord, ClassificationSuggestion,
    ClonePipelineRequest, ClonePolicyRequest, ColumnAction, CommitRunRequest,
    CompleteDiscoveryJobRequest, CompleteDiscoveryJobResponse, CompletePartitionRequest,
    CompleteProbeJobRequest, ComplianceColumnSummary, ComplianceReport, Connection,
    ConnectionOverview, CreateApiTokenRequest, CreateApiTokenResponse,
    CreateClassificationRulePackRequest, CreateConnectionRequest, CreateNotificationChannelRequest,
    CreatePipelineRequest, CreatePolicyRequest, CreatePolicyVersionRequest, CreateRoleRequest,
    CreateSecretRequest, CreateSinkRequest, CreateTransformPresetRequest,
    DEFAULT_FAILURE_AUTO_DISABLE_COUNT, DEFAULT_FAILURE_AUTO_DISABLE_WINDOW_HOURS,
    DEFAULT_FAILURE_WARNING_COUNT, DEFAULT_FAILURE_WARNING_WINDOW_HOURS,
    DeleteClassificationRulePackResponse, DeleteConnectionResponse,
    DeleteNotificationChannelResponse, DeletePipelineResponse, DeleteRoleResponse,
    DeleteSecretResponse, DeleteSinkResponse, DeleteTransformPresetResponse, DeleteUserResponse,
    DiscoveryJob, DiscoveryJobStatus, DocEntry, DocObjectKind, DriftPolicy, DryRunResponse,
    EntityType, FailDiscoveryJobRequest, FailPartitionOutcome, FailPartitionRequest,
    FailProbeJobRequest, GovernanceReadiness, HeartbeatDiscoveryJobRequest, HeartbeatRequest,
    LeaseDiscoveryJobRequest, LeasePartitionRequest, LeaseProbeJobRequest, LeasedDiscoveryJob,
    LeasedProbeJob, LineageEdge, LogoutResponse, NotificationChannel, NotificationChannelKind,
    NotificationDelivery, PartitionStatus, Permission, PermissionEffect, PermissionOverride,
    Pipeline, PipelineFailureAlert, PipelineScheduleStatus, PlannedReadMode, Policy,
    PolicyDecisionResponse, PolicyEnvironment, PolicyExport, PolicyVersion, PolicyVersionState,
    PolicyVersionSummary, PqcChallengeResponse, PqcEncryptedEnvelope, PqcKeyPurpose, PqcKeySummary,
    PqcPublicKeysResponse, ProbeJob, ProbeJobStatus, ProbeJobTargetKind, ProbeJobTargetSpec,
    ProbeStepResult, ProbeStepStatus, PushPartitionLogsRequest, PushPartitionLogsResponse,
    ReportProbeProgressRequest, ReportedLineageEdge, ResolveSchemaChangeRequest,
    RetryFailedPartitionsRequest, ReviewClassificationRequest, ReviewDecision,
    RevokeApiTokenResponse, RevokeSessionsResponse, Role, RoleRecord, RotatePqcKeysRequest,
    RotateSecretRequest, RulePack, Run, RunListResponse, RunLogEntry, RunLogsResponse,
    RunPartition, RunStatus, ScheduledTickOutcome, SchemaChange, SchemaChangeKind,
    SchemaChangeSeverity, SchemaChangeStatus, SecretRef, SecretUsageRef, SinkRecord,
    SourceSnapshot, StartRunRequest, SuggestionStatus, TargetMode, TransformPresetRecord,
    UnmaskSampleRequest, UnmaskSampleResponse, UpdateClassificationRulePackRequest,
    UpdateConnectionRequest, UpdateNotificationChannelRequest, UpdatePipelineRequest,
    UpdatePipelineScheduleRequest, UpdatePolicyRequest, UpdateRoleRequest, UpdateSecretRequest,
    UpdateSinkRequest, UpdateTransformPresetRequest, UpdateUserRequest, UpsertDocRequest,
    UserProfile,
};
use crate::notifications::ResolvedEventScope;
use crate::store::{
    ActivePolicyContext, AuditExportResult, AuditListParams, AuditSortOrder,
    DEFAULT_AUDIT_PAGE_LIMIT, DEFAULT_NOTIFICATION_DELIVERIES_LIMIT, DEFAULT_RUN_LOGS_PAGE_LIMIT,
    DEFAULT_RUNS_PAGE_LIMIT, DEFAULT_SCHEMA_CHANGES_PAGE_LIMIT, MAX_ACTIVE_API_TOKENS_PER_USER,
    MAX_AUDIT_EXPORT_LIMIT, MAX_AUDIT_PAGE_LIMIT, MAX_CUSTOM_RULE_PACKS,
    MAX_CUSTOM_TRANSFORM_PRESETS, MAX_NOTIFICATION_CHANNELS, MAX_NOTIFICATION_DELIVERIES,
    MAX_NOTIFICATION_PAYLOAD_PREVIEW_BYTES, MAX_NOTIFICATION_RESPONSE_SNIPPET_BYTES,
    MAX_RETAINED_INACTIVE_API_TOKENS_PER_USER, MAX_RUN_LOG_BATCH_BYTES, MAX_RUN_LOG_BATCH_ENTRIES,
    MAX_RUN_LOG_BYTES_PER_RUN, MAX_RUN_LOGS_PAGE_LIMIT, MAX_RUN_LOGS_PER_RUN, MAX_RUNS_PAGE_LIMIT,
    MAX_SCHEMA_CHANGES_PAGE_LIMIT, MetadataStore, NewClassificationSuggestion, NewUser,
    PasswordChangeRevocations, PipelineListParams, RunListParams, RunLogListParams,
    SchemaChangeListParams, SecretTargetBinding, allowed_credential_secret_purposes_for_target,
    builtin_classification_rule_packs, builtin_transform_presets, compute_schema_drift,
    extract_secret_target_binding, format_schema_drift_warning, has_full_admin_permissions,
    hash_policy_definition, is_allowed_credential_secret_purpose,
    is_allowed_credential_secret_purpose_for_target, is_allowed_webhook_secret_purpose,
    is_builtin_rule_pack_id, is_builtin_transform_preset_id, is_server_generated_secret_purpose,
    policy_definition_references_change, reject_credential_keys_in_config, render_duckdb_views_sql,
    sanitize_error_detail, sanitize_text_bounded_bytes, target_endpoint_changed,
    validate_api_token_request, validate_connection_config, validate_custom_rule_pack,
    validate_custom_transform_preset, validate_notification_channel_name,
    validate_notification_environments, validate_notification_events,
    validate_notification_pipeline_ids, validate_notification_webhook_url,
    validate_object_store_url, validate_password_strength, validate_policy_definition,
    validate_policy_definition_with_lookup, validate_role_slug, validate_username,
};

struct CredentialSecretRefCheck<'a> {
    target_kind: ProbeJobTargetKind,
    connector_kind: &'a str,
    target_binding: Option<&'a SecretTargetBinding>,
    existing_resource: Option<(ProbeJobTargetKind, Uuid)>,
    existing_secret_id: Option<Uuid>,
    target_changed: bool,
}

fn validate_credential_secret_reference(
    guard: &StoreInner,
    actor: &AuthUser,
    secret_id: Uuid,
    check: CredentialSecretRefCheck<'_>,
) -> Result<()> {
    let CredentialSecretRefCheck {
        target_kind,
        connector_kind,
        target_binding,
        existing_resource,
        existing_secret_id,
        target_changed,
    } = check;
    let stored = guard.secrets.get(&secret_id).ok_or_else(|| {
        ServerError::Validation("secret_id does not reference an existing key in Keys".to_owned())
    })?;
    if !is_allowed_credential_secret_purpose_for_target(
        target_kind,
        connector_kind,
        &stored.meta.purpose,
    ) {
        let expected = allowed_credential_secret_purposes_for_target(target_kind, connector_kind)
            .iter()
            .map(|p| format!("`{p}`"))
            .collect::<Vec<_>>()
            .join(", ");
        let message = if actor.has_permission(Permission::KeysRead) {
            format!(
                "secret_id references a secret with purpose `{}` which is not permitted for `{connector_kind}` credentials; expected one of {expected}",
                stored.meta.purpose
            )
        } else {
            format!(
                "secret_id references a secret whose purpose is not permitted for `{connector_kind}` credentials; expected one of {expected}"
            )
        };
        return Err(ServerError::Validation(message));
    }
    if actor.has_permission(Permission::KeysManage) {
        return Ok(());
    }
    let Some(expected_binding) = target_binding else {
        return Err(ServerError::Forbidden(
            "attaching a secret_id requires a valid, unambiguous connector target unless holding `keys:manage` permission"
                .to_owned(),
        ));
    };
    if target_changed && existing_secret_id == Some(secret_id) {
        return Err(ServerError::Forbidden(
            "changing a connection or sink target kind, scheme, host, port, URL, or TLS mode while retaining an existing secret_id requires `keys:manage` permission or a new secret reference"
                .to_owned(),
        ));
    }
    if let Some(ref locked_binding) = stored.bound_target
        && locked_binding != expected_binding
    {
        return Err(ServerError::Forbidden(
            "attaching a secret_id already bound to another connection or sink target (kind, scheme, host, port, and TLS mode must match) requires `keys:manage` permission"
                .to_owned(),
        ));
    }
    let bound_to_other_connection = guard.connections.values().any(|conn| {
        if existing_resource == Some((ProbeJobTargetKind::Connection, conn.id))
            || conn.secret_id != Some(secret_id)
        {
            return false;
        }
        let existing_binding = extract_secret_target_binding(
            ProbeJobTargetKind::Connection,
            &conn.kind,
            None,
            &conn.config,
        );
        existing_binding.as_ref() != Some(expected_binding)
    });
    let bound_to_other_sink = guard.sinks.values().any(|sink| {
        if existing_resource == Some((ProbeJobTargetKind::Sink, sink.id))
            || sink.secret_id != Some(secret_id)
        {
            return false;
        }
        let existing_binding = extract_secret_target_binding(
            ProbeJobTargetKind::Sink,
            &sink.kind,
            sink.object_store_url.as_deref(),
            &sink.config,
        );
        existing_binding.as_ref() != Some(expected_binding)
    });
    if bound_to_other_connection || bound_to_other_sink {
        return Err(ServerError::Forbidden(
            "attaching a secret_id already bound to another connection or sink target (kind, scheme, host, port, and TLS mode must match) requires `keys:manage` permission"
                .to_owned(),
        ));
    }
    Ok(())
}

fn record_secret_target_binding(
    guard: &mut StoreInner,
    secret_id: Uuid,
    target_binding: Option<SecretTargetBinding>,
) {
    if let (Some(stored), Some(binding)) = (guard.secrets.get_mut(&secret_id), target_binding) {
        stored.bound_target = Some(binding);
    }
}

fn validate_notification_secret_reference(
    guard: &StoreInner,
    actor: &AuthUser,
    channel_kind: NotificationChannelKind,
    next_secret_id: Option<Uuid>,
    existing_secret_id: Option<Uuid>,
    url_changed: bool,
) -> Result<()> {
    let Some(secret_id) = next_secret_id else {
        return Ok(());
    };
    if channel_kind != NotificationChannelKind::GenericWebhook {
        return Err(ServerError::Validation(
            "secret_id is only supported for `generic_webhook` notification channels; Slack incoming webhooks do not use HMAC signing"
                .to_owned(),
        ));
    }
    let secret_changed = existing_secret_id != Some(secret_id);
    if !actor.has_permission(Permission::KeysManage) {
        if secret_changed {
            return Err(ServerError::Forbidden(
                "attaching or changing a notification channel signing secret requires `keys:manage` permission"
                    .to_owned(),
            ));
        }
        if url_changed {
            return Err(ServerError::Forbidden(
                "changing the URL of a signed notification channel requires `keys:manage` permission"
                    .to_owned(),
            ));
        }
    }
    let stored = guard
        .secrets
        .get(&secret_id)
        .ok_or_else(|| ServerError::NotFound {
            resource: "secret",
            id: secret_id.to_string(),
        })?;
    if !is_allowed_webhook_secret_purpose(&stored.meta.purpose) {
        return Err(ServerError::Validation(
            "secret_id references a secret whose purpose is not permitted for webhook signing; use a `webhook_signing` secret"
                .to_owned(),
        ));
    }
    Ok(())
}

fn sort_secret_usage_refs(refs: &mut [SecretUsageRef]) {
    refs.sort_by(|a, b| {
        a.resource_kind
            .cmp(&b.resource_kind)
            .then_with(|| a.resource_name.cmp(&b.resource_name))
            .then_with(|| a.resource_id.cmp(&b.resource_id))
    });
}

fn policy_versions_referencing_key_name(guard: &StoreInner, key_name: &str) -> Vec<SecretUsageRef> {
    let mut seen_policies = BTreeSet::new();
    let mut refs = Vec::new();
    for ((policy_id, _version), pv) in &guard.policy_versions {
        if seen_policies.contains(policy_id) {
            continue;
        }
        let references_key = pv.definition.tables.iter().any(|t| {
            t.columns
                .iter()
                .any(|c| c.key_name.as_deref() == Some(key_name))
        });
        if references_key && seen_policies.insert(*policy_id) {
            let name = guard
                .policies
                .get(policy_id)
                .map(|p| p.name.clone())
                .unwrap_or_else(|| policy_id.to_string());
            refs.push(SecretUsageRef {
                resource_kind: "policy".to_owned(),
                resource_id: *policy_id,
                resource_name: name,
            });
        }
    }
    refs
}

fn compute_secrets_used_by(
    guard: &StoreInner,
    secrets: &[SecretRef],
) -> HashMap<Uuid, Vec<SecretUsageRef>> {
    if secrets.is_empty() {
        return HashMap::new();
    }

    let mut requested_ids = HashSet::with_capacity(secrets.len());
    let mut name_to_ids: HashMap<&str, Vec<Uuid>> = HashMap::with_capacity(secrets.len());
    for secret in secrets {
        requested_ids.insert(secret.id);
        name_to_ids
            .entry(secret.name.as_str())
            .or_default()
            .push(secret.id);
    }

    let mut usage_by_secret: HashMap<Uuid, Vec<SecretUsageRef>> =
        HashMap::with_capacity(requested_ids.len());

    for conn in guard.connections.values() {
        if let Some(secret_id) = conn.secret_id
            && requested_ids.contains(&secret_id)
        {
            usage_by_secret
                .entry(secret_id)
                .or_default()
                .push(SecretUsageRef {
                    resource_kind: "connection".to_owned(),
                    resource_id: conn.id,
                    resource_name: conn.name.clone(),
                });
        }
    }

    for sink in guard.sinks.values() {
        if let Some(secret_id) = sink.secret_id
            && requested_ids.contains(&secret_id)
        {
            usage_by_secret
                .entry(secret_id)
                .or_default()
                .push(SecretUsageRef {
                    resource_kind: "sink".to_owned(),
                    resource_id: sink.id,
                    resource_name: sink.name.clone(),
                });
        }
    }

    for ch in guard.notification_channels.values() {
        if let Some(secret_id) = ch.secret_id
            && requested_ids.contains(&secret_id)
        {
            usage_by_secret
                .entry(secret_id)
                .or_default()
                .push(SecretUsageRef {
                    resource_kind: "notification_channel".to_owned(),
                    resource_id: ch.id,
                    resource_name: ch.name.clone(),
                });
        }
    }

    for entry in guard.probe_jobs.values() {
        if let Some(secret_id) = entry.target.secret_id
            && matches!(
                entry.job.status,
                ProbeJobStatus::Pending | ProbeJobStatus::Leased
            )
            && requested_ids.contains(&secret_id)
        {
            usage_by_secret
                .entry(secret_id)
                .or_default()
                .push(SecretUsageRef {
                    resource_kind: "probe_job".to_owned(),
                    resource_id: entry.job.id,
                    resource_name: format!("{} ({})", entry.target.connector_kind, entry.job.id),
                });
        }
    }

    let mut current_policy_id: Option<Uuid> = None;
    let mut current_policy_name: Option<String> = None;
    let mut seen_secrets_for_policy: HashSet<Uuid> = HashSet::new();
    for ((policy_id, _version), pv) in &guard.policy_versions {
        if current_policy_id != Some(*policy_id) {
            current_policy_id = Some(*policy_id);
            current_policy_name = None;
            seen_secrets_for_policy.clear();
        }
        if seen_secrets_for_policy.len() == requested_ids.len() {
            continue;
        }
        for table in &pv.definition.tables {
            for col in &table.columns {
                if let Some(key_name) = col.key_name.as_deref()
                    && let Some(secret_ids) = name_to_ids.get(key_name)
                {
                    for &secret_id in secret_ids {
                        if seen_secrets_for_policy.insert(secret_id) {
                            let resource_name = current_policy_name
                                .get_or_insert_with(|| {
                                    guard
                                        .policies
                                        .get(policy_id)
                                        .map(|p| p.name.clone())
                                        .unwrap_or_else(|| policy_id.to_string())
                                })
                                .clone();
                            usage_by_secret
                                .entry(secret_id)
                                .or_default()
                                .push(SecretUsageRef {
                                    resource_kind: "policy".to_owned(),
                                    resource_id: *policy_id,
                                    resource_name,
                                });
                        }
                    }
                }
            }
        }
    }

    for refs in usage_by_secret.values_mut() {
        sort_secret_usage_refs(refs);
    }

    usage_by_secret
}

fn compute_secret_used_by(guard: &StoreInner, secret_id: Uuid) -> Vec<SecretUsageRef> {
    let mut refs: Vec<SecretUsageRef> = guard
        .connections
        .values()
        .filter(|conn| conn.secret_id == Some(secret_id))
        .map(|conn| SecretUsageRef {
            resource_kind: "connection".to_owned(),
            resource_id: conn.id,
            resource_name: conn.name.clone(),
        })
        .chain(
            guard
                .sinks
                .values()
                .filter(|sink| sink.secret_id == Some(secret_id))
                .map(|sink| SecretUsageRef {
                    resource_kind: "sink".to_owned(),
                    resource_id: sink.id,
                    resource_name: sink.name.clone(),
                }),
        )
        .chain(
            guard
                .notification_channels
                .values()
                .filter(|ch| ch.secret_id == Some(secret_id))
                .map(|ch| SecretUsageRef {
                    resource_kind: "notification_channel".to_owned(),
                    resource_id: ch.id,
                    resource_name: ch.name.clone(),
                }),
        )
        .chain(
            guard
                .probe_jobs
                .values()
                .filter(|entry| {
                    entry.target.secret_id == Some(secret_id)
                        && matches!(
                            entry.job.status,
                            ProbeJobStatus::Pending | ProbeJobStatus::Leased
                        )
                })
                .map(|entry| SecretUsageRef {
                    resource_kind: "probe_job".to_owned(),
                    resource_id: entry.job.id,
                    resource_name: format!("{} ({})", entry.target.connector_kind, entry.job.id),
                }),
        )
        .collect();
    if let Some(stored) = guard.secrets.get(&secret_id) {
        refs.extend(policy_versions_referencing_key_name(
            guard,
            &stored.meta.name,
        ));
    }
    sort_secret_usage_refs(&mut refs);
    refs
}

const DEFAULT_LEASE_TTL_SECS: i64 = 60;
const MIN_LEASE_TTL_SECS: i64 = 5;
const MAX_LEASE_TTL_SECS: i64 = 3600;
const DEFAULT_MAX_ATTEMPTS: u32 = 3;
const MAX_ADDITIONAL_ATTEMPTS: u32 = 100;

fn matches_audit_filters(entry: &AuditEntry, params: &AuditListParams) -> bool {
    if let Some(actor_id) = params.actor_id
        && entry.actor_id != Some(actor_id)
    {
        return false;
    }
    if let Some(ref actor_role) = params.actor_role
        && !entry.actor_role.eq_ignore_ascii_case(actor_role)
    {
        return false;
    }
    if let Some(ref action) = params.action
        && !entry.action.starts_with(action.as_str())
    {
        return false;
    }
    if let Some(ref resource_kind) = params.resource_kind
        && !entry.resource_kind.eq_ignore_ascii_case(resource_kind)
    {
        return false;
    }
    if let Some(ref resource_id) = params.resource_id
        && !entry.resource_id.eq_ignore_ascii_case(resource_id)
    {
        return false;
    }
    if let Some(from) = params.from
        && entry.occurred_at < from
    {
        return false;
    }
    if let Some(to) = params.to
        && entry.occurred_at > to
    {
        return false;
    }
    true
}

/// Documented cap on concurrently active (`pending` or `leased`) snapshot discovery jobs.
pub const MAX_ACTIVE_DISCOVERY_JOBS: usize = 256;

/// Documented cap on total snapshot discovery jobs retained in memory (oldest terminal jobs are
/// evicted once reached).
pub const MAX_DISCOVERY_JOBS: usize = 1_024;

/// Expiration window (in seconds) after which an unleased `Pending` discovery job is reaped so a
/// connection cannot stay wedged when no worker is connected.
pub const DISCOVERY_JOB_PENDING_TTL_SECS: i64 = 300;

/// Documented cap on concurrently active (`pending` or `leased`) worker probe jobs.
pub const MAX_ACTIVE_PROBE_JOBS: usize = 256;

/// Documented cap on total worker probe jobs retained in memory (oldest terminal jobs are evicted).
pub const MAX_PROBE_JOBS: usize = 1_024;

/// Maximum number of step entries accepted from a worker probe report.
pub const MAX_PROBE_JOB_STEPS: usize = 16;

/// Maximum character length of a worker-reported probe step name.
const MAX_PROBE_STEP_NAME_CHARS: usize = 80;

/// Expiration window (in seconds) after which an unleased `Pending` probe job is reaped so the
/// queue cannot wedge when no worker is connected.
const PROBE_JOB_PENDING_TTL_SECS: i64 = 300;

/// Default lease TTL (in seconds) for worker probe jobs.
const DEFAULT_PROBE_LEASE_TTL_SECS: i64 = 30;

fn clamp_probe_lease_ttl(requested: Option<i64>) -> i64 {
    requested
        .unwrap_or(DEFAULT_PROBE_LEASE_TTL_SECS)
        .clamp(5, 120)
}

fn validate_probe_worker_id(raw: &str) -> Result<&str> {
    let worker_id = raw.trim();
    if worker_id.is_empty() {
        return Err(ServerError::Validation(
            "worker_id must be non-empty".to_owned(),
        ));
    }
    Ok(worker_id)
}

enum ProbeTerminalOutcome {
    Completed,
    Failed { error_detail: String },
}

fn sanitize_probe_error_detail(raw: &str) -> String {
    let sanitized = sanitize_error_detail(raw);
    if sanitized.is_empty() {
        "worker probe failed".to_owned()
    } else {
        sanitized
    }
}

fn sanitize_probe_text(raw: &str, max_chars: usize) -> String {
    let mut cleaned = String::with_capacity(raw.len().min(max_chars));
    let mut chars = 0usize;
    for ch in raw.chars() {
        if chars >= max_chars {
            break;
        }
        if ch.is_control() {
            if !cleaned.ends_with(' ') {
                cleaned.push(' ');
                chars += 1;
            }
        } else {
            cleaned.push(ch);
            chars += 1;
        }
    }
    cleaned.trim().to_owned()
}

fn sanitize_probe_steps(steps: Vec<ProbeStepResult>) -> Vec<ProbeStepResult> {
    steps
        .into_iter()
        .take(MAX_PROBE_JOB_STEPS)
        .map(|step| {
            let name = sanitize_probe_text(
                &sanitize_error_detail(&step.name),
                MAX_PROBE_STEP_NAME_CHARS,
            );
            let message = sanitize_error_detail(&step.message);
            let hint = step
                .hint
                .map(|h| sanitize_error_detail(&h))
                .filter(|h| !h.is_empty());
            ProbeStepResult {
                name: if name.is_empty() {
                    "Worker check".to_owned()
                } else {
                    name
                },
                status: step.status,
                message,
                hint,
                latency_ms: step.latency_ms,
            }
        })
        .collect()
}

struct StoredProbeJob {
    job: ProbeJob,
    target: ProbeJobTargetSpec,
}

const DEFAULT_PQC_CHALLENGE_TTL_SECS: i64 = 60;
const PQC_REPLAY_CACHE_TTL_SECS: i64 = 600;
const MAX_CONSUMED_PQC_CHALLENGES: usize = 8192;
const MAX_SEEN_PQC_ENVELOPES: usize = 8192;
const PQC_CHALLENGE_NONCE_BYTES: usize = 16;
const PQC_CHALLENGE_MAC_BYTES: usize = 32;
const MAX_PQC_CHALLENGE_KEY_ID_LEN: usize = 128;
/// Upper bound on base64url-encoded stateless PQC challenge token length (prevents allocation abuse
/// before base64 decoding; a valid token with a 128-byte key_id encodes to 254 chars).
const MAX_PQC_CHALLENGE_B64_LEN: usize = 512;
const PQC_CHALLENGE_MAC_DOMAIN: &[u8] = b"unbak:pqc-challenge:v1\0";
/// Upper bound on base64-encoded ML-KEM-768 ciphertext length (valid 1,088-byte ciphertext is 1,452 chars).
const MAX_PQC_KEM_CT_B64_LEN: usize = 2048;
/// Upper bound on base64-encoded AES-256-GCM nonce length (valid 12-byte nonce is 16 chars).
const MAX_PQC_NONCE_B64_LEN: usize = 64;
const AUDIT_QUEUE_CAPACITY: usize = 1024;
const MAX_CONCURRENT_AUDIT_VERIFICATIONS: usize = 2;
const AUDIT_VERIFY_ACQUIRE_TIMEOUT: Duration = Duration::from_secs(5);

fn sanitize_discovery_error_detail(raw: &str) -> String {
    let sanitized = sanitize_error_detail(raw);
    if sanitized.is_empty() {
        "source discovery failed".to_owned()
    } else {
        sanitized
    }
}

struct StoredUser {
    id: Uuid,
    username: String,
    display_name: String,
    roles: Vec<String>,
    permission_overrides: Vec<PermissionOverride>,
    active: bool,
    created_at: Timestamp,
    password_hash: ZeroizingSecret,
}

struct StoredRole {
    id: Uuid,
    name: String,
    display_name: String,
    description: String,
    built_in: bool,
    permissions: Vec<Permission>,
    created_at: Timestamp,
    updated_at: Timestamp,
}

#[derive(Clone, Copy)]
struct TokenHashKey([u8; 32]);

impl PartialEq for TokenHashKey {
    fn eq(&self, other: &Self) -> bool {
        token_hashes_equal(&self.0, &other.0)
    }
}

impl Eq for TokenHashKey {}

impl Hash for TokenHashKey {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.0.hash(state);
    }
}

struct StoredToken {
    user_id: Uuid,
    expires_at: Timestamp,
    personal_token_id: Option<Uuid>,
}

struct StoredPersonalToken {
    id: Uuid,
    user_id: Uuid,
    name: String,
    token_hash: TokenHashKey,
    pqc_key_id: Option<String>,
    created_at: Timestamp,
    expires_at: Timestamp,
    revoked_at: Option<Timestamp>,
}

impl StoredPersonalToken {
    fn status(&self, now: Timestamp) -> ApiTokenStatus {
        if self.revoked_at.is_some() {
            ApiTokenStatus::Revoked
        } else if self.expires_at <= now {
            ApiTokenStatus::Expired
        } else {
            ApiTokenStatus::Active
        }
    }

    fn summary(&self, now: Timestamp) -> ApiTokenSummary {
        ApiTokenSummary {
            id: self.id,
            name: self.name.clone(),
            pqc_key_id: self.pqc_key_id.clone(),
            created_at: self.created_at,
            expires_at: self.expires_at,
            revoked_at: self.revoked_at,
            status: self.status(now),
        }
    }
}

enum StoredSecretMaterial {
    /// Genuine ADR 0008 AES-256-GCM envelope produced by [`EnvelopeCipher`] (decryptable under
    /// the configured [`KekProvider`]).
    Envelope(Sensitive<WrappedSecret>),
    /// Pre-wrapped ciphertext + wrapped DEK uploaded directly by a CLI or external KMS caller.
    PreWrapped {
        _ciphertext: Sensitive<Zeroizing<Vec<u8>>>,
        _wrapped_dek: Sensitive<Zeroizing<Vec<u8>>>,
    },
}

struct StoredSecret {
    meta: SecretRef,
    material: StoredSecretMaterial,
    bound_target: Option<SecretTargetBinding>,
}

/// Ephemeral in-memory [`KekProvider`] backed by the OS CSPRNG for local dev and tests when
/// `UNBAK_KEK_FILE` is not configured.
struct EphemeralKekProvider {
    keys: StdMutex<BTreeMap<String, SecretBytes>>,
}

impl EphemeralKekProvider {
    fn new() -> Self {
        Self {
            keys: StdMutex::new(BTreeMap::new()),
        }
    }
}

#[async_trait]
impl KekProvider for EphemeralKekProvider {
    async fn active_kek_id(&self) -> unbak_keys::Result<String> {
        Ok("default".to_owned())
    }

    async fn get_kek(&self, kek_id: &str) -> unbak_keys::Result<KekMaterial> {
        let mut guard = self.keys.lock().map_err(|_| KeyError::InvalidKeyFile {
            path: "<ephemeral>".to_owned(),
            reason: "ephemeral KEK provider mutex poisoned".to_owned(),
        })?;
        if let Some(existing) = guard.get(kek_id) {
            return KekMaterial::from_bytes(kek_id, existing.expose_secret().to_vec());
        }
        let mut raw = Zeroizing::new(vec![0u8; KEK_LEN]);
        getrandom::fill(&mut raw).map_err(|_| KeyError::RngFailed)?;
        let mat = KekMaterial::from_bytes(kek_id, raw.to_vec())?;
        guard.insert(kek_id.to_owned(), SecretBytes::new(raw.to_vec()));
        Ok(mat)
    }
}

/// Adapter binding a caller-selected `kek_id` as the active KEK for [`EnvelopeCipher`].
struct RequestedKekProvider {
    inner: Arc<dyn KekProvider>,
    kek_id: String,
}

#[async_trait]
impl KekProvider for RequestedKekProvider {
    async fn active_kek_id(&self) -> unbak_keys::Result<String> {
        Ok(self.kek_id.clone())
    }

    async fn get_kek(&self, kek_id: &str) -> unbak_keys::Result<KekMaterial> {
        self.inner.get_kek(kek_id).await
    }
}

fn resolve_kek_provider_with<F>(loader: F) -> unbak_keys::Result<Arc<dyn KekProvider>>
where
    F: FnOnce() -> unbak_keys::Result<FileKekProvider>,
{
    match loader() {
        Ok(provider) => Ok(Arc::new(provider)),
        Err(KeyError::MissingEnvVar { .. }) => {
            tracing::warn!(
                env_var = unbak_keys::UNBAK_KEK_FILE_ENV,
                "UNBAK_KEK_FILE is unset; using ephemeral in-memory KEK provider. External unbak-worker processes cannot unwrap secret-backed probes until both unbak-server (UNBAK_KEK_FILE) and unbak-worker (--kek-file or UNBAK_KEK_FILE) share the same KEK file."
            );
            Ok(Arc::new(EphemeralKekProvider::new()))
        }
        Err(err) => Err(err),
    }
}

fn try_default_kek_provider() -> unbak_keys::Result<Arc<dyn KekProvider>> {
    resolve_kek_provider_with(FileKekProvider::from_env)
}

fn map_key_error(err: KeyError) -> ServerError {
    match err {
        KeyError::KekNotFound { kek_id } => {
            ServerError::Validation(format!("unknown kek_id `{kek_id}`"))
        }
        KeyError::InvalidMetadata { reason } => ServerError::Validation(reason.to_owned()),
        other => ServerError::Crypto(other.to_string()),
    }
}

#[derive(Debug)]
struct VerifiedPqcChallenge {
    nonce: [u8; PQC_CHALLENGE_NONCE_BYTES],
    expires_at: Timestamp,
    key_id: String,
}

/// Compute domain-separated RFC 2104 HMAC-SHA256 over `domain || payload` using a 32-byte key.
fn hmac_sha256_challenge(key: &[u8; 32], payload: &[u8]) -> [u8; PQC_CHALLENGE_MAC_BYTES] {
    let mut ipad = Zeroizing::new([0x36u8; 64]);
    let mut opad = Zeroizing::new([0x5cu8; 64]);
    for (idx, &byte) in key.iter().enumerate() {
        ipad[idx] ^= byte;
        opad[idx] ^= byte;
    }
    let mut inner = Sha256::new();
    inner.update(ipad.as_slice());
    inner.update(PQC_CHALLENGE_MAC_DOMAIN);
    inner.update(payload);
    let inner_digest = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(opad.as_slice());
    outer.update(inner_digest);
    outer.finalize().into()
}

/// Dedicated single-use challenge and envelope replay cache state, kept behind its own
/// [`Mutex`] separate from [`StoreInner`]'s global [`RwLock`].
///
/// Unredeemed PQC challenges are stateless HMAC-SHA256-authenticated tokens minted with an
/// ephemeral per-instance MAC key, so unauthenticated challenge requests allocate zero server
/// state and can never evict legitimate in-flight challenges. Only successfully decapsulated
/// nonces are recorded in `consumed_challenges` until expiry to preserve strict single-use
/// semantics, and any forced eviction of an unexpired nonce advances `min_valid_expires_at` so
/// evicted nonces can never be replayed.
struct PqcReplayState {
    challenge_ttl: SignedDuration,
    challenge_mac_key: Zeroizing<[u8; 32]>,
    consumed_challenges: HashMap<[u8; PQC_CHALLENGE_NONCE_BYTES], Timestamp>,
    consumed_order: VecDeque<(Timestamp, [u8; PQC_CHALLENGE_NONCE_BYTES])>,
    min_valid_expires_at: Option<Timestamp>,
    seen_envelopes: HashMap<[u8; 32], Timestamp>,
    seen_order: VecDeque<(Timestamp, [u8; 32])>,
}

impl PqcReplayState {
    fn new() -> Self {
        let mut mac_key = Zeroizing::new([0u8; 32]);
        // OS CSPRNG failure during store boot is unrecoverable; surface cleanly if it ever occurs.
        #[allow(clippy::expect_used)]
        getrandom::fill(&mut *mac_key).expect("OS CSPRNG for PQC challenge MAC key");
        Self {
            challenge_ttl: SignedDuration::from_secs(DEFAULT_PQC_CHALLENGE_TTL_SECS),
            challenge_mac_key: mac_key,
            consumed_challenges: HashMap::new(),
            consumed_order: VecDeque::new(),
            min_valid_expires_at: None,
            seen_envelopes: HashMap::new(),
            seen_order: VecDeque::new(),
        }
    }

    fn evict_expired_consumed_challenges(&mut self, now: Timestamp) {
        while let Some((expires_at, nonce)) = self.consumed_order.front() {
            if !self.consumed_challenges.contains_key(nonce) {
                self.consumed_order.pop_front();
            } else if *expires_at <= now {
                if let Some((_, expired_nonce)) = self.consumed_order.pop_front()
                    && self
                        .consumed_challenges
                        .get(&expired_nonce)
                        .is_some_and(|exp| *exp <= now)
                {
                    self.consumed_challenges.remove(&expired_nonce);
                }
            } else {
                break;
            }
        }
        if self.consumed_order.len() > MAX_CONSUMED_PQC_CHALLENGES.saturating_mul(2) {
            self.consumed_order
                .retain(|(_, nonce)| self.consumed_challenges.contains_key(nonce));
        }
    }

    fn evict_expired_seen_envelopes(&mut self, now: Timestamp) {
        while let Some((expires_at, digest)) = self.seen_order.front() {
            if !self.seen_envelopes.contains_key(digest) {
                self.seen_order.pop_front();
            } else if *expires_at <= now {
                if let Some((_, expired_digest)) = self.seen_order.pop_front()
                    && self
                        .seen_envelopes
                        .get(&expired_digest)
                        .is_some_and(|exp| *exp <= now)
                {
                    self.seen_envelopes.remove(&expired_digest);
                }
            } else {
                break;
            }
        }
        if self.seen_order.len() > MAX_SEEN_PQC_ENVELOPES.saturating_mul(2) {
            self.seen_order
                .retain(|(_, digest)| self.seen_envelopes.contains_key(digest));
        }
    }

    /// Rotate the ephemeral challenge MAC key, clear consumed nonces, and reset the eviction
    /// watermark so every challenge issued prior to a KEM key rotation is immediately invalidated.
    fn clear_pending_challenges(&mut self) -> Result<()> {
        let mut next_key = Zeroizing::new([0u8; 32]);
        getrandom::fill(&mut *next_key).map_err(|e| {
            ServerError::Crypto(format!("OS CSPRNG failed for PQC challenge MAC key: {e}"))
        })?;
        self.challenge_mac_key = next_key;
        self.consumed_challenges.clear();
        self.consumed_order.clear();
        self.min_valid_expires_at = None;
        Ok(())
    }

    fn mint_challenge_token(
        mac_key: &[u8; 32],
        challenge_ttl: SignedDuration,
        key_id: String,
        now: Timestamp,
    ) -> Result<PqcChallengeResponse> {
        let key_id_bytes = key_id.as_bytes();
        if key_id_bytes.len() > MAX_PQC_CHALLENGE_KEY_ID_LEN {
            return Err(ServerError::Internal(
                "active ML-KEM-768 key_id exceeds challenge token limit".to_owned(),
            ));
        }
        let key_id_len = u16::try_from(key_id_bytes.len()).map_err(|_| {
            ServerError::Internal("active ML-KEM-768 key_id length overflow".to_owned())
        })?;

        let mut nonce = [0u8; PQC_CHALLENGE_NONCE_BYTES];
        getrandom::fill(&mut nonce)
            .map_err(|e| ServerError::Crypto(format!("OS CSPRNG failed for PQC challenge: {e}")))?;

        let expires_at = now + challenge_ttl;
        let payload_len = PQC_CHALLENGE_NONCE_BYTES + 8 + 4 + 2 + key_id_bytes.len();
        let mut raw = Vec::with_capacity(payload_len + PQC_CHALLENGE_MAC_BYTES);
        raw.extend_from_slice(&nonce);
        raw.extend_from_slice(&expires_at.as_second().to_be_bytes());
        raw.extend_from_slice(&expires_at.subsec_nanosecond().to_be_bytes());
        raw.extend_from_slice(&key_id_len.to_be_bytes());
        raw.extend_from_slice(key_id_bytes);

        let tag = hmac_sha256_challenge(mac_key, &raw);
        raw.extend_from_slice(&tag);

        let challenge = URL_SAFE_NO_PAD.encode(&raw);
        Ok(PqcChallengeResponse {
            challenge,
            key_id,
            expires_at,
        })
    }

    #[cfg(test)]
    fn issue_challenge(&self, key_id: String, now: Timestamp) -> Result<PqcChallengeResponse> {
        Self::mint_challenge_token(&self.challenge_mac_key, self.challenge_ttl, key_id, now)
    }

    fn verify_challenge_token(&self, challenge: &str) -> Result<VerifiedPqcChallenge> {
        let invalid = || {
            ServerError::Validation(
                "invalid, expired, or already-used PQC challenge token".to_owned(),
            )
        };
        if challenge.is_empty() || challenge.len() > MAX_PQC_CHALLENGE_B64_LEN {
            return Err(invalid());
        }
        let raw = URL_SAFE_NO_PAD.decode(challenge).map_err(|_| invalid())?;
        let header_len = PQC_CHALLENGE_NONCE_BYTES + 8 + 4 + 2;
        if raw.len() < header_len + PQC_CHALLENGE_MAC_BYTES {
            return Err(invalid());
        }

        let payload_end = raw.len() - PQC_CHALLENGE_MAC_BYTES;
        let (payload, received_tag) = raw.split_at(payload_end);
        let expected_tag = hmac_sha256_challenge(&self.challenge_mac_key, payload);
        if !bool::from(expected_tag.ct_eq(received_tag)) {
            return Err(invalid());
        }

        let nonce: [u8; PQC_CHALLENGE_NONCE_BYTES] = payload
            .get(..PQC_CHALLENGE_NONCE_BYTES)
            .and_then(|s| s.try_into().ok())
            .ok_or_else(invalid)?;
        let secs_bytes: [u8; 8] = payload
            .get(PQC_CHALLENGE_NONCE_BYTES..PQC_CHALLENGE_NONCE_BYTES + 8)
            .and_then(|s| s.try_into().ok())
            .ok_or_else(invalid)?;
        let nanos_bytes: [u8; 4] = payload
            .get(PQC_CHALLENGE_NONCE_BYTES + 8..PQC_CHALLENGE_NONCE_BYTES + 12)
            .and_then(|s| s.try_into().ok())
            .ok_or_else(invalid)?;
        let key_id_len_bytes: [u8; 2] = payload
            .get(PQC_CHALLENGE_NONCE_BYTES + 12..header_len)
            .and_then(|s| s.try_into().ok())
            .ok_or_else(invalid)?;

        let key_id_len = usize::from(u16::from_be_bytes(key_id_len_bytes));
        if key_id_len > MAX_PQC_CHALLENGE_KEY_ID_LEN || payload.len() != header_len + key_id_len {
            return Err(invalid());
        }
        let key_id_bytes = payload.get(header_len..).ok_or_else(invalid)?;
        let key_id = std::str::from_utf8(key_id_bytes)
            .map_err(|_| invalid())?
            .to_owned();
        let expires_at = Timestamp::new(
            i64::from_be_bytes(secs_bytes),
            i32::from_be_bytes(nanos_bytes),
        )
        .map_err(|_| invalid())?;

        Ok(VerifiedPqcChallenge {
            nonce,
            expires_at,
            key_id,
        })
    }

    fn envelope_replay_digest(envelope: &PqcEncryptedEnvelope) -> Result<[u8; 32]> {
        if envelope.kem_ciphertext_b64.len() > MAX_PQC_KEM_CT_B64_LEN {
            return Err(ServerError::Validation(
                "kem_ciphertext_b64 exceeds maximum allowed length".to_owned(),
            ));
        }
        if envelope.nonce_b64.len() > MAX_PQC_NONCE_B64_LEN {
            return Err(ServerError::Validation(
                "nonce_b64 exceeds maximum allowed length".to_owned(),
            ));
        }
        let kem_ct = STANDARD.decode(&envelope.kem_ciphertext_b64).map_err(|_| {
            ServerError::Validation("malformed base64 in kem_ciphertext_b64".to_owned())
        })?;
        let nonce = STANDARD
            .decode(&envelope.nonce_b64)
            .map_err(|_| ServerError::Validation("malformed base64 in nonce_b64".to_owned()))?;

        let mut hasher = Sha256::new();
        for field in [
            envelope.key_id.as_bytes(),
            kem_ct.as_slice(),
            nonce.as_slice(),
        ] {
            let len = u64::try_from(field.len()).unwrap_or(u64::MAX);
            hasher.update(len.to_be_bytes());
            hasher.update(field);
        }
        Ok(hasher.finalize().into())
    }

    /// Phase 1 check: verify envelope replay cache, challenge MAC, expiry, `key_id`, monotonic
    /// eviction watermark, and `consumed_challenges` without mutating `consumed_challenges`.
    fn validate_challenge(
        &mut self,
        challenge: &str,
        envelope_key_id: &str,
        active_key_id: &str,
        digest: [u8; 32],
        now: Timestamp,
    ) -> Result<VerifiedPqcChallenge> {
        self.evict_expired_seen_envelopes(now);
        if self
            .seen_envelopes
            .get(&digest)
            .is_some_and(|expires_at| *expires_at > now)
        {
            return Err(ServerError::Validation(
                "replayed ML-KEM-768 credential envelope rejected".to_owned(),
            ));
        }

        let verified = self.verify_challenge_token(challenge)?;
        if verified.expires_at <= now {
            return Err(ServerError::Validation(
                "PQC challenge token has expired; request a new challenge from POST /api/crypto/pqc-challenge".to_owned(),
            ));
        }
        if verified.key_id != envelope_key_id || verified.key_id != active_key_id {
            return Err(ServerError::Validation(
                "PQC challenge key_id does not match active ML-KEM-768 key".to_owned(),
            ));
        }
        if self
            .min_valid_expires_at
            .is_some_and(|watermark| verified.expires_at <= watermark)
        {
            return Err(ServerError::Validation(
                "invalid, expired, or already-used PQC challenge token".to_owned(),
            ));
        }

        self.evict_expired_consumed_challenges(now);
        if self
            .consumed_challenges
            .get(&verified.nonce)
            .is_some_and(|expires_at| *expires_at > now)
        {
            return Err(ServerError::Validation(
                "invalid, expired, or already-used PQC challenge token".to_owned(),
            ));
        }

        Ok(verified)
    }

    /// Phase 2 commit: atomically re-validate the challenge and envelope under the `pqc_replay`
    /// mutex after `decapsulate_open` succeeds, then record both the consumed nonce (advancing
    /// `min_valid_expires_at` if capacity pressure force-evicts an unexpired nonce) and the seen
    /// envelope digest.
    fn consume_challenge_and_record_envelope(
        &mut self,
        challenge: &str,
        envelope_key_id: &str,
        active_key_id: &str,
        digest: [u8; 32],
        now: Timestamp,
    ) -> Result<()> {
        let verified =
            self.validate_challenge(challenge, envelope_key_id, active_key_id, digest, now)?;

        if self.consumed_challenges.len() >= MAX_CONSUMED_PQC_CHALLENGES {
            // Sweep any expired entries sitting behind an unexpired front entry before forcing
            // unexpired eviction so out-of-order redemptions never spuriously advance the watermark.
            self.consumed_challenges.retain(|_, exp| *exp > now);
            self.consumed_order
                .retain(|(_, nonce)| self.consumed_challenges.contains_key(nonce));
        }

        while self.consumed_challenges.len() >= MAX_CONSUMED_PQC_CHALLENGES {
            if let Some((_, oldest_nonce)) = self.consumed_order.pop_front() {
                if let Some(evicted_exp) = self.consumed_challenges.remove(&oldest_nonce)
                    && evicted_exp > now
                {
                    self.min_valid_expires_at = Some(
                        self.min_valid_expires_at
                            .map_or(evicted_exp, |prev| prev.max(evicted_exp)),
                    );
                }
            } else {
                break;
            }
        }
        if self
            .consumed_challenges
            .insert(verified.nonce, verified.expires_at)
            .is_none()
        {
            self.consumed_order
                .push_back((verified.expires_at, verified.nonce));
        }
        self.record_seen_envelope(digest, now);
        Ok(())
    }

    fn record_seen_envelope(&mut self, digest: [u8; 32], now: Timestamp) {
        self.evict_expired_seen_envelopes(now);
        while self.seen_envelopes.len() >= MAX_SEEN_PQC_ENVELOPES {
            if let Some((_, oldest_digest)) = self.seen_order.pop_front() {
                self.seen_envelopes.remove(&oldest_digest);
            } else {
                break;
            }
        }
        let replay_ttl =
            SignedDuration::from_secs(PQC_REPLAY_CACHE_TTL_SECS).max(self.challenge_ttl);
        let expires_at = now + replay_ttl;
        if self.seen_envelopes.insert(digest, expires_at).is_none() {
            self.seen_order.push_back((expires_at, digest));
        }
    }
}

struct PqcKeyState {
    kem_version: u32,
    sig_version: u32,
    credential_kem: Arc<MlKem768Keypair>,
    credential_kem_created_at: Timestamp,
    audit_signing: Arc<MlDsa65Keypair>,
    audit_signing_created_at: Timestamp,
    token_signing: Arc<MlDsa65Keypair>,
    token_signing_created_at: Timestamp,
    retired_signing_keys: Vec<PqcKeySummary>,
    audit_verifying_keys: Arc<BTreeMap<String, Arc<MlDsa65VerifyingKey>>>,
    token_verifying_keys: Arc<BTreeMap<String, Arc<MlDsa65VerifyingKey>>>,
}

impl PqcKeyState {
    fn initialize() -> Self {
        let now = Timestamp::now();
        // OS CSPRNG failure during store boot is unrecoverable; surface cleanly if it ever occurs.
        #[allow(clippy::expect_used)]
        let credential_kem =
            Arc::new(MlKem768Keypair::generate("pqc-kem-v1").expect("OS CSPRNG for ML-KEM-768"));
        #[allow(clippy::expect_used)]
        let audit_signing = Arc::new(
            MlDsa65Keypair::generate("pqc-audit-v1").expect("OS CSPRNG for ML-DSA-65 audit key"),
        );
        #[allow(clippy::expect_used)]
        let token_signing = Arc::new(
            MlDsa65Keypair::generate("pqc-token-v1").expect("OS CSPRNG for ML-DSA-65 token key"),
        );

        let mut audit_vks = BTreeMap::new();
        audit_vks.insert(
            audit_signing.key_id().to_owned(),
            Arc::new(audit_signing.verifying_key()),
        );
        let mut token_vks = BTreeMap::new();
        token_vks.insert(
            token_signing.key_id().to_owned(),
            Arc::new(token_signing.verifying_key()),
        );

        Self {
            kem_version: 1,
            sig_version: 1,
            credential_kem,
            credential_kem_created_at: now,
            audit_signing,
            audit_signing_created_at: now,
            token_signing,
            token_signing_created_at: now,
            retired_signing_keys: Vec::new(),
            audit_verifying_keys: Arc::new(audit_vks),
            token_verifying_keys: Arc::new(token_vks),
        }
    }

    fn credential_kem_summary(&self) -> PqcKeySummary {
        PqcKeySummary {
            key_id: self.credential_kem.key_id().to_owned(),
            purpose: PqcKeyPurpose::CredentialKem,
            algorithm: PQC_KEM_ALGORITHM.to_owned(),
            standard: "NIST FIPS 203".to_owned(),
            public_key_b64: self.credential_kem.encapsulation_key_b64(),
            fingerprint_sha256: self.credential_kem.fingerprint_sha256().to_owned(),
            active: true,
            created_at: self.credential_kem_created_at,
            rotated_at: None,
        }
    }

    fn audit_signing_summary(&self) -> PqcKeySummary {
        PqcKeySummary {
            key_id: self.audit_signing.key_id().to_owned(),
            purpose: PqcKeyPurpose::AuditSigning,
            algorithm: PQC_SIG_ALGORITHM.to_owned(),
            standard: "NIST FIPS 204".to_owned(),
            public_key_b64: self.audit_signing.verifying_key_b64(),
            fingerprint_sha256: self.audit_signing.fingerprint_sha256().to_owned(),
            active: true,
            created_at: self.audit_signing_created_at,
            rotated_at: None,
        }
    }

    fn token_signing_summary(&self) -> PqcKeySummary {
        PqcKeySummary {
            key_id: self.token_signing.key_id().to_owned(),
            purpose: PqcKeyPurpose::TokenSigning,
            algorithm: PQC_SIG_ALGORITHM.to_owned(),
            standard: "NIST FIPS 204".to_owned(),
            public_key_b64: self.token_signing.verifying_key_b64(),
            fingerprint_sha256: self.token_signing.fingerprint_sha256().to_owned(),
            active: true,
            created_at: self.token_signing_created_at,
            rotated_at: None,
        }
    }

    fn public_keys_response(&self) -> PqcPublicKeysResponse {
        PqcPublicKeysResponse {
            credential_kem: self.credential_kem_summary(),
            audit_signing: self.audit_signing_summary(),
            token_signing: self.token_signing_summary(),
            retired_signing_keys: self.retired_signing_keys.clone(),
        }
    }

    fn audit_verifying_keys(&self) -> Arc<BTreeMap<String, Arc<MlDsa65VerifyingKey>>> {
        Arc::clone(&self.audit_verifying_keys)
    }

    fn token_verifying_keys(&self) -> Arc<BTreeMap<String, Arc<MlDsa65VerifyingKey>>> {
        Arc::clone(&self.token_verifying_keys)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
struct LineageEdgeKey {
    source_table: String,
    source_column: String,
    rule: String,
    dest_table: String,
    dest_column: String,
}

fn insert_lineage_edge_if_absent(
    entries: &mut BTreeMap<LineageEdgeKey, LineageEdge>,
    run_id: Uuid,
    policy_version_id: Uuid,
    edge: ReportedLineageEdge,
) {
    let key = LineageEdgeKey {
        source_table: edge.source_table,
        source_column: edge.source_column,
        rule: edge.rule,
        dest_table: edge.dest_table,
        dest_column: edge.dest_column,
    };
    if let BTreeEntry::Vacant(slot) = entries.entry(key) {
        let key_ref = slot.key();
        let lineage_edge = LineageEdge {
            id: Uuid::new_v4(),
            run_id,
            policy_version_id,
            source_table: key_ref.source_table.clone(),
            source_column: key_ref.source_column.clone(),
            rule: key_ref.rule.clone(),
            dest_table: key_ref.dest_table.clone(),
            dest_column: key_ref.dest_column.clone(),
            created_at: Timestamp::now(),
        };
        slot.insert(lineage_edge);
    }
}

type SnapshotOrderKey = (Timestamp, Uuid);
type SuggestionOrderKey = (String, String, Uuid);

#[derive(Debug, Clone)]
struct ColumnCatalogLocation {
    connection_id: Uuid,
    order_key: SnapshotOrderKey,
    schema_name: String,
    table_name: String,
    column_name: String,
}

type LatestConnectionClassifications =
    BTreeMap<String, BTreeMap<String, BTreeMap<String, (SnapshotOrderKey, ClassificationLabel)>>>;

/// Canonical sort key for persisted schema changes:
/// `(detected_at DESC, breaking before non_breaking, schema_name ASC, table_name ASC, column_name ASC, id ASC)`.
type SchemaChangeOrderKey = (Reverse<Timestamp>, u8, String, String, Option<String>, Uuid);

fn schema_change_severity_rank(severity: SchemaChangeSeverity) -> u8 {
    match severity {
        SchemaChangeSeverity::Breaking => 0,
        SchemaChangeSeverity::NonBreaking => 1,
    }
}

fn schema_change_order_key(change: &SchemaChange) -> SchemaChangeOrderKey {
    (
        Reverse(change.detected_at),
        schema_change_severity_rank(change.severity),
        change.schema_name.clone(),
        change.table_name.clone(),
        change.column_name.clone(),
        change.id,
    )
}

struct RunLogBuffer {
    next_seq: u64,
    entries: VecDeque<RunLogEntry>,
    approx_bytes: usize,
    truncated: bool,
    dropped_count: u64,
    partition_counts: BTreeMap<String, usize>,
    attempt_counts: BTreeMap<u32, usize>,
}

impl Default for RunLogBuffer {
    fn default() -> Self {
        Self {
            next_seq: 1,
            entries: VecDeque::new(),
            approx_bytes: 0,
            truncated: false,
            dropped_count: 0,
            partition_counts: BTreeMap::new(),
            attempt_counts: BTreeMap::new(),
        }
    }
}

impl RunLogBuffer {
    fn push_and_evict(&mut self, mut entry: RunLogEntry) {
        let seq = self.next_seq;
        self.next_seq = self.next_seq.saturating_add(1);
        entry.seq = seq;
        let entry_bytes = run_log_entry_byte_size(&entry);
        self.approx_bytes = self.approx_bytes.saturating_add(entry_bytes);

        if let Some(count) = self.partition_counts.get_mut(&entry.partition_id) {
            *count = count.saturating_add(1);
        } else {
            self.partition_counts.insert(entry.partition_id.clone(), 1);
        }
        let attempt_count = self.attempt_counts.entry(entry.attempt).or_insert(0);
        *attempt_count = attempt_count.saturating_add(1);

        self.entries.push_back(entry);

        while self.entries.len() > MAX_RUN_LOGS_PER_RUN
            || (self.approx_bytes > MAX_RUN_LOG_BYTES_PER_RUN && self.entries.len() > 1)
        {
            if let Some(evicted) = self.entries.pop_front() {
                self.approx_bytes = self
                    .approx_bytes
                    .saturating_sub(run_log_entry_byte_size(&evicted));
                self.truncated = true;
                self.dropped_count = self.dropped_count.saturating_add(1);

                if let Some(count) = self.partition_counts.get_mut(&evicted.partition_id) {
                    if *count <= 1 {
                        self.partition_counts.remove(&evicted.partition_id);
                    } else {
                        *count -= 1;
                    }
                }
                if let Some(count) = self.attempt_counts.get_mut(&evicted.attempt) {
                    if *count <= 1 {
                        self.attempt_counts.remove(&evicted.attempt);
                    } else {
                        *count -= 1;
                    }
                }
            } else {
                break;
            }
        }
    }
}

fn run_log_entry_byte_size(entry: &RunLogEntry) -> usize {
    entry
        .partition_id
        .len()
        .saturating_add(entry.worker_id.len())
        .saturating_add(entry.stage.len())
        .saturating_add(entry.message.len())
        .saturating_add(64)
}

/// Zero-allocation ASCII case-insensitive substring finder (Boyer-Moore-Horspool).
///
/// Built once per query from the pre-lowercased UTF-8 query bytes
/// (`q.to_ascii_lowercase().as_bytes()`). Produces identical results to
/// `haystack.to_ascii_lowercase().contains(q_lower)` for all UTF-8 inputs.
struct AsciiCaseInsensitiveFinder<'a> {
    needle_lower: &'a [u8],
    last_lower: u8,
    last_upper: u8,
    skip: [usize; 256],
}

impl<'a> AsciiCaseInsensitiveFinder<'a> {
    fn new(needle_lower: &'a [u8]) -> Self {
        let len = needle_lower.len();
        let mut skip = [len.max(1); 256];
        let mut last_lower = 0;
        let mut last_upper = 0;
        if let Some((&last, prefix)) = needle_lower.split_last() {
            last_lower = last;
            last_upper = last.to_ascii_uppercase();
            for (i, &b) in prefix.iter().enumerate() {
                let dist = len - 1 - i;
                skip[usize::from(b)] = dist;
                skip[usize::from(b.to_ascii_uppercase())] = dist;
            }
        }
        Self {
            needle_lower,
            last_lower,
            last_upper,
            skip,
        }
    }

    fn is_match(&self, haystack: &str) -> bool {
        let len = self.needle_lower.len();
        if len == 0 {
            return true;
        }
        let haystack = haystack.as_bytes();
        if haystack.len() < len {
            return false;
        }
        if len == 1 {
            return haystack
                .iter()
                .any(|&b| b == self.last_lower || b == self.last_upper);
        }

        let Some((_, prefix)) = self.needle_lower.split_last() else {
            return true;
        };
        let mut pos = len - 1;
        while let Some(&byte) = haystack.get(pos) {
            if (byte == self.last_lower || byte == self.last_upper)
                && haystack
                    .get(pos + 1 - len..pos)
                    .is_some_and(|window| window.eq_ignore_ascii_case(prefix))
            {
                return true;
            }
            pos = pos.saturating_add(self.skip[usize::from(byte)]);
        }
        false
    }
}

#[cfg(test)]
fn contains_ascii_case_insensitive(haystack: &str, needle_lower: &[u8]) -> bool {
    AsciiCaseInsensitiveFinder::new(needle_lower).is_match(haystack)
}

struct StoreInner {
    roles: BTreeMap<Uuid, StoredRole>,
    users: BTreeMap<Uuid, StoredUser>,
    tokens_by_hash: HashMap<TokenHashKey, StoredToken>,
    user_tokens: HashMap<Uuid, HashSet<TokenHashKey>>,
    token_expiries: BTreeSet<(Timestamp, [u8; 32])>,
    personal_tokens: HashMap<Uuid, StoredPersonalToken>,
    user_personal_tokens: HashMap<Uuid, Vec<Uuid>>,
    secrets: BTreeMap<Uuid, StoredSecret>,
    connections: BTreeMap<Uuid, Connection>,
    sinks: BTreeMap<Uuid, SinkRecord>,
    snapshots: BTreeMap<Uuid, SourceSnapshot>,
    snapshots_by_connection: BTreeMap<Uuid, BTreeSet<SnapshotOrderKey>>,
    snapshot_keys_by_connection: HashMap<(Uuid, String), Uuid>,
    discovery_jobs: BTreeMap<Uuid, DiscoveryJob>,
    pending_discovery_jobs: BTreeSet<(Timestamp, Uuid)>,
    discovery_lease_expiries: BTreeSet<(Timestamp, Uuid)>,
    active_discovery_by_connection: HashMap<Uuid, Uuid>,
    terminal_discovery_jobs: BTreeSet<(Timestamp, Uuid)>,
    discovery_jobs_by_connection: BTreeMap<Uuid, BTreeSet<(Timestamp, Uuid)>>,
    probe_jobs: BTreeMap<Uuid, StoredProbeJob>,
    pending_probe_jobs: BTreeSet<(Timestamp, Uuid)>,
    probe_lease_expiries: BTreeSet<(Timestamp, Uuid)>,
    terminal_probe_jobs: BTreeSet<(Timestamp, Uuid)>,
    catalog_tables: BTreeMap<Uuid, Arc<Vec<CatalogTableDto>>>,
    schema_changes: BTreeMap<Uuid, SchemaChange>,
    unresolved_schema_changes_by_connection: BTreeMap<Uuid, BTreeSet<Uuid>>,
    schema_changes_by_snapshot: BTreeMap<Uuid, BTreeSet<Uuid>>,
    schema_changes_ordered: BTreeSet<SchemaChangeOrderKey>,
    schema_changes_by_connection: BTreeMap<Uuid, BTreeSet<SchemaChangeOrderKey>>,
    column_locations: BTreeMap<Uuid, ColumnCatalogLocation>,
    latest_classifications_by_connection: BTreeMap<Uuid, LatestConnectionClassifications>,
    doc_entries: BTreeMap<String, DocEntry>,
    suggestions: BTreeMap<Uuid, ClassificationSuggestion>,
    suggestions_by_snapshot: BTreeMap<Uuid, BTreeSet<SuggestionOrderKey>>,
    classification_sample_secret_ids: BTreeMap<Uuid, Uuid>,
    unmasked_samples: BTreeMap<Uuid, Sensitive<Zeroizing<Vec<String>>>>,
    classifications: BTreeMap<Uuid, Vec<ClassificationRecord>>,
    custom_rule_packs: BTreeMap<Uuid, ClassificationRulePackRecord>,
    custom_transform_presets: BTreeMap<Uuid, TransformPresetRecord>,
    entity_types: Vec<EntityType>,
    policies: BTreeMap<Uuid, Policy>,
    policy_versions: BTreeMap<(Uuid, u32), PolicyVersion>,
    approvals: BTreeMap<Uuid, Vec<ApprovalRecord>>,
    pipelines: BTreeMap<Uuid, Pipeline>,
    pipelines_by_policy: BTreeMap<Uuid, BTreeSet<Uuid>>,
    pipelines_by_connection: BTreeMap<Uuid, BTreeSet<Uuid>>,
    runs: BTreeMap<Uuid, Run>,
    runs_by_started_at: BTreeSet<(Timestamp, Uuid)>,
    runs_by_pipeline: BTreeMap<Uuid, BTreeSet<(Timestamp, Uuid)>>,
    partitions: BTreeMap<Uuid, RunPartition>,
    partitions_by_run: BTreeMap<Uuid, BTreeSet<(String, Uuid)>>,
    pending_partitions: BTreeSet<(String, Uuid)>,
    pending_by_run: BTreeMap<Uuid, BTreeSet<(String, Uuid)>>,
    lease_expiries: BTreeSet<(Timestamp, Uuid)>,
    lineage: BTreeMap<Uuid, BTreeMap<LineageEdgeKey, LineageEdge>>,
    compliance_reports: BTreeMap<Uuid, ComplianceReport>,
    notification_channels: BTreeMap<Uuid, NotificationChannel>,
}

struct PipelineExecutionContext<'a> {
    pipeline: &'a Pipeline,
    connection: &'a Connection,
    policy_version: &'a PolicyVersion,
}

struct PlannedRunPartitions {
    read_mode: PlannedReadMode,
    key_versions: BTreeMap<String, u32>,
    partitions: Vec<RunPartition>,
}

enum ScheduledSkipReason {
    ActiveRunOverlap {
        active_run_id: Uuid,
    },
    SchemaDriftBlocked {
        drift_policy: DriftPolicy,
        blocking_schema_change_ids: Vec<Uuid>,
    },
    PolicyNotApproved,
}

impl StoreInner {
    fn new() -> Self {
        let now = Timestamp::now();
        let mut roles = BTreeMap::new();
        for role in Role::ALL {
            let id = role.built_in_id();
            roles.insert(
                id,
                StoredRole {
                    id,
                    name: role.as_str().to_owned(),
                    display_name: role.display_name().to_owned(),
                    description: role.description().to_owned(),
                    built_in: true,
                    permissions: role.default_permissions().to_vec(),
                    created_at: now,
                    updated_at: now,
                },
            );
        }

        let entity_types = vec![
            EntityType {
                id: Uuid::from_u128(1),
                name: "patient".to_owned(),
                description: "Built-in clinical patient entity".to_owned(),
                built_in: true,
            },
            EntityType {
                id: Uuid::from_u128(2),
                name: "member".to_owned(),
                description: "Built-in plan member entity".to_owned(),
                built_in: true,
            },
        ];

        Self {
            roles,
            users: BTreeMap::new(),
            tokens_by_hash: HashMap::new(),
            user_tokens: HashMap::new(),
            token_expiries: BTreeSet::new(),
            personal_tokens: HashMap::new(),
            user_personal_tokens: HashMap::new(),
            secrets: BTreeMap::new(),
            connections: BTreeMap::new(),
            sinks: BTreeMap::new(),
            snapshots: BTreeMap::new(),
            snapshots_by_connection: BTreeMap::new(),
            snapshot_keys_by_connection: HashMap::new(),
            discovery_jobs: BTreeMap::new(),
            pending_discovery_jobs: BTreeSet::new(),
            discovery_lease_expiries: BTreeSet::new(),
            active_discovery_by_connection: HashMap::new(),
            terminal_discovery_jobs: BTreeSet::new(),
            discovery_jobs_by_connection: BTreeMap::new(),
            probe_jobs: BTreeMap::new(),
            pending_probe_jobs: BTreeSet::new(),
            probe_lease_expiries: BTreeSet::new(),
            terminal_probe_jobs: BTreeSet::new(),
            catalog_tables: BTreeMap::new(),
            schema_changes: BTreeMap::new(),
            unresolved_schema_changes_by_connection: BTreeMap::new(),
            schema_changes_by_snapshot: BTreeMap::new(),
            schema_changes_ordered: BTreeSet::new(),
            schema_changes_by_connection: BTreeMap::new(),
            column_locations: BTreeMap::new(),
            latest_classifications_by_connection: BTreeMap::new(),
            doc_entries: BTreeMap::new(),
            suggestions: BTreeMap::new(),
            suggestions_by_snapshot: BTreeMap::new(),
            classification_sample_secret_ids: BTreeMap::new(),
            unmasked_samples: BTreeMap::new(),
            classifications: BTreeMap::new(),
            custom_rule_packs: BTreeMap::new(),
            custom_transform_presets: BTreeMap::new(),
            entity_types,
            policies: BTreeMap::new(),
            policy_versions: BTreeMap::new(),
            approvals: BTreeMap::new(),
            pipelines: BTreeMap::new(),
            pipelines_by_policy: BTreeMap::new(),
            pipelines_by_connection: BTreeMap::new(),
            runs: BTreeMap::new(),
            runs_by_started_at: BTreeSet::new(),
            runs_by_pipeline: BTreeMap::new(),
            partitions: BTreeMap::new(),
            partitions_by_run: BTreeMap::new(),
            pending_partitions: BTreeSet::new(),
            pending_by_run: BTreeMap::new(),
            lease_expiries: BTreeSet::new(),
            lineage: BTreeMap::new(),
            compliance_reports: BTreeMap::new(),
            notification_channels: BTreeMap::new(),
        }
    }

    fn index_pipeline(&mut self, pipeline: &Pipeline) {
        self.pipelines_by_policy
            .entry(pipeline.policy_id)
            .or_default()
            .insert(pipeline.id);
        self.pipelines_by_connection
            .entry(pipeline.connection_id)
            .or_default()
            .insert(pipeline.id);
    }

    fn unindex_pipeline(&mut self, pipeline: &Pipeline) {
        if let Some(set) = self.pipelines_by_policy.get_mut(&pipeline.policy_id) {
            set.remove(&pipeline.id);
            if set.is_empty() {
                self.pipelines_by_policy.remove(&pipeline.policy_id);
            }
        }
        if let Some(set) = self
            .pipelines_by_connection
            .get_mut(&pipeline.connection_id)
        {
            set.remove(&pipeline.id);
            if set.is_empty() {
                self.pipelines_by_connection.remove(&pipeline.connection_id);
            }
        }
    }

    fn actor_effective_state(
        &self,
        actor: &AuthUser,
        required_permission: Permission,
    ) -> Result<(Vec<String>, Vec<Permission>)> {
        let stored = self.users.get(&actor.id()).ok_or_else(|| {
            ServerError::Unauthorized("invalid or expired bearer token".to_owned())
        })?;
        if !stored.active {
            return Err(ServerError::Unauthorized(
                "invalid or expired bearer token".to_owned(),
            ));
        }
        let perms =
            self.effective_permissions_for(&stored.roles, &stored.permission_overrides, None);
        if !perms.contains(&required_permission) {
            return Err(ServerError::Forbidden(format!(
                "missing required permission `{}`",
                required_permission.as_str()
            )));
        }
        Ok((stored.roles.clone(), perms))
    }

    fn effective_permissions_for(
        &self,
        role_names: &[String],
        overrides: &[PermissionOverride],
        override_role_perms: Option<(Uuid, &[Permission])>,
    ) -> Vec<Permission> {
        let mut role_perms = Vec::new();
        for role_name in role_names {
            if let Some(role) = self.roles.values().find(|r| r.name == *role_name) {
                if let Some((target_id, replacement)) = override_role_perms
                    && role.id == target_id
                {
                    role_perms.extend_from_slice(replacement);
                } else {
                    role_perms.extend_from_slice(&role.permissions);
                }
            }
        }
        resolve_effective_permissions(role_perms, overrides)
    }

    fn user_profile(&self, user: &StoredUser) -> UserProfile {
        let now = Timestamp::now();
        let active_sessions = self.user_tokens.get(&user.id).map_or(0, |hashes| {
            u32::try_from(
                hashes
                    .iter()
                    .filter(|key| {
                        self.tokens_by_hash
                            .get(key)
                            .is_some_and(|tok| tok.expires_at > now)
                    })
                    .count(),
            )
            .unwrap_or(u32::MAX)
        });

        UserProfile {
            id: user.id,
            username: user.username.clone(),
            display_name: user.display_name.clone(),
            roles: user.roles.clone(),
            permissions: self.effective_permissions_for(
                &user.roles,
                &user.permission_overrides,
                None,
            ),
            permission_overrides: user.permission_overrides.clone(),
            active: user.active,
            active_sessions,
            created_at: user.created_at,
        }
    }

    fn resolve_actor(&self, user_id: Uuid) -> (Option<String>, Option<String>) {
        self.users
            .get(&user_id)
            .map(|u| (Some(u.display_name.clone()), Some(u.username.clone())))
            .unwrap_or((None, None))
    }

    fn enrich_policy_version(&self, pv: &PolicyVersion) -> PolicyVersion {
        let (author_display_name, author_username) = self.resolve_actor(pv.author_id);
        let mut enriched = pv.clone();
        enriched.author_display_name = author_display_name;
        enriched.author_username = author_username;
        enriched
    }

    fn enrich_policy_version_summary(
        &self,
        pv: &PolicyVersion,
        include_definition: bool,
    ) -> PolicyVersionSummary {
        let (author_display_name, author_username) = self.resolve_actor(pv.author_id);
        PolicyVersionSummary {
            id: pv.id,
            policy_id: pv.policy_id,
            version: pv.version,
            state: pv.state,
            author_id: pv.author_id,
            author_display_name,
            author_username,
            definition: include_definition.then(|| pv.definition.clone()),
            definition_hash: pv.definition_hash.clone(),
            created_at: pv.created_at,
            submitted_at: pv.submitted_at,
            finalized_at: pv.finalized_at,
        }
    }

    fn enrich_approval_record(&self, approval: &ApprovalRecord) -> ApprovalRecord {
        let (approver_display_name, approver_username) = self.resolve_actor(approval.approver_id);
        let mut enriched = approval.clone();
        enriched.approver_display_name = approver_display_name;
        enriched.approver_username = approver_username;
        enriched
    }

    fn build_policy_export(&self, policy: &Policy, version: u32) -> Option<PolicyExport> {
        let pv = self
            .policy_versions
            .get(&(policy.id, version))
            .map(|pv| self.enrich_policy_version(pv))?;
        let approvals = self
            .approvals
            .get(&pv.id)
            .map(|list| {
                list.iter()
                    .map(|a| self.enrich_approval_record(a))
                    .collect()
            })
            .unwrap_or_default();
        Some(PolicyExport {
            export_version: "1".to_owned(),
            policy: policy.clone(),
            version: pv,
            approvals,
        })
    }

    fn role_record(&self, role: &StoredRole) -> RoleRecord {
        let user_count = u32::try_from(
            self.users
                .values()
                .filter(|u| u.roles.iter().any(|rn| rn == &role.name))
                .count(),
        )
        .unwrap_or(u32::MAX);

        RoleRecord {
            id: role.id,
            name: role.name.clone(),
            display_name: role.display_name.clone(),
            description: role.description.clone(),
            built_in: role.built_in,
            permissions: role.permissions.clone(),
            user_count,
            created_at: role.created_at,
            updated_at: role.updated_at,
        }
    }

    fn validate_roles_exist(&self, role_names: &[String]) -> Result<Vec<String>> {
        if role_names.is_empty() {
            return Err(ServerError::Validation(
                "user must be assigned at least one role".to_owned(),
            ));
        }
        let mut deduped = Vec::new();
        let mut seen = BTreeSet::new();
        for name in role_names {
            if !self.roles.values().any(|r| r.name == *name) {
                return Err(ServerError::Validation(format!("unknown role `{name}`")));
            }
            if seen.insert(name.clone()) {
                deduped.push(name.clone());
            }
        }
        Ok(deduped)
    }

    fn count_active_full_admins(
        &self,
        exclude_user: Option<Uuid>,
        override_user: Option<(Uuid, bool, &[String], &[PermissionOverride])>,
        override_role: Option<(Uuid, &[Permission])>,
    ) -> usize {
        self.users
            .values()
            .filter(|u| Some(u.id) != exclude_user)
            .filter(|u| {
                let (active, roles, overrides) = match override_user {
                    Some((uid, a, r, ov)) if uid == u.id => (a, r, ov),
                    _ => (
                        u.active,
                        u.roles.as_slice(),
                        u.permission_overrides.as_slice(),
                    ),
                };
                if !active {
                    return false;
                }
                let perms = self.effective_permissions_for(roles, overrides, override_role);
                has_full_admin_permissions(&perms)
            })
            .count()
    }

    fn prune_expired_tokens_locked(&mut self, now: Timestamp) {
        while let Some(&(expires_at, _)) = self.token_expiries.first() {
            if expires_at > now {
                break;
            }
            if let Some((_, hash)) = self.token_expiries.pop_first() {
                let key = TokenHashKey(hash);
                if let Some(tok) = self.tokens_by_hash.remove(&key)
                    && let Some(user_set) = self.user_tokens.get_mut(&tok.user_id)
                {
                    user_set.remove(&key);
                    if user_set.is_empty() {
                        self.user_tokens.remove(&tok.user_id);
                    }
                }
            }
        }
    }

    fn insert_token_locked(&mut self, token_hash: [u8; 32], token: StoredToken) {
        self.prune_expired_tokens_locked(Timestamp::now());
        let key = TokenHashKey(token_hash);
        if let Some(prev) = self.tokens_by_hash.remove(&key) {
            self.token_expiries.remove(&(prev.expires_at, token_hash));
            if let Some(prev_set) = self.user_tokens.get_mut(&prev.user_id) {
                prev_set.remove(&key);
                if prev_set.is_empty() {
                    self.user_tokens.remove(&prev.user_id);
                }
            }
        }
        let user_id = token.user_id;
        let expires_at = token.expires_at;
        self.tokens_by_hash.insert(key, token);
        self.user_tokens.entry(user_id).or_default().insert(key);
        self.token_expiries.insert((expires_at, token_hash));
    }

    fn count_active_personal_tokens_locked(&self, user_id: Uuid, now: Timestamp) -> usize {
        self.user_personal_tokens.get(&user_id).map_or(0, |ids| {
            ids.iter()
                .filter(|id| {
                    self.personal_tokens
                        .get(id)
                        .is_some_and(|tok| tok.status(now) == ApiTokenStatus::Active)
                })
                .count()
        })
    }

    fn prune_inactive_personal_tokens_locked(&mut self, user_id: Uuid, now: Timestamp) {
        let Some(ids) = self.user_personal_tokens.get_mut(&user_id) else {
            return;
        };
        let mut inactive: Vec<(Timestamp, Uuid)> = ids
            .iter()
            .filter_map(|id| {
                let tok = self.personal_tokens.get(id)?;
                if tok.status(now) == ApiTokenStatus::Active {
                    None
                } else {
                    Some((tok.created_at, *id))
                }
            })
            .collect();
        if inactive.len() <= MAX_RETAINED_INACTIVE_API_TOKENS_PER_USER {
            return;
        }
        inactive.sort();
        let excess = inactive.len() - MAX_RETAINED_INACTIVE_API_TOKENS_PER_USER;
        let to_drop: HashSet<Uuid> = inactive
            .into_iter()
            .take(excess)
            .map(|(_, id)| id)
            .collect();
        ids.retain(|id| !to_drop.contains(id));
        for id in to_drop {
            self.personal_tokens.remove(&id);
        }
    }

    fn remove_user_personal_tokens_locked(&mut self, user_id: Uuid) {
        if let Some(ids) = self.user_personal_tokens.remove(&user_id) {
            for id in ids {
                self.personal_tokens.remove(&id);
            }
        }
    }

    fn revoke_single_token_hash_locked(&mut self, user_id: Uuid, key: TokenHashKey) {
        if let Some(tok) = self.tokens_by_hash.remove(&key) {
            self.token_expiries.remove(&(tok.expires_at, key.0));
        }
        if let Some(user_set) = self.user_tokens.get_mut(&user_id) {
            user_set.remove(&key);
            if user_set.is_empty() {
                self.user_tokens.remove(&user_id);
            }
        }
    }

    fn revoke_single_token_locked(&mut self, token_hash: [u8; 32]) -> bool {
        let key = TokenHashKey(token_hash);
        if let Some(tok) = self.tokens_by_hash.remove(&key) {
            self.token_expiries.remove(&(tok.expires_at, token_hash));
            if let Some(user_set) = self.user_tokens.get_mut(&tok.user_id) {
                user_set.remove(&key);
                if user_set.is_empty() {
                    self.user_tokens.remove(&tok.user_id);
                }
            }
            if let Some(personal_id) = tok.personal_token_id
                && let Some(rec) = self.personal_tokens.get_mut(&personal_id)
                && rec.revoked_at.is_none()
            {
                rec.revoked_at = Some(Timestamp::now());
            }
            true
        } else {
            false
        }
    }

    fn revoke_user_tokens_locked(
        &mut self,
        user_id: Uuid,
        revoke_api_tokens: bool,
    ) -> PasswordChangeRevocations {
        let now = Timestamp::now();
        let mut revoked_sessions: u32 = 0;
        let mut revoked_api_tokens: u32 = 0;
        if let Some(hashes) = self.user_tokens.remove(&user_id) {
            let mut retained = HashSet::new();
            for key in hashes {
                let is_personal = self
                    .tokens_by_hash
                    .get(&key)
                    .is_some_and(|tok| tok.personal_token_id.is_some());
                if is_personal && !revoke_api_tokens {
                    retained.insert(key);
                    continue;
                }
                if let Some(tok) = self.tokens_by_hash.remove(&key) {
                    self.token_expiries.remove(&(tok.expires_at, key.0));
                    if tok.expires_at > now {
                        if tok.personal_token_id.is_some() {
                            revoked_api_tokens = revoked_api_tokens.saturating_add(1);
                        } else {
                            revoked_sessions = revoked_sessions.saturating_add(1);
                        }
                    }
                }
            }
            if !retained.is_empty() {
                self.user_tokens.insert(user_id, retained);
            }
        }
        if revoke_api_tokens && let Some(ids) = self.user_personal_tokens.get(&user_id) {
            for id in ids {
                if let Some(tok) = self.personal_tokens.get_mut(id)
                    && tok.revoked_at.is_none()
                    && tok.expires_at > now
                {
                    tok.revoked_at = Some(now);
                }
            }
        }
        PasswordChangeRevocations {
            revoked_sessions,
            revoked_api_tokens,
        }
    }

    fn insert_run(&mut self, mut run: Run) {
        run.partitions.clear();
        let key = (run.started_at, run.id);
        let pipeline_id = run.pipeline_id;
        let run_id = run.id;
        if let Some(prev) = self.runs.insert(run_id, run) {
            let prev_key = (prev.started_at, prev.id);
            if prev_key != key || prev.pipeline_id != pipeline_id {
                self.runs_by_started_at.remove(&prev_key);
                if let Some(prev_pid) = prev.pipeline_id
                    && let Some(by_pipe) = self.runs_by_pipeline.get_mut(&prev_pid)
                {
                    by_pipe.remove(&prev_key);
                    if by_pipe.is_empty() {
                        self.runs_by_pipeline.remove(&prev_pid);
                    }
                }
            }
        }
        self.runs_by_started_at.insert(key);
        if let Some(pid) = pipeline_id {
            self.runs_by_pipeline.entry(pid).or_default().insert(key);
        }
    }

    fn insert_schema_change(&mut self, change: SchemaChange) {
        let id = change.id;
        let connection_id = change.connection_id;
        let snapshot_id = change.snapshot_id;
        let status = change.status;
        let order_key = schema_change_order_key(&change);

        if let Some(prev) = self.schema_changes.insert(id, change) {
            let prev_key = schema_change_order_key(&prev);
            self.schema_changes_ordered.remove(&prev_key);
            if let Some(by_conn) = self
                .schema_changes_by_connection
                .get_mut(&prev.connection_id)
            {
                by_conn.remove(&prev_key);
                if by_conn.is_empty() {
                    self.schema_changes_by_connection
                        .remove(&prev.connection_id);
                }
            }
            if let Some(by_snap) = self.schema_changes_by_snapshot.get_mut(&prev.snapshot_id) {
                by_snap.remove(&prev.id);
                if by_snap.is_empty() {
                    self.schema_changes_by_snapshot.remove(&prev.snapshot_id);
                }
            }
            if prev.status == SchemaChangeStatus::Unresolved
                && let Some(unresolved) = self
                    .unresolved_schema_changes_by_connection
                    .get_mut(&prev.connection_id)
            {
                unresolved.remove(&prev.id);
                if unresolved.is_empty() {
                    self.unresolved_schema_changes_by_connection
                        .remove(&prev.connection_id);
                }
            }
        }

        self.schema_changes_ordered.insert(order_key.clone());
        self.schema_changes_by_connection
            .entry(connection_id)
            .or_default()
            .insert(order_key);
        self.schema_changes_by_snapshot
            .entry(snapshot_id)
            .or_default()
            .insert(id);
        if status == SchemaChangeStatus::Unresolved {
            self.unresolved_schema_changes_by_connection
                .entry(connection_id)
                .or_default()
                .insert(id);
        }
    }

    fn set_schema_change_status(
        &mut self,
        change_id: Uuid,
        status: SchemaChangeStatus,
        resolved_by: Option<Uuid>,
        resolved_at: Option<Timestamp>,
        resolution_note: Option<String>,
    ) -> Option<SchemaChange> {
        let change = self.schema_changes.get_mut(&change_id)?;
        let connection_id = change.connection_id;
        change.status = status;
        change.resolved_by = resolved_by;
        change.resolved_at = resolved_at;
        if let Some(note) = resolution_note {
            change.resolution_note = Some(note);
        }
        let updated = change.clone();

        if status == SchemaChangeStatus::Unresolved {
            self.unresolved_schema_changes_by_connection
                .entry(connection_id)
                .or_default()
                .insert(change_id);
        } else if let Some(unresolved) = self
            .unresolved_schema_changes_by_connection
            .get_mut(&connection_id)
        {
            unresolved.remove(&change_id);
            if unresolved.is_empty() {
                self.unresolved_schema_changes_by_connection
                    .remove(&connection_id);
            }
        }

        Some(updated)
    }

    fn remove_schema_changes_for_connection(&mut self, connection_id: Uuid) {
        self.unresolved_schema_changes_by_connection
            .remove(&connection_id);
        if let Some(keys) = self.schema_changes_by_connection.remove(&connection_id) {
            for key in keys {
                self.schema_changes_ordered.remove(&key);
                let change_id = key.5;
                if let Some(removed) = self.schema_changes.remove(&change_id)
                    && let Some(by_snap) = self
                        .schema_changes_by_snapshot
                        .get_mut(&removed.snapshot_id)
                {
                    by_snap.remove(&change_id);
                    if by_snap.is_empty() {
                        self.schema_changes_by_snapshot.remove(&removed.snapshot_id);
                    }
                }
            }
        }
    }

    fn active_policy_fingerprint(&self, connection_id: Uuid) -> Vec<(Uuid, u32, String)> {
        self.policies
            .values()
            .filter(|p| p.connection_id == connection_id && p.archived_at.is_none())
            .filter_map(|p| {
                self.policy_versions
                    .range((p.id, 0)..=(p.id, u32::MAX))
                    .rev()
                    .find(|(_, pv)| pv.state == PolicyVersionState::Approved)
                    .map(|(_, pv)| (p.id, pv.version, p.name.clone()))
            })
            .collect()
    }

    fn evict_terminal_probe_jobs(&mut self) {
        while self.probe_jobs.len() > MAX_PROBE_JOBS {
            let Some((_, evict_id)) = self.terminal_probe_jobs.pop_first() else {
                break;
            };
            self.probe_jobs.remove(&evict_id);
        }
    }

    fn leased_probe_job_mut(
        &mut self,
        job_id: Uuid,
        worker_id: &str,
    ) -> Result<&mut StoredProbeJob> {
        let entry = self
            .probe_jobs
            .get_mut(&job_id)
            .ok_or(ServerError::NotFound {
                resource: "probe_job",
                id: job_id.to_string(),
            })?;
        if entry.job.status != ProbeJobStatus::Leased
            || entry.job.lease_owner.as_deref() != Some(worker_id)
        {
            return Err(ServerError::Conflict(
                "probe job lease is not owned by this worker".to_owned(),
            ));
        }
        Ok(entry)
    }

    fn reap_expired_pending_probe_jobs(&mut self, now: Timestamp) {
        let cutoff = now - SignedDuration::from_secs(PROBE_JOB_PENDING_TTL_SECS);
        let expired: Vec<(Timestamp, Uuid)> = self
            .pending_probe_jobs
            .range(..=(cutoff, Uuid::max()))
            .copied()
            .collect();
        for (created_at, job_id) in expired {
            self.pending_probe_jobs.remove(&(created_at, job_id));
            if let Some(entry) = self.probe_jobs.get_mut(&job_id)
                && entry.job.status == ProbeJobStatus::Pending
            {
                entry.job.status = ProbeJobStatus::Failed;
                entry.job.error_detail =
                    Some("probe job expired waiting for an active worker".to_owned());
                entry.job.finished_at = Some(now);
                self.terminal_probe_jobs.insert((created_at, job_id));
            }
        }
        self.evict_terminal_probe_jobs();
    }

    fn has_expired_pending_discovery_job(&self, now: Timestamp) -> bool {
        let cutoff = now - SignedDuration::from_secs(DISCOVERY_JOB_PENDING_TTL_SECS);
        self.pending_discovery_jobs
            .first()
            .is_some_and(|&(created_at, _)| created_at <= cutoff)
    }

    fn reap_expired_pending_discovery_jobs(&mut self, now: Timestamp) -> Vec<DiscoveryJob> {
        let cutoff = now - SignedDuration::from_secs(DISCOVERY_JOB_PENDING_TTL_SECS);
        let expired: Vec<(Timestamp, Uuid)> = self
            .pending_discovery_jobs
            .range(..=(cutoff, Uuid::max()))
            .copied()
            .collect();
        let mut reaped = Vec::with_capacity(expired.len());
        for (created_at, job_id) in expired {
            self.pending_discovery_jobs.remove(&(created_at, job_id));
            let Some((connection_id, updated)) =
                self.discovery_jobs.get_mut(&job_id).and_then(|job| {
                    if job.status != DiscoveryJobStatus::Pending {
                        return None;
                    }
                    job.status = DiscoveryJobStatus::Failed;
                    job.lease_expires_at = None;
                    job.error_detail = Some(
                        "Discovery scan expired after 300s waiting for an active unbak-worker."
                            .to_owned(),
                    );
                    job.finished_at = Some(now);
                    Some((job.connection_id, job.clone()))
                })
            else {
                continue;
            };
            self.mark_discovery_job_terminal(job_id, connection_id, created_at, None);
            reaped.push(updated);
        }
        reaped
    }

    fn build_connections_overview(&self) -> Vec<ConnectionOverview> {
        self.connections
            .values()
            .map(|conn| {
                let snapshots = self
                    .snapshots_by_connection
                    .get(&conn.id)
                    .map(|entries| {
                        entries
                            .iter()
                            .filter_map(|(_, snap_id)| self.snapshots.get(snap_id).cloned())
                            .collect()
                    })
                    .unwrap_or_default();
                let discovery_jobs = self
                    .discovery_jobs_by_connection
                    .get(&conn.id)
                    .map(|entries| {
                        entries
                            .iter()
                            .rev()
                            .filter_map(|(_, job_id)| self.discovery_jobs.get(job_id).cloned())
                            .collect()
                    })
                    .unwrap_or_default();
                ConnectionOverview {
                    connection: self.connection_with_latest_snapshot(conn),
                    snapshots,
                    discovery_jobs,
                }
            })
            .collect()
    }

    fn list_discovery_jobs_for_connection(&self, connection_id: Uuid) -> Result<Vec<DiscoveryJob>> {
        if !self.connections.contains_key(&connection_id) {
            return Err(ServerError::NotFound {
                resource: "connection",
                id: connection_id.to_string(),
            });
        }
        let jobs = self
            .discovery_jobs_by_connection
            .get(&connection_id)
            .map(|entries| {
                entries
                    .iter()
                    .rev()
                    .filter_map(|(_, job_id)| self.discovery_jobs.get(job_id).cloned())
                    .collect()
            })
            .unwrap_or_default();
        Ok(jobs)
    }

    fn count_snapshot_schema_changes(&self, snapshot_id: Uuid) -> (u32, u32) {
        let Some(ids) = self.schema_changes_by_snapshot.get(&snapshot_id) else {
            return (0, 0);
        };
        let mut total = 0u32;
        let mut breaking = 0u32;
        for id in ids {
            if let Some(change) = self.schema_changes.get(id) {
                total = total.saturating_add(1);
                if change.severity == SchemaChangeSeverity::Breaking {
                    breaking = breaking.saturating_add(1);
                }
            }
        }
        (total, breaking)
    }

    fn blocking_schema_change_ids(&self, pipeline: &Pipeline, pv: &PolicyVersion) -> Vec<Uuid> {
        if pipeline.drift_policy == DriftPolicy::Warn {
            return Vec::new();
        }
        let Some(unresolved_ids) = self
            .unresolved_schema_changes_by_connection
            .get(&pipeline.connection_id)
        else {
            return Vec::new();
        };
        unresolved_ids
            .iter()
            .filter_map(|id| self.schema_changes.get(id))
            .filter(|c| match pipeline.drift_policy {
                DriftPolicy::Warn => false,
                DriftPolicy::BlockBreaking => {
                    c.severity == SchemaChangeSeverity::Breaking
                        && (policy_definition_references_change(&pv.definition, c)
                            || c.affected_policy_ids.contains(&pipeline.policy_id))
                }
                DriftPolicy::BlockAll => true,
            })
            .map(|c| c.id)
            .collect()
    }

    fn is_run_active(&self, run_id: Uuid) -> bool {
        self.runs
            .get(&run_id)
            .is_some_and(|r| matches!(r.status, RunStatus::Planned | RunStatus::Running))
    }

    /// Returns the earliest run for `pipeline_id` in `Planned`, `Running`, or `Committing` state.
    ///
    /// Unlike [`Self::is_run_active`], this includes `RunStatus::Committing` because pipeline
    /// updates, deletion, and scheduled overlap checks must wait for commits to finish.
    fn find_blocking_active_run(&self, pipeline_id: Uuid) -> Option<&Run> {
        self.runs_by_pipeline
            .get(&pipeline_id)
            .into_iter()
            .flat_map(|set| set.iter())
            .filter_map(|(_, run_id)| self.runs.get(run_id))
            .find(|run| {
                matches!(
                    run.status,
                    RunStatus::Planned | RunStatus::Running | RunStatus::Committing
                )
            })
    }

    fn validate_pipeline_write_bindings(
        &self,
        connection_id: Uuid,
        sink_id: Uuid,
        policy_id: Uuid,
        policy_version: u32,
        target_mode: TargetMode,
    ) -> Result<&Policy> {
        if !self.connections.contains_key(&connection_id) {
            return Err(ServerError::NotFound {
                resource: "connection",
                id: connection_id.to_string(),
            });
        }
        if !self.sinks.contains_key(&sink_id) {
            return Err(ServerError::NotFound {
                resource: "sink",
                id: sink_id.to_string(),
            });
        }
        let policy = self
            .policies
            .get(&policy_id)
            .ok_or_else(|| ServerError::NotFound {
                resource: "policy",
                id: policy_id.to_string(),
            })?;
        if policy.archived_at.is_some() {
            return Err(ServerError::Conflict(format!(
                "archived policy `{}` cannot be bound to a pipeline",
                policy.name
            )));
        }
        let pv = self
            .policy_versions
            .get(&(policy_id, policy_version))
            .ok_or_else(|| ServerError::NotFound {
                resource: "policy_version",
                id: format!("{policy_id}:v{policy_version}"),
            })?;
        if pv.state != PolicyVersionState::Approved {
            return Err(ServerError::Validation(format!(
                "pipeline requires an approved policy version (v{policy_version} is {:?})",
                pv.state
            )));
        }
        validate_policy_bindings(policy, connection_id, sink_id, target_mode)?;
        Ok(policy)
    }

    fn resolve_pipeline_execution_context(
        &self,
        pipeline_id: Uuid,
    ) -> Result<PipelineExecutionContext<'_>> {
        let pipeline = self
            .pipelines
            .get(&pipeline_id)
            .ok_or(ServerError::NotFound {
                resource: "pipeline",
                id: pipeline_id.to_string(),
            })?;
        let connection =
            self.connections
                .get(&pipeline.connection_id)
                .ok_or(ServerError::NotFound {
                    resource: "connection",
                    id: pipeline.connection_id.to_string(),
                })?;
        let policy = self
            .policies
            .get(&pipeline.policy_id)
            .ok_or(ServerError::NotFound {
                resource: "policy",
                id: pipeline.policy_id.to_string(),
            })?;
        if policy.archived_at.is_some() {
            return Err(ServerError::Conflict(format!(
                "archived policy `{}` cannot be executed",
                policy.name
            )));
        }
        validate_policy_bindings(
            policy,
            pipeline.connection_id,
            pipeline.sink_id,
            pipeline.target_mode,
        )?;
        let policy_version = self
            .policy_versions
            .get(&(pipeline.policy_id, pipeline.policy_version))
            .ok_or(ServerError::NotFound {
                resource: "policy_version",
                id: format!("{}:v{}", pipeline.policy_id, pipeline.policy_version),
            })?;
        Ok(PipelineExecutionContext {
            pipeline,
            connection,
            policy_version,
        })
    }

    fn plan_and_index_run_partitions(
        &mut self,
        run_id: Uuid,
        source_kind: &str,
        pv: &PolicyVersion,
        partition_count: u32,
    ) -> Result<PlannedRunPartitions> {
        let (read_mode, planned) = plan_deterministic_partitions(source_kind, pv, partition_count)?;

        // Collect referenced key versions (IDs/versions only, never key material).
        let mut key_versions = BTreeMap::new();
        for table in &pv.definition.tables {
            for col in &table.columns {
                if let Some(key_name) = &col.key_name {
                    let version = self
                        .secrets
                        .values()
                        .find(|s| s.meta.name == *key_name)
                        .map(|s| s.meta.version)
                        .unwrap_or(1);
                    key_versions.insert(key_name.clone(), version);
                }
            }
        }

        let mut created_partitions = Vec::with_capacity(planned.len());
        for planned_part in planned {
            let part = RunPartition {
                id: Uuid::new_v4(),
                run_id,
                partition_id: planned_part.partition_id,
                table_schema: planned_part.schema_name,
                table_name: planned_part.table_name,
                spec: planned_part.spec,
                status: PartitionStatus::Pending,
                lease_owner: None,
                lease_expires_at: None,
                attempts: 0,
                max_attempts: DEFAULT_MAX_ATTEMPTS,
                checkpoint: None,
                write_manifest: None,
                error_kind: None,
                error_detail: None,
            };
            self.partitions.insert(part.id, part.clone());
            self.partitions_by_run
                .entry(run_id)
                .or_default()
                .insert((part.partition_id.clone(), part.id));
            if part.attempts < part.max_attempts {
                self.index_pending_partition(run_id, part.partition_id.clone(), part.id);
            }
            created_partitions.push(part);
        }

        Ok(PlannedRunPartitions {
            read_mode,
            key_versions,
            partitions: created_partitions,
        })
    }

    fn skip_scheduled_pipeline(
        &mut self,
        pipeline_id: Uuid,
        scheduled_for: Timestamp,
        next_slot: Timestamp,
        reason: ScheduledSkipReason,
        audit_permit: ReservedAuditSlot<'_>,
    ) -> Option<(ScheduledTickOutcome, oneshot::Receiver<Result<AuditEntry>>)> {
        let updated_pipeline = {
            let p = self.pipelines.get_mut(&pipeline_id)?;
            p.next_run_at = Some(next_slot);
            p.clone()
        };
        let (reason_label, active_run_id, metadata) = match reason {
            ScheduledSkipReason::ActiveRunOverlap { active_run_id } => (
                "active_run_overlap",
                Some(active_run_id),
                json!({
                    "pipeline_id": pipeline_id,
                    "reason": "active_run_overlap",
                    "active_run_id": active_run_id,
                    "scheduled_for": scheduled_for,
                    "next_run_at": next_slot,
                }),
            ),
            ScheduledSkipReason::SchemaDriftBlocked {
                drift_policy,
                blocking_schema_change_ids,
            } => (
                "schema_drift_blocked",
                None,
                json!({
                    "pipeline_id": pipeline_id,
                    "reason": "schema_drift_blocked",
                    "drift_policy": drift_policy.as_str(),
                    "blocking_schema_change_ids": blocking_schema_change_ids,
                    "scheduled_for": scheduled_for,
                    "next_run_at": next_slot,
                }),
            ),
            ScheduledSkipReason::PolicyNotApproved => (
                "policy_not_approved",
                None,
                json!({
                    "pipeline_id": pipeline_id,
                    "reason": "policy_not_approved",
                    "scheduled_for": scheduled_for,
                    "next_run_at": next_slot,
                }),
            ),
        };
        let audit_event = AuditEvent {
            actor_id: None,
            actor_role: "system:scheduler".to_owned(),
            action: "pipeline.schedule.skipped".to_owned(),
            resource_kind: "pipeline".to_owned(),
            resource_id: pipeline_id.to_string(),
            metadata,
        };
        let audit_rx = audit_permit.enqueue(audit_event);
        Some((
            ScheduledTickOutcome::Skipped {
                pipeline: updated_pipeline,
                reason: reason_label,
                active_run_id,
            },
            audit_rx,
        ))
    }

    fn index_pending_partition(&mut self, run_id: Uuid, partition_id: String, part_row_id: Uuid) {
        self.pending_partitions
            .insert((partition_id.clone(), part_row_id));
        self.pending_by_run
            .entry(run_id)
            .or_default()
            .insert((partition_id, part_row_id));
    }

    fn remove_pending_partition(&mut self, run_id: Uuid, partition_id: &str, part_row_id: Uuid) {
        let key = (partition_id.to_owned(), part_row_id);
        self.pending_partitions.remove(&key);
        if let Some(run_pending) = self.pending_by_run.get_mut(&run_id) {
            run_pending.remove(&key);
            if run_pending.is_empty() {
                self.pending_by_run.remove(&run_id);
            }
        }
    }

    fn deactivate_run_indexes(&mut self, run_id: Uuid) {
        if let Some(run_pending) = self.pending_by_run.remove(&run_id) {
            for key in run_pending {
                self.pending_partitions.remove(&key);
            }
        }
        if let Some(run_parts) = self.partitions_by_run.get(&run_id) {
            for (_, part_row_id) in run_parts {
                if let Some(exp) = self
                    .partitions
                    .get(part_row_id)
                    .and_then(|p| p.lease_expires_at)
                {
                    self.lease_expiries.remove(&(exp, *part_row_id));
                }
            }
        }
    }

    fn has_leaseable_discovery_job(&self, now: Timestamp) -> bool {
        !self.pending_discovery_jobs.is_empty()
            || self
                .discovery_lease_expiries
                .first()
                .is_some_and(|&(exp, _)| exp <= now)
    }

    fn has_leaseable_partition(&self, run_id: Option<Uuid>, now: Timestamp) -> bool {
        match run_id {
            Some(rid) => {
                if !self.is_run_active(rid) {
                    return false;
                }
                if self
                    .pending_by_run
                    .get(&rid)
                    .is_some_and(|set| !set.is_empty())
                {
                    return true;
                }
                if !self
                    .lease_expiries
                    .first()
                    .is_some_and(|&(exp, _)| exp <= now)
                {
                    return false;
                }
                self.lease_expiries
                    .range(..=(now, Uuid::max()))
                    .any(|&(_, part_row_id)| {
                        self.partitions.get(&part_row_id).is_some_and(|part| {
                            part.run_id == rid
                                && self.is_run_active(part.run_id)
                                && part.status == PartitionStatus::Leased
                                && part.lease_expires_at.is_some_and(|exp| exp <= now)
                                && part.attempts < part.max_attempts
                        })
                    })
            }
            None => {
                !self.pending_partitions.is_empty()
                    || self
                        .lease_expiries
                        .first()
                        .is_some_and(|&(exp, _)| exp <= now)
            }
        }
    }

    fn insert_pending_discovery_job(&mut self, job: DiscoveryJob) {
        let key = (job.created_at, job.id);
        let connection_id = job.connection_id;
        let job_id = job.id;
        self.discovery_jobs.insert(job_id, job);
        self.pending_discovery_jobs.insert(key);
        self.active_discovery_by_connection
            .insert(connection_id, job_id);
        self.discovery_jobs_by_connection
            .entry(connection_id)
            .or_default()
            .insert(key);
    }

    fn mark_discovery_job_leased(
        &mut self,
        job_id: Uuid,
        old_status: DiscoveryJobStatus,
        old_exp: Option<Timestamp>,
        created_at: Timestamp,
        new_exp: Timestamp,
    ) {
        if old_status == DiscoveryJobStatus::Pending {
            self.pending_discovery_jobs.remove(&(created_at, job_id));
        }
        if let Some(exp) = old_exp {
            self.discovery_lease_expiries.remove(&(exp, job_id));
        }
        self.discovery_lease_expiries.insert((new_exp, job_id));
    }

    fn update_discovery_job_lease_expiry(
        &mut self,
        job_id: Uuid,
        old_exp: Option<Timestamp>,
        new_exp: Timestamp,
    ) {
        if let Some(exp) = old_exp {
            self.discovery_lease_expiries.remove(&(exp, job_id));
        }
        self.discovery_lease_expiries.insert((new_exp, job_id));
    }

    fn mark_discovery_job_terminal(
        &mut self,
        job_id: Uuid,
        connection_id: Uuid,
        created_at: Timestamp,
        old_exp: Option<Timestamp>,
    ) {
        if let Some(exp) = old_exp {
            self.discovery_lease_expiries.remove(&(exp, job_id));
        }
        self.pending_discovery_jobs.remove(&(created_at, job_id));
        if self.active_discovery_by_connection.get(&connection_id) == Some(&job_id) {
            self.active_discovery_by_connection.remove(&connection_id);
        }
        self.terminal_discovery_jobs.insert((created_at, job_id));
    }

    fn evict_oldest_terminal_discovery_job(&mut self) -> bool {
        while let Some((_, evict_id)) = self.terminal_discovery_jobs.pop_first() {
            if let Some(evicted) = self.discovery_jobs.remove(&evict_id) {
                if let Some(conn_jobs) = self
                    .discovery_jobs_by_connection
                    .get_mut(&evicted.connection_id)
                {
                    conn_jobs.remove(&(evicted.created_at, evicted.id));
                    if conn_jobs.is_empty() {
                        self.discovery_jobs_by_connection
                            .remove(&evicted.connection_id);
                    }
                }
                return true;
            }
        }
        false
    }

    fn remove_discovery_jobs_for_connection(&mut self, connection_id: Uuid) {
        if let Some(entries) = self.discovery_jobs_by_connection.remove(&connection_id) {
            for (created_at, job_id) in entries {
                self.pending_discovery_jobs.remove(&(created_at, job_id));
                self.terminal_discovery_jobs.remove(&(created_at, job_id));
                if let Some(job) = self.discovery_jobs.remove(&job_id)
                    && let Some(exp) = job.lease_expires_at
                {
                    self.discovery_lease_expiries.remove(&(exp, job_id));
                }
            }
        }
        self.active_discovery_by_connection.remove(&connection_id);
    }

    fn run_partitions_for(&self, run_id: Uuid) -> Vec<RunPartition> {
        let Some(entries) = self.partitions_by_run.get(&run_id) else {
            return Vec::new();
        };
        let mut parts = Vec::with_capacity(entries.len());
        for (_, part_row_id) in entries {
            if let Some(part) = self.partitions.get(part_row_id) {
                parts.push(part.clone());
            }
        }
        parts
    }

    fn latest_classification_for_column(&self, column_id: Uuid) -> Option<ClassificationRecord> {
        self.classifications
            .get(&column_id)
            .and_then(|list| list.last())
            .cloned()
    }

    fn upsert_latest_classification(
        &mut self,
        connection_id: Uuid,
        order_key: SnapshotOrderKey,
        schema_name: &str,
        table_name: &str,
        column_name: &str,
        label: ClassificationLabel,
    ) {
        let schemas = self
            .latest_classifications_by_connection
            .entry(connection_id)
            .or_default();
        let tables = if let Some(tables) = schemas.get_mut(schema_name) {
            tables
        } else {
            schemas.entry(schema_name.to_owned()).or_default()
        };
        let columns = if let Some(columns) = tables.get_mut(table_name) {
            columns
        } else {
            tables.entry(table_name.to_owned()).or_default()
        };
        if let Some((stored_order, stored_label)) = columns.get_mut(column_name) {
            if order_key >= *stored_order {
                *stored_order = order_key;
                *stored_label = label;
            }
        } else {
            columns.insert(column_name.to_owned(), (order_key, label));
        }
    }

    fn insert_snapshot(&mut self, snapshot: SourceSnapshot) {
        let id = snapshot.id;
        let connection_id = snapshot.connection_id;
        let order_key = (snapshot.discovered_at, id);
        let snapshot_key = snapshot.snapshot_key.clone();
        if let Some(prev) = self.snapshots.insert(id, snapshot) {
            if let Some(entries) = self.snapshots_by_connection.get_mut(&prev.connection_id) {
                entries.remove(&(prev.discovered_at, prev.id));
                if entries.is_empty() {
                    self.snapshots_by_connection.remove(&prev.connection_id);
                }
            }
            self.snapshot_keys_by_connection
                .remove(&(prev.connection_id, prev.snapshot_key));
        }
        self.snapshots_by_connection
            .entry(connection_id)
            .or_default()
            .insert(order_key);
        self.snapshot_keys_by_connection
            .insert((connection_id, snapshot_key), id);
    }

    fn latest_snapshot_id_for_connection(&self, connection_id: Uuid) -> Option<Uuid> {
        self.snapshots_by_connection
            .get(&connection_id)
            .and_then(|entries| entries.last().map(|(_, snap_id)| *snap_id))
    }

    fn connection_with_latest_snapshot(&self, conn: &Connection) -> Connection {
        let mut hydrated = conn.clone();
        hydrated.latest_snapshot_id = self.latest_snapshot_id_for_connection(conn.id);
        hydrated
    }

    fn insert_suggestion(
        &mut self,
        suggestion: ClassificationSuggestion,
        unmasked_samples: Sensitive<Zeroizing<Vec<String>>>,
    ) {
        let id = suggestion.id;
        let snapshot_id = suggestion.snapshot_id;
        let order_key = (
            suggestion.table_ref.clone(),
            suggestion.column_name.clone(),
            id,
        );
        if let Some(prev) = self.suggestions.insert(id, suggestion)
            && let Some(entries) = self.suggestions_by_snapshot.get_mut(&prev.snapshot_id)
        {
            entries.remove(&(prev.table_ref, prev.column_name, prev.id));
            if entries.is_empty() {
                self.suggestions_by_snapshot.remove(&prev.snapshot_id);
            }
        }
        self.suggestions_by_snapshot
            .entry(snapshot_id)
            .or_default()
            .insert(order_key);
        self.unmasked_samples.insert(id, unmasked_samples);
    }

    fn index_snapshot_catalog(&mut self, snapshot: &SourceSnapshot, tables: &[CatalogTableDto]) {
        let order_key = (snapshot.discovered_at, snapshot.id);
        for table in tables {
            for col in &table.columns {
                self.column_locations.insert(
                    col.id,
                    ColumnCatalogLocation {
                        connection_id: snapshot.connection_id,
                        order_key,
                        schema_name: table.schema_name.clone(),
                        table_name: table.table_name.clone(),
                        column_name: col.name.clone(),
                    },
                );
                let label = self
                    .latest_classification_for_column(col.id)
                    .map(|rec| rec.label)
                    .or_else(|| {
                        col.classification_label
                            .as_deref()
                            .and_then(ClassificationLabel::from_wire_str)
                    });
                if let Some(label) = label {
                    self.upsert_latest_classification(
                        snapshot.connection_id,
                        order_key,
                        &table.schema_name,
                        &table.table_name,
                        &col.name,
                        label,
                    );
                }
            }
        }
    }

    fn index_reviewed_classification(&mut self, column_id: Uuid, label: ClassificationLabel) {
        let Some(location) = self.column_locations.get(&column_id).cloned() else {
            return;
        };
        self.upsert_latest_classification(
            location.connection_id,
            location.order_key,
            &location.schema_name,
            &location.table_name,
            &location.column_name,
            label,
        );
    }

    fn latest_classification_for_column_name(
        &self,
        connection_id: Uuid,
        schema_name: &str,
        table_name: &str,
        column_name: &str,
    ) -> Option<ClassificationLabel> {
        self.latest_classifications_by_connection
            .get(&connection_id)
            .and_then(|schemas| schemas.get(schema_name))
            .and_then(|tables| tables.get(table_name))
            .and_then(|columns| columns.get(column_name))
            .map(|(_, label)| *label)
    }
}

#[derive(Debug, Clone)]
struct AuditVerifyCheckpoint {
    verified_len: usize,
    last_entry_hash: String,
    chain_valid: bool,
    pqc_verified: bool,
}

impl Default for AuditVerifyCheckpoint {
    fn default() -> Self {
        Self {
            verified_len: 0,
            last_entry_hash: GENESIS_PREV_HASH.to_owned(),
            chain_valid: true,
            pqc_verified: true,
        }
    }
}

#[derive(Default)]
struct AuditLogState {
    entries: Vec<AuditEntry>,
    by_actor_id: HashMap<Uuid, Vec<usize>>,
    by_actor_role: HashMap<String, Vec<usize>>,
    by_action: BTreeMap<String, Vec<usize>>,
    by_resource_kind: HashMap<String, Vec<usize>>,
    by_resource_id: HashMap<String, Vec<usize>>,
    by_occurred_at: BTreeMap<Timestamp, Vec<usize>>,
    checkpoint: AuditVerifyCheckpoint,
    mutation_epoch: u64,
}

impl AuditLogState {
    fn push(&mut self, entry: AuditEntry) {
        let idx = self.entries.len();
        if let Some(actor_id) = entry.actor_id {
            self.by_actor_id.entry(actor_id).or_default().push(idx);
        }
        self.by_actor_role
            .entry(entry.actor_role.to_ascii_lowercase())
            .or_default()
            .push(idx);
        self.by_action
            .entry(entry.action.clone())
            .or_default()
            .push(idx);
        self.by_resource_kind
            .entry(entry.resource_kind.to_ascii_lowercase())
            .or_default()
            .push(idx);
        self.by_resource_id
            .entry(entry.resource_id.to_ascii_lowercase())
            .or_default()
            .push(idx);
        self.by_occurred_at
            .entry(entry.occurred_at)
            .or_default()
            .push(idx);
        self.entries.push(entry);
    }

    #[cfg(test)]
    fn tamper_action(&mut self, index: usize, new_action: &str) {
        let Some(entry) = self.entries.get_mut(index) else {
            return;
        };
        let old_action = std::mem::replace(&mut entry.action, new_action.to_owned());
        if old_action != new_action {
            if let Some(positions) = self.by_action.get_mut(&old_action) {
                if let Ok(pos) = positions.binary_search(&index) {
                    positions.remove(pos);
                }
                if positions.is_empty() {
                    self.by_action.remove(&old_action);
                }
            }
            let positions = self.by_action.entry(new_action.to_owned()).or_default();
            if let Err(insert_at) = positions.binary_search(&index) {
                positions.insert(insert_at, index);
            }
        }
        self.checkpoint = AuditVerifyCheckpoint::default();
        self.mutation_epoch = self.mutation_epoch.wrapping_add(1);
    }

    fn update_exact_candidate<'a>(best: &mut Option<Cow<'a, [usize]>>, slice: &'a [usize]) -> bool {
        if slice.is_empty() {
            *best = Some(Cow::Borrowed(&[]));
            return true;
        }
        if best.as_ref().is_none_or(|b| slice.len() < b.len()) {
            *best = Some(Cow::Borrowed(slice));
        }
        false
    }

    fn collect_range_candidates<'a, I>(
        buckets: I,
        limit_exclusive: Option<usize>,
    ) -> Option<Cow<'a, [usize]>>
    where
        I: Iterator<Item = &'a Vec<usize>>,
    {
        let mut single: Option<&'a [usize]> = None;
        let mut collected: Option<Vec<usize>> = None;
        let mut count: usize = 0;

        for positions in buckets {
            if positions.is_empty() {
                continue;
            }
            count = count.saturating_add(positions.len());
            if let Some(max) = limit_exclusive
                && count >= max
            {
                return None;
            }
            if let Some(ref mut vec) = collected {
                vec.extend_from_slice(positions);
            } else if let Some(first) = single.take() {
                let mut vec = Vec::with_capacity(count);
                vec.extend_from_slice(first);
                vec.extend_from_slice(positions);
                collected = Some(vec);
            } else {
                single = Some(positions.as_slice());
            }
        }

        if let Some(mut vec) = collected {
            vec.sort_unstable();
            Some(Cow::Owned(vec))
        } else if let Some(slice) = single {
            Some(Cow::Borrowed(slice))
        } else {
            Some(Cow::Borrowed(&[]))
        }
    }

    /// Return the smallest sorted candidate index list for normalized filter parameters,
    /// or `None` when no filters are active (enabling the O(limit) unfiltered slice fast path).
    fn candidate_indices(&self, params: &AuditListParams) -> Option<Cow<'_, [usize]>> {
        let mut best: Option<Cow<'_, [usize]>> = None;

        if let Some(actor_id) = params.actor_id {
            let slice = self
                .by_actor_id
                .get(&actor_id)
                .map_or(&[][..], Vec::as_slice);
            if Self::update_exact_candidate(&mut best, slice) {
                return best;
            }
        }
        if let Some(ref actor_role) = params.actor_role {
            let key = actor_role.to_ascii_lowercase();
            let slice = self.by_actor_role.get(&key).map_or(&[][..], Vec::as_slice);
            if Self::update_exact_candidate(&mut best, slice) {
                return best;
            }
        }
        if let Some(ref resource_kind) = params.resource_kind {
            let key = resource_kind.to_ascii_lowercase();
            let slice = self
                .by_resource_kind
                .get(&key)
                .map_or(&[][..], Vec::as_slice);
            if Self::update_exact_candidate(&mut best, slice) {
                return best;
            }
        }
        if let Some(ref resource_id) = params.resource_id {
            let key = resource_id.to_ascii_lowercase();
            let slice = self.by_resource_id.get(&key).map_or(&[][..], Vec::as_slice);
            if Self::update_exact_candidate(&mut best, slice) {
                return best;
            }
        }

        if let Some(ref action_prefix) = params.action {
            let buckets = self
                .by_action
                .range::<str, _>((Bound::Included(action_prefix.as_str()), Bound::Unbounded))
                .take_while(|(action, _)| action.starts_with(action_prefix.as_str()))
                .map(|(_, positions)| positions);
            if let Some(candidate) =
                Self::collect_range_candidates(buckets, best.as_ref().map(|b| b.len()))
            {
                if candidate.is_empty() {
                    return Some(candidate);
                }
                best = Some(candidate);
            }
        }

        if params.from.is_some() || params.to.is_some() {
            let lower = params.from.map_or(Bound::Unbounded, Bound::Included);
            let upper = params.to.map_or(Bound::Unbounded, Bound::Included);
            let buckets = self
                .by_occurred_at
                .range((lower, upper))
                .map(|(_, positions)| positions);
            if let Some(candidate) =
                Self::collect_range_candidates(buckets, best.as_ref().map(|b| b.len()))
            {
                best = Some(candidate);
            }
        }

        best
    }
}

struct AuditQueueItem {
    event: AuditEvent,
    reply: oneshot::Sender<Result<AuditEntry>>,
}

struct ReservedAuditSlot<'a> {
    permit: mpsc::Permit<'a, AuditQueueItem>,
}

impl ReservedAuditSlot<'_> {
    /// Synchronously enqueue an audit event onto the pre-reserved FIFO channel slot.
    ///
    /// Intended to be called while holding the state write lock so commit order and audit
    /// sequence order are identical and cancellation after commit cannot drop audit records.
    fn enqueue(self, event: AuditEvent) -> oneshot::Receiver<Result<AuditEntry>> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.permit.send(AuditQueueItem {
            event,
            reply: reply_tx,
        });
        reply_rx
    }
}

async fn await_audit_entry(rx: oneshot::Receiver<Result<AuditEntry>>) -> Result<AuditEntry> {
    rx.await
        .map_err(|_| ServerError::Internal("audit signing worker dropped reply".to_owned()))?
}

async fn sign_and_push_audit_entry(
    audit_log: &Arc<RwLock<AuditLogState>>,
    pqc: &Arc<RwLock<PqcKeyState>>,
    event: AuditEvent,
) -> Result<AuditEntry> {
    let (next_seq, prev_hash) = {
        let log = audit_log
            .read()
            .map_err(|_| ServerError::Internal("audit log lock poisoned".to_owned()))?;
        let next_seq = u64::try_from(log.entries.len())
            .ok()
            .and_then(|n| n.checked_add(1))
            .ok_or_else(|| ServerError::Internal("audit sequence overflow".to_owned()))?;
        let prev_hash = log
            .entries
            .last()
            .map_or_else(|| GENESIS_PREV_HASH.to_owned(), |e| e.entry_hash.clone());
        (next_seq, prev_hash)
    };

    let signing_key = {
        let pqc_guard = pqc
            .read()
            .map_err(|_| ServerError::Internal("PQC keyring lock poisoned".to_owned()))?;
        Arc::clone(&pqc_guard.audit_signing)
    };

    let entry = tokio::task::spawn_blocking(move || {
        build_signed_entry(next_seq, &prev_hash, event, &signing_key)
    })
    .await
    .map_err(|e| ServerError::Internal(format!("audit signing task failed: {e}")))??;

    {
        let mut log = audit_log
            .write()
            .map_err(|_| ServerError::Internal("audit log lock poisoned".to_owned()))?;
        log.push(entry.clone());
    }

    Ok(entry)
}

async fn run_audit_worker(
    mut rx: mpsc::Receiver<AuditQueueItem>,
    audit_log: Arc<RwLock<AuditLogState>>,
    pqc: Arc<RwLock<PqcKeyState>>,
) {
    while let Some(item) = rx.recv().await {
        let result = sign_and_push_audit_entry(&audit_log, &pqc, item.event).await;
        // Ignore send errors: caller future may have been cancelled after state commit.
        let _ = item.reply.send(result);
    }
}

#[cfg(test)]
type AuditVerifyBlockingGate = (Arc<std::sync::Barrier>, Arc<std::sync::Barrier>);

/// Thread-safe in-memory implementation of [`MetadataStore`].
#[derive(Clone)]
pub struct InMemoryStore {
    inner: Arc<RwLock<StoreInner>>,
    pqc: Arc<RwLock<PqcKeyState>>,
    pqc_replay: Arc<StdMutex<PqcReplayState>>,
    pqc_rotate_lock: Arc<AsyncMutex<()>>,
    kek_provider: Arc<dyn KekProvider>,
    audit_log: Arc<RwLock<AuditLogState>>,
    run_logs: Arc<RwLock<BTreeMap<Uuid, RunLogBuffer>>>,
    audit_tx: mpsc::Sender<AuditQueueItem>,
    audit_worker_rx: Arc<StdMutex<Option<mpsc::Receiver<AuditQueueItem>>>>,
    audit_verify_semaphore: Arc<Semaphore>,
    audit_verify_timeout: Duration,
    argon2_limiter: Argon2Limiter,
    pqc_verify_count: Arc<AtomicUsize>,
    token_auth_count: Arc<AtomicUsize>,
    allowed_backup_dir: Option<PathBuf>,
    notification_deliveries: Arc<StdMutex<VecDeque<NotificationDelivery>>>,
    #[cfg(test)]
    audit_verify_blocking_gate: Arc<StdMutex<Option<AuditVerifyBlockingGate>>>,
    #[cfg(test)]
    run_logs_sanitize_blocking_gate: Arc<StdMutex<Option<AuditVerifyBlockingGate>>>,
}

impl Default for InMemoryStore {
    fn default() -> Self {
        Self::new()
    }
}

impl InMemoryStore {
    /// Create a fresh empty store seeded with built-in roles, permissions, entity types, and
    /// NIST FIPS 203 (`ML-KEM-768`) + FIPS 204 (`ML-DSA-65`) keypairs using an ephemeral in-memory
    /// KEK provider.
    ///
    /// For deployments configured with `UNBAK_KEK_FILE`, use [`InMemoryStore::try_from_env`] (or
    /// attach an explicit provider via [`InMemoryStore::with_kek_provider`]) so invalid KEK files
    /// fail closed on startup.
    pub fn new() -> Self {
        Self::with_argon2_limiter(Argon2Limiter::default())
    }

    /// Seed a historical [`Run`] and its partitions into the in-memory store for benchmarks.
    ///
    /// # Errors
    /// Returns [`ServerError::Internal`] if the store lock is poisoned.
    #[doc(hidden)]
    pub fn seed_historical_run_for_bench(&self, run: Run) -> Result<()> {
        let mut guard = self.write()?;
        let mut by_run = BTreeSet::new();
        for part in &run.partitions {
            by_run.insert((part.partition_id.clone(), part.id));
            guard.partitions.insert(part.id, part.clone());
        }
        guard.partitions_by_run.insert(run.id, by_run);
        guard.insert_run(run);
        Ok(())
    }

    /// Create a fresh empty store resolving the ADR 0008 [`KekProvider`] from `UNBAK_KEK_FILE`.
    ///
    /// Falls back to an ephemeral in-memory KEK provider only when `UNBAK_KEK_FILE` is unset or
    /// empty/whitespace-only. Any other error (such as insecure Unix file permissions, missing
    /// file, or malformed key material) fails closed.
    ///
    /// # Errors
    /// Returns any non-[`KeyError::MissingEnvVar`] error from [`FileKekProvider::from_env`],
    /// including [`KeyError::InsecurePermissions`], [`KeyError::InvalidKeyFile`],
    /// [`KeyError::InvalidKekLength`], and [`KeyError::Io`].
    pub fn try_from_env() -> unbak_keys::Result<Self> {
        let kek_provider = try_default_kek_provider()?;
        Ok(Self::with_limits_and_kek(
            Argon2Limiter::default(),
            MAX_CONCURRENT_AUDIT_VERIFICATIONS,
            AUDIT_VERIFY_ACQUIRE_TIMEOUT,
            kek_provider,
        ))
    }

    /// Create a fresh empty store using an explicit per-instance [`Argon2Limiter`] and an
    /// ephemeral in-memory KEK provider.
    pub fn with_argon2_limiter(argon2_limiter: Argon2Limiter) -> Self {
        Self::with_limits_and_kek(
            argon2_limiter,
            MAX_CONCURRENT_AUDIT_VERIFICATIONS,
            AUDIT_VERIFY_ACQUIRE_TIMEOUT,
            Arc::new(EphemeralKekProvider::new()),
        )
    }

    fn with_limits_and_kek(
        argon2_limiter: Argon2Limiter,
        max_concurrent: usize,
        timeout: Duration,
        kek_provider: Arc<dyn KekProvider>,
    ) -> Self {
        let (audit_tx, audit_rx) = mpsc::channel(AUDIT_QUEUE_CAPACITY);
        let store = Self {
            inner: Arc::new(RwLock::new(StoreInner::new())),
            pqc: Arc::new(RwLock::new(PqcKeyState::initialize())),
            pqc_replay: Arc::new(StdMutex::new(PqcReplayState::new())),
            pqc_rotate_lock: Arc::new(AsyncMutex::new(())),
            kek_provider,
            audit_log: Arc::new(RwLock::new(AuditLogState::default())),
            run_logs: Arc::new(RwLock::new(BTreeMap::new())),
            audit_tx,
            audit_worker_rx: Arc::new(StdMutex::new(Some(audit_rx))),
            audit_verify_semaphore: Arc::new(Semaphore::new(max_concurrent)),
            audit_verify_timeout: timeout,
            argon2_limiter,
            pqc_verify_count: Arc::new(AtomicUsize::new(0)),
            token_auth_count: Arc::new(AtomicUsize::new(0)),
            allowed_backup_dir: None,
            notification_deliveries: Arc::new(StdMutex::new(VecDeque::new())),
            #[cfg(test)]
            audit_verify_blocking_gate: Arc::new(StdMutex::new(None)),
            #[cfg(test)]
            run_logs_sanitize_blocking_gate: Arc::new(StdMutex::new(None)),
        };
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            store.spawn_audit_worker_on(&handle);
        }
        store
    }

    /// Override the [`KekProvider`] used for ADR 0008 envelope encryption of secrets.
    #[must_use]
    pub fn with_kek_provider(mut self, kek_provider: Arc<dyn KekProvider>) -> Self {
        self.kek_provider = kek_provider;
        self
    }

    /// Configure an explicit allowed backup directory prefix for absolute `mssql-bak` paths.
    #[must_use]
    pub fn with_allowed_backup_dir(mut self, dir: PathBuf) -> Self {
        self.allowed_backup_dir = Some(dir);
        self
    }

    /// Test helper: unwrap a stored ADR 0008 envelope secret using the store's [`KekProvider`].
    #[cfg(test)]
    pub(crate) async fn unwrap_secret_for_test(&self, secret_id: Uuid) -> Result<SecretBytes> {
        let wrapped = {
            let guard = self.read()?;
            let stored = guard.secrets.get(&secret_id).ok_or(ServerError::NotFound {
                resource: "secret",
                id: secret_id.to_string(),
            })?;
            match &stored.material {
                StoredSecretMaterial::Envelope(w) => w.expose_secret().clone(),
                StoredSecretMaterial::PreWrapped { .. } => {
                    return Err(ServerError::Validation(
                        "secret was uploaded pre-wrapped without server-managed envelope metadata"
                            .to_owned(),
                    ));
                }
            }
        };
        let cipher = EnvelopeCipher::new(Arc::clone(&self.kek_provider));
        cipher.unwrap_secret(&wrapped).await.map_err(map_key_error)
    }

    /// Test helper: create a store with custom audit verification concurrency limits.
    #[cfg(test)]
    pub(crate) fn with_audit_verify_limits_for_test(
        max_concurrent: usize,
        timeout: Duration,
    ) -> Self {
        Self::with_limits_and_kek(
            Argon2Limiter::default(),
            max_concurrent,
            timeout,
            Arc::new(EphemeralKekProvider::new()),
        )
    }

    /// Test helper: install `(entered, release)` barriers executed inside the
    /// `spawn_blocking` audit verification closure to deterministically test
    /// cancellation safety while verification is in flight.
    #[cfg(test)]
    pub(crate) fn set_audit_verify_blocking_gate_for_test(
        &self,
        gate: Option<AuditVerifyBlockingGate>,
    ) {
        if let Ok(mut slot) = self.audit_verify_blocking_gate.lock() {
            *slot = gate;
        }
    }

    /// Test helper: install `(entered, release)` barriers executed during the lock-free
    /// batch sanitization phase of `push_partition_logs` to deterministically verify
    /// that neither `StoreInner` nor `run_logs` locks are held while sanitizing.
    #[cfg(test)]
    pub(crate) fn set_run_logs_sanitize_blocking_gate_for_test(
        &self,
        gate: Option<AuditVerifyBlockingGate>,
    ) {
        if let Ok(mut slot) = self.run_logs_sanitize_blocking_gate.lock() {
            *slot = gate;
        }
    }

    fn spawn_audit_worker_on(&self, handle: &tokio::runtime::Handle) {
        if let Ok(mut rx_slot) = self.audit_worker_rx.lock()
            && let Some(rx) = rx_slot.take()
        {
            let audit_log = Arc::clone(&self.audit_log);
            let pqc = Arc::clone(&self.pqc);
            handle.spawn(run_audit_worker(rx, audit_log, pqc));
        }
    }

    fn ensure_audit_worker_started(&self) -> Result<()> {
        let handle = tokio::runtime::Handle::try_current().map_err(|_| {
            ServerError::Internal("Tokio runtime unavailable for audit worker".to_owned())
        })?;
        self.spawn_audit_worker_on(&handle);
        Ok(())
    }

    /// Override the TTL for single-use PQC credential challenges (defaults to 60 seconds).
    #[must_use]
    pub fn with_pqc_challenge_ttl(self, ttl: SignedDuration) -> Self {
        if let Ok(mut replay) = self.pqc_replay.lock() {
            replay.challenge_ttl = ttl;
        }
        self
    }

    /// Return the number of times [`MetadataStore::verify_pqc_token`] has been invoked on this
    /// store instance (shared across clones).
    pub fn pqc_verify_count(&self) -> usize {
        self.pqc_verify_count.load(Ordering::Relaxed)
    }

    /// Return the number of times [`MetadataStore::authenticate_token`] has been invoked on this
    /// store instance (shared across clones).
    pub fn token_auth_count(&self) -> usize {
        self.token_auth_count.load(Ordering::Relaxed)
    }

    /// Return a cloned handle to this store's per-instance [`Argon2Limiter`] so [`crate::AppState`]
    /// can share the same Argon2id concurrency budget with authenticated admin password hashing.
    pub fn argon2_limiter(&self) -> Argon2Limiter {
        self.argon2_limiter.clone()
    }

    /// Return the built-in and custom entity types registered in this store.
    pub fn entity_types(&self) -> Result<Vec<EntityType>> {
        let guard = self.read()?;
        Ok(guard.entity_types.clone())
    }

    /// Test helper: tamper with an audit entry in-place to verify chain tamper detection.
    #[cfg(test)]
    pub(crate) fn tamper_audit_for_test(&self, index: usize, new_action: &str) {
        if let Ok(mut guard) = self.audit_log.write() {
            guard.tamper_action(index, new_action);
        }
    }

    /// Test helper: directly seed a large dataset of policies, policy versions, pipelines
    /// (with maintained secondary indexes), and a multi-partition run without paying per-record
    /// ML-DSA-65 audit-signing overhead during scale tests.
    #[cfg(test)]
    pub(crate) fn seed_large_notification_scope_fixture(
        &self,
        num_pipelines: usize,
        versions_per_policy: usize,
        run_partitions: u32,
    ) -> (Uuid, Uuid, Uuid, Uuid) {
        use crate::models::{PolicyColumnRule, PolicyDefinition, PolicyTableRule};

        let mut guard = self.write().expect("write lock");
        let now = Timestamp::now();
        let actor_id = Uuid::new_v4();
        let conn_id = Uuid::new_v4();
        let target_conn_id = Uuid::new_v4();
        let sink_id = Uuid::new_v4();

        for (id, name) in [(conn_id, "scale-src"), (target_conn_id, "scale-src-target")] {
            guard.connections.insert(
                id,
                Connection {
                    id,
                    name: name.to_owned(),
                    kind: "mssql-bak".to_owned(),
                    config: json!({}),
                    secret_id: None,
                    created_by: Some(actor_id),
                    created_at: now,
                    latest_snapshot_id: None,
                },
            );
        }
        guard.sinks.insert(
            sink_id,
            SinkRecord {
                id: sink_id,
                name: "scale-dst".to_owned(),
                kind: "clickhouse".to_owned(),
                config: json!({}),
                secret_id: None,
                object_store_url: None,
                created_by: Some(actor_id),
                created_at: now,
            },
        );

        let definition = PolicyDefinition {
            subsetting: None,
            tables: vec![PolicyTableRule {
                schema_name: "dbo".to_owned(),
                table_name: "items".to_owned(),
                mode: crate::models::TableMode::DeIdentify,
                entity_type: None,
                entity_key_column: None,
                columns: vec![PolicyColumnRule {
                    column: "id".to_owned(),
                    classification: Some(ClassificationLabel::Public),
                    action: ColumnAction::Keep,
                    entity_type: None,
                    key_name: None,
                    transform_params: None,
                    preset_id: None,
                }],
                rows: vec![],
            }],
        };

        let mut target_policy_id = Uuid::nil();
        let mut target_pipeline_id = Uuid::nil();
        let mut target_pv = None;

        for i in 0..num_pipelines {
            let env = if i % 2 == 0 {
                PolicyEnvironment::ProdAnalytics
            } else {
                PolicyEnvironment::LowerEnv
            };
            let connection_id = if i == num_pipelines - 1 {
                target_conn_id
            } else {
                conn_id
            };
            let policy_id = Uuid::new_v4();
            let last_version = u32::try_from(versions_per_policy.max(1)).expect("version fits u32");
            guard.policies.insert(
                policy_id,
                Policy {
                    id: policy_id,
                    name: format!("scale-pol-{i}"),
                    description: "scale test".to_owned(),
                    connection_id,
                    sink_id,
                    environment: env,
                    target_mode: TargetMode::Raw,
                    latest_version: last_version,
                    latest_version_state: Some(PolicyVersionState::Approved),
                    latest_approved_version: Some(last_version),
                    created_by: actor_id,
                    created_at: now,
                    archived_at: None,
                    archived_by: None,
                },
            );

            for v in 1..=last_version {
                let pv = PolicyVersion {
                    id: Uuid::new_v4(),
                    policy_id,
                    version: v,
                    state: if v == last_version {
                        PolicyVersionState::Approved
                    } else {
                        PolicyVersionState::Draft
                    },
                    definition: definition.clone(),
                    definition_hash: format!("hash-{i}-{v}"),
                    author_id: actor_id,
                    author_username: None,
                    author_display_name: None,
                    created_at: now,
                    submitted_at: (v == last_version).then_some(now),
                    finalized_at: (v == last_version).then_some(now),
                };
                if i == num_pipelines - 1 && v == last_version {
                    target_pv = Some(pv.clone());
                }
                guard.policy_versions.insert((policy_id, v), pv);
            }

            let pipeline = Pipeline {
                id: Uuid::new_v4(),
                name: format!("scale-pipe-{i}"),
                connection_id,
                sink_id,
                policy_id,
                policy_version: last_version,
                target_mode: TargetMode::Raw,
                drift_policy: DriftPolicy::Warn,
                schedule_cron: None,
                schedule_timezone: None,
                schedule_enabled: false,
                next_run_at: None,
                last_scheduled_at: None,
                consecutive_failures: 0,
                first_failure_at: None,
                failure_warning_sent_at: None,
                auto_disabled_at: None,
                auto_disable_reason: None,
                failure_warning_count: Some(DEFAULT_FAILURE_WARNING_COUNT),
                failure_warning_window_hours: DEFAULT_FAILURE_WARNING_WINDOW_HOURS,
                failure_auto_disable_count: Some(DEFAULT_FAILURE_AUTO_DISABLE_COUNT),
                failure_auto_disable_window_hours: DEFAULT_FAILURE_AUTO_DISABLE_WINDOW_HOURS,
                created_by: actor_id,
                created_at: now,
            };
            guard.index_pipeline(&pipeline);
            guard.pipelines.insert(pipeline.id, pipeline.clone());

            if i == num_pipelines - 1 {
                target_policy_id = policy_id;
                target_pipeline_id = pipeline.id;
            }
        }

        let run_id = Uuid::new_v4();
        let pv = target_pv.expect("target policy version");
        let planned = guard
            .plan_and_index_run_partitions(run_id, "mssql-bak", &pv, run_partitions)
            .expect("plan partitions");
        let partitions_total = u32::try_from(planned.partitions.len()).unwrap_or(u32::MAX);
        guard.insert_run(Run {
            id: run_id,
            pipeline_id: Some(target_pipeline_id),
            pipeline_name: Some(format!("scale-pipe-{}", num_pipelines - 1)),
            snapshot_id: None,
            policy_version_id: pv.id,
            status: RunStatus::Running,
            read_mode: planned.read_mode,
            stage_id: Some(format!("stage_{}", run_id.simple())),
            commit_id: None,
            key_versions: planned.key_versions,
            rows_in: 0,
            rows_out: 0,
            bytes_written: 0,
            triggered_by: actor_id,
            started_at: now,
            finished_at: None,
            partitions_total,
            partitions_completed: 0,
            partitions: Vec::new(),
        });

        (target_conn_id, target_policy_id, target_pipeline_id, run_id)
    }

    async fn acquire_audit_verify_permit(&self) -> Result<OwnedSemaphorePermit> {
        match tokio::time::timeout(
            self.audit_verify_timeout,
            self.audit_verify_semaphore.clone().acquire_owned(),
        )
        .await
        {
            Ok(Ok(permit)) => Ok(permit),
            Ok(Err(_)) => Err(ServerError::Internal(
                "audit verification semaphore closed".to_owned(),
            )),
            Err(_) => Err(ServerError::TooManyRequests(
                "audit verification concurrency limit reached; retry shortly".to_owned(),
            )),
        }
    }

    fn read(&self) -> Result<RwLockReadGuard<'_, StoreInner>> {
        self.inner
            .read()
            .map_err(|_| ServerError::Internal("metadata store lock poisoned".to_owned()))
    }

    fn write(&self) -> Result<RwLockWriteGuard<'_, StoreInner>> {
        self.inner
            .write()
            .map_err(|_| ServerError::Internal("metadata store lock poisoned".to_owned()))
    }

    fn pqc_read(&self) -> Result<RwLockReadGuard<'_, PqcKeyState>> {
        self.pqc
            .read()
            .map_err(|_| ServerError::Internal("PQC keyring lock poisoned".to_owned()))
    }

    fn pqc_write(&self) -> Result<RwLockWriteGuard<'_, PqcKeyState>> {
        self.pqc
            .write()
            .map_err(|_| ServerError::Internal("PQC keyring lock poisoned".to_owned()))
    }

    fn audit_read(&self) -> Result<RwLockReadGuard<'_, AuditLogState>> {
        self.audit_log
            .read()
            .map_err(|_| ServerError::Internal("audit log lock poisoned".to_owned()))
    }

    fn audit_write(&self) -> Result<RwLockWriteGuard<'_, AuditLogState>> {
        self.audit_log
            .write()
            .map_err(|_| ServerError::Internal("audit log lock poisoned".to_owned()))
    }

    fn run_logs_read(&self) -> Result<RwLockReadGuard<'_, BTreeMap<Uuid, RunLogBuffer>>> {
        self.run_logs
            .read()
            .map_err(|_| ServerError::Internal("run logs lock poisoned".to_owned()))
    }

    fn run_logs_write(&self) -> Result<RwLockWriteGuard<'_, BTreeMap<Uuid, RunLogBuffer>>> {
        self.run_logs
            .write()
            .map_err(|_| ServerError::Internal("run logs lock poisoned".to_owned()))
    }

    async fn reserve_audit_slot(&self) -> Result<ReservedAuditSlot<'_>> {
        self.ensure_audit_worker_started()?;
        let permit = self
            .audit_tx
            .reserve()
            .await
            .map_err(|_| ServerError::Internal("audit signing worker stopped".to_owned()))?;
        Ok(ReservedAuditSlot { permit })
    }

    /// Enqueue an audit event onto the bounded FIFO signing worker and await its committed entry.
    async fn append_audit_event(&self, event: AuditEvent) -> Result<AuditEntry> {
        let audit_permit = self.reserve_audit_slot().await?;
        let audit_rx = audit_permit.enqueue(event);
        await_audit_entry(audit_rx).await
    }

    async fn audited_write_optional<T, F>(&self, mutate: F) -> Result<T>
    where
        F: FnOnce(&mut StoreInner) -> Result<(T, Option<AuditEvent>)>,
    {
        let audit_permit = self.reserve_audit_slot().await?;
        let (result, audit_rx) = {
            let mut guard = self.write()?;
            let (result, audit_event) = mutate(&mut guard)?;
            let audit_rx = audit_event.map(|event| audit_permit.enqueue(event));
            (result, audit_rx)
        };
        if let Some(audit_rx) = audit_rx {
            await_audit_entry(audit_rx).await?;
        }
        Ok(result)
    }

    async fn audited_write<T, F>(&self, mutate: F) -> Result<T>
    where
        F: FnOnce(&mut StoreInner) -> Result<(T, AuditEvent)>,
    {
        self.audited_write_optional(|guard| {
            let (result, event) = mutate(guard)?;
            Ok((result, Some(event)))
        })
        .await
    }

    async fn transition_probe_job_terminal(
        &self,
        actor: &AuthUser,
        job_id: Uuid,
        worker_id: &str,
        steps: Vec<ProbeStepResult>,
        total_latency_ms: u64,
        outcome: ProbeTerminalOutcome,
    ) -> Result<ProbeJob> {
        let worker_id = validate_probe_worker_id(worker_id)?.to_owned();
        let outcome = match outcome {
            ProbeTerminalOutcome::Completed => ProbeTerminalOutcome::Completed,
            ProbeTerminalOutcome::Failed { error_detail } => ProbeTerminalOutcome::Failed {
                error_detail: sanitize_probe_error_detail(&error_detail),
            },
        };
        let mut sanitized_steps = sanitize_probe_steps(steps);
        let target_status = match outcome {
            ProbeTerminalOutcome::Completed => ProbeJobStatus::Completed,
            ProbeTerminalOutcome::Failed { .. } => ProbeJobStatus::Failed,
        };

        self.audited_write_optional(|guard| {
            if let Some(entry) = guard.probe_jobs.get(&job_id)
                && entry.job.status == target_status
                && entry.job.lease_owner.as_deref() == Some(worker_id.as_str())
            {
                return Ok((entry.job.clone(), None));
            }

            let (old_exp, created_at, job) = {
                let entry = guard.leased_probe_job_mut(job_id, &worker_id)?;
                let old_exp = entry.job.lease_expires_at;
                let created_at = entry.job.created_at;
                if let ProbeTerminalOutcome::Failed { ref error_detail } = outcome
                    && !sanitized_steps
                        .iter()
                        .any(|s| s.status == ProbeStepStatus::Fatal)
                {
                    sanitized_steps.push(ProbeStepResult {
                        name: "Worker verification".to_owned(),
                        status: ProbeStepStatus::Fatal,
                        message: error_detail.clone(),
                        hint: Some(
                            "Inspect worker connectivity, TLS certificates, and Secret Key configuration, then retry on worker."
                                .to_owned(),
                        ),
                        latency_ms: Some(total_latency_ms),
                    });
                }
                let response = crate::probes::finalize_response_with_meta(
                    sanitized_steps.clone(),
                    total_latency_ms,
                    Some(job_id),
                    Some(worker_id.clone()),
                );
                entry.job.status = target_status;
                entry.job.lease_expires_at = None;
                entry.job.steps = sanitized_steps;
                entry.job.result = Some(response);
                if let ProbeTerminalOutcome::Failed { ref error_detail } = outcome {
                    entry.job.error_detail = Some(error_detail.clone());
                }
                entry.job.finished_at = Some(Timestamp::now());
                (old_exp, created_at, entry.job.clone())
            };

            guard.pending_probe_jobs.remove(&(created_at, job_id));
            if let Some(exp) = old_exp {
                guard.probe_lease_expiries.remove(&(exp, job_id));
            }
            guard.terminal_probe_jobs.insert((created_at, job_id));
            guard.evict_terminal_probe_jobs();

            let audit_event = match outcome {
                ProbeTerminalOutcome::Completed => {
                    let status_label = job
                        .result
                        .as_ref()
                        .map(|r| match r.status {
                            ProbeStepStatus::Pass => "pass",
                            ProbeStepStatus::Warning | ProbeStepStatus::Skipped => "warning",
                            ProbeStepStatus::Fatal => "fatal",
                        })
                        .unwrap_or("unknown");
                    AuditEvent {
                        actor_id: Some(actor.id()),
                        actor_role: actor.primary_role_label(),
                        action: "probe.complete".to_owned(),
                        resource_kind: "probe_job".to_owned(),
                        resource_id: job.id.to_string(),
                        metadata: json!({
                            "connector_kind": job.connector_kind,
                            "target_id": job.target_id,
                            "worker_id": worker_id,
                            "status": status_label,
                        }),
                    }
                }
                ProbeTerminalOutcome::Failed { error_detail } => AuditEvent {
                    actor_id: Some(actor.id()),
                    actor_role: actor.primary_role_label(),
                    action: "probe.fail".to_owned(),
                    resource_kind: "probe_job".to_owned(),
                    resource_id: job.id.to_string(),
                    metadata: json!({
                        "connector_kind": job.connector_kind,
                        "target_id": job.target_id,
                        "worker_id": worker_id,
                        "error_detail": error_detail,
                    }),
                },
            };
            Ok((job, Some(audit_event)))
        })
        .await
    }
}

fn clamp_lease_ttl(requested: Option<i64>) -> i64 {
    requested
        .unwrap_or(DEFAULT_LEASE_TTL_SECS)
        .clamp(MIN_LEASE_TTL_SECS, MAX_LEASE_TTL_SECS)
}

struct PlannedPartition {
    partition_id: String,
    schema_name: String,
    table_name: String,
    spec: serde_json::Value,
}

fn plan_deterministic_partitions(
    source_kind: &str,
    policy_version: &PolicyVersion,
    partition_count: u32,
) -> Result<(PlannedReadMode, Vec<PlannedPartition>)> {
    let count = partition_count.clamp(1, 1024);
    let mode = if policy_version.definition.tables.len() <= 3 {
        PlannedReadMode::Selective
    } else {
        PlannedReadMode::Streaming
    };

    let mut out = Vec::new();
    for table in &policy_version.definition.tables {
        let col_names: Vec<String> = table
            .columns
            .iter()
            .filter(|c| c.action != ColumnAction::Drop)
            .map(|c| c.column.clone())
            .collect();
        if col_names.is_empty() {
            return Err(ServerError::Validation(format!(
                "table `{}.{}` has no non-dropped columns to emit",
                table.schema_name, table.table_name
            )));
        }

        let table_id = TableId::new(table.schema_name.clone(), table.table_name.clone());
        let projection = Projection::for_table(&table_id, col_names)
            .map_err(|e| ServerError::Validation(e.to_string()))?;
        let selection = Selection::new(table_id, projection);

        for ordinal in 0..u64::from(count) {
            let start = ordinal.saturating_mul(1000);
            let end = start.saturating_add(1000);
            let spec = PartitionSpec::Range {
                ordinal,
                start_offset: start,
                end_offset: end,
            };
            let pid = PartitionId::compute(source_kind, &selection, &spec).to_hex();
            let spec_json = json!({
                "kind": "range",
                "ordinal": ordinal,
                "start_offset": start,
                "end_offset": end
            });
            out.push(PlannedPartition {
                partition_id: pid,
                schema_name: table.schema_name.clone(),
                table_name: table.table_name.clone(),
                spec: spec_json,
            });
        }
    }

    Ok((mode, out))
}

impl InMemoryStore {
    #[allow(clippy::too_many_lines)]
    async fn complete_discovery_job_inner<F, Fut>(
        &self,
        actor: &AuthUser,
        job_id: Uuid,
        req: CompleteDiscoveryJobRequest,
        after_precompute_hook: F,
    ) -> Result<CompleteDiscoveryJobResponse>
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = ()>,
    {
        if req.worker_id.trim().is_empty() || req.snapshot_key.trim().is_empty() {
            return Err(ServerError::Validation(
                "worker_id and snapshot_key must be non-empty".to_owned(),
            ));
        }

        // Phase 1: Under a brief read lock, check idempotency/lease/uniqueness and capture
        // O(1) Arc handle to previous catalog tables + active policy snapshots so drift
        // computation can run without holding the global write lock.
        let (connection_id, precompute_inputs) = {
            let guard = self.read()?;
            let job = guard
                .discovery_jobs
                .get(&job_id)
                .ok_or(ServerError::NotFound {
                    resource: "discovery_job",
                    id: job_id.to_string(),
                })?;

            // Support idempotent completion retries from the same worker for the same snapshot key.
            if job.status == DiscoveryJobStatus::Completed
                && job.lease_owner.as_deref() == Some(req.worker_id.as_str())
                && let Some(existing_snap_id) = job.snapshot_id
                && let Some(existing_snap) = guard.snapshots.get(&existing_snap_id)
                && existing_snap.snapshot_key == req.snapshot_key
            {
                let (existing_total, existing_breaking) =
                    guard.count_snapshot_schema_changes(existing_snap_id);
                return Ok(CompleteDiscoveryJobResponse {
                    job: job.clone(),
                    snapshot: existing_snap.clone(),
                    schema_changes_detected: existing_total,
                    breaking_changes_detected: existing_breaking,
                    idempotent_retry: true,
                });
            }

            if job.status != DiscoveryJobStatus::Leased
                || job.lease_owner.as_deref() != Some(req.worker_id.as_str())
            {
                return Err(ServerError::Conflict(
                    "discovery job lease is not owned by this worker".to_owned(),
                ));
            }
            let connection_id = job.connection_id;

            if !guard.connections.contains_key(&connection_id) {
                return Err(ServerError::NotFound {
                    resource: "connection",
                    id: connection_id.to_string(),
                });
            }

            // Enforce PostgreSQL `UNIQUE (connection_id, snapshot_key)` early before doing work.
            if guard
                .snapshot_keys_by_connection
                .contains_key(&(connection_id, req.snapshot_key.clone()))
            {
                return Err(ServerError::Conflict(format!(
                    "snapshot `{}` is already registered for connection `{connection_id}`",
                    req.snapshot_key
                )));
            }

            let previous_snapshot_id = guard.latest_snapshot_id_for_connection(connection_id);
            let precompute_inputs = previous_snapshot_id.map(|prev_snap_id| {
                let prev_tables = guard
                    .catalog_tables
                    .get(&prev_snap_id)
                    .map(Arc::clone)
                    .unwrap_or_else(|| Arc::new(Vec::new()));
                let owned_policies: Vec<(Policy, PolicyVersion)> = guard
                    .policies
                    .values()
                    .filter(|p| p.connection_id == connection_id && p.archived_at.is_none())
                    .filter_map(|p| {
                        guard
                            .policy_versions
                            .range((p.id, 0)..=(p.id, u32::MAX))
                            .rev()
                            .find(|(_, pv)| pv.state == PolicyVersionState::Approved)
                            .map(|(_, pv)| (p.clone(), pv.clone()))
                    })
                    .collect();
                let policy_fingerprint: Vec<(Uuid, u32, String)> = owned_policies
                    .iter()
                    .map(|(p, pv)| (p.id, pv.version, p.name.clone()))
                    .collect();
                (
                    prev_snap_id,
                    prev_tables,
                    owned_policies,
                    policy_fingerprint,
                )
            });

            (connection_id, precompute_inputs)
        };

        // Unlocked phase: prepare column lookup map, snapshot hash, and compute schema drift
        // without holding any store lock.
        let new_tables = Arc::new(req.tables);
        let mut column_ids: HashMap<(String, String), Uuid> = HashMap::new();
        for table in new_tables.iter() {
            let table_ref = format!("{}.{}", table.schema_name, table.table_name);
            for col in &table.columns {
                column_ids.insert((table_ref.clone(), col.name.clone()), col.id);
            }
        }
        let tables_discovered = u32::try_from(new_tables.len()).unwrap_or(u32::MAX);

        let snapshot_id = Uuid::new_v4();
        let precompute_ts = Timestamp::now();
        let mut snap_hasher = Sha256::new();
        snap_hasher.update(connection_id.as_bytes());
        snap_hasher.update(req.snapshot_key.as_bytes());
        let content_hash = hex::encode(snap_hasher.finalize());

        let precomputed_prev_snapshot_id = precompute_inputs.as_ref().map(|(id, _, _, _)| *id);
        let precomputed_policy_fingerprint: Vec<(Uuid, u32, String)> = precompute_inputs
            .as_ref()
            .map(|(_, _, _, fp)| fp.clone())
            .unwrap_or_default();
        let precomputed_drift: Vec<SchemaChange> =
            if let Some((prev_snap_id, ref prev_tables, ref owned_policies, _)) = precompute_inputs
            {
                let active_policies: Vec<ActivePolicyContext<'_>> = owned_policies
                    .iter()
                    .map(|(p, pv)| ActivePolicyContext {
                        policy: p,
                        version: pv,
                    })
                    .collect();
                compute_schema_drift(
                    connection_id,
                    prev_snap_id,
                    snapshot_id,
                    prev_tables,
                    &new_tables,
                    &active_policies,
                    precompute_ts,
                )
            } else {
                Vec::new()
            };

        // Hook point used by unit tests to inject concurrent mutations (e.g., policy approval)
        // during the unlocked window before Phase 2 revalidation.
        after_precompute_hook().await;

        // Phase 2: Perform lease verification, idempotency check, revalidation, snapshot +
        // drift + suggestion registration, job completion, and audit enqueue atomically under
        // a single write lock so a losing worker in a lease-expiry race can never persist
        // orphaned snapshots, drift records, or suggestions.
        self.audited_write_optional(|guard| {
            let connection_id = {
                let job = guard
                    .discovery_jobs
                    .get(&job_id)
                    .ok_or(ServerError::NotFound {
                        resource: "discovery_job",
                        id: job_id.to_string(),
                    })?;

                // Re-check idempotent completion retries from the same worker for the same snapshot key.
                if job.status == DiscoveryJobStatus::Completed
                    && job.lease_owner.as_deref() == Some(req.worker_id.as_str())
                    && let Some(existing_snap_id) = job.snapshot_id
                    && let Some(existing_snap) = guard.snapshots.get(&existing_snap_id)
                    && existing_snap.snapshot_key == req.snapshot_key
                {
                    let (existing_total, existing_breaking) =
                        guard.count_snapshot_schema_changes(existing_snap_id);
                    return Ok((
                        CompleteDiscoveryJobResponse {
                            job: job.clone(),
                            snapshot: existing_snap.clone(),
                            schema_changes_detected: existing_total,
                            breaking_changes_detected: existing_breaking,
                            idempotent_retry: true,
                        },
                        None,
                    ));
                }

                if job.status != DiscoveryJobStatus::Leased
                    || job.lease_owner.as_deref() != Some(req.worker_id.as_str())
                {
                    return Err(ServerError::Conflict(
                        "discovery job lease is not owned by this worker".to_owned(),
                    ));
                }
                job.connection_id
            };

            if !guard.connections.contains_key(&connection_id) {
                return Err(ServerError::NotFound {
                    resource: "connection",
                    id: connection_id.to_string(),
                });
            }

            // Enforce PostgreSQL `UNIQUE (connection_id, snapshot_key)` before mutating any state.
            if guard
                .snapshot_keys_by_connection
                .contains_key(&(connection_id, req.snapshot_key.clone()))
            {
                return Err(ServerError::Conflict(format!(
                    "snapshot `{}` is already registered for connection `{connection_id}`",
                    req.snapshot_key
                )));
            }

            let now = Timestamp::now();
            // Revalidate previous snapshot and active approved policy versions before committing.
            let current_previous_snapshot_id =
                guard.latest_snapshot_id_for_connection(connection_id);
            let inputs_unchanged = current_previous_snapshot_id == precomputed_prev_snapshot_id
                && (current_previous_snapshot_id.is_none()
                    || guard.active_policy_fingerprint(connection_id)
                        == precomputed_policy_fingerprint);

            let detected = if inputs_unchanged {
                let mut changes = precomputed_drift;
                for change in &mut changes {
                    change.detected_at = now;
                }
                changes
            } else if let Some(prev_snap_id) = current_previous_snapshot_id {
                let empty_tables: Vec<CatalogTableDto> = Vec::new();
                let prev_tables: &[CatalogTableDto] = guard
                    .catalog_tables
                    .get(&prev_snap_id)
                    .map_or(&empty_tables, |t| t.as_slice());
                let active_policies: Vec<ActivePolicyContext<'_>> = guard
                    .policies
                    .values()
                    .filter(|p| p.connection_id == connection_id && p.archived_at.is_none())
                    .filter_map(|p| {
                        guard
                            .policy_versions
                            .range((p.id, 0)..=(p.id, u32::MAX))
                            .rev()
                            .find(|(_, pv)| pv.state == PolicyVersionState::Approved)
                            .map(|(_, pv)| ActivePolicyContext {
                                policy: p,
                                version: pv,
                            })
                    })
                    .collect();
                compute_schema_drift(
                    connection_id,
                    prev_snap_id,
                    snapshot_id,
                    prev_tables,
                    &new_tables,
                    &active_policies,
                    now,
                )
            } else {
                Vec::new()
            };

            let snapshot = SourceSnapshot {
                id: snapshot_id,
                connection_id,
                snapshot_key: req.snapshot_key,
                database_name: req.database_name,
                backup_lsn: req.backup_lsn,
                content_hash: Some(content_hash),
                discovered_at: now,
            };
            guard.insert_snapshot(snapshot.clone());
            guard.index_snapshot_catalog(&snapshot, &new_tables);
            guard.catalog_tables.insert(snapshot.id, new_tables);

            let mut schema_changes_detected = 0u32;
            let mut breaking_changes_detected = 0u32;
            for change in detected {
                schema_changes_detected = schema_changes_detected.saturating_add(1);
                if change.severity == SchemaChangeSeverity::Breaking {
                    breaking_changes_detected = breaking_changes_detected.saturating_add(1);
                }
                guard.insert_schema_change(change);
            }

            let mut suggestions_registered = 0u32;
            for reported in req.suggestions {
                let Some(&column_id) =
                    column_ids.get(&(reported.table_ref.clone(), reported.column_name.clone()))
                else {
                    continue;
                };
                let suggestion_id = Uuid::new_v4();
                let mut hasher = Sha256::new();
                hasher.update(snapshot.id.as_bytes());
                hasher.update(column_id.as_bytes());
                hasher.update(reported.detector.as_bytes());
                hasher.update(reported.suggested_label.as_str().as_bytes());
                let evidence_hash = hex::encode(hasher.finalize());

                let record = ClassificationSuggestion {
                    id: suggestion_id,
                    snapshot_id: snapshot.id,
                    column_id,
                    table_ref: reported.table_ref,
                    column_name: reported.column_name,
                    suggested_label: reported.suggested_label,
                    recommended_action: unbak_classify::recommended_v1_action(
                        reported.suggested_label,
                    )
                    .to_owned(),
                    detector: reported.detector,
                    score: reported.score.clamp(0.0, 1.0),
                    match_rate: reported.match_rate.map(|r| r.clamp(0.0, 1.0)),
                    evidence_hash,
                    masked_samples: reported.masked_samples,
                    status: SuggestionStatus::Pending,
                    approved_classification: None,
                };
                guard.insert_suggestion(record, Sensitive::new(Zeroizing::new(Vec::new())));
                suggestions_registered = suggestions_registered.saturating_add(1);
            }

            let (old_exp, created_at, job) = {
                let job = guard
                    .discovery_jobs
                    .get_mut(&job_id)
                    .ok_or(ServerError::NotFound {
                        resource: "discovery_job",
                        id: job_id.to_string(),
                    })?;
                let old_exp = job.lease_expires_at;
                let created_at = job.created_at;
                job.status = DiscoveryJobStatus::Completed;
                job.lease_expires_at = None;
                job.snapshot_id = Some(snapshot.id);
                job.tables_discovered = tables_discovered;
                job.suggestions_registered = suggestions_registered;
                job.error_detail = None;
                job.finished_at = Some(now);
                (old_exp, created_at, job.clone())
            };
            guard.mark_discovery_job_terminal(job_id, connection_id, created_at, old_exp);

            let audit_event = AuditEvent {
                actor_id: Some(actor.id()),
                actor_role: actor.primary_role_label(),
                action: "discovery.complete".to_owned(),
                resource_kind: "discovery_job".to_owned(),
                resource_id: job.id.to_string(),
                metadata: json!({
                    "connection_id": connection_id,
                    "snapshot_id": snapshot.id,
                    "snapshot_key": snapshot.snapshot_key,
                    "worker_id": req.worker_id,
                    "tables_discovered": tables_discovered,
                    "suggestions_registered": suggestions_registered,
                    "schema_changes_detected": schema_changes_detected,
                    "breaking_changes_detected": breaking_changes_detected,
                }),
            };

            Ok((
                CompleteDiscoveryJobResponse {
                    job,
                    snapshot,
                    schema_changes_detected,
                    breaking_changes_detected,
                    idempotent_retry: false,
                },
                Some(audit_event),
            ))
        })
        .await
    }

    fn list_secrets_matching(
        &self,
        predicate: impl Fn(&SecretRef) -> bool,
    ) -> Result<Vec<SecretRef>> {
        let guard = self.read()?;
        let mut secrets: Vec<SecretRef> = guard
            .secrets
            .values()
            .filter(|s| predicate(&s.meta))
            .map(|s| s.meta.clone())
            .collect();
        let mut usage_by_secret = compute_secrets_used_by(&guard, &secrets);
        for meta in &mut secrets {
            meta.used_by = usage_by_secret.remove(&meta.id).unwrap_or_default();
        }
        Ok(secrets)
    }
}

#[async_trait]
impl MetadataStore for InMemoryStore {
    fn allowed_backup_dir(&self) -> Option<&std::path::Path> {
        self.allowed_backup_dir.as_deref()
    }

    async fn create_user(&self, user: NewUser) -> Result<UserProfile> {
        if user.username.trim().is_empty() {
            return Err(ServerError::Validation(
                "username must not be empty".to_owned(),
            ));
        }
        let mut guard = self.write()?;
        if guard.users.values().any(|u| u.username == user.username) {
            return Err(ServerError::Conflict(format!(
                "username `{}` already exists",
                user.username
            )));
        }
        let role_names: Vec<String> = user
            .roles
            .into_iter()
            .map(|r| r.as_str().to_owned())
            .collect();
        let stored = StoredUser {
            id: Uuid::new_v4(),
            username: user.username,
            display_name: user.display_name,
            roles: role_names,
            permission_overrides: Vec::new(),
            active: true,
            created_at: Timestamp::now(),
            password_hash: secret_string(user.password_hash),
        };
        let profile = guard.user_profile(&stored);
        guard.users.insert(stored.id, stored);
        Ok(profile)
    }

    async fn authenticate_password(
        &self,
        username: &str,
        password: ZeroizingSecret,
    ) -> Result<UserProfile> {
        let lookup = {
            let guard = self.read()?;
            guard
                .users
                .values()
                .find(|u| u.username == username)
                .map(|found| {
                    (
                        guard.user_profile(found),
                        secret_string(found.password_hash.expose_secret().as_str()),
                    )
                })
        };

        // Always perform Argon2id verification on the blocking pool (using a dummy hash for
        // missing or inactive users) and return a uniform error to prevent user enumeration.
        match lookup {
            Some((profile, hash_copy)) if profile.active => {
                self.argon2_limiter
                    .try_verify_password_async(password, hash_copy)
                    .await?;
                Ok(profile)
            }
            _ => {
                let dummy = dummy_password_hash_async().await?;
                match self
                    .argon2_limiter
                    .try_verify_password_async(password, dummy)
                    .await
                {
                    Err(err @ ServerError::TooManyRequests(_)) => Err(err),
                    _ => Err(ServerError::Unauthorized("invalid credentials".to_owned())),
                }
            }
        }
    }

    async fn store_token(
        &self,
        user_id: Uuid,
        _name: &str,
        token_hash: [u8; 32],
        expires_at: Timestamp,
    ) -> Result<()> {
        let mut guard = self.write()?;
        if !guard.users.contains_key(&user_id) {
            return Err(ServerError::NotFound {
                resource: "user",
                id: user_id.to_string(),
            });
        }
        guard.insert_token_locked(
            token_hash,
            StoredToken {
                user_id,
                expires_at,
                personal_token_id: None,
            },
        );
        Ok(())
    }

    async fn authenticate_token(&self, token_hash: &[u8; 32]) -> Result<UserProfile> {
        self.token_auth_count.fetch_add(1, Ordering::Relaxed);
        let guard = self.read()?;
        let now = Timestamp::now();
        let key = TokenHashKey(*token_hash);
        let tok = guard
            .tokens_by_hash
            .get(&key)
            .filter(|t| t.expires_at > now)
            .ok_or_else(|| {
                ServerError::Unauthorized("invalid or expired bearer token".to_owned())
            })?;
        guard
            .users
            .get(&tok.user_id)
            .map(|u| guard.user_profile(u))
            .ok_or_else(|| ServerError::Unauthorized("token owner not found".to_owned()))
    }

    async fn list_connections(&self) -> Result<Vec<Connection>> {
        let guard = self.read()?;
        Ok(guard
            .connections
            .values()
            .map(|conn| guard.connection_with_latest_snapshot(conn))
            .collect())
    }

    async fn list_connections_overview(&self) -> Result<Vec<ConnectionOverview>> {
        let now = Timestamp::now();
        {
            let guard = self.read()?;
            if !guard.has_expired_pending_discovery_job(now) {
                return Ok(guard.build_connections_overview());
            }
        }
        let mut guard = self.write()?;
        let _ = guard.reap_expired_pending_discovery_jobs(now);
        Ok(guard.build_connections_overview())
    }

    async fn governance_readiness(&self) -> Result<GovernanceReadiness> {
        let guard = self.read()?;
        Ok(GovernanceReadiness {
            has_connections: !guard.connections.is_empty(),
            has_snapshots: !guard.snapshots.is_empty(),
        })
    }

    async fn get_connection(&self, connection_id: Uuid) -> Result<Connection> {
        let guard = self.read()?;
        guard
            .connections
            .get(&connection_id)
            .map(|conn| guard.connection_with_latest_snapshot(conn))
            .ok_or_else(|| ServerError::NotFound {
                resource: "connection",
                id: connection_id.to_string(),
            })
    }

    async fn create_connection(
        &self,
        actor: &AuthUser,
        req: CreateConnectionRequest,
    ) -> Result<Connection> {
        if req.name.trim().is_empty() || req.kind.trim().is_empty() {
            return Err(ServerError::Validation(
                "connection name and kind must be non-empty".to_owned(),
            ));
        }
        reject_credential_keys_in_config(&req.config)?;
        validate_connection_config(&req.kind, &req.config, self.allowed_backup_dir.as_deref())?;
        self.audited_write(|guard| {
            if guard.connections.values().any(|c| c.name == req.name) {
                return Err(ServerError::Conflict(format!(
                    "connection `{}` already exists",
                    req.name
                )));
            }
            if let Some(secret_id) = req.secret_id {
                let target_binding = extract_secret_target_binding(
                    ProbeJobTargetKind::Connection,
                    &req.kind,
                    None,
                    &req.config,
                );
                validate_credential_secret_reference(
                    guard,
                    actor,
                    secret_id,
                    CredentialSecretRefCheck {
                        target_kind: ProbeJobTargetKind::Connection,
                        connector_kind: &req.kind,
                        target_binding: target_binding.as_ref(),
                        existing_resource: None,
                        existing_secret_id: None,
                        target_changed: false,
                    },
                )?;
                record_secret_target_binding(guard, secret_id, target_binding);
            }
            let conn = Connection {
                id: Uuid::new_v4(),
                name: req.name,
                kind: req.kind,
                config: req.config,
                secret_id: req.secret_id,
                created_by: Some(actor.id()),
                created_at: Timestamp::now(),
                latest_snapshot_id: None,
            };
            guard.connections.insert(conn.id, conn.clone());
            let audit_event = AuditEvent {
                actor_id: Some(actor.id()),
                actor_role: actor.primary_role_label(),
                action: "connection.create".to_owned(),
                resource_kind: "connection".to_owned(),
                resource_id: conn.id.to_string(),
                metadata: json!({"name": conn.name, "kind": conn.kind}),
            };
            Ok((conn, audit_event))
        })
        .await
    }

    async fn update_connection(
        &self,
        actor: &AuthUser,
        connection_id: Uuid,
        req: UpdateConnectionRequest,
    ) -> Result<Connection> {
        if let Some(ref name) = req.name
            && name.trim().is_empty()
        {
            return Err(ServerError::Validation(
                "connection name must be non-empty".to_owned(),
            ));
        }
        if let Some(ref kind) = req.kind
            && kind.trim().is_empty()
        {
            return Err(ServerError::Validation(
                "connection kind must be non-empty".to_owned(),
            ));
        }
        if let Some(ref config) = req.config {
            reject_credential_keys_in_config(config)?;
        }
        self.audited_write(|guard| {
            let existing = guard
                .connections
                .get(&connection_id)
                .cloned()
                .ok_or_else(|| ServerError::NotFound {
                    resource: "connection",
                    id: connection_id.to_string(),
                })?;
            let next_name = req
                .name
                .as_deref()
                .map(str::trim)
                .map(str::to_owned)
                .unwrap_or_else(|| existing.name.clone());
            let next_kind = req
                .kind
                .as_deref()
                .map(str::trim)
                .map(str::to_owned)
                .unwrap_or_else(|| existing.kind.clone());
            let next_config = req.config.unwrap_or_else(|| existing.config.clone());
            validate_connection_config(
                &next_kind,
                &next_config,
                self.allowed_backup_dir.as_deref(),
            )?;
            let next_secret_id = match req.secret_id {
                Some(opt) => opt,
                None => existing.secret_id,
            };
            if guard
                .connections
                .values()
                .any(|c| c.id != connection_id && c.name == next_name)
            {
                return Err(ServerError::Conflict(format!(
                    "connection `{next_name}` already exists"
                )));
            }
            if let Some(secret_id) = next_secret_id {
                let target_changed = target_endpoint_changed(
                    ProbeJobTargetKind::Connection,
                    &existing.kind,
                    None,
                    &existing.config,
                    &next_kind,
                    None,
                    &next_config,
                );
                let target_binding = extract_secret_target_binding(
                    ProbeJobTargetKind::Connection,
                    &next_kind,
                    None,
                    &next_config,
                );
                validate_credential_secret_reference(
                    guard,
                    actor,
                    secret_id,
                    CredentialSecretRefCheck {
                        target_kind: ProbeJobTargetKind::Connection,
                        connector_kind: &next_kind,
                        target_binding: target_binding.as_ref(),
                        existing_resource: Some((ProbeJobTargetKind::Connection, connection_id)),
                        existing_secret_id: existing.secret_id,
                        target_changed,
                    },
                )?;
                record_secret_target_binding(guard, secret_id, target_binding);
            }
            let updated = Connection {
                id: existing.id,
                name: next_name,
                kind: next_kind,
                config: next_config,
                secret_id: next_secret_id,
                created_by: existing.created_by,
                created_at: existing.created_at,
                latest_snapshot_id: None,
            };
            guard.connections.insert(connection_id, updated.clone());
            let hydrated = guard.connection_with_latest_snapshot(&updated);
            let audit_event = AuditEvent {
                actor_id: Some(actor.id()),
                actor_role: actor.primary_role_label(),
                action: "connection.update".to_owned(),
                resource_kind: "connection".to_owned(),
                resource_id: hydrated.id.to_string(),
                metadata: json!({"name": hydrated.name, "kind": hydrated.kind}),
            };
            Ok((hydrated, audit_event))
        })
        .await
    }

    async fn delete_connection(
        &self,
        actor: &AuthUser,
        connection_id: Uuid,
    ) -> Result<DeleteConnectionResponse> {
        self.audited_write(|guard| {
            let existing = guard
                .connections
                .get(&connection_id)
                .cloned()
                .ok_or_else(|| ServerError::NotFound {
                    resource: "connection",
                    id: connection_id.to_string(),
                })?;
            let snapshot_refs = guard
                .snapshots_by_connection
                .get(&connection_id)
                .map_or(0, BTreeSet::len);
            if snapshot_refs > 0 {
                return Err(ServerError::Conflict(format!(
                    "connection `{}` is referenced by {} snapshot(s) and cannot be deleted",
                    existing.name, snapshot_refs
                )));
            }
            let pipeline_refs = guard
                .pipelines
                .values()
                .filter(|p| p.connection_id == connection_id)
                .count();
            if pipeline_refs > 0 {
                return Err(ServerError::Conflict(format!(
                    "connection `{}` is referenced by {} pipeline(s) and cannot be deleted",
                    existing.name, pipeline_refs
                )));
            }
            let policy_refs = guard
                .policies
                .values()
                .filter(|p| p.connection_id == connection_id)
                .count();
            if policy_refs > 0 {
                return Err(ServerError::Conflict(format!(
                    "connection `{}` is referenced by {} policy(ies) and cannot be deleted",
                    existing.name, policy_refs
                )));
            }
            let now = Timestamp::now();
            let _ = guard.reap_expired_pending_discovery_jobs(now);
            if let Some(&active_job_id) = guard.active_discovery_by_connection.get(&connection_id) {
                let active_status = guard
                    .discovery_jobs
                    .get(&active_job_id)
                    .map(|job| (job.status, job.created_at, job.lease_expires_at));
                match active_status {
                    Some((DiscoveryJobStatus::Leased, _, _)) => {
                        return Err(ServerError::Conflict(format!(
                            "connection `{}` has 1 active discovery job(s) and cannot be deleted",
                            existing.name
                        )));
                    }
                    Some((DiscoveryJobStatus::Pending, created_at, old_exp)) => {
                        if let Some(job) = guard.discovery_jobs.get_mut(&active_job_id) {
                            job.status = DiscoveryJobStatus::Cancelled;
                            job.lease_expires_at = None;
                            job.finished_at = Some(now);
                        }
                        guard.mark_discovery_job_terminal(
                            active_job_id,
                            connection_id,
                            created_at,
                            old_exp,
                        );
                    }
                    _ => {
                        guard.active_discovery_by_connection.remove(&connection_id);
                    }
                }
            }
            guard.connections.remove(&connection_id);
            guard.remove_discovery_jobs_for_connection(connection_id);
            guard.remove_schema_changes_for_connection(connection_id);
            let audit_event = AuditEvent {
                actor_id: Some(actor.id()),
                actor_role: actor.primary_role_label(),
                action: "connection.delete".to_owned(),
                resource_kind: "connection".to_owned(),
                resource_id: connection_id.to_string(),
                metadata: json!({"name": existing.name, "kind": existing.kind}),
            };
            Ok((
                DeleteConnectionResponse {
                    connection_id,
                    deleted: true,
                },
                audit_event,
            ))
        })
        .await
    }

    async fn list_sinks(&self) -> Result<Vec<SinkRecord>> {
        let guard = self.read()?;
        Ok(guard.sinks.values().cloned().collect())
    }

    async fn get_sink(&self, sink_id: Uuid) -> Result<SinkRecord> {
        let guard = self.read()?;
        guard
            .sinks
            .get(&sink_id)
            .cloned()
            .ok_or_else(|| ServerError::NotFound {
                resource: "sink",
                id: sink_id.to_string(),
            })
    }

    async fn create_sink(&self, actor: &AuthUser, req: CreateSinkRequest) -> Result<SinkRecord> {
        if req.name.trim().is_empty() || req.kind.trim().is_empty() {
            return Err(ServerError::Validation(
                "sink name and kind must be non-empty".to_owned(),
            ));
        }
        reject_credential_keys_in_config(&req.config)?;
        if let Some(ref url) = req.object_store_url {
            validate_object_store_url(url)?;
        }
        self.audited_write(|guard| {
            if guard.sinks.values().any(|s| s.name == req.name) {
                return Err(ServerError::Conflict(format!(
                    "sink `{}` already exists",
                    req.name
                )));
            }
            if let Some(secret_id) = req.secret_id {
                let target_binding = extract_secret_target_binding(
                    ProbeJobTargetKind::Sink,
                    &req.kind,
                    req.object_store_url.as_deref(),
                    &req.config,
                );
                validate_credential_secret_reference(
                    guard,
                    actor,
                    secret_id,
                    CredentialSecretRefCheck {
                        target_kind: ProbeJobTargetKind::Sink,
                        connector_kind: &req.kind,
                        target_binding: target_binding.as_ref(),
                        existing_resource: None,
                        existing_secret_id: None,
                        target_changed: false,
                    },
                )?;
                record_secret_target_binding(guard, secret_id, target_binding);
            }
            let sink = SinkRecord {
                id: Uuid::new_v4(),
                name: req.name,
                kind: req.kind,
                object_store_url: req.object_store_url,
                config: req.config,
                secret_id: req.secret_id,
                created_by: Some(actor.id()),
                created_at: Timestamp::now(),
            };
            guard.sinks.insert(sink.id, sink.clone());
            let audit_event = AuditEvent {
                actor_id: Some(actor.id()),
                actor_role: actor.primary_role_label(),
                action: "sink.create".to_owned(),
                resource_kind: "sink".to_owned(),
                resource_id: sink.id.to_string(),
                metadata: json!({"name": sink.name, "kind": sink.kind}),
            };
            Ok((sink, audit_event))
        })
        .await
    }

    async fn update_sink(
        &self,
        actor: &AuthUser,
        sink_id: Uuid,
        req: UpdateSinkRequest,
    ) -> Result<SinkRecord> {
        if let Some(ref name) = req.name
            && name.trim().is_empty()
        {
            return Err(ServerError::Validation(
                "sink name must be non-empty".to_owned(),
            ));
        }
        if let Some(ref kind) = req.kind
            && kind.trim().is_empty()
        {
            return Err(ServerError::Validation(
                "sink kind must be non-empty".to_owned(),
            ));
        }
        if let Some(ref config) = req.config {
            reject_credential_keys_in_config(config)?;
        }
        if let Some(Some(ref url)) = req.object_store_url {
            validate_object_store_url(url)?;
        }
        self.audited_write(|guard| {
            let existing =
                guard
                    .sinks
                    .get(&sink_id)
                    .cloned()
                    .ok_or_else(|| ServerError::NotFound {
                        resource: "sink",
                        id: sink_id.to_string(),
                    })?;
            let next_name = req
                .name
                .as_deref()
                .map(str::trim)
                .map(str::to_owned)
                .unwrap_or_else(|| existing.name.clone());
            let next_kind = req
                .kind
                .as_deref()
                .map(str::trim)
                .map(str::to_owned)
                .unwrap_or_else(|| existing.kind.clone());
            let next_object_store_url = match req.object_store_url {
                Some(opt) => opt,
                None => existing.object_store_url.clone(),
            };
            let next_config = req.config.unwrap_or_else(|| existing.config.clone());
            let next_secret_id = match req.secret_id {
                Some(opt) => opt,
                None => existing.secret_id,
            };
            if guard
                .sinks
                .values()
                .any(|s| s.id != sink_id && s.name == next_name)
            {
                return Err(ServerError::Conflict(format!(
                    "sink `{next_name}` already exists"
                )));
            }
            if let Some(secret_id) = next_secret_id {
                let target_changed = target_endpoint_changed(
                    ProbeJobTargetKind::Sink,
                    &existing.kind,
                    existing.object_store_url.as_deref(),
                    &existing.config,
                    &next_kind,
                    next_object_store_url.as_deref(),
                    &next_config,
                );
                let target_binding = extract_secret_target_binding(
                    ProbeJobTargetKind::Sink,
                    &next_kind,
                    next_object_store_url.as_deref(),
                    &next_config,
                );
                validate_credential_secret_reference(
                    guard,
                    actor,
                    secret_id,
                    CredentialSecretRefCheck {
                        target_kind: ProbeJobTargetKind::Sink,
                        connector_kind: &next_kind,
                        target_binding: target_binding.as_ref(),
                        existing_resource: Some((ProbeJobTargetKind::Sink, sink_id)),
                        existing_secret_id: existing.secret_id,
                        target_changed,
                    },
                )?;
                record_secret_target_binding(guard, secret_id, target_binding);
            }
            let updated = SinkRecord {
                id: existing.id,
                name: next_name,
                kind: next_kind,
                object_store_url: next_object_store_url,
                config: next_config,
                secret_id: next_secret_id,
                created_by: existing.created_by,
                created_at: existing.created_at,
            };
            guard.sinks.insert(sink_id, updated.clone());
            let audit_event = AuditEvent {
                actor_id: Some(actor.id()),
                actor_role: actor.primary_role_label(),
                action: "sink.update".to_owned(),
                resource_kind: "sink".to_owned(),
                resource_id: updated.id.to_string(),
                metadata: json!({"name": updated.name, "kind": updated.kind}),
            };
            Ok((updated, audit_event))
        })
        .await
    }

    async fn delete_sink(&self, actor: &AuthUser, sink_id: Uuid) -> Result<DeleteSinkResponse> {
        self.audited_write(|guard| {
            let existing =
                guard
                    .sinks
                    .get(&sink_id)
                    .cloned()
                    .ok_or_else(|| ServerError::NotFound {
                        resource: "sink",
                        id: sink_id.to_string(),
                    })?;
            let pipeline_refs = guard
                .pipelines
                .values()
                .filter(|p| p.sink_id == sink_id)
                .count();
            if pipeline_refs > 0 {
                return Err(ServerError::Conflict(format!(
                    "sink `{}` is referenced by {} pipeline(s) and cannot be deleted",
                    existing.name, pipeline_refs
                )));
            }
            let policy_refs = guard
                .policies
                .values()
                .filter(|p| p.sink_id == sink_id)
                .count();
            if policy_refs > 0 {
                return Err(ServerError::Conflict(format!(
                    "sink `{}` is referenced by {} policy(ies) and cannot be deleted",
                    existing.name, policy_refs
                )));
            }
            guard.sinks.remove(&sink_id);
            let audit_event = AuditEvent {
                actor_id: Some(actor.id()),
                actor_role: actor.primary_role_label(),
                action: "sink.delete".to_owned(),
                resource_kind: "sink".to_owned(),
                resource_id: sink_id.to_string(),
                metadata: json!({"name": existing.name, "kind": existing.kind}),
            };
            Ok((
                DeleteSinkResponse {
                    sink_id,
                    deleted: true,
                },
                audit_event,
            ))
        })
        .await
    }

    async fn active_kek_id(&self) -> Result<String> {
        self.kek_provider
            .active_kek_id()
            .await
            .map_err(map_key_error)
    }

    async fn list_secrets(&self) -> Result<Vec<SecretRef>> {
        self.list_secrets_matching(|_| true)
    }

    async fn list_credential_secrets(&self) -> Result<Vec<SecretRef>> {
        self.list_secrets_matching(|meta| is_allowed_credential_secret_purpose(&meta.purpose))
    }

    async fn get_secret_metadata(&self, secret_id: Uuid) -> Result<Option<SecretRef>> {
        let guard = self.read()?;
        Ok(guard.secrets.get(&secret_id).map(|s| s.meta.clone()))
    }

    async fn create_secret(&self, actor: &AuthUser, req: CreateSecretRequest) -> Result<SecretRef> {
        let name = req.name.trim().to_owned();
        let purpose = req.purpose.trim().to_owned();
        if name.is_empty() || purpose.is_empty() {
            return Err(ServerError::Validation(
                "secret name and purpose must be non-empty".to_owned(),
            ));
        }
        let kek_id = match req
            .kek_id
            .as_deref()
            .map(str::trim)
            .filter(|k| !k.is_empty())
        {
            Some(explicit) => explicit.to_owned(),
            None => self.active_kek_id().await?,
        };

        let has_pqc = req.pqc_encrypted_secret.is_some();
        let has_ct = req.ciphertext_hex.is_some();
        let has_dek = req.wrapped_dek_hex.is_some();
        if has_pqc && (has_ct || has_dek) {
            return Err(ServerError::Validation(
                "pqc_encrypted_secret cannot be combined with ciphertext_hex or wrapped_dek_hex"
                    .to_owned(),
            ));
        }
        if has_ct != has_dek {
            return Err(ServerError::Validation(
                "ciphertext_hex and wrapped_dek_hex must either both be provided or both be omitted"
                    .to_owned(),
            ));
        }

        let secret_id = Uuid::new_v4();
        let secret_id_str = secret_id.to_string();

        let material = if let Some(envelope) = req.pqc_encrypted_secret.as_ref() {
            let challenge = envelope
                .challenge
                .as_deref()
                .map(str::trim)
                .filter(|c| !c.is_empty())
                .ok_or_else(|| {
                    ServerError::Validation(
                        "pqc_encrypted_secret requires a single-use challenge from POST /api/crypto/pqc-challenge"
                            .to_owned(),
                    )
                })?;
            let aad = format!("keys.create:{name}:{purpose}:{challenge}");
            let decrypted = self
                .decrypt_pqc_credential(&aad, challenge, envelope)
                .await?;
            if decrypted.expose_secret().is_empty() {
                return Err(ServerError::Validation(
                    "decrypted secret value must be non-empty".to_owned(),
                ));
            }
            let cipher = EnvelopeCipher::new(Arc::new(RequestedKekProvider {
                inner: Arc::clone(&self.kek_provider),
                kek_id: kek_id.clone(),
            }));
            let wrapped = cipher
                .wrap_secret(
                    &secret_id_str,
                    &purpose,
                    decrypted.expose_secret().as_bytes(),
                )
                .await
                .map_err(map_key_error)?;
            StoredSecretMaterial::Envelope(Sensitive::new(wrapped))
        } else if let (Some(ct_hex), Some(dek_hex)) = (req.ciphertext_hex, req.wrapped_dek_hex) {
            let ciphertext = hex::decode(ct_hex)
                .map_err(|_| ServerError::Validation("invalid hex ciphertext".to_owned()))?;
            let wrapped_dek = hex::decode(dek_hex)
                .map_err(|_| ServerError::Validation("invalid hex wrapped_dek".to_owned()))?;
            if ciphertext.is_empty() || wrapped_dek.is_empty() {
                return Err(ServerError::Validation(
                    "ciphertext_hex and wrapped_dek_hex must be non-empty".to_owned(),
                ));
            }
            StoredSecretMaterial::PreWrapped {
                _ciphertext: Sensitive::new(Zeroizing::new(ciphertext)),
                _wrapped_dek: Sensitive::new(Zeroizing::new(wrapped_dek)),
            }
        } else {
            let cipher = EnvelopeCipher::new(Arc::new(RequestedKekProvider {
                inner: Arc::clone(&self.kek_provider),
                kek_id: kek_id.clone(),
            }));
            let wrapped = cipher
                .generate_and_wrap_key(&secret_id_str, &purpose)
                .await
                .map_err(map_key_error)?;
            StoredSecretMaterial::Envelope(Sensitive::new(wrapped))
        };

        self.audited_write(|guard| {
                if guard.secrets.values().any(|s| s.meta.name == name) {
                    return Err(ServerError::Conflict(format!(
                        "secret `{name}` already exists",
                    )));
                }

                let meta = SecretRef {
                    id: secret_id,
                    name,
                    purpose,
                    kek_id,
                    algorithm: "AES-256-GCM".to_owned(),
                    version: 1,
                    created_by: Some(actor.id()),
                    created_at: Timestamp::now(),
                    rotated_at: None,
                    used_by: Vec::new(),
                };
                guard.secrets.insert(
                    meta.id,
                    StoredSecret {
                        meta: meta.clone(),
                        material,
                        bound_target: None,
                    },
                );
                let audit_event = AuditEvent {
                    actor_id: Some(actor.id()),
                    actor_role: actor.primary_role_label(),
                    action: "key.create".to_owned(),
                    resource_kind: "secret".to_owned(),
                    resource_id: meta.id.to_string(),
                    metadata: json!({"name": meta.name, "purpose": meta.purpose, "kek_id": meta.kek_id, "version": meta.version}),
                };
                Ok((meta, audit_event))
}).await
    }

    async fn update_secret(
        &self,
        actor: &AuthUser,
        secret_id: Uuid,
        req: UpdateSecretRequest,
    ) -> Result<SecretRef> {
        let reason = req.reason.trim().to_owned();
        if reason.is_empty() {
            return Err(ServerError::Validation(
                "reason must be non-empty".to_owned(),
            ));
        }

        let next_name = match req.name.as_deref() {
            Some(raw) => {
                let trimmed = raw.trim();
                if trimmed.is_empty() {
                    return Err(ServerError::Validation(
                        "secret name must be non-empty".to_owned(),
                    ));
                }
                Some(trimmed.to_owned())
            }
            None => None,
        };

        let requested_kek_id = match req.kek_id.as_deref() {
            Some(raw) => {
                let trimmed = raw.trim();
                if trimmed.is_empty() {
                    return Err(ServerError::Validation(
                        "kek_id must be non-empty when provided".to_owned(),
                    ));
                }
                Some(trimmed.to_owned())
            }
            None => None,
        };

        if next_name.is_none() && requested_kek_id.is_none() && req.pqc_encrypted_secret.is_none() {
            return Err(ServerError::Validation(
                "at least one of name, kek_id, or pqc_encrypted_secret must be provided".to_owned(),
            ));
        }

        let (existing_name, existing_purpose, existing_kek_id, expected_version, existing_envelope) = {
            let guard = self.read()?;
            let stored = guard.secrets.get(&secret_id).ok_or(ServerError::NotFound {
                resource: "secret",
                id: secret_id.to_string(),
            })?;
            if let Some(ref candidate_name) = next_name {
                if guard
                    .secrets
                    .values()
                    .any(|s| s.meta.id != secret_id && s.meta.name == *candidate_name)
                {
                    return Err(ServerError::Conflict(format!(
                        "secret `{candidate_name}` already exists",
                    )));
                }
                if *candidate_name != stored.meta.name {
                    let policy_refs =
                        policy_versions_referencing_key_name(&guard, &stored.meta.name);
                    if !policy_refs.is_empty() {
                        let names = policy_refs
                            .into_iter()
                            .map(|r| format!("policy: {}", r.resource_name))
                            .collect::<Vec<_>>()
                            .join(", ");
                        return Err(ServerError::Conflict(format!(
                            "secret `{}` is referenced by {} and cannot be renamed",
                            stored.meta.name, names
                        )));
                    }
                }
            }
            let envelope = match &stored.material {
                StoredSecretMaterial::Envelope(w) => Some(w.expose_secret().clone()),
                StoredSecretMaterial::PreWrapped { .. } => None,
            };
            (
                stored.meta.name.clone(),
                stored.meta.purpose.clone(),
                stored.meta.kek_id.clone(),
                stored.meta.version,
                envelope,
            )
        };

        let target_kek_id = requested_kek_id
            .clone()
            .unwrap_or_else(|| existing_kek_id.clone());

        let (updated_material, value_updated, kek_changed) = if let Some(envelope) =
            req.pqc_encrypted_secret.as_ref()
        {
            if is_server_generated_secret_purpose(&existing_purpose) {
                return Err(ServerError::Validation(format!(
                    "secret purpose `{existing_purpose}` is server-generated and does not accept uploaded secret values; use rotate for KEK re-wrapping or update only the logical name",
                )));
            }
            let challenge = envelope
                .challenge
                .as_deref()
                .map(str::trim)
                .filter(|c| !c.is_empty())
                .ok_or_else(|| {
                    ServerError::Validation(
                        "pqc_encrypted_secret requires a single-use challenge from POST /api/crypto/pqc-challenge"
                            .to_owned(),
                    )
                })?;
            let secret_id_str = secret_id.to_string();
            let aad = format!("keys.update:{secret_id_str}:{existing_purpose}:{challenge}");
            let decrypted = self
                .decrypt_pqc_credential(&aad, challenge, envelope)
                .await?;
            if decrypted.expose_secret().is_empty() {
                return Err(ServerError::Validation(
                    "decrypted secret value must be non-empty".to_owned(),
                ));
            }
            let cipher = EnvelopeCipher::new(Arc::clone(&self.kek_provider));
            let wrapped = cipher
                .wrap_secret(
                    &secret_id_str,
                    &existing_purpose,
                    decrypted.expose_secret().as_bytes(),
                )
                .await
                .map_err(map_key_error)?;
            (
                Some(StoredSecretMaterial::Envelope(Sensitive::new(wrapped))),
                true,
                target_kek_id != existing_kek_id,
            )
        } else if target_kek_id != existing_kek_id {
            let rewrapped = if let Some(wrapped) = existing_envelope {
                let cipher = EnvelopeCipher::new(Arc::clone(&self.kek_provider));
                let next = cipher
                    .rewrap_dek(&wrapped, Some(&target_kek_id))
                    .await
                    .map_err(map_key_error)?;
                Some(StoredSecretMaterial::Envelope(Sensitive::new(next)))
            } else {
                None
            };
            (rewrapped, false, true)
        } else {
            (None, false, false)
        };

        let mut fallback_prewrapped_dek = Zeroizing::new(vec![0u8; 48]);
        if kek_changed && !value_updated && updated_material.is_none() {
            getrandom::fill(&mut fallback_prewrapped_dek)
                .map_err(|e| ServerError::Crypto(format!("CSPRNG failed: {e}")))?;
        }

        self.audited_write(|guard| {
            if let Some(ref candidate_name) = next_name {
                if guard
                    .secrets
                    .values()
                    .any(|s| s.meta.id != secret_id && s.meta.name == *candidate_name)
                {
                    return Err(ServerError::Conflict(format!(
                        "secret `{candidate_name}` already exists",
                    )));
                }
                if *candidate_name != existing_name {
                    let policy_refs = policy_versions_referencing_key_name(guard, &existing_name);
                    if !policy_refs.is_empty() {
                        let names = policy_refs
                            .into_iter()
                            .map(|r| format!("policy: {}", r.resource_name))
                            .collect::<Vec<_>>()
                            .join(", ");
                        return Err(ServerError::Conflict(format!(
                            "secret `{existing_name}` is referenced by {names} and cannot be renamed",
                        )));
                    }
                }
            }

            let (updated_meta, previous_name) = {
                let stored = guard.secrets.get_mut(&secret_id).ok_or(ServerError::NotFound {
                    resource: "secret",
                    id: secret_id.to_string(),
                })?;
                if (value_updated || kek_changed) && stored.meta.version != expected_version {
                    return Err(ServerError::Conflict(format!(
                        "secret `{}` was concurrently modified (expected version {expected_version}, found {}); retry the update",
                        stored.meta.name, stored.meta.version
                    )));
                }
                let previous_name = stored.meta.name.clone();
                if let Some(ref new_name) = next_name {
                    stored.meta.name = new_name.clone();
                }
                if value_updated || kek_changed {
                    stored.meta.kek_id = target_kek_id.clone();
                    stored.meta.version = stored.meta.version.checked_add(1).ok_or_else(|| {
                        ServerError::Internal("secret version overflow".to_owned())
                    })?;
                    stored.meta.rotated_at = Some(Timestamp::now());
                    if let Some(new_mat) = updated_material {
                        stored.material = new_mat;
                    } else if let StoredSecretMaterial::PreWrapped { _wrapped_dek, .. } =
                        &mut stored.material
                    {
                        *_wrapped_dek = Sensitive::new(fallback_prewrapped_dek);
                    }
                }
                (stored.meta.clone(), previous_name)
            };

            let mut updated = updated_meta;
            updated.used_by = compute_secret_used_by(guard, secret_id);

            let audit_event = AuditEvent {
                actor_id: Some(actor.id()),
                actor_role: actor.primary_role_label(),
                action: "key.update".to_owned(),
                resource_kind: "secret".to_owned(),
                resource_id: updated.id.to_string(),
                metadata: json!({
                    "name": updated.name,
                    "previous_name": if previous_name != updated.name { Some(previous_name) } else { None },
                    "purpose": updated.purpose,
                    "kek_id": updated.kek_id,
                    "version": updated.version,
                    "value_updated": value_updated,
                    "reason": reason,
                }),
            };
            Ok((updated, audit_event))
        })
        .await
    }

    async fn delete_secret(
        &self,
        actor: &AuthUser,
        secret_id: Uuid,
    ) -> Result<DeleteSecretResponse> {
        self.audited_write(|guard| {
            let existing = guard
                .secrets
                .get(&secret_id)
                .map(|s| s.meta.clone())
                .ok_or_else(|| ServerError::NotFound {
                    resource: "secret",
                    id: secret_id.to_string(),
                })?;

            let mut blocking_refs: Vec<String> = compute_secret_used_by(guard, secret_id)
                .into_iter()
                .map(|usage| format!("{}: {}", usage.resource_kind, usage.resource_name))
                .collect();

            let mut sample_refs: Vec<String> = guard
                .classification_sample_secret_ids
                .iter()
                .filter(|(_, sid)| **sid == secret_id)
                .map(|(suggestion_id, _)| {
                    guard
                        .suggestions
                        .get(suggestion_id)
                        .map(|s| {
                            format!(
                                "classification_suggestion: {}.{}",
                                s.table_ref, s.column_name
                            )
                        })
                        .unwrap_or_else(|| format!("classification_suggestion: {suggestion_id}"))
                })
                .collect();
            sample_refs.sort();
            blocking_refs.extend(sample_refs);

            if !blocking_refs.is_empty() {
                return Err(ServerError::Conflict(format!(
                    "secret `{}` is referenced by {} and cannot be deleted",
                    existing.name,
                    blocking_refs.join(", "),
                )));
            }

            guard.secrets.remove(&secret_id);
            let audit_event = AuditEvent {
                actor_id: Some(actor.id()),
                actor_role: actor.primary_role_label(),
                action: "key.delete".to_owned(),
                resource_kind: "secret".to_owned(),
                resource_id: secret_id.to_string(),
                metadata: json!({
                    "name": existing.name,
                    "purpose": existing.purpose,
                    "kek_id": existing.kek_id,
                    "version": existing.version,
                }),
            };
            Ok((
                DeleteSecretResponse {
                    secret_id,
                    deleted: true,
                },
                audit_event,
            ))
        })
        .await
    }

    async fn rotate_secret(
        &self,
        actor: &AuthUser,
        secret_id: Uuid,
        req: RotateSecretRequest,
    ) -> Result<SecretRef> {
        let new_kek_id = req.kek_id.trim().to_owned();
        if new_kek_id.is_empty() || req.reason.trim().is_empty() {
            return Err(ServerError::Validation(
                "kek_id and reason must be non-empty".to_owned(),
            ));
        }

        let (expected_version, existing_envelope) = {
            let guard = self.read()?;
            let stored = guard.secrets.get(&secret_id).ok_or(ServerError::NotFound {
                resource: "secret",
                id: secret_id.to_string(),
            })?;
            let envelope = match &stored.material {
                StoredSecretMaterial::Envelope(w) => Some(w.expose_secret().clone()),
                StoredSecretMaterial::PreWrapped { .. } => None,
            };
            (stored.meta.version, envelope)
        };

        let rotated_material = if let Some(wrapped) = existing_envelope {
            let cipher = EnvelopeCipher::new(Arc::clone(&self.kek_provider));
            let rewrapped = cipher
                .rewrap_dek(&wrapped, Some(&new_kek_id))
                .await
                .map_err(map_key_error)?;
            Some(StoredSecretMaterial::Envelope(Sensitive::new(rewrapped)))
        } else {
            None
        };

        let mut new_wrapped_dek = Zeroizing::new(vec![0u8; 48]);
        if rotated_material.is_none() {
            getrandom::fill(&mut new_wrapped_dek)
                .map_err(|e| ServerError::Crypto(format!("CSPRNG failed: {e}")))?;
        }

        self.audited_write(|guard| {
            let mut updated = {
                let stored = guard.secrets.get_mut(&secret_id).ok_or(ServerError::NotFound {
                    resource: "secret",
                    id: secret_id.to_string(),
                })?;
                if stored.meta.version != expected_version {
                    return Err(ServerError::Conflict(format!(
                        "secret `{}` was concurrently modified (expected version {expected_version}, found {}); retry the rotation",
                        stored.meta.name, stored.meta.version
                    )));
                }
                stored.meta.kek_id = new_kek_id;
                stored.meta.version = stored.meta.version.checked_add(1).ok_or_else(|| {
                    ServerError::Internal("secret version overflow".to_owned())
                })?;
                stored.meta.rotated_at = Some(Timestamp::now());
                if let Some(new_mat) = rotated_material {
                    stored.material = new_mat;
                } else if let StoredSecretMaterial::PreWrapped { _wrapped_dek, .. } =
                    &mut stored.material
                {
                    *_wrapped_dek = Sensitive::new(new_wrapped_dek);
                }
                stored.meta.clone()
            };
            updated.used_by = compute_secret_used_by(guard, secret_id);
            let audit_event = AuditEvent {
                actor_id: Some(actor.id()),
                actor_role: actor.primary_role_label(),
                action: "key.rotate".to_owned(),
                resource_kind: "secret".to_owned(),
                resource_id: updated.id.to_string(),
                metadata: json!({"name": updated.name, "kek_id": updated.kek_id, "version": updated.version, "reason": req.reason}),
            };
            Ok((updated, audit_event))
        })
        .await
    }

    async fn register_snapshot(
        &self,
        connection_id: Uuid,
        snapshot_key: String,
        database_name: Option<String>,
        backup_lsn: Option<String>,
        tables: Vec<CatalogTableDto>,
    ) -> Result<SourceSnapshot> {
        let mut guard = self.write()?;
        if !guard.connections.contains_key(&connection_id) {
            return Err(ServerError::NotFound {
                resource: "connection",
                id: connection_id.to_string(),
            });
        }
        let mut hasher = Sha256::new();
        hasher.update(connection_id.as_bytes());
        hasher.update(snapshot_key.as_bytes());
        let content_hash = hex::encode(hasher.finalize());

        let snapshot = SourceSnapshot {
            id: Uuid::new_v4(),
            connection_id,
            snapshot_key,
            database_name,
            backup_lsn,
            content_hash: Some(content_hash),
            discovered_at: Timestamp::now(),
        };
        guard.insert_snapshot(snapshot.clone());
        guard.index_snapshot_catalog(&snapshot, &tables);
        guard.catalog_tables.insert(snapshot.id, Arc::new(tables));
        Ok(snapshot)
    }

    async fn list_snapshots(&self, connection_id: Uuid) -> Result<Vec<SourceSnapshot>> {
        let guard = self.read()?;
        if !guard.connections.contains_key(&connection_id) {
            return Err(ServerError::NotFound {
                resource: "connection",
                id: connection_id.to_string(),
            });
        }
        Ok(guard
            .snapshots_by_connection
            .get(&connection_id)
            .map(|entries| {
                entries
                    .iter()
                    .filter_map(|(_, snap_id)| guard.snapshots.get(snap_id).cloned())
                    .collect()
            })
            .unwrap_or_default())
    }

    async fn enqueue_discovery_job(
        &self,
        actor: &AuthUser,
        connection_id: Uuid,
    ) -> Result<DiscoveryJob> {
        self.audited_write(|guard| {
            let connection_name = guard
                .connections
                .get(&connection_id)
                .map(|c| c.name.clone())
                .ok_or(ServerError::NotFound {
                    resource: "connection",
                    id: connection_id.to_string(),
                })?;

            let now = Timestamp::now();
            let _ = guard.reap_expired_pending_discovery_jobs(now);

            // Deduplicate active scans per connection (matches `ux_discovery_jobs_active_connection`).
            if guard
                .active_discovery_by_connection
                .contains_key(&connection_id)
            {
                return Err(ServerError::Conflict(
                    "a discovery scan is already pending or in progress for this connection"
                        .to_owned(),
                ));
            }

            // Enforce documented active-queue cap (`docs/CODING_GUIDELINES.md` §2).
            if guard.active_discovery_by_connection.len() >= MAX_ACTIVE_DISCOVERY_JOBS {
                return Err(ServerError::TooManyRequests(
                    "discovery job queue capacity reached; try again later".to_owned(),
                ));
            }

            // Enforce documented retained-job cap by evicting the oldest terminal jobs first.
            while guard.discovery_jobs.len() >= MAX_DISCOVERY_JOBS {
                if !guard.evict_oldest_terminal_discovery_job() {
                    return Err(ServerError::TooManyRequests(
                        "discovery job queue capacity reached; try again later".to_owned(),
                    ));
                }
            }

            let job = DiscoveryJob {
                id: Uuid::new_v4(),
                connection_id,
                status: DiscoveryJobStatus::Pending,
                requested_by: Some(actor.id()),
                lease_owner: None,
                lease_expires_at: None,
                snapshot_id: None,
                tables_discovered: 0,
                suggestions_registered: 0,
                error_detail: None,
                created_at: Timestamp::now(),
                started_at: None,
                finished_at: None,
            };
            guard.insert_pending_discovery_job(job.clone());
            let audit_event = AuditEvent {
                actor_id: Some(actor.id()),
                actor_role: actor.primary_role_label(),
                action: "discovery.enqueue".to_owned(),
                resource_kind: "discovery_job".to_owned(),
                resource_id: job.id.to_string(),
                metadata: json!({
                    "connection_id": connection_id,
                    "connection_name": connection_name,
                }),
            };
            Ok((job, audit_event))
        })
        .await
    }

    async fn list_discovery_jobs(&self, connection_id: Uuid) -> Result<Vec<DiscoveryJob>> {
        let now = Timestamp::now();
        {
            let guard = self.read()?;
            if !guard.has_expired_pending_discovery_job(now) {
                return guard.list_discovery_jobs_for_connection(connection_id);
            }
        }
        let mut guard = self.write()?;
        let _ = guard.reap_expired_pending_discovery_jobs(now);
        guard.list_discovery_jobs_for_connection(connection_id)
    }

    async fn cancel_discovery_job(
        &self,
        actor: &AuthUser,
        connection_id: Uuid,
        job_id: Uuid,
    ) -> Result<DiscoveryJob> {
        self.audited_write(|guard| {
            if !guard.connections.contains_key(&connection_id) {
                return Err(ServerError::NotFound {
                    resource: "connection",
                    id: connection_id.to_string(),
                });
            }
            let now = Timestamp::now();
            let _ = guard.reap_expired_pending_discovery_jobs(now);
            let (previous_status, lease_owner, old_exp, created_at, job) = {
                let job = guard
                    .discovery_jobs
                    .get_mut(&job_id)
                    .ok_or(ServerError::NotFound {
                        resource: "discovery_job",
                        id: job_id.to_string(),
                    })?;
                if job.connection_id != connection_id {
                    return Err(ServerError::NotFound {
                        resource: "discovery_job",
                        id: job_id.to_string(),
                    });
                }
                if !matches!(
                    job.status,
                    DiscoveryJobStatus::Pending | DiscoveryJobStatus::Leased
                ) {
                    return Err(ServerError::Conflict(
                        "discovery job is already finished and cannot be cancelled".to_owned(),
                    ));
                }
                let previous_status = job.status;
                let lease_owner = job.lease_owner.clone();
                let old_exp = job.lease_expires_at;
                let created_at = job.created_at;
                job.status = DiscoveryJobStatus::Cancelled;
                job.lease_expires_at = None;
                job.finished_at = Some(now);
                (
                    previous_status,
                    lease_owner,
                    old_exp,
                    created_at,
                    job.clone(),
                )
            };
            guard.mark_discovery_job_terminal(job_id, connection_id, created_at, old_exp);
            let audit_event = AuditEvent {
                actor_id: Some(actor.id()),
                actor_role: actor.primary_role_label(),
                action: "discovery.cancel".to_owned(),
                resource_kind: "discovery_job".to_owned(),
                resource_id: job.id.to_string(),
                metadata: json!({
                    "connection_id": connection_id,
                    "previous_status": previous_status,
                    "lease_owner": lease_owner,
                }),
            };
            Ok((job, audit_event))
        })
        .await
    }

    async fn reap_expired_pending_discovery_jobs(
        &self,
        now: Timestamp,
    ) -> Result<Vec<DiscoveryJob>> {
        {
            let guard = self.read()?;
            if !guard.has_expired_pending_discovery_job(now) {
                return Ok(Vec::new());
            }
        }
        let mut guard = self.write()?;
        Ok(guard.reap_expired_pending_discovery_jobs(now))
    }

    async fn lease_next_discovery_job(
        &self,
        req: LeaseDiscoveryJobRequest,
        now: Timestamp,
    ) -> Result<Option<LeasedDiscoveryJob>> {
        if req.worker_id.trim().is_empty() {
            return Err(ServerError::Validation(
                "worker_id must be non-empty".to_owned(),
            ));
        }
        let ttl_secs = clamp_lease_ttl(req.lease_ttl_secs);

        // Shared read-lock fast path for idle worker polls: avoid write-lock acquisition
        // when no pending jobs exist and no active lease has expired.
        {
            let guard = self.read()?;
            if !guard.has_leaseable_discovery_job(now) {
                return Ok(None);
            }
        }

        let mut guard = self.write()?;
        let _ = guard.reap_expired_pending_discovery_jobs(now);

        let mut best: Option<(Timestamp, Uuid)> = guard.pending_discovery_jobs.first().copied();
        for &(_, candidate_id) in guard.discovery_lease_expiries.range(..=(now, Uuid::max())) {
            let Some(job) = guard.discovery_jobs.get(&candidate_id) else {
                continue;
            };
            if job.status != DiscoveryJobStatus::Leased
                || !job.lease_expires_at.is_some_and(|exp| exp <= now)
            {
                continue;
            }
            let candidate_key = (job.created_at, job.id);
            if best.is_none_or(|best_key| candidate_key < best_key) {
                best = Some(candidate_key);
            }
        }

        let Some((_, job_id)) = best else {
            return Ok(None);
        };

        let connection_id = guard
            .discovery_jobs
            .get(&job_id)
            .map(|j| j.connection_id)
            .ok_or(ServerError::NotFound {
                resource: "discovery_job",
                id: job_id.to_string(),
            })?;
        let connection =
            guard
                .connections
                .get(&connection_id)
                .cloned()
                .ok_or(ServerError::NotFound {
                    resource: "connection",
                    id: connection_id.to_string(),
                })?;

        let new_exp = now + SignedDuration::from_secs(ttl_secs);
        let (old_status, old_exp, created_at, job) = {
            let job = guard
                .discovery_jobs
                .get_mut(&job_id)
                .ok_or(ServerError::NotFound {
                    resource: "discovery_job",
                    id: job_id.to_string(),
                })?;
            let old_status = job.status;
            let old_exp = job.lease_expires_at;
            job.status = DiscoveryJobStatus::Leased;
            job.lease_owner = Some(req.worker_id);
            job.lease_expires_at = Some(new_exp);
            if job.started_at.is_none() {
                job.started_at = Some(now);
            }
            (old_status, old_exp, job.created_at, job.clone())
        };
        guard.mark_discovery_job_leased(job_id, old_status, old_exp, created_at, new_exp);

        let mut enabled_packs: Vec<&ClassificationRulePackRecord> = guard
            .custom_rule_packs
            .values()
            .filter(|pack| pack.enabled)
            .collect();
        enabled_packs.sort_by(|a, b| {
            a.created_at
                .cmp(&b.created_at)
                .then_with(|| a.id.cmp(&b.id))
        });
        let custom_rule_packs: Vec<RulePack> = enabled_packs
            .into_iter()
            .map(ClassificationRulePackRecord::to_rule_pack)
            .collect();

        Ok(Some(LeasedDiscoveryJob {
            job,
            connection,
            custom_rule_packs,
        }))
    }

    async fn heartbeat_discovery_job(
        &self,
        job_id: Uuid,
        req: HeartbeatDiscoveryJobRequest,
        now: Timestamp,
    ) -> Result<DiscoveryJob> {
        if req.worker_id.trim().is_empty() {
            return Err(ServerError::Validation(
                "worker_id must be non-empty".to_owned(),
            ));
        }
        let ttl_secs = clamp_lease_ttl(req.lease_ttl_secs);
        let new_exp = now + SignedDuration::from_secs(ttl_secs);
        let mut guard = self.write()?;
        let (old_exp, updated) = {
            let job = guard
                .discovery_jobs
                .get_mut(&job_id)
                .ok_or(ServerError::NotFound {
                    resource: "discovery_job",
                    id: job_id.to_string(),
                })?;
            if job.status != DiscoveryJobStatus::Leased
                || job.lease_owner.as_deref() != Some(req.worker_id.as_str())
            {
                return Err(ServerError::Conflict(
                    "discovery job lease is no longer owned by this worker".to_owned(),
                ));
            }
            let old_exp = job.lease_expires_at;
            job.lease_expires_at = Some(new_exp);
            (old_exp, job.clone())
        };
        guard.update_discovery_job_lease_expiry(job_id, old_exp, new_exp);
        Ok(updated)
    }

    async fn complete_discovery_job(
        &self,
        actor: &AuthUser,
        job_id: Uuid,
        req: CompleteDiscoveryJobRequest,
    ) -> Result<CompleteDiscoveryJobResponse> {
        self.complete_discovery_job_inner(actor, job_id, req, || async {})
            .await
    }

    async fn fail_discovery_job(
        &self,
        actor: &AuthUser,
        job_id: Uuid,
        req: FailDiscoveryJobRequest,
    ) -> Result<DiscoveryJob> {
        if req.worker_id.trim().is_empty() {
            return Err(ServerError::Validation(
                "worker_id must be non-empty".to_owned(),
            ));
        }
        let sanitized = sanitize_discovery_error_detail(&req.error_detail);
        self.audited_write(|guard| {
            let (connection_id, old_exp, created_at, job) = {
                let job = guard
                    .discovery_jobs
                    .get_mut(&job_id)
                    .ok_or(ServerError::NotFound {
                        resource: "discovery_job",
                        id: job_id.to_string(),
                    })?;
                if job.status != DiscoveryJobStatus::Leased
                    || job.lease_owner.as_deref() != Some(req.worker_id.as_str())
                {
                    return Err(ServerError::Conflict(
                        "discovery job lease is not owned by this worker".to_owned(),
                    ));
                }
                let old_exp = job.lease_expires_at;
                let created_at = job.created_at;
                job.status = DiscoveryJobStatus::Failed;
                job.lease_expires_at = None;
                job.error_detail = Some(sanitized.clone());
                job.finished_at = Some(Timestamp::now());
                (job.connection_id, old_exp, created_at, job.clone())
            };
            guard.mark_discovery_job_terminal(job_id, connection_id, created_at, old_exp);
            let audit_event = AuditEvent {
                actor_id: Some(actor.id()),
                actor_role: actor.primary_role_label(),
                action: "discovery.fail".to_owned(),
                resource_kind: "discovery_job".to_owned(),
                resource_id: job.id.to_string(),
                metadata: json!({
                    "connection_id": connection_id,
                    "worker_id": req.worker_id,
                    "error_detail": sanitized,
                }),
            };
            Ok((job, audit_event))
        })
        .await
    }

    async fn enqueue_probe_job(
        &self,
        actor: &AuthUser,
        target: ProbeJobTargetSpec,
        initial_steps: Vec<ProbeStepResult>,
    ) -> Result<ProbeJob> {
        let mut guard = self.write()?;
        let now = Timestamp::now();
        guard.reap_expired_pending_probe_jobs(now);
        let active_count = guard
            .probe_jobs
            .values()
            .filter(|entry| {
                matches!(
                    entry.job.status,
                    ProbeJobStatus::Pending | ProbeJobStatus::Leased
                )
            })
            .count();
        if active_count >= MAX_ACTIVE_PROBE_JOBS {
            return Err(ServerError::TooManyRequests(
                "probe job queue is full; retry shortly".to_owned(),
            ));
        }

        let job_id = Uuid::new_v4();
        let job = ProbeJob {
            id: job_id,
            target_kind: target.target_kind,
            target_id: target.target_id,
            connector_kind: target.connector_kind.clone(),
            status: ProbeJobStatus::Pending,
            requested_by: Some(actor.id()),
            lease_owner: None,
            lease_expires_at: None,
            steps: sanitize_probe_steps(initial_steps),
            result: None,
            error_detail: None,
            created_at: now,
            started_at: None,
            finished_at: None,
        };
        guard.probe_jobs.insert(
            job_id,
            StoredProbeJob {
                job: job.clone(),
                target,
            },
        );
        guard.pending_probe_jobs.insert((now, job_id));
        Ok(job)
    }

    async fn get_probe_job(&self, job_id: Uuid) -> Result<ProbeJob> {
        let guard = self.read()?;
        guard
            .probe_jobs
            .get(&job_id)
            .map(|entry| entry.job.clone())
            .ok_or(ServerError::NotFound {
                resource: "probe_job",
                id: job_id.to_string(),
            })
    }

    async fn lease_next_probe_job(
        &self,
        req: LeaseProbeJobRequest,
        now: Timestamp,
    ) -> Result<Option<LeasedProbeJob>> {
        let worker_id = validate_probe_worker_id(&req.worker_id)?;
        let ttl_secs = clamp_probe_lease_ttl(req.lease_ttl_secs);

        {
            let guard = self.read()?;
            let has_pending = !guard.pending_probe_jobs.is_empty();
            let has_expired = guard
                .probe_lease_expiries
                .first()
                .is_some_and(|(exp, _)| *exp <= now);
            if !has_pending && !has_expired {
                return Ok(None);
            }
        }

        let mut guard = self.write()?;
        guard.reap_expired_pending_probe_jobs(now);
        let mut best: Option<(Timestamp, Uuid)> = guard.pending_probe_jobs.first().copied();
        for &(_, candidate_id) in guard.probe_lease_expiries.range(..=(now, Uuid::max())) {
            let Some(entry) = guard.probe_jobs.get(&candidate_id) else {
                continue;
            };
            if entry.job.status != ProbeJobStatus::Leased
                || !entry.job.lease_expires_at.is_some_and(|exp| exp <= now)
            {
                continue;
            }
            let candidate_key = (entry.job.created_at, entry.job.id);
            if best.is_none_or(|best_key| candidate_key < best_key) {
                best = Some(candidate_key);
            }
        }

        let Some((_, job_id)) = best else {
            return Ok(None);
        };

        let new_exp = now + SignedDuration::from_secs(ttl_secs);
        let (old_status, old_exp, created_at, job, target) = {
            let entry = guard
                .probe_jobs
                .get_mut(&job_id)
                .ok_or(ServerError::NotFound {
                    resource: "probe_job",
                    id: job_id.to_string(),
                })?;
            let old_status = entry.job.status;
            let old_exp = entry.job.lease_expires_at;
            let created_at = entry.job.created_at;
            entry.job.status = ProbeJobStatus::Leased;
            entry.job.lease_owner = Some(worker_id.to_owned());
            entry.job.lease_expires_at = Some(new_exp);
            if entry.job.started_at.is_none() {
                entry.job.started_at = Some(now);
            }
            (
                old_status,
                old_exp,
                created_at,
                entry.job.clone(),
                entry.target.clone(),
            )
        };

        if old_status == ProbeJobStatus::Pending {
            guard.pending_probe_jobs.remove(&(created_at, job_id));
        }
        if let Some(prev_exp) = old_exp {
            guard.probe_lease_expiries.remove(&(prev_exp, job_id));
        }
        guard.probe_lease_expiries.insert((new_exp, job_id));

        // Deliver ONLY the KEK-wrapped envelope payload required for this probe job (never plaintext),
        // and only when the secret's purpose is permitted for this connector target.
        let wrapped_secret = target.secret_id.and_then(|sid| {
            guard
                .secrets
                .get(&sid)
                .filter(|stored| {
                    is_allowed_credential_secret_purpose_for_target(
                        target.target_kind,
                        &target.connector_kind,
                        &stored.meta.purpose,
                    )
                })
                .and_then(|stored| match &stored.material {
                    StoredSecretMaterial::Envelope(wrapped)
                        if is_allowed_credential_secret_purpose_for_target(
                            target.target_kind,
                            &target.connector_kind,
                            &wrapped.expose_secret().purpose,
                        ) =>
                    {
                        Some(wrapped.expose_secret().clone())
                    }
                    StoredSecretMaterial::Envelope(_) | StoredSecretMaterial::PreWrapped { .. } => {
                        None
                    }
                })
        });

        Ok(Some(LeasedProbeJob {
            job,
            target,
            wrapped_secret,
        }))
    }

    async fn report_probe_progress(
        &self,
        job_id: Uuid,
        req: ReportProbeProgressRequest,
        now: Timestamp,
    ) -> Result<ProbeJob> {
        let worker_id = validate_probe_worker_id(&req.worker_id)?;
        let sanitized_steps = sanitize_probe_steps(req.steps);
        let mut guard = self.write()?;
        let (old_exp, new_exp, updated) = {
            let entry = guard.leased_probe_job_mut(job_id, worker_id)?;
            let old_exp = entry.job.lease_expires_at;
            let new_exp = now + SignedDuration::from_secs(DEFAULT_PROBE_LEASE_TTL_SECS);
            entry.job.steps = sanitized_steps;
            entry.job.lease_expires_at = Some(new_exp);
            (old_exp, new_exp, entry.job.clone())
        };
        if let Some(prev_exp) = old_exp {
            guard.probe_lease_expiries.remove(&(prev_exp, job_id));
        }
        guard.probe_lease_expiries.insert((new_exp, job_id));
        Ok(updated)
    }

    async fn complete_probe_job(
        &self,
        actor: &AuthUser,
        job_id: Uuid,
        req: CompleteProbeJobRequest,
    ) -> Result<ProbeJob> {
        self.transition_probe_job_terminal(
            actor,
            job_id,
            &req.worker_id,
            req.steps,
            req.total_latency_ms,
            ProbeTerminalOutcome::Completed,
        )
        .await
    }

    async fn fail_probe_job(
        &self,
        actor: &AuthUser,
        job_id: Uuid,
        req: FailProbeJobRequest,
    ) -> Result<ProbeJob> {
        self.transition_probe_job_terminal(
            actor,
            job_id,
            &req.worker_id,
            req.steps,
            req.total_latency_ms,
            ProbeTerminalOutcome::Failed {
                error_detail: req.error_detail,
            },
        )
        .await
    }

    async fn get_catalog(&self, snapshot_id: Uuid) -> Result<CatalogResponse> {
        let guard = self.read()?;
        let snapshot = guard
            .snapshots
            .get(&snapshot_id)
            .cloned()
            .ok_or(ServerError::NotFound {
                resource: "snapshot",
                id: snapshot_id.to_string(),
            })?;
        let mut tables = guard
            .catalog_tables
            .get(&snapshot_id)
            .map(|t| (**t).clone())
            .unwrap_or_default();

        // Hydrate live documentation descriptions and latest approved classifications.
        for table in &mut tables {
            let table_ref = format!("{}.{}", table.schema_name, table.table_name);
            if let Some(doc) = guard.doc_entries.get(&table_ref) {
                table.description = Some(doc.description.clone());
            }
            for col in &mut table.columns {
                let col_ref = format!("{table_ref}.{}", col.name);
                if let Some(doc) = guard.doc_entries.get(&col_ref) {
                    col.description = Some(doc.description.clone());
                }
                if let Some(cls) = guard.latest_classification_for_column(col.id) {
                    col.classification_label = Some(cls.label.as_str().to_owned());
                }
            }
        }

        Ok(CatalogResponse { snapshot, tables })
    }

    async fn list_schema_changes(
        &self,
        params: SchemaChangeListParams,
    ) -> Result<Vec<SchemaChange>> {
        let limit = params
            .limit
            .unwrap_or(DEFAULT_SCHEMA_CHANGES_PAGE_LIMIT)
            .clamp(1, MAX_SCHEMA_CHANGES_PAGE_LIMIT);
        let offset = params.offset.unwrap_or(0);
        let guard = self.read()?;

        if let Some(snapshot_id) = params.snapshot_id {
            let Some(ids) = guard.schema_changes_by_snapshot.get(&snapshot_id) else {
                return Ok(Vec::new());
            };
            let mut matches: Vec<&SchemaChange> = ids
                .iter()
                .filter_map(|id| guard.schema_changes.get(id))
                .filter(|c| {
                    params
                        .connection_id
                        .is_none_or(|cid| c.connection_id == cid)
                        && params.status.is_none_or(|st| c.status == st)
                        && params.severity.is_none_or(|sev| c.severity == sev)
                })
                .collect();
            matches.sort_by(|a, b| {
                b.detected_at
                    .cmp(&a.detected_at)
                    .then_with(|| {
                        schema_change_severity_rank(a.severity)
                            .cmp(&schema_change_severity_rank(b.severity))
                    })
                    .then_with(|| a.schema_name.cmp(&b.schema_name))
                    .then_with(|| a.table_name.cmp(&b.table_name))
                    .then_with(|| a.column_name.cmp(&b.column_name))
                    .then_with(|| a.id.cmp(&b.id))
            });
            return Ok(matches
                .into_iter()
                .skip(offset)
                .take(limit)
                .cloned()
                .collect());
        }

        let index: Option<&BTreeSet<SchemaChangeOrderKey>> = match params.connection_id {
            Some(connection_id) => guard.schema_changes_by_connection.get(&connection_id),
            None => Some(&guard.schema_changes_ordered),
        };
        let Some(index) = index else {
            return Ok(Vec::new());
        };
        Ok(index
            .iter()
            .filter_map(|key| guard.schema_changes.get(&key.5))
            .filter(|c| {
                params.status.is_none_or(|st| c.status == st)
                    && params.severity.is_none_or(|sev| c.severity == sev)
            })
            .skip(offset)
            .take(limit)
            .cloned()
            .collect())
    }

    async fn resolve_schema_change(
        &self,
        actor: &AuthUser,
        change_id: Uuid,
        req: ResolveSchemaChangeRequest,
    ) -> Result<SchemaChange> {
        let action = match req.status {
            SchemaChangeStatus::Acknowledged => "schema_change.acknowledge",
            SchemaChangeStatus::Resolved => "schema_change.resolve",
            SchemaChangeStatus::Unresolved => {
                return Err(ServerError::Validation(
                    "schema change resolution status must be `acknowledged` or `resolved`"
                        .to_owned(),
                ));
            }
        };
        let clean_note = req
            .note
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        if let Some(ref note) = clean_note
            && note.len() > 1024
        {
            return Err(ServerError::Validation(
                "resolution note must not exceed 1024 bytes".to_owned(),
            ));
        }

        self.audited_write_optional(|guard| {
            let existing = guard
                .schema_changes
                .get(&change_id)
                .ok_or(ServerError::NotFound {
                    resource: "schema_change",
                    id: change_id.to_string(),
                })?;
            if req.status == SchemaChangeStatus::Acknowledged
                && existing.status == SchemaChangeStatus::Acknowledged
                && clean_note.is_none()
            {
                return Ok((existing.clone(), None));
            }
            let now = Timestamp::now();
            let updated = guard
                .set_schema_change_status(
                    change_id,
                    req.status,
                    Some(actor.id()),
                    Some(now),
                    clean_note.clone(),
                )
                .ok_or(ServerError::NotFound {
                    resource: "schema_change",
                    id: change_id.to_string(),
                })?;
            let audit_event = AuditEvent {
                actor_id: Some(actor.id()),
                actor_role: actor.primary_role_label(),
                action: action.to_owned(),
                resource_kind: "schema_change".to_owned(),
                resource_id: updated.id.to_string(),
                metadata: json!({
                    "connection_id": updated.connection_id,
                    "snapshot_id": updated.snapshot_id,
                    "schema_name": updated.schema_name,
                    "table_name": updated.table_name,
                    "column_name": updated.column_name,
                    "change_kind": updated.change_kind.as_str(),
                    "severity": updated.severity.as_str(),
                    "status": updated.status.as_str(),
                    "note": clean_note,
                }),
            };
            Ok((updated, Some(audit_event)))
        })
        .await
    }

    async fn upsert_doc(&self, actor: &AuthUser, req: UpsertDocRequest) -> Result<DocEntry> {
        if req.object_ref.trim().is_empty() || req.description.trim().is_empty() {
            return Err(ServerError::Validation(
                "object_ref and description must be non-empty".to_owned(),
            ));
        }
        self.audited_write(|guard| {
            let id = guard
                .doc_entries
                .get(&req.object_ref)
                .map(|e| e.id)
                .unwrap_or_else(Uuid::new_v4);
            let entry = DocEntry {
                id,
                object_kind: req.object_kind,
                object_ref: req.object_ref.clone(),
                description: req.description,
                owner: req.owner,
                tags: req.tags,
                updated_by: Some(actor.id()),
                updated_at: Timestamp::now(),
            };
            guard.doc_entries.insert(req.object_ref, entry.clone());
            let audit_event = AuditEvent {
                actor_id: Some(actor.id()),
                actor_role: actor.primary_role_label(),
                action: "catalog.doc.upsert".to_owned(),
                resource_kind: match entry.object_kind {
                    DocObjectKind::Table => "table",
                    DocObjectKind::Column => "column",
                    DocObjectKind::Glossary => "glossary",
                }
                .to_owned(),
                resource_id: entry.object_ref.clone(),
                metadata: json!({"doc_id": entry.id, "tags": entry.tags}),
            };
            Ok((entry, audit_event))
        })
        .await
    }

    async fn register_classification_suggestion(
        &self,
        suggestion: NewClassificationSuggestion,
    ) -> Result<ClassificationSuggestion> {
        let mut guard = self.write()?;
        if !guard.snapshots.contains_key(&suggestion.snapshot_id) {
            return Err(ServerError::NotFound {
                resource: "snapshot",
                id: suggestion.snapshot_id.to_string(),
            });
        }
        let id = Uuid::new_v4();
        let mut hasher = Sha256::new();
        hasher.update(suggestion.snapshot_id.as_bytes());
        hasher.update(suggestion.column_id.as_bytes());
        hasher.update(suggestion.detector.as_bytes());
        hasher.update(suggestion.suggested_label.as_str().as_bytes());
        let evidence_hash = hex::encode(hasher.finalize());

        let record = ClassificationSuggestion {
            id,
            snapshot_id: suggestion.snapshot_id,
            column_id: suggestion.column_id,
            table_ref: suggestion.table_ref,
            column_name: suggestion.column_name,
            suggested_label: suggestion.suggested_label,
            recommended_action: unbak_classify::recommended_v1_action(suggestion.suggested_label)
                .to_owned(),
            detector: suggestion.detector,
            score: suggestion.score,
            match_rate: suggestion.match_rate,
            evidence_hash,
            masked_samples: suggestion.masked_samples,
            status: SuggestionStatus::Pending,
            approved_classification: None,
        };
        guard.insert_suggestion(record.clone(), suggestion.unmasked_samples);
        Ok(record)
    }

    async fn list_classifications(
        &self,
        snapshot_id: Uuid,
        include_masked_samples: bool,
    ) -> Result<Vec<ClassificationSuggestion>> {
        let guard = self.read()?;
        if !guard.snapshots.contains_key(&snapshot_id) {
            return Err(ServerError::NotFound {
                resource: "snapshot",
                id: snapshot_id.to_string(),
            });
        }
        let items = guard
            .suggestions_by_snapshot
            .get(&snapshot_id)
            .map(|entries| {
                entries
                    .iter()
                    .filter_map(|(_, _, suggestion_id)| guard.suggestions.get(suggestion_id))
                    .map(|s| {
                        let approved_classification =
                            guard.latest_classification_for_column(s.column_id);
                        let effective_label = approved_classification
                            .as_ref()
                            .map_or(s.suggested_label, |rec| rec.label);
                        ClassificationSuggestion {
                            id: s.id,
                            snapshot_id: s.snapshot_id,
                            column_id: s.column_id,
                            table_ref: s.table_ref.clone(),
                            column_name: s.column_name.clone(),
                            suggested_label: s.suggested_label,
                            recommended_action: unbak_classify::recommended_v1_action(
                                effective_label,
                            )
                            .to_owned(),
                            detector: s.detector.clone(),
                            score: s.score,
                            match_rate: s.match_rate,
                            evidence_hash: s.evidence_hash.clone(),
                            masked_samples: if include_masked_samples {
                                s.masked_samples.clone()
                            } else {
                                Vec::new()
                            },
                            status: s.status,
                            approved_classification,
                        }
                    })
                    .collect()
            })
            .unwrap_or_default();
        Ok(items)
    }

    async fn review_classification(
        &self,
        actor: &AuthUser,
        suggestion_id: Uuid,
        req: ReviewClassificationRequest,
    ) -> Result<ClassificationRecord> {
        self.audited_write(|guard| {
            let (column_id, resolved_label, new_status) = {
                let suggestion =
                    guard
                        .suggestions
                        .get(&suggestion_id)
                        .ok_or(ServerError::NotFound {
                            resource: "classification_suggestion",
                            id: suggestion_id.to_string(),
                        })?;
                match req.decision {
                    ReviewDecision::Accept => (
                        suggestion.column_id,
                        suggestion.suggested_label,
                        SuggestionStatus::Accepted,
                    ),
                    ReviewDecision::Reject => (
                        suggestion.column_id,
                        req.label
                            .unwrap_or(crate::models::ClassificationLabel::Public),
                        SuggestionStatus::Rejected,
                    ),
                    ReviewDecision::Override => {
                        let label = req.label.ok_or_else(|| {
                            ServerError::Validation(
                                "override decision requires an explicit label".to_owned(),
                            )
                        })?;
                        (suggestion.column_id, label, SuggestionStatus::Overridden)
                    }
                }
            };

            if let Some(s) = guard.suggestions.get_mut(&suggestion_id) {
                s.status = new_status;
            }

            let next_version = guard
                .classifications
                .get(&column_id)
                .and_then(|v| v.last().map(|r| r.version))
                .unwrap_or(0)
                .checked_add(1)
                .ok_or_else(|| {
                    ServerError::Internal("classification version overflow".to_owned())
                })?;

            let record = ClassificationRecord {
                id: Uuid::new_v4(),
                column_id,
                suggestion_id: Some(suggestion_id),
                label: resolved_label,
                version: next_version,
                reviewed_by: actor.id(),
                rationale: req.rationale,
                created_at: Timestamp::now(),
            };
            guard
                .classifications
                .entry(column_id)
                .or_default()
                .push(record.clone());
            guard.index_reviewed_classification(column_id, resolved_label);
            let audit_event = AuditEvent {
                actor_id: Some(actor.id()),
                actor_role: actor.primary_role_label(),
                action: "classification.review".to_owned(),
                resource_kind: "classification".to_owned(),
                resource_id: record.id.to_string(),
                metadata: json!({
                    "suggestion_id": suggestion_id,
                    "column_id": column_id,
                    "label": record.label.as_str(),
                    "version": record.version
                }),
            };
            Ok((record, audit_event))
        })
        .await
    }

    async fn unmask_sample(
        &self,
        actor: &AuthUser,
        suggestion_id: Uuid,
        req: UnmaskSampleRequest,
    ) -> Result<UnmaskSampleResponse> {
        if req.reason.trim().is_empty() {
            return Err(ServerError::Validation(
                "unmasking samples requires a non-empty reason".to_owned(),
            ));
        }
        let (table_ref, column_name, samples) = {
            let guard = self.read()?;
            let suggestion =
                guard
                    .suggestions
                    .get(&suggestion_id)
                    .ok_or(ServerError::NotFound {
                        resource: "sample",
                        id: suggestion_id.to_string(),
                    })?;
            let samples = guard
                .unmasked_samples
                .get(&suggestion_id)
                .map(|s| s.expose_secret().as_slice().to_vec())
                .ok_or(ServerError::NotFound {
                    resource: "sample",
                    id: suggestion_id.to_string(),
                })?;
            (
                suggestion.table_ref.clone(),
                suggestion.column_name.clone(),
                samples,
            )
        };

        // Audit metadata records identifiers, count, and reason — NEVER the sample values!
        let audit_entry = self
            .append_audit_event(AuditEvent {
                actor_id: Some(actor.id()),
                actor_role: actor.primary_role_label(),
                action: "sample.unmask".to_owned(),
                resource_kind: "sample".to_owned(),
                resource_id: suggestion_id.to_string(),
                metadata: json!({
                    "table": table_ref,
                    "column": column_name,
                    "sample_count": samples.len(),
                    "reason": req.reason
                }),
            })
            .await?;

        let accessed_at = Timestamp::now();

        Ok(UnmaskSampleResponse {
            sample_id: suggestion_id,
            audit_entry_id: audit_entry.id,
            unmasked_samples: samples,
            accessed_at,
        })
    }

    async fn get_suggestion_route_context(
        &self,
        suggestion_id: Uuid,
    ) -> Result<Option<crate::events::RealtimeEventRouteContext>> {
        let guard = self.read()?;
        let Some(suggestion) = guard.suggestions.get(&suggestion_id) else {
            return Ok(None);
        };
        let connection_id = guard
            .snapshots
            .get(&suggestion.snapshot_id)
            .map(|snapshot| snapshot.connection_id);
        Ok(Some(crate::events::RealtimeEventRouteContext {
            connection_id,
            snapshot_id: Some(suggestion.snapshot_id),
            table: None,
            column: None,
            ..Default::default()
        }))
    }

    async fn list_classification_rule_packs(&self) -> Result<Vec<ClassificationRulePackRecord>> {
        let mut packs = builtin_classification_rule_packs();
        let mut custom: Vec<ClassificationRulePackRecord> = {
            let guard = self.read()?;
            guard.custom_rule_packs.values().cloned().collect()
        };
        custom.sort_by(|a, b| {
            a.created_at
                .cmp(&b.created_at)
                .then_with(|| a.id.cmp(&b.id))
        });
        packs.extend(custom);
        Ok(packs)
    }

    async fn create_classification_rule_pack(
        &self,
        actor: &AuthUser,
        req: CreateClassificationRulePackRequest,
    ) -> Result<ClassificationRulePackRecord> {
        let name = req.name.trim().to_owned();
        let version = req.version.trim().to_owned();
        let description = req.description.trim().to_owned();
        let candidate = RulePack {
            name: name.clone(),
            version: version.clone(),
            description: description.clone(),
            rules: req.rules,
        };
        validate_custom_rule_pack(&candidate)?;

        self.audited_write(|guard| {
            if guard.custom_rule_packs.len() >= MAX_CUSTOM_RULE_PACKS {
                return Err(ServerError::Conflict(format!(
                    "maximum of {MAX_CUSTOM_RULE_PACKS} custom rule packs reached"
                )));
            }
            if guard
                .custom_rule_packs
                .values()
                .any(|existing| existing.name.eq_ignore_ascii_case(&name))
            {
                return Err(ServerError::Conflict(format!(
                    "custom rule pack `{name}` already exists"
                )));
            }
            let now = Timestamp::now();
            let id = Uuid::new_v4();
            let record = ClassificationRulePackRecord {
                id,
                name: candidate.name,
                version: candidate.version,
                description: candidate.description,
                rules: candidate.rules,
                enabled: req.enabled.unwrap_or(true),
                built_in: false,
                created_by: Some(actor.id()),
                updated_by: Some(actor.id()),
                created_at: now,
                updated_at: now,
            };
            guard.custom_rule_packs.insert(id, record.clone());
            let audit_event = AuditEvent {
                actor_id: Some(actor.id()),
                actor_role: actor.primary_role_label(),
                action: "classification_rule_pack.create".to_owned(),
                resource_kind: "classification_rule_pack".to_owned(),
                resource_id: id.to_string(),
                metadata: json!({
                    "name": record.name,
                    "version": record.version,
                    "rule_count": record.rules.len(),
                    "enabled": record.enabled,
                }),
            };
            Ok((record, audit_event))
        })
        .await
    }

    async fn update_classification_rule_pack(
        &self,
        actor: &AuthUser,
        pack_id: Uuid,
        req: UpdateClassificationRulePackRequest,
    ) -> Result<ClassificationRulePackRecord> {
        if is_builtin_rule_pack_id(pack_id) {
            return Err(ServerError::Forbidden(
                "built-in classification rule packs are read-only".to_owned(),
            ));
        }

        // Snapshot current pack under read lock, merge requested fields, and run bounded regex
        // compilation outside the write lock.
        let existing = {
            let guard = self.read()?;
            guard
                .custom_rule_packs
                .get(&pack_id)
                .cloned()
                .ok_or_else(|| ServerError::NotFound {
                    resource: "classification_rule_pack",
                    id: pack_id.to_string(),
                })?
        };

        let next_name = req
            .name
            .map(|v| v.trim().to_owned())
            .unwrap_or(existing.name);
        let next_version = req
            .version
            .map(|v| v.trim().to_owned())
            .unwrap_or(existing.version);
        let next_description = req
            .description
            .map(|v| v.trim().to_owned())
            .unwrap_or(existing.description);
        let next_rules = req.rules.unwrap_or(existing.rules);
        let next_enabled = req.enabled.unwrap_or(existing.enabled);

        let candidate = RulePack {
            name: next_name.clone(),
            version: next_version.clone(),
            description: next_description.clone(),
            rules: next_rules,
        };
        validate_custom_rule_pack(&candidate)?;

        self.audited_write(|guard| {
            if !guard.custom_rule_packs.contains_key(&pack_id) {
                return Err(ServerError::NotFound {
                    resource: "classification_rule_pack",
                    id: pack_id.to_string(),
                });
            }
            if guard
                .custom_rule_packs
                .values()
                .any(|other| other.id != pack_id && other.name.eq_ignore_ascii_case(&next_name))
            {
                return Err(ServerError::Conflict(format!(
                    "custom rule pack `{next_name}` already exists"
                )));
            }
            let entry =
                guard
                    .custom_rule_packs
                    .get_mut(&pack_id)
                    .ok_or_else(|| ServerError::NotFound {
                        resource: "classification_rule_pack",
                        id: pack_id.to_string(),
                    })?;
            entry.name = candidate.name;
            entry.version = candidate.version;
            entry.description = candidate.description;
            entry.rules = candidate.rules;
            entry.enabled = next_enabled;
            entry.updated_by = Some(actor.id());
            entry.updated_at = Timestamp::now();
            let updated = entry.clone();

            let audit_event = AuditEvent {
                actor_id: Some(actor.id()),
                actor_role: actor.primary_role_label(),
                action: "classification_rule_pack.update".to_owned(),
                resource_kind: "classification_rule_pack".to_owned(),
                resource_id: pack_id.to_string(),
                metadata: json!({
                    "name": updated.name,
                    "version": updated.version,
                    "rule_count": updated.rules.len(),
                    "enabled": updated.enabled,
                }),
            };
            Ok((updated, audit_event))
        })
        .await
    }

    async fn delete_classification_rule_pack(
        &self,
        actor: &AuthUser,
        pack_id: Uuid,
    ) -> Result<DeleteClassificationRulePackResponse> {
        if is_builtin_rule_pack_id(pack_id) {
            return Err(ServerError::Forbidden(
                "built-in classification rule packs are read-only and cannot be deleted".to_owned(),
            ));
        }

        self.audited_write(|guard| {
            let removed =
                guard
                    .custom_rule_packs
                    .remove(&pack_id)
                    .ok_or_else(|| ServerError::NotFound {
                        resource: "classification_rule_pack",
                        id: pack_id.to_string(),
                    })?;
            let audit_event = AuditEvent {
                actor_id: Some(actor.id()),
                actor_role: actor.primary_role_label(),
                action: "classification_rule_pack.delete".to_owned(),
                resource_kind: "classification_rule_pack".to_owned(),
                resource_id: pack_id.to_string(),
                metadata: json!({
                    "name": removed.name,
                    "version": removed.version,
                }),
            };
            Ok(((), audit_event))
        })
        .await?;
        Ok(DeleteClassificationRulePackResponse {
            id: pack_id,
            deleted: true,
        })
    }

    async fn list_transform_presets(&self) -> Result<Vec<TransformPresetRecord>> {
        let mut presets = builtin_transform_presets();
        let mut custom: Vec<TransformPresetRecord> = {
            let guard = self.read()?;
            guard.custom_transform_presets.values().cloned().collect()
        };
        custom.sort_by(|a, b| {
            a.created_at
                .cmp(&b.created_at)
                .then_with(|| a.id.cmp(&b.id))
        });
        presets.extend(custom);
        Ok(presets)
    }

    async fn create_transform_preset(
        &self,
        actor: &AuthUser,
        req: CreateTransformPresetRequest,
    ) -> Result<TransformPresetRecord> {
        let name = req.name.trim().to_owned();
        let description = req.description.trim().to_owned();
        let key_name = req
            .key_name
            .map(|k| k.trim().to_owned())
            .filter(|k| !k.is_empty());
        let transform_params = req.transform_params.filter(|p| !p.is_empty());

        validate_custom_transform_preset(
            &name,
            &description,
            req.action,
            key_name.as_deref(),
            transform_params.as_ref(),
        )?;

        let audit_permit = self.reserve_audit_slot().await?;
        let (record, audit_rx) = {
            let mut guard = self.write()?;
            if guard.custom_transform_presets.len() >= MAX_CUSTOM_TRANSFORM_PRESETS {
                return Err(ServerError::Conflict(format!(
                    "maximum of {MAX_CUSTOM_TRANSFORM_PRESETS} custom transform presets reached"
                )));
            }
            if guard
                .custom_transform_presets
                .values()
                .any(|existing| existing.name.eq_ignore_ascii_case(&name))
            {
                return Err(ServerError::Conflict(format!(
                    "custom transform preset `{name}` already exists"
                )));
            }
            let now = Timestamp::now();
            let id = Uuid::new_v4();
            let record = TransformPresetRecord {
                id,
                name,
                description,
                action: req.action,
                key_name,
                transform_params,
                built_in: false,
                created_by: Some(actor.id()),
                updated_by: Some(actor.id()),
                created_at: now,
                updated_at: now,
            };
            guard.custom_transform_presets.insert(id, record.clone());
            let audit_event = AuditEvent {
                actor_id: Some(actor.id()),
                actor_role: actor.primary_role_label(),
                action: "transform_preset.create".to_owned(),
                resource_kind: "transform_preset".to_owned(),
                resource_id: id.to_string(),
                metadata: json!({
                    "name": record.name,
                    "action": record.action.as_str(),
                    "has_key_name": record.key_name.is_some(),
                }),
            };
            let audit_rx = audit_permit.enqueue(audit_event);
            (record, audit_rx)
        };
        await_audit_entry(audit_rx).await?;
        Ok(record)
    }

    async fn update_transform_preset(
        &self,
        actor: &AuthUser,
        preset_id: Uuid,
        req: UpdateTransformPresetRequest,
    ) -> Result<TransformPresetRecord> {
        if is_builtin_transform_preset_id(preset_id) {
            return Err(ServerError::Forbidden(
                "built-in transform presets are read-only".to_owned(),
            ));
        }

        self.audited_write(|guard| {
            let existing = guard
                .custom_transform_presets
                .get(&preset_id)
                .cloned()
                .ok_or_else(|| ServerError::NotFound {
                    resource: "transform_preset",
                    id: preset_id.to_string(),
                })?;

            let next_name = req
                .name
                .map(|v| v.trim().to_owned())
                .unwrap_or(existing.name);
            let next_description = req
                .description
                .map(|v| v.trim().to_owned())
                .unwrap_or(existing.description);
            let next_action = req.action.unwrap_or(existing.action);
            let next_key_name = match req.key_name {
                Some(k) => {
                    let trimmed = k.trim().to_owned();
                    if trimmed.is_empty() {
                        None
                    } else {
                        Some(trimmed)
                    }
                }
                None => existing.key_name,
            };
            let next_params = match req.transform_params {
                Some(p) if p.is_empty() => None,
                Some(p) => Some(p),
                None => existing.transform_params,
            };

            validate_custom_transform_preset(
                &next_name,
                &next_description,
                next_action,
                next_key_name.as_deref(),
                next_params.as_ref(),
            )?;

            if guard
                .custom_transform_presets
                .values()
                .any(|other| other.id != preset_id && other.name.eq_ignore_ascii_case(&next_name))
            {
                return Err(ServerError::Conflict(format!(
                    "custom transform preset `{next_name}` already exists"
                )));
            }
            let entry = guard
                .custom_transform_presets
                .get_mut(&preset_id)
                .ok_or_else(|| ServerError::NotFound {
                    resource: "transform_preset",
                    id: preset_id.to_string(),
                })?;
            entry.name = next_name;
            entry.description = next_description;
            entry.action = next_action;
            entry.key_name = next_key_name;
            entry.transform_params = next_params;
            entry.updated_by = Some(actor.id());
            entry.updated_at = Timestamp::now();
            let updated = entry.clone();

            let audit_event = AuditEvent {
                actor_id: Some(actor.id()),
                actor_role: actor.primary_role_label(),
                action: "transform_preset.update".to_owned(),
                resource_kind: "transform_preset".to_owned(),
                resource_id: preset_id.to_string(),
                metadata: json!({
                    "name": updated.name,
                    "action": updated.action.as_str(),
                    "has_key_name": updated.key_name.is_some(),
                }),
            };
            Ok((updated, audit_event))
        })
        .await
    }

    async fn delete_transform_preset(
        &self,
        actor: &AuthUser,
        preset_id: Uuid,
    ) -> Result<DeleteTransformPresetResponse> {
        if is_builtin_transform_preset_id(preset_id) {
            return Err(ServerError::Forbidden(
                "built-in transform presets are read-only and cannot be deleted".to_owned(),
            ));
        }

        let audit_permit = self.reserve_audit_slot().await?;
        let audit_rx = {
            let mut guard = self.write()?;
            let removed = guard
                .custom_transform_presets
                .remove(&preset_id)
                .ok_or_else(|| ServerError::NotFound {
                    resource: "transform_preset",
                    id: preset_id.to_string(),
                })?;
            let audit_event = AuditEvent {
                actor_id: Some(actor.id()),
                actor_role: actor.primary_role_label(),
                action: "transform_preset.delete".to_owned(),
                resource_kind: "transform_preset".to_owned(),
                resource_id: preset_id.to_string(),
                metadata: json!({
                    "name": removed.name,
                    "action": removed.action.as_str(),
                }),
            };
            audit_permit.enqueue(audit_event)
        };
        await_audit_entry(audit_rx).await?;
        Ok(DeleteTransformPresetResponse {
            id: preset_id,
            deleted: true,
        })
    }

    async fn list_policies(&self, include_archived: bool) -> Result<Vec<Policy>> {
        let guard = self.read()?;
        Ok(guard
            .policies
            .values()
            .filter(|p| include_archived || p.archived_at.is_none())
            .cloned()
            .map(|mut policy| {
                policy.latest_approved_version = guard
                    .policy_versions
                    .range((policy.id, 0)..=(policy.id, u32::MAX))
                    .rev()
                    .find(|(_, pv)| pv.state == PolicyVersionState::Approved)
                    .map(|((_, v), _)| *v);
                policy
            })
            .collect())
    }

    async fn create_policy(&self, actor: &AuthUser, req: CreatePolicyRequest) -> Result<Policy> {
        if req.name.trim().is_empty() {
            return Err(ServerError::Validation(
                "policy name must be non-empty".to_owned(),
            ));
        }
        self.audited_write(|guard| {
            if !guard.connections.contains_key(&req.connection_id) {
                return Err(ServerError::NotFound {
                    resource: "connection",
                    id: req.connection_id.to_string(),
                });
            }
            if !guard.sinks.contains_key(&req.sink_id) {
                return Err(ServerError::NotFound {
                    resource: "sink",
                    id: req.sink_id.to_string(),
                });
            }
            if guard
                .policies
                .values()
                .any(|p| p.archived_at.is_none() && p.name == req.name)
            {
                return Err(ServerError::Conflict(format!(
                    "policy `{}` already exists",
                    req.name
                )));
            }

            let policy = Policy {
                id: Uuid::new_v4(),
                name: req.name,
                description: req.description,
                connection_id: req.connection_id,
                sink_id: req.sink_id,
                environment: req.environment,
                target_mode: req.target_mode,
                created_by: actor.id(),
                created_at: Timestamp::now(),
                latest_version: 0,
                latest_version_state: None,
                latest_approved_version: None,
                archived_at: None,
                archived_by: None,
            };
            guard.policies.insert(policy.id, policy.clone());
            let audit_event = AuditEvent {
                actor_id: Some(actor.id()),
                actor_role: actor.primary_role_label(),
                action: "policy.create".to_owned(),
                resource_kind: "policy".to_owned(),
                resource_id: policy.id.to_string(),
                metadata: json!({"name": policy.name, "environment": policy.environment}),
            };
            Ok((policy, audit_event))
        })
        .await
    }

    async fn update_policy(
        &self,
        actor: &AuthUser,
        policy_id: Uuid,
        req: UpdatePolicyRequest,
    ) -> Result<Policy> {
        if let Some(ref name) = req.name
            && name.trim().is_empty()
        {
            return Err(ServerError::Validation(
                "policy name must be non-empty".to_owned(),
            ));
        }
        self.audited_write(|guard| {
                let existing =
                    guard
                        .policies
                        .get(&policy_id)
                        .cloned()
                        .ok_or(ServerError::NotFound {
                            resource: "policy",
                            id: policy_id.to_string(),
                        })?;
                if existing.archived_at.is_some() {
                    return Err(ServerError::Conflict(format!(
                        "archived policy `{}` cannot be modified",
                        existing.name
                    )));
                }

                let next_name =
                    match req.name {
                        Some(name) => {
                            if guard.policies.values().any(|p| {
                                p.id != policy_id && p.archived_at.is_none() && p.name == name
                            }) {
                                return Err(ServerError::Conflict(format!(
                                    "policy `{name}` already exists"
                                )));
                            }
                            name
                        }
                        None => existing.name.clone(),
                    };
                let next_description = req
                    .description
                    .unwrap_or_else(|| existing.description.clone());
                let next_connection_id = req.connection_id.unwrap_or(existing.connection_id);
                let next_sink_id = req.sink_id.unwrap_or(existing.sink_id);
                let next_environment = req.environment.unwrap_or(existing.environment);
                let next_target_mode = req.target_mode.unwrap_or(existing.target_mode);

                let bindings_changed = next_connection_id != existing.connection_id
                    || next_sink_id != existing.sink_id
                    || next_environment != existing.environment
                    || next_target_mode != existing.target_mode;

                if bindings_changed {
                    if existing.latest_version != 0 {
                        return Err(ServerError::Conflict(format!(
                            "policy `{}` cannot change connection, sink, environment, or target_mode after versions exist (latest_version = {})",
                            existing.name, existing.latest_version
                        )));
                    }
                    if let Some(pipeline) = guard
                        .pipelines
                        .values()
                        .find(|pl| pl.policy_id == policy_id)
                    {
                        return Err(ServerError::Conflict(format!(
                            "policy `{}` cannot change bindings while referenced by pipeline `{}`",
                            existing.name, pipeline.name
                        )));
                    }
                    if !guard.connections.contains_key(&next_connection_id) {
                        return Err(ServerError::NotFound {
                            resource: "connection",
                            id: next_connection_id.to_string(),
                        });
                    }
                    if !guard.sinks.contains_key(&next_sink_id) {
                        return Err(ServerError::NotFound {
                            resource: "sink",
                            id: next_sink_id.to_string(),
                        });
                    }
                }

                let updated = Policy {
                    name: next_name,
                    description: next_description,
                    connection_id: next_connection_id,
                    sink_id: next_sink_id,
                    environment: next_environment,
                    target_mode: next_target_mode,
                    ..existing
                };
                guard.policies.insert(policy_id, updated.clone());
                let audit_event = AuditEvent {
                    actor_id: Some(actor.id()),
                    actor_role: actor.primary_role_label(),
                    action: "policy.update".to_owned(),
                    resource_kind: "policy".to_owned(),
                    resource_id: policy_id.to_string(),
                    metadata: json!({
                        "name": updated.name,
                        "environment": updated.environment,
                        "bindings_changed": bindings_changed,
                    }),
                };
                Ok((updated, audit_event))
}).await
    }

    async fn clone_policy(
        &self,
        actor: &AuthUser,
        source_policy_id: Uuid,
        req: ClonePolicyRequest,
    ) -> Result<Policy> {
        if req.name.trim().is_empty() {
            return Err(ServerError::Validation(
                "policy name must be non-empty".to_owned(),
            ));
        }
        self.audited_write(|guard| {
            let source =
                guard
                    .policies
                    .get(&source_policy_id)
                    .cloned()
                    .ok_or(ServerError::NotFound {
                        resource: "policy",
                        id: source_policy_id.to_string(),
                    })?;

            if guard
                .policies
                .values()
                .any(|p| p.archived_at.is_none() && p.name == req.name)
            {
                return Err(ServerError::Conflict(format!(
                    "policy `{}` already exists",
                    req.name
                )));
            }

            let target_sink_id = req.sink_id.unwrap_or(source.sink_id);
            if !guard.sinks.contains_key(&target_sink_id) {
                return Err(ServerError::NotFound {
                    resource: "sink",
                    id: target_sink_id.to_string(),
                });
            }
            let target_environment = req.environment.unwrap_or(source.environment);
            let target_mode = req.target_mode.unwrap_or(source.target_mode);
            let target_description = req.description.unwrap_or(source.description);

            let copied_source = if req.copy_rules {
                let target_ver = match req.source_version {
                    Some(v) => Some(v),
                    None if source.latest_version > 0 => Some(source.latest_version),
                    None => None,
                };
                match target_ver {
                    Some(ver) => {
                        let pv = guard.policy_versions.get(&(source_policy_id, ver)).ok_or(
                            ServerError::NotFound {
                                resource: "policy_version",
                                id: format!("{source_policy_id}:v{ver}"),
                            },
                        )?;
                        let def = pv.definition.clone();
                        match target_environment {
                            PolicyEnvironment::ProdAnalytics => {
                                validate_policy_definition(target_environment, &def)?;
                            }
                            PolicyEnvironment::LowerEnv => {
                                validate_policy_definition_with_lookup(
                                    target_environment,
                                    &def,
                                    |schema, table, column| {
                                        guard.latest_classification_for_column_name(
                                            source.connection_id,
                                            schema,
                                            table,
                                            column,
                                        )
                                    },
                                )?;
                            }
                        }
                        let definition_hash = hash_policy_definition(&def)?;
                        Some((ver, def, definition_hash))
                    }
                    None => None,
                }
            } else {
                None
            };

            let now = Timestamp::now();
            let new_policy_id = Uuid::new_v4();
            let (latest_version, latest_version_state, copied_from_version) =
                if let Some((source_ver, definition, definition_hash)) = copied_source {
                    let pv = PolicyVersion {
                        id: Uuid::new_v4(),
                        policy_id: new_policy_id,
                        version: 1,
                        state: PolicyVersionState::Draft,
                        author_id: actor.id(),
                        author_display_name: None,
                        author_username: None,
                        definition,
                        definition_hash,
                        created_at: now,
                        submitted_at: None,
                        finalized_at: None,
                    };
                    guard.policy_versions.insert((new_policy_id, 1), pv);
                    (1, Some(PolicyVersionState::Draft), Some(source_ver))
                } else {
                    (0, None, None)
                };

            let cloned = Policy {
                id: new_policy_id,
                name: req.name,
                description: target_description,
                connection_id: source.connection_id,
                sink_id: target_sink_id,
                environment: target_environment,
                target_mode,
                created_by: actor.id(),
                created_at: now,
                latest_version,
                latest_version_state,
                latest_approved_version: None,
                archived_at: None,
                archived_by: None,
            };
            guard.policies.insert(cloned.id, cloned.clone());

            let audit_event = AuditEvent {
                actor_id: Some(actor.id()),
                actor_role: actor.primary_role_label(),
                action: "policy.clone".to_owned(),
                resource_kind: "policy".to_owned(),
                resource_id: cloned.id.to_string(),
                metadata: json!({
                    "name": cloned.name,
                    "environment": cloned.environment,
                    "source_policy_id": source_policy_id,
                    "source_version": copied_from_version,
                    "copy_rules": req.copy_rules,
                }),
            };
            Ok((cloned, audit_event))
        })
        .await
    }

    async fn archive_policy(&self, actor: &AuthUser, policy_id: Uuid) -> Result<Policy> {
        self.audited_write(|guard| {
            let existing =
                guard
                    .policies
                    .get(&policy_id)
                    .cloned()
                    .ok_or(ServerError::NotFound {
                        resource: "policy",
                        id: policy_id.to_string(),
                    })?;
            if existing.archived_at.is_some() {
                return Err(ServerError::Conflict(format!(
                    "policy `{}` is already archived",
                    existing.name
                )));
            }
            if let Some(pipeline) = guard
                .pipelines
                .values()
                .find(|pl| pl.policy_id == policy_id)
            {
                return Err(ServerError::Conflict(format!(
                    "policy `{}` cannot be archived while referenced by pipeline `{}`",
                    existing.name, pipeline.name
                )));
            }
            let policy_version_ids: HashSet<Uuid> = guard
                .policy_versions
                .range((policy_id, 0)..=(policy_id, u32::MAX))
                .map(|(_, pv)| pv.id)
                .collect();
            if let Some(active_run) = guard.runs.values().find(|run| {
                policy_version_ids.contains(&run.policy_version_id)
                    && matches!(
                        run.status,
                        RunStatus::Planned | RunStatus::Running | RunStatus::Committing
                    )
            }) {
                return Err(ServerError::Conflict(format!(
                    "policy `{}` cannot be archived while run `{}` is {}",
                    existing.name,
                    active_run.id,
                    run_status_label(active_run.status)
                )));
            }

            let archived = Policy {
                archived_at: Some(Timestamp::now()),
                archived_by: Some(actor.id()),
                ..existing
            };
            guard.policies.insert(policy_id, archived.clone());
            let audit_event = AuditEvent {
                actor_id: Some(actor.id()),
                actor_role: actor.primary_role_label(),
                action: "policy.archive".to_owned(),
                resource_kind: "policy".to_owned(),
                resource_id: policy_id.to_string(),
                metadata: json!({"name": archived.name}),
            };
            Ok((archived, audit_event))
        })
        .await
    }

    async fn restore_policy(&self, actor: &AuthUser, policy_id: Uuid) -> Result<Policy> {
        self.audited_write(|guard| {
                let existing =
                    guard
                        .policies
                        .get(&policy_id)
                        .cloned()
                        .ok_or(ServerError::NotFound {
                            resource: "policy",
                            id: policy_id.to_string(),
                        })?;
                if existing.archived_at.is_none() {
                    return Err(ServerError::Conflict(format!(
                        "policy `{}` is not archived",
                        existing.name
                    )));
                }
                if guard.policies.values().any(|p| {
                    p.id != policy_id && p.archived_at.is_none() && p.name == existing.name
                }) {
                    return Err(ServerError::Conflict(format!(
                        "cannot restore policy `{}` because an active policy with the same name already exists",
                        existing.name
                    )));
                }

                let restored = Policy {
                    archived_at: None,
                    archived_by: None,
                    ..existing
                };
                guard.policies.insert(policy_id, restored.clone());
                let audit_event = AuditEvent {
                    actor_id: Some(actor.id()),
                    actor_role: actor.primary_role_label(),
                    action: "policy.restore".to_owned(),
                    resource_kind: "policy".to_owned(),
                    resource_id: policy_id.to_string(),
                    metadata: json!({"name": restored.name}),
                };
                Ok((restored, audit_event))
}).await
    }

    async fn create_policy_version(
        &self,
        actor: &AuthUser,
        policy_id: Uuid,
        req: CreatePolicyVersionRequest,
    ) -> Result<PolicyVersion> {
        self.audited_write(|guard| {
                let (connection_id, environment) = {
                    let policy = guard
                        .policies
                        .get(&policy_id)
                        .ok_or(ServerError::NotFound {
                            resource: "policy",
                            id: policy_id.to_string(),
                        })?;
                    if policy.archived_at.is_some() {
                        return Err(ServerError::Conflict(format!(
                            "archived policy `{}` cannot be modified",
                            policy.name
                        )));
                    }
                    (policy.connection_id, policy.environment)
                };

                match environment {
                    PolicyEnvironment::ProdAnalytics => {
                        validate_policy_definition(environment, &req.definition)?;
                    }
                    PolicyEnvironment::LowerEnv => {
                        validate_policy_definition_with_lookup(
                            environment,
                            &req.definition,
                            |schema, table, column| {
                                guard.latest_classification_for_column_name(
                                    connection_id,
                                    schema,
                                    table,
                                    column,
                                )
                            },
                        )?;
                    }
                }
                let definition_hash = hash_policy_definition(&req.definition)?;

                let policy = guard
                    .policies
                    .get_mut(&policy_id)
                    .ok_or(ServerError::NotFound {
                        resource: "policy",
                        id: policy_id.to_string(),
                    })?;
                let next_ver = policy
                    .latest_version
                    .checked_add(1)
                    .ok_or_else(|| ServerError::Internal("policy version overflow".to_owned()))?;
                policy.latest_version = next_ver;
                policy.latest_version_state = Some(PolicyVersionState::Draft);

                let pv = PolicyVersion {
                    id: Uuid::new_v4(),
                    policy_id,
                    version: next_ver,
                    state: PolicyVersionState::Draft,
                    author_id: actor.id(),
                    author_display_name: None,
                    author_username: None,
                    definition: req.definition,
                    definition_hash,
                    created_at: Timestamp::now(),
                    submitted_at: None,
                    finalized_at: None,
                };
                guard
                    .policy_versions
                    .insert((policy_id, next_ver), pv.clone());
                let enriched_pv = guard.enrich_policy_version(&pv);
                let audit_event = AuditEvent {
                    actor_id: Some(actor.id()),
                    actor_role: actor.primary_role_label(),
                    action: "policy.version.draft".to_owned(),
                    resource_kind: "policy_version".to_owned(),
                    resource_id: pv.id.to_string(),
                    metadata: json!({"policy_id": policy_id, "version": next_ver, "definition_hash": pv.definition_hash}),
                };
                Ok((enriched_pv, audit_event))
}).await
    }

    async fn submit_policy_version(
        &self,
        actor: &AuthUser,
        policy_id: Uuid,
        version: u32,
    ) -> Result<PolicyVersion> {
        self.audited_write(|guard| {
            if let Some(policy) = guard.policies.get(&policy_id)
                && policy.archived_at.is_some()
            {
                return Err(ServerError::Conflict(format!(
                    "archived policy `{}` cannot be modified",
                    policy.name
                )));
            }
            let pv = guard.policy_versions.get_mut(&(policy_id, version)).ok_or(
                ServerError::NotFound {
                    resource: "policy_version",
                    id: format!("{policy_id}:v{version}"),
                },
            )?;
            if pv.state != PolicyVersionState::Draft {
                return Err(ServerError::Conflict(format!(
                    "policy version v{version} cannot be submitted from state {:?}",
                    pv.state
                )));
            }
            pv.state = PolicyVersionState::InReview;
            pv.submitted_at = Some(Timestamp::now());
            let updated = pv.clone();
            if let Some(policy) = guard.policies.get_mut(&policy_id)
                && policy.latest_version == version
            {
                policy.latest_version_state = Some(PolicyVersionState::InReview);
            }
            let enriched_updated = guard.enrich_policy_version(&updated);
            let audit_event = AuditEvent {
                actor_id: Some(actor.id()),
                actor_role: actor.primary_role_label(),
                action: "policy.version.submit".to_owned(),
                resource_kind: "policy_version".to_owned(),
                resource_id: updated.id.to_string(),
                metadata: json!({"policy_id": policy_id, "version": version}),
            };
            Ok((enriched_updated, audit_event))
        })
        .await
    }

    async fn approve_policy_version(
        &self,
        actor: &AuthUser,
        policy_id: Uuid,
        version: u32,
        req: ApprovalDecisionRequest,
    ) -> Result<PolicyDecisionResponse> {
        self.audited_write(|guard| {
                let (connection_id, environment) = {
                    let policy = guard
                        .policies
                        .get(&policy_id)
                        .ok_or(ServerError::NotFound {
                            resource: "policy",
                            id: policy_id.to_string(),
                        })?;
                    if policy.archived_at.is_some() {
                        return Err(ServerError::Conflict(format!(
                            "archived policy `{}` cannot be modified",
                            policy.name
                        )));
                    }
                    (policy.connection_id, policy.environment)
                };

                let author_id = {
                    let pv = guard.policy_versions.get(&(policy_id, version)).ok_or(
                        ServerError::NotFound {
                            resource: "policy_version",
                            id: format!("{policy_id}:v{version}"),
                        },
                    )?;

                    // Four-eyes rule: author cannot approve their own policy version!
                    enforce_four_eyes(pv.author_id, actor.id())?;

                    if pv.state != PolicyVersionState::InReview {
                        return Err(ServerError::Conflict(format!(
                            "policy version v{version} must be in_review before approval (current: {:?})",
                            pv.state
                        )));
                    }

                    // Re-validate governance rules right before approval against latest catalog classifications.
                    match environment {
                        PolicyEnvironment::ProdAnalytics => {
                            validate_policy_definition(environment, &pv.definition)?;
                        }
                        PolicyEnvironment::LowerEnv => {
                            validate_policy_definition_with_lookup(
                                environment,
                                &pv.definition,
                                |schema, table, column| {
                                    guard.latest_classification_for_column_name(
                                        connection_id,
                                        schema,
                                        table,
                                        column,
                                    )
                                },
                            )?;
                        }
                    }

                    pv.author_id
                };

                // Retire any previously approved version of the same policy.
                for ((pid, ver), existing) in &mut guard.policy_versions {
                    if *pid == policy_id
                        && *ver != version
                        && existing.state == PolicyVersionState::Approved
                    {
                        existing.state = PolicyVersionState::Retired;
                    }
                }

                let pv = guard.policy_versions.get_mut(&(policy_id, version)).ok_or(
                    ServerError::NotFound {
                        resource: "policy_version",
                        id: format!("{policy_id}:v{version}"),
                    },
                )?;
                pv.state = PolicyVersionState::Approved;
                pv.finalized_at = Some(Timestamp::now());
                let updated = pv.clone();
                if let Some(latest_ver) = guard.policies.get(&policy_id).map(|p| p.latest_version) {
                    let latest_state = guard
                        .policy_versions
                        .get(&(policy_id, latest_ver))
                        .map(|v| v.state);
                    if let Some(policy) = guard.policies.get_mut(&policy_id) {
                        policy.latest_version_state = latest_state;
                        policy.latest_approved_version = Some(version);
                    }
                }

                let approval = ApprovalRecord {
                    id: Uuid::new_v4(),
                    policy_version_id: updated.id,
                    approver_id: actor.id(),
                    approver_display_name: None,
                    approver_username: None,
                    decision: ApprovalDecision::Approved,
                    comment: req.comment,
                    created_at: Timestamp::now(),
                };
                guard
                    .approvals
                    .entry(updated.id)
                    .or_default()
                    .push(approval.clone());
                let enriched_version = guard.enrich_policy_version(&updated);
                let enriched_approval = guard.enrich_approval_record(&approval);

                // Automatically resolve unresolved schema drift records addressed by this newly
                // approved policy version.
                let auto_resolve_now = Timestamp::now();
                let mut auto_resolved_drift_ids: Vec<Uuid> = Vec::new();
                let candidate_ids: Vec<Uuid> = guard
                    .unresolved_schema_changes_by_connection
                    .get(&connection_id)
                    .map(|ids| ids.iter().copied().collect())
                    .unwrap_or_default();
                let resolution_note = format!("Auto-resolved by approving policy v{version}");
                for change_id in candidate_ids {
                    let addressed = {
                        let Some(change) = guard.schema_changes.get(&change_id) else {
                            continue;
                        };
                        let only_this_or_no_other_policy = change
                            .affected_policy_ids
                            .iter()
                            .all(|pid| *pid == policy_id);
                        if !only_this_or_no_other_policy {
                            false
                        } else {
                            match change.change_kind {
                                SchemaChangeKind::TableRemoved
                                | SchemaChangeKind::ColumnRemoved => {
                                    change.affected_policy_ids.contains(&policy_id)
                                        && !policy_definition_references_change(
                                            &updated.definition,
                                            change,
                                        )
                                }
                                SchemaChangeKind::TypeChanged
                                | SchemaChangeKind::NullabilityChanged
                                | SchemaChangeKind::PrimaryKeyChanged => {
                                    change.affected_policy_ids.contains(&policy_id)
                                }
                                SchemaChangeKind::TableAdded | SchemaChangeKind::ColumnAdded => {
                                    policy_definition_references_change(&updated.definition, change)
                                }
                            }
                        }
                    };
                    if addressed {
                        guard.set_schema_change_status(
                            change_id,
                            SchemaChangeStatus::Resolved,
                            Some(actor.id()),
                            Some(auto_resolve_now),
                            Some(resolution_note.clone()),
                        );
                        auto_resolved_drift_ids.push(change_id);
                    }
                }
                let audit_event = AuditEvent {
                    actor_id: Some(actor.id()),
                    actor_role: actor.primary_role_label(),
                    action: "policy.version.approve".to_owned(),
                    resource_kind: "policy_version".to_owned(),
                    resource_id: updated.id.to_string(),
                    metadata: json!({
                        "policy_id": policy_id,
                        "version": version,
                        "author_id": author_id,
                        "approval_id": approval.id,
                        "auto_resolved_schema_changes": auto_resolved_drift_ids,
                    }),
                };
                Ok((
                    PolicyDecisionResponse {
                        policy_version: enriched_version,
                        approval: enriched_approval,
                    },
                    audit_event,
                ))
}).await
    }

    async fn reject_policy_version(
        &self,
        actor: &AuthUser,
        policy_id: Uuid,
        version: u32,
        req: ApprovalDecisionRequest,
    ) -> Result<PolicyDecisionResponse> {
        self.audited_write(|guard| {
            if let Some(policy) = guard.policies.get(&policy_id)
                && policy.archived_at.is_some()
            {
                return Err(ServerError::Conflict(format!(
                    "archived policy `{}` cannot be modified",
                    policy.name
                )));
            }
            let pv = guard.policy_versions.get_mut(&(policy_id, version)).ok_or(
                ServerError::NotFound {
                    resource: "policy_version",
                    id: format!("{policy_id}:v{version}"),
                },
            )?;

            if pv.state != PolicyVersionState::InReview {
                return Err(ServerError::Conflict(format!(
                    "policy version v{version} must be in_review before rejection (current: {:?})",
                    pv.state
                )));
            }

            pv.state = PolicyVersionState::Rejected;
            pv.finalized_at = Some(Timestamp::now());
            let updated = pv.clone();
            if let Some(policy) = guard.policies.get_mut(&policy_id)
                && policy.latest_version == version
            {
                policy.latest_version_state = Some(PolicyVersionState::Rejected);
            }

            let approval = ApprovalRecord {
                id: Uuid::new_v4(),
                policy_version_id: updated.id,
                approver_id: actor.id(),
                approver_display_name: None,
                approver_username: None,
                decision: ApprovalDecision::Rejected,
                comment: req.comment,
                created_at: Timestamp::now(),
            };
            guard
                .approvals
                .entry(updated.id)
                .or_default()
                .push(approval.clone());
            let enriched_version = guard.enrich_policy_version(&updated);
            let enriched_approval = guard.enrich_approval_record(&approval);
            let audit_event = AuditEvent {
                actor_id: Some(actor.id()),
                actor_role: actor.primary_role_label(),
                action: "policy.version.reject".to_owned(),
                resource_kind: "policy_version".to_owned(),
                resource_id: updated.id.to_string(),
                metadata: json!({
                    "policy_id": policy_id,
                    "version": version,
                    "approval_id": approval.id
                }),
            };
            Ok((
                PolicyDecisionResponse {
                    policy_version: enriched_version,
                    approval: enriched_approval,
                },
                audit_event,
            ))
        })
        .await
    }

    async fn list_policy_versions(
        &self,
        policy_id: Uuid,
        state: Option<PolicyVersionState>,
        include_definition: bool,
    ) -> Result<Vec<PolicyVersionSummary>> {
        let guard = self.read()?;
        if !guard.policies.contains_key(&policy_id) {
            return Err(ServerError::NotFound {
                resource: "policy",
                id: policy_id.to_string(),
            });
        }
        let versions = guard
            .policy_versions
            .range((policy_id, 0)..=(policy_id, u32::MAX))
            .rev()
            .filter(|(_, pv)| state.is_none_or(|s| pv.state == s))
            .map(|(_, pv)| guard.enrich_policy_version_summary(pv, include_definition))
            .collect();
        Ok(versions)
    }

    async fn export_policy(&self, policy_id: Uuid, version: Option<u32>) -> Result<PolicyExport> {
        let guard = self.read()?;
        let policy = guard
            .policies
            .get(&policy_id)
            .cloned()
            .ok_or(ServerError::NotFound {
                resource: "policy",
                id: policy_id.to_string(),
            })?;
        let target_ver = match version {
            Some(v) => v,
            None => guard
                .policy_versions
                .iter()
                .filter(|((pid, _), pv)| {
                    *pid == policy_id && pv.state == PolicyVersionState::Approved
                })
                .map(|((_, v), _)| *v)
                .max()
                .unwrap_or(policy.latest_version),
        };
        guard
            .build_policy_export(&policy, target_ver)
            .ok_or(ServerError::NotFound {
                resource: "policy_version",
                id: format!("{policy_id}:v{target_ver}"),
            })
    }

    async fn list_approval_queue(
        &self,
        show_all: bool,
        include_policy_ids: &[Uuid],
        version_id: Option<Uuid>,
    ) -> Result<Vec<ApprovalQueueEntry>> {
        let guard = self.read()?;
        let include_set: HashSet<Uuid> = include_policy_ids.iter().copied().collect();
        let matched_version: Option<(Uuid, u32)> = version_id.and_then(|vid| {
            guard
                .policy_versions
                .iter()
                .find(|(_, pv)| pv.id == vid)
                .map(|(&(pid, ver), _)| (pid, ver))
        });

        let mut entries = Vec::new();
        for policy in guard.policies.values() {
            if policy.latest_version == 0 {
                continue;
            }
            let matched_ver_for_policy =
                matched_version.and_then(|(pid, ver)| (pid == policy.id).then_some(ver));
            let explicitly_requested =
                include_set.contains(&policy.id) || matched_ver_for_policy.is_some();
            if policy.archived_at.is_some() && !explicitly_requested {
                continue;
            }

            let mut hydrated_policy = policy.clone();
            hydrated_policy.latest_approved_version = guard
                .policy_versions
                .range((policy.id, 0)..=(policy.id, u32::MAX))
                .rev()
                .find(|(_, pv)| pv.state == PolicyVersionState::Approved)
                .map(|((_, v), _)| *v);
            let baseline_for = |target_ver: u32| -> Option<PolicyExport> {
                let prev_ver = hydrated_policy
                    .latest_approved_version
                    .filter(|&approved| approved < target_ver)
                    .or_else(|| (target_ver > 1).then_some(target_ver - 1))?;
                guard.build_policy_export(&hydrated_policy, prev_ver)
            };

            let include_latest = show_all
                || hydrated_policy.latest_version_state == Some(PolicyVersionState::InReview)
                || include_set.contains(&hydrated_policy.id)
                || matched_ver_for_policy == Some(hydrated_policy.latest_version);

            if include_latest
                && let Some(current) =
                    guard.build_policy_export(&hydrated_policy, hydrated_policy.latest_version)
            {
                let previous = baseline_for(hydrated_policy.latest_version);
                entries.push(ApprovalQueueEntry {
                    policy: hydrated_policy.clone(),
                    current,
                    previous,
                });
            }

            if let Some(target_ver) = matched_ver_for_policy
                && target_ver != hydrated_policy.latest_version
                && let Some(current) = guard.build_policy_export(&hydrated_policy, target_ver)
            {
                let previous = baseline_for(target_ver);
                entries.push(ApprovalQueueEntry {
                    policy: hydrated_policy.clone(),
                    current,
                    previous,
                });
            }
        }
        Ok(entries)
    }

    async fn load_policy_preview_context(
        &self,
        actor: &AuthUser,
        policy_id: Uuid,
        req: &crate::models::PolicyPreviewRequest,
    ) -> Result<crate::preview::PolicyPreviewContext> {
        use std::collections::BTreeSet;

        use crate::models::{MAX_PREVIEW_SAMPLES, PreviewSampleSource};
        use crate::preview::{ColumnCachedSamples, PolicyPreviewContext, validate_preview_request};

        // Defense-in-depth RBAC enforcement inside the store boundary prior to any sample access
        // or audit append.
        actor.require_permission(Permission::SamplesViewMasked)?;
        if !actor.has_permission(Permission::PoliciesAuthor)
            && !actor.has_permission(Permission::PoliciesApprove)
        {
            return Err(ServerError::Forbidden(
                "endpoint requires permission `policies:author` or `policies:approve`".to_owned(),
            ));
        }
        if req.use_unmasked {
            actor.require_permission(Permission::SamplesUnmask)?;
        }

        // Validate request structure, bounds, and reason before any store lookup or audit append.
        validate_preview_request(req)?;

        let target_col_names: BTreeSet<&str> = if let Some(ref col) = req.column {
            BTreeSet::from([col.as_str()])
        } else {
            req.table_rule
                .columns
                .iter()
                .map(|c| c.column.as_str())
                .collect()
        };
        let table_ref = format!(
            "{}.{}",
            req.table_rule.schema_name, req.table_rule.table_name
        );

        let (
            environment,
            snapshot_id,
            catalog_columns,
            catalog_classifications,
            column_samples,
            unmasked_access_records,
        ) = {
            let guard = self.read()?;
            let policy = guard
                .policies
                .get(&policy_id)
                .ok_or(ServerError::NotFound {
                    resource: "policy",
                    id: policy_id.to_string(),
                })?;

            let snapshot_id = match req.snapshot_id {
                Some(sid) => {
                    let Some(snap) = guard.snapshots.get(&sid) else {
                        return Err(ServerError::NotFound {
                            resource: "snapshot",
                            id: sid.to_string(),
                        });
                    };
                    if snap.connection_id != policy.connection_id {
                        return Err(ServerError::Validation(format!(
                            "snapshot `{sid}` does not belong to policy connection `{}`",
                            policy.connection_id
                        )));
                    }
                    Some(sid)
                }
                None => guard.latest_snapshot_id_for_connection(policy.connection_id),
            };

            let mut catalog_columns = BTreeMap::new();
            let mut catalog_classifications = BTreeMap::new();
            if let Some(sid) = snapshot_id
                && let Some(tables) = guard.catalog_tables.get(&sid)
                && let Some(tbl) = tables.iter().find(|t| {
                    t.schema_name == req.table_rule.schema_name
                        && t.table_name == req.table_rule.table_name
                })
            {
                for col in &tbl.columns {
                    let mut dto = col.clone();
                    if let Some(approved) = guard.latest_classification_for_column(col.id) {
                        dto.classification_label = Some(approved.label.as_str().to_owned());
                        catalog_classifications.insert(col.name.clone(), approved.label);
                    } else if let Some(label) = col
                        .classification_label
                        .as_deref()
                        .and_then(|s| s.parse::<ClassificationLabel>().ok())
                    {
                        catalog_classifications.insert(col.name.clone(), label);
                    }
                    catalog_columns.insert(col.name.clone(), dto);
                }
            }

            let mut column_samples: BTreeMap<String, ColumnCachedSamples> = BTreeMap::new();
            let mut unmasked_access_records: Vec<(String, usize)> = Vec::new();
            if let Some(sid) = snapshot_id {
                // Collect and deterministically sort matching suggestions by descending confidence
                // score, tie-broken by suggestion ID, so sample selection never depends on map order.
                let start_key = (table_ref.clone(), String::new(), Uuid::nil());
                let mut matching_suggestions: Vec<&ClassificationSuggestion> = guard
                    .suggestions_by_snapshot
                    .get(&sid)
                    .map(|entries| {
                        entries
                            .range((Bound::Included(start_key), Bound::Unbounded))
                            .take_while(|(t, _, _)| t == &table_ref)
                            .filter(|(_, col_name, _)| target_col_names.contains(col_name.as_str()))
                            .filter_map(|(_, _, sug_id)| guard.suggestions.get(sug_id))
                            .collect()
                    })
                    .unwrap_or_default();
                matching_suggestions
                    .sort_by(|a, b| b.score.total_cmp(&a.score).then_with(|| a.id.cmp(&b.id)));

                for suggestion in matching_suggestions {
                    if column_samples.contains_key(&suggestion.column_name) {
                        continue;
                    }
                    if req.use_unmasked
                        && let Some(unmasked) = guard.unmasked_samples.get(&suggestion.id)
                    {
                        let vals: Vec<String> = unmasked
                            .expose_secret()
                            .iter()
                            .take(MAX_PREVIEW_SAMPLES)
                            .cloned()
                            .collect();
                        if !vals.is_empty() {
                            unmasked_access_records
                                .push((suggestion.column_name.clone(), vals.len()));
                            column_samples.insert(
                                suggestion.column_name.clone(),
                                ColumnCachedSamples {
                                    source: PreviewSampleSource::CatalogUnmasked,
                                    values: Sensitive::new(Zeroizing::new(vals)),
                                },
                            );
                            continue;
                        }
                    }
                    if !suggestion.masked_samples.is_empty() {
                        let vals: Vec<String> = suggestion
                            .masked_samples
                            .iter()
                            .take(MAX_PREVIEW_SAMPLES)
                            .cloned()
                            .collect();
                        column_samples.insert(
                            suggestion.column_name.clone(),
                            ColumnCachedSamples {
                                source: PreviewSampleSource::CatalogMasked,
                                values: Sensitive::new(Zeroizing::new(vals)),
                            },
                        );
                    }
                }
            }

            (
                policy.environment,
                snapshot_id,
                catalog_columns,
                catalog_classifications,
                column_samples,
                unmasked_access_records,
            )
        };

        let audit_entry_id = if req.use_unmasked {
            let reason = req.reason.as_deref().map(str::trim).unwrap_or_default();
            let accessed_columns: Vec<&str> = unmasked_access_records
                .iter()
                .map(|(col, _)| col.as_str())
                .collect();
            let total_samples: usize = unmasked_access_records.iter().map(|(_, n)| *n).sum();
            // Audit metadata records identifiers, counts, and reason — NEVER sample inputs or outputs!
            let audit_entry = self
                .append_audit_event(AuditEvent {
                    actor_id: Some(actor.id()),
                    actor_role: actor.primary_role_label(),
                    action: "sample.preview_unmasked".to_owned(),
                    resource_kind: "policy".to_owned(),
                    resource_id: policy_id.to_string(),
                    metadata: json!({
                        "table": table_ref,
                        "columns": accessed_columns,
                        "sample_count": total_samples,
                        "reason": reason,
                    }),
                })
                .await?;

            Some(audit_entry.id)
        } else {
            None
        };

        Ok(PolicyPreviewContext {
            policy_id,
            environment,
            snapshot_id,
            catalog_columns,
            catalog_classifications,
            column_samples,
            audit_entry_id,
        })
    }

    async fn load_policy_privacy_summary_context(
        &self,
        policy_id: Uuid,
        req: &crate::models::PolicyPrivacySummaryRequest,
    ) -> Result<crate::privacy::PolicyPrivacySummaryContext> {
        let guard = self.read()?;
        let policy = guard
            .policies
            .get(&policy_id)
            .ok_or(ServerError::NotFound {
                resource: "policy",
                id: policy_id.to_string(),
            })?;
        let environment = policy.environment;

        let snapshot_id = match req.snapshot_id {
            Some(sid) => {
                let Some(snap) = guard.snapshots.get(&sid) else {
                    return Err(ServerError::NotFound {
                        resource: "snapshot",
                        id: sid.to_string(),
                    });
                };
                if snap.connection_id != policy.connection_id {
                    return Err(ServerError::Validation(format!(
                        "snapshot `{sid}` does not belong to policy connection `{}`",
                        policy.connection_id
                    )));
                }
                Some(sid)
            }
            None => guard.latest_snapshot_id_for_connection(policy.connection_id),
        };

        let resolved_definition = if let Some(ref draft) = req.definition {
            draft.clone()
        } else if let Some(ver) = req.version {
            guard
                .policy_versions
                .get(&(policy_id, ver))
                .map(|pv| pv.definition.clone())
                .ok_or(ServerError::NotFound {
                    resource: "policy_version",
                    id: format!("{policy_id}:v{ver}"),
                })?
        } else if policy.latest_version > 0 {
            guard
                .policy_versions
                .get(&(policy_id, policy.latest_version))
                .map(|pv| pv.definition.clone())
                .unwrap_or(crate::models::PolicyDefinition {
                    tables: Vec::new(),
                    subsetting: None,
                })
        } else {
            crate::models::PolicyDefinition {
                tables: Vec::new(),
                subsetting: None,
            }
        };

        let catalog_tables: Arc<Vec<CatalogTableDto>> = snapshot_id
            .and_then(|sid| guard.catalog_tables.get(&sid))
            .map(Arc::clone)
            .unwrap_or_default();

        let mut approved_labels: BTreeMap<Uuid, ClassificationLabel> = BTreeMap::new();
        for table in catalog_tables.iter() {
            for col in &table.columns {
                if let Some(approved) = guard.latest_classification_for_column(col.id) {
                    approved_labels.insert(col.id, approved.label);
                }
            }
        }

        // Collect only non-rejected suggestion metadata (never sample values) for the resolved snapshot.
        let suggestions: Vec<ClassificationSuggestion> = snapshot_id
            .and_then(|sid| guard.suggestions_by_snapshot.get(&sid))
            .map(|entries| {
                entries
                    .iter()
                    .filter_map(|(_, _, sug_id)| guard.suggestions.get(sug_id))
                    .filter(|s| s.status != SuggestionStatus::Rejected)
                    .map(|s| ClassificationSuggestion {
                        id: s.id,
                        snapshot_id: s.snapshot_id,
                        column_id: s.column_id,
                        table_ref: s.table_ref.clone(),
                        column_name: s.column_name.clone(),
                        suggested_label: s.suggested_label,
                        recommended_action: s.recommended_action.clone(),
                        detector: s.detector.clone(),
                        score: s.score,
                        match_rate: s.match_rate,
                        evidence_hash: s.evidence_hash.clone(),
                        masked_samples: Vec::new(),
                        status: s.status,
                        approved_classification: None,
                    })
                    .collect()
            })
            .unwrap_or_default();

        Ok(crate::privacy::PolicyPrivacySummaryContext {
            policy_id,
            snapshot_id,
            environment,
            definition: resolved_definition,
            catalog_tables,
            approved_labels,
            suggestions,
        })
    }

    async fn list_pipelines(&self) -> Result<Vec<Pipeline>> {
        self.list_pipelines_filtered(PipelineListParams::default())
            .await
    }

    async fn list_pipelines_filtered(&self, params: PipelineListParams) -> Result<Vec<Pipeline>> {
        let query = params
            .q
            .as_deref()
            .map(str::trim)
            .filter(|q| !q.is_empty())
            .map(str::to_lowercase);
        let guard = self.read()?;
        Ok(guard
            .pipelines
            .values()
            .filter(|p| {
                if let Some(ref needle) = query
                    && !p.name.to_lowercase().contains(needle)
                {
                    return false;
                }
                match params.schedule_status {
                    None => true,
                    Some(PipelineScheduleStatus::Active) => {
                        p.schedule_cron.is_some() && p.schedule_enabled
                    }
                    Some(PipelineScheduleStatus::Paused) => {
                        p.schedule_cron.is_some() && !p.schedule_enabled
                    }
                    Some(PipelineScheduleStatus::Manual) => p.schedule_cron.is_none(),
                }
            })
            .cloned()
            .collect())
    }

    async fn create_pipeline(
        &self,
        actor: &AuthUser,
        req: CreatePipelineRequest,
    ) -> Result<Pipeline> {
        if req.name.trim().is_empty() {
            return Err(ServerError::Validation(
                "pipeline name must be non-empty".to_owned(),
            ));
        }
        let now = Timestamp::now();
        let incoming_tz = parse_incoming_schedule_timezone(req.schedule_timezone.map(Some))?;
        let (schedule_cron, schedule_timezone, schedule_enabled, next_run_at) = match req
            .schedule_cron
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(raw_cron) => {
                let parsed = CronSchedule::parse(raw_cron)
                    .map_err(|err| ServerError::BadRequest(err.to_string()))?;
                let (tz_name, tz) = match incoming_tz {
                    Some(Some((name, tz))) => (Some(name), tz),
                    _ => (None, TimeZone::UTC),
                };
                let next = parsed
                    .next_run_after_in_tz(now, &tz)
                    .map_err(|err| ServerError::BadRequest(err.to_string()))?;
                (
                    Some(parsed.expression().to_owned()),
                    tz_name,
                    true,
                    Some(next),
                )
            }
            None => (None, None, false, None),
        };
        self.audited_write(|guard| {
            let policy = guard.validate_pipeline_write_bindings(
                req.connection_id,
                req.sink_id,
                req.policy_id,
                req.policy_version,
                req.target_mode,
            )?;
            if guard.pipelines.values().any(|p| p.name == req.name) {
                return Err(ServerError::Conflict(format!(
                    "pipeline `{}` already exists",
                    req.name
                )));
            }

            let drift_policy = req.drift_policy.unwrap_or_else(|| {
                if policy.environment == PolicyEnvironment::LowerEnv {
                    DriftPolicy::BlockBreaking
                } else {
                    DriftPolicy::Warn
                }
            });

            let pipeline = Pipeline {
                id: Uuid::new_v4(),
                name: req.name,
                connection_id: req.connection_id,
                sink_id: req.sink_id,
                policy_id: req.policy_id,
                policy_version: req.policy_version,
                target_mode: req.target_mode,
                drift_policy,
                schedule_cron,
                schedule_timezone,
                schedule_enabled,
                next_run_at,
                last_scheduled_at: None,
                consecutive_failures: 0,
                first_failure_at: None,
                failure_warning_sent_at: None,
                auto_disabled_at: None,
                auto_disable_reason: None,
                failure_warning_count: Some(DEFAULT_FAILURE_WARNING_COUNT),
                failure_warning_window_hours: DEFAULT_FAILURE_WARNING_WINDOW_HOURS,
                failure_auto_disable_count: Some(DEFAULT_FAILURE_AUTO_DISABLE_COUNT),
                failure_auto_disable_window_hours: DEFAULT_FAILURE_AUTO_DISABLE_WINDOW_HOURS,
                created_by: actor.id(),
                created_at: now,
            };
            guard.index_pipeline(&pipeline);
            guard.pipelines.insert(pipeline.id, pipeline.clone());
            let audit_event = AuditEvent {
                actor_id: Some(actor.id()),
                actor_role: actor.primary_role_label(),
                action: "pipeline.create".to_owned(),
                resource_kind: "pipeline".to_owned(),
                resource_id: pipeline.id.to_string(),
                metadata: json!({
                    "name": pipeline.name,
                    "policy_id": pipeline.policy_id,
                    "policy_version": pipeline.policy_version,
                    "drift_policy": pipeline.drift_policy.as_str(),
                    "schedule_cron": pipeline.schedule_cron,
                    "schedule_timezone": pipeline.schedule_timezone,
                    "schedule_enabled": pipeline.schedule_enabled,
                    "next_run_at": pipeline.next_run_at,
                }),
            };
            Ok((pipeline, audit_event))
        })
        .await
    }

    async fn clone_pipeline(
        &self,
        actor: &AuthUser,
        source_pipeline_id: Uuid,
        req: ClonePipelineRequest,
    ) -> Result<Pipeline> {
        let trimmed_name = req.name.trim().to_owned();
        if trimmed_name.is_empty() {
            return Err(ServerError::Validation(
                "pipeline name must be non-empty".to_owned(),
            ));
        }
        let parsed_incoming_cron = parse_incoming_schedule_cron(req.schedule_cron)?;
        let parsed_incoming_tz = parse_incoming_schedule_timezone(req.schedule_timezone)?;
        let now = Timestamp::now();
        self.audited_write(|guard| {
            let source =
                guard
                    .pipelines
                    .get(&source_pipeline_id)
                    .cloned()
                    .ok_or(ServerError::NotFound {
                        resource: "pipeline",
                        id: source_pipeline_id.to_string(),
                    })?;

            let connection_id = req.connection_id.unwrap_or(source.connection_id);
            let sink_id = req.sink_id.unwrap_or(source.sink_id);
            let policy_id = req.policy_id.unwrap_or(source.policy_id);
            let policy_version = req.policy_version.unwrap_or(source.policy_version);
            let target_mode = req.target_mode.unwrap_or(source.target_mode);
            let drift_policy = req.drift_policy.unwrap_or(source.drift_policy);

            guard.validate_pipeline_write_bindings(
                connection_id,
                sink_id,
                policy_id,
                policy_version,
                target_mode,
            )?;
            if guard.pipelines.values().any(|p| p.name == trimmed_name) {
                return Err(ServerError::Conflict(format!(
                    "pipeline `{trimmed_name}` already exists"
                )));
            }

            // Default schedule_enabled to false on clones unless explicitly enabled.
            let desired_enabled = req.schedule_enabled.unwrap_or(false);
            let (effective_tz_name, effective_tz) = match parsed_incoming_tz {
                Some(None) => (None, TimeZone::UTC),
                Some(Some((name, tz))) => (Some(name), tz),
                None => {
                    let tz = resolve_stored_timezone(source.schedule_timezone.as_deref())?;
                    (source.schedule_timezone.clone(), tz)
                }
            };
            let (schedule_cron, schedule_timezone, schedule_enabled, next_run_at) =
                match parsed_incoming_cron {
                    Some(None) => {
                        if desired_enabled {
                            return Err(ServerError::BadRequest(
                                "cannot enable schedule without a cron expression".to_owned(),
                            ));
                        }
                        (None, None, false, None)
                    }
                    Some(Some(parsed)) => {
                        let next = if desired_enabled {
                            Some(
                                parsed
                                    .next_run_after_in_tz(now, &effective_tz)
                                    .map_err(|err| ServerError::BadRequest(err.to_string()))?,
                            )
                        } else {
                            None
                        };
                        (
                            Some(parsed.expression().to_owned()),
                            effective_tz_name,
                            desired_enabled,
                            next,
                        )
                    }
                    None => match source.schedule_cron.as_deref() {
                        Some(existing_cron) => {
                            let next = if desired_enabled {
                                let parsed = CronSchedule::parse(existing_cron)
                                    .map_err(|err| ServerError::BadRequest(err.to_string()))?;
                                Some(
                                    parsed
                                        .next_run_after_in_tz(now, &effective_tz)
                                        .map_err(|err| ServerError::BadRequest(err.to_string()))?,
                                )
                            } else {
                                None
                            };
                            (
                                Some(existing_cron.to_owned()),
                                effective_tz_name,
                                desired_enabled,
                                next,
                            )
                        }
                        None => {
                            if desired_enabled {
                                return Err(ServerError::BadRequest(
                                    "cannot enable schedule without a cron expression".to_owned(),
                                ));
                            }
                            (None, None, false, None)
                        }
                    },
                };

            let pipeline = Pipeline {
                id: Uuid::new_v4(),
                name: trimmed_name,
                connection_id,
                sink_id,
                policy_id,
                policy_version,
                target_mode,
                drift_policy,
                schedule_cron,
                schedule_timezone,
                schedule_enabled,
                next_run_at,
                last_scheduled_at: None,
                consecutive_failures: 0,
                first_failure_at: None,
                failure_warning_sent_at: None,
                auto_disabled_at: None,
                auto_disable_reason: None,
                failure_warning_count: source.failure_warning_count,
                failure_warning_window_hours: source.failure_warning_window_hours,
                failure_auto_disable_count: source.failure_auto_disable_count,
                failure_auto_disable_window_hours: source.failure_auto_disable_window_hours,
                created_by: actor.id(),
                created_at: now,
            };
            guard.index_pipeline(&pipeline);
            guard.pipelines.insert(pipeline.id, pipeline.clone());
            let audit_event = AuditEvent {
                actor_id: Some(actor.id()),
                actor_role: actor.primary_role_label(),
                action: "pipeline.clone".to_owned(),
                resource_kind: "pipeline".to_owned(),
                resource_id: pipeline.id.to_string(),
                metadata: json!({
                    "name": pipeline.name,
                    "source_pipeline_id": source_pipeline_id,
                    "policy_id": pipeline.policy_id,
                    "policy_version": pipeline.policy_version,
                    "drift_policy": pipeline.drift_policy.as_str(),
                    "schedule_cron": pipeline.schedule_cron,
                    "schedule_timezone": pipeline.schedule_timezone,
                    "schedule_enabled": pipeline.schedule_enabled,
                    "next_run_at": pipeline.next_run_at,
                }),
            };
            Ok((pipeline, audit_event))
        })
        .await
    }

    async fn update_pipeline(
        &self,
        actor: &AuthUser,
        pipeline_id: Uuid,
        req: UpdatePipelineRequest,
    ) -> Result<Pipeline> {
        let parsed_incoming_cron = parse_incoming_schedule_cron(req.schedule_cron)?;
        let parsed_incoming_tz = parse_incoming_schedule_timezone(req.schedule_timezone)?;

        let now = Timestamp::now();
        self.audited_write(|guard| {
            let existing = guard.pipelines.get(&pipeline_id).cloned().ok_or_else(|| {
                ServerError::NotFound {
                    resource: "pipeline",
                    id: pipeline_id.to_string(),
                }
            })?;

            if let Some(active_run) = guard.find_blocking_active_run(pipeline_id) {
                return Err(ServerError::Conflict(format!(
                    "pipeline `{}` cannot be updated while run `{}` is {}",
                    existing.name,
                    active_run.id,
                    run_status_label(active_run.status)
                )));
            }

            let next_name = match req.name {
                Some(name) => {
                    let trimmed = name.trim();
                    if trimmed.is_empty() {
                        return Err(ServerError::Validation(
                            "pipeline name must be non-empty".to_owned(),
                        ));
                    }
                    if guard
                        .pipelines
                        .values()
                        .any(|p| p.id != pipeline_id && p.name == trimmed)
                    {
                        return Err(ServerError::Conflict(format!(
                            "pipeline `{trimmed}` already exists"
                        )));
                    }
                    trimmed.to_owned()
                }
                None => existing.name.clone(),
            };
            let next_connection_id = req.connection_id.unwrap_or(existing.connection_id);
            let next_sink_id = req.sink_id.unwrap_or(existing.sink_id);
            let next_policy_id = req.policy_id.unwrap_or(existing.policy_id);
            let next_policy_version = req.policy_version.unwrap_or(existing.policy_version);
            let next_target_mode = req.target_mode.unwrap_or(existing.target_mode);
            let next_drift_policy = req.drift_policy.unwrap_or(existing.drift_policy);
            let tz_updated = parsed_incoming_tz.is_some();
            let (effective_tz_name, effective_tz) = match parsed_incoming_tz {
                Some(None) => (None, TimeZone::UTC),
                Some(Some((name, tz))) => (Some(name), tz),
                None => {
                    let tz = resolve_stored_timezone(existing.schedule_timezone.as_deref())?;
                    (existing.schedule_timezone.clone(), tz)
                }
            };
            let (next_schedule_cron, next_schedule_timezone, next_schedule_enabled, next_run_at) =
                match parsed_incoming_cron {
                    Some(None) => (None, None, false, None),
                    Some(Some(parsed)) => {
                        let was_manual = existing.schedule_cron.is_none();
                        let enabled = if was_manual {
                            true
                        } else {
                            existing.schedule_enabled
                        };
                        let next = if enabled {
                            Some(
                                parsed
                                    .next_run_after_in_tz(now, &effective_tz)
                                    .map_err(|err| ServerError::BadRequest(err.to_string()))?,
                            )
                        } else {
                            None
                        };
                        (
                            Some(parsed.expression().to_owned()),
                            effective_tz_name,
                            enabled,
                            next,
                        )
                    }
                    None => match existing.schedule_cron.as_deref() {
                        Some(existing_cron) if tz_updated => {
                            let next = if existing.schedule_enabled {
                                let parsed = CronSchedule::parse(existing_cron)
                                    .map_err(|err| ServerError::BadRequest(err.to_string()))?;
                                Some(
                                    parsed
                                        .next_run_after_in_tz(now, &effective_tz)
                                        .map_err(|err| ServerError::BadRequest(err.to_string()))?,
                                )
                            } else {
                                None
                            };
                            (
                                Some(existing_cron.to_owned()),
                                effective_tz_name,
                                existing.schedule_enabled,
                                next,
                            )
                        }
                        Some(existing_cron) => (
                            Some(existing_cron.to_owned()),
                            existing.schedule_timezone.clone(),
                            existing.schedule_enabled,
                            existing.next_run_at,
                        ),
                        None => (None, None, false, None),
                    },
                };

            guard.validate_pipeline_write_bindings(
                next_connection_id,
                next_sink_id,
                next_policy_id,
                next_policy_version,
                next_target_mode,
            )?;

            let cleared_to_manual = next_schedule_cron.is_none();
            let updated = Pipeline {
                id: existing.id,
                name: next_name,
                connection_id: next_connection_id,
                sink_id: next_sink_id,
                policy_id: next_policy_id,
                policy_version: next_policy_version,
                target_mode: next_target_mode,
                drift_policy: next_drift_policy,
                schedule_cron: next_schedule_cron,
                schedule_timezone: next_schedule_timezone,
                schedule_enabled: next_schedule_enabled,
                next_run_at,
                last_scheduled_at: existing.last_scheduled_at,
                consecutive_failures: existing.consecutive_failures,
                first_failure_at: existing.first_failure_at,
                failure_warning_sent_at: existing.failure_warning_sent_at,
                auto_disabled_at: if cleared_to_manual {
                    None
                } else {
                    existing.auto_disabled_at
                },
                auto_disable_reason: if cleared_to_manual {
                    None
                } else {
                    existing.auto_disable_reason.clone()
                },
                failure_warning_count: existing.failure_warning_count,
                failure_warning_window_hours: existing.failure_warning_window_hours,
                failure_auto_disable_count: existing.failure_auto_disable_count,
                failure_auto_disable_window_hours: existing.failure_auto_disable_window_hours,
                created_by: existing.created_by,
                created_at: existing.created_at,
            };
            if existing.policy_id != updated.policy_id
                || existing.connection_id != updated.connection_id
            {
                guard.unindex_pipeline(&existing);
                guard.index_pipeline(&updated);
            }
            guard.pipelines.insert(updated.id, updated.clone());
            let audit_event = AuditEvent {
                actor_id: Some(actor.id()),
                actor_role: actor.primary_role_label(),
                action: "pipeline.update".to_owned(),
                resource_kind: "pipeline".to_owned(),
                resource_id: updated.id.to_string(),
                metadata: json!({
                    "name": updated.name,
                    "policy_id": updated.policy_id,
                    "policy_version": updated.policy_version,
                    "connection_id": updated.connection_id,
                    "sink_id": updated.sink_id,
                    "target_mode": target_mode_label(updated.target_mode),
                    "drift_policy": updated.drift_policy.as_str(),
                    "schedule_cron": updated.schedule_cron,
                    "schedule_timezone": updated.schedule_timezone,
                    "schedule_enabled": updated.schedule_enabled,
                    "next_run_at": updated.next_run_at,
                }),
            };
            Ok((updated, audit_event))
        })
        .await
    }

    async fn delete_pipeline(
        &self,
        actor: &AuthUser,
        pipeline_id: Uuid,
    ) -> Result<DeletePipelineResponse> {
        self.audited_write(|guard| {
            let existing = guard.pipelines.get(&pipeline_id).cloned().ok_or_else(|| {
                ServerError::NotFound {
                    resource: "pipeline",
                    id: pipeline_id.to_string(),
                }
            })?;

            if let Some(active_run) = guard.find_blocking_active_run(pipeline_id) {
                return Err(ServerError::Conflict(format!(
                    "pipeline `{}` cannot be deleted while run `{}` is {}",
                    existing.name,
                    active_run.id,
                    run_status_label(active_run.status)
                )));
            }

            guard.pipelines.remove(&pipeline_id);
            guard.unindex_pipeline(&existing);
            // Mirror SQL `ON DELETE SET NULL`: clear `pipeline_id` on historical runs and
            // drop the pipeline's secondary-index bucket while preserving the snapshotted
            // `pipeline_name`, compliance reports, and lineage.
            if let Some(run_keys) = guard.runs_by_pipeline.remove(&pipeline_id) {
                for (_, run_id) in run_keys {
                    if let Some(run) = guard.runs.get_mut(&run_id) {
                        if run.pipeline_name.is_none() {
                            run.pipeline_name = Some(existing.name.clone());
                        }
                        run.pipeline_id = None;
                    }
                }
            }

            let audit_event = AuditEvent {
                actor_id: Some(actor.id()),
                actor_role: actor.primary_role_label(),
                action: "pipeline.delete".to_owned(),
                resource_kind: "pipeline".to_owned(),
                resource_id: pipeline_id.to_string(),
                metadata: json!({"name": existing.name}),
            };
            Ok((
                DeletePipelineResponse {
                    pipeline_id,
                    deleted: true,
                },
                audit_event,
            ))
        })
        .await
    }

    async fn update_pipeline_schedule(
        &self,
        actor: &AuthUser,
        pipeline_id: Uuid,
        req: UpdatePipelineScheduleRequest,
    ) -> Result<Pipeline> {
        // Parse any newly supplied cron expression and timezone before acquiring store locks so
        // invalid syntax fails fast with HTTP 400.
        let parsed_incoming = parse_incoming_schedule_cron(req.schedule_cron)?;
        let parsed_incoming_tz = parse_incoming_schedule_timezone(req.schedule_timezone)?;

        let now = Timestamp::now();
        self.audited_write(|guard| {
            let pipeline = guard
                .pipelines
                .get_mut(&pipeline_id)
                .ok_or(ServerError::NotFound {
                    resource: "pipeline",
                    id: pipeline_id.to_string(),
                })?;

            let next_warn_count = match req.failure_warning_count {
                Some(v) => v,
                None => pipeline.failure_warning_count,
            };
            let next_warn_window_hours = req
                .failure_warning_window_hours
                .unwrap_or(pipeline.failure_warning_window_hours);
            let next_auto_disable_count = match req.failure_auto_disable_count {
                Some(v) => v,
                None => pipeline.failure_auto_disable_count,
            };
            let next_auto_disable_window_hours = req
                .failure_auto_disable_window_hours
                .unwrap_or(pipeline.failure_auto_disable_window_hours);

            if let Some(warn) = next_warn_count
                && warn < 1
            {
                return Err(ServerError::Validation(
                    "failure_warning_count must be at least 1".to_owned(),
                ));
            }
            if let Some(disable) = next_auto_disable_count
                && disable < 1
            {
                return Err(ServerError::Validation(
                    "failure_auto_disable_count must be at least 1".to_owned(),
                ));
            }
            if let (Some(warn), Some(disable)) = (next_warn_count, next_auto_disable_count)
                && warn >= disable
            {
                return Err(ServerError::Validation(
                    "failure_warning_count must be strictly less than failure_auto_disable_count"
                        .to_owned(),
                ));
            }
            if next_warn_window_hours < 1 {
                return Err(ServerError::Validation(
                    "failure_warning_window_hours must be at least 1".to_owned(),
                ));
            }
            if next_auto_disable_window_hours < 1 {
                return Err(ServerError::Validation(
                    "failure_auto_disable_window_hours must be at least 1".to_owned(),
                ));
            }

            let was_enabled = pipeline.schedule_enabled;
            let was_auto_disabled = pipeline.auto_disabled_at.is_some();

            let (effective_tz_name, effective_tz) = match parsed_incoming_tz {
                Some(None) => (None, TimeZone::UTC),
                Some(Some((name, tz))) => (Some(name), tz),
                None => {
                    let tz = resolve_stored_timezone(pipeline.schedule_timezone.as_deref())?;
                    (pipeline.schedule_timezone.clone(), tz)
                }
            };

            match parsed_incoming {
                Some(None) => {
                    if req.schedule_enabled == Some(true) {
                        return Err(ServerError::BadRequest(
                            "cannot enable schedule without a cron expression".to_owned(),
                        ));
                    }
                    pipeline.schedule_cron = None;
                    pipeline.schedule_timezone = None;
                    pipeline.schedule_enabled = false;
                    pipeline.next_run_at = None;
                    pipeline.auto_disabled_at = None;
                    pipeline.auto_disable_reason = None;
                }
                Some(Some(parsed)) => {
                    let was_manual = pipeline.schedule_cron.is_none();
                    let enabled = req.schedule_enabled.unwrap_or(if was_manual {
                        true
                    } else {
                        pipeline.schedule_enabled
                    });
                    let next_run_at = if enabled {
                        Some(
                            parsed
                                .next_run_after_in_tz(now, &effective_tz)
                                .map_err(|err| ServerError::BadRequest(err.to_string()))?,
                        )
                    } else {
                        None
                    };
                    pipeline.schedule_cron = Some(parsed.expression().to_owned());
                    pipeline.schedule_timezone = effective_tz_name;
                    pipeline.schedule_enabled = enabled;
                    pipeline.next_run_at = next_run_at;
                }
                None => {
                    let enabled = req.schedule_enabled.unwrap_or(pipeline.schedule_enabled);
                    if enabled {
                        let existing = pipeline.schedule_cron.as_deref().ok_or_else(|| {
                            ServerError::BadRequest(
                                "cannot enable schedule without a cron expression".to_owned(),
                            )
                        })?;
                        let parsed = CronSchedule::parse(existing)
                            .map_err(|err| ServerError::BadRequest(err.to_string()))?;
                        let next_run_at = parsed
                            .next_run_after_in_tz(now, &effective_tz)
                            .map_err(|err| ServerError::BadRequest(err.to_string()))?;
                        pipeline.schedule_timezone = effective_tz_name;
                        pipeline.schedule_enabled = true;
                        pipeline.next_run_at = Some(next_run_at);
                    } else {
                        if pipeline.schedule_cron.is_some() {
                            pipeline.schedule_timezone = effective_tz_name;
                        } else {
                            pipeline.schedule_timezone = None;
                        }
                        pipeline.schedule_enabled = false;
                        pipeline.next_run_at = None;
                    }
                }
            }

            pipeline.failure_warning_count = next_warn_count;
            pipeline.failure_warning_window_hours = next_warn_window_hours;
            pipeline.failure_auto_disable_count = next_auto_disable_count;
            pipeline.failure_auto_disable_window_hours = next_auto_disable_window_hours;

            if pipeline.schedule_enabled && (!was_enabled || was_auto_disabled) {
                pipeline.consecutive_failures = 0;
                pipeline.first_failure_at = None;
                pipeline.failure_warning_sent_at = None;
                pipeline.auto_disabled_at = None;
                pipeline.auto_disable_reason = None;
            }

            let updated = pipeline.clone();
            let audit_event = AuditEvent {
                actor_id: Some(actor.id()),
                actor_role: actor.primary_role_label(),
                action: "pipeline.schedule.update".to_owned(),
                resource_kind: "pipeline".to_owned(),
                resource_id: updated.id.to_string(),
                metadata: json!({
                    "name": updated.name,
                    "schedule_cron": updated.schedule_cron,
                    "schedule_timezone": updated.schedule_timezone,
                    "schedule_enabled": updated.schedule_enabled,
                    "next_run_at": updated.next_run_at,
                    "failure_warning_count": updated.failure_warning_count,
                    "failure_warning_window_hours": updated.failure_warning_window_hours,
                    "failure_auto_disable_count": updated.failure_auto_disable_count,
                    "failure_auto_disable_window_hours": updated.failure_auto_disable_window_hours,
                }),
            };
            Ok((updated, audit_event))
        })
        .await
    }

    async fn bulk_update_pipeline_schedule(
        &self,
        actor: &AuthUser,
        req: BulkPipelineScheduleRequest,
    ) -> Result<BulkPipelineScheduleResponse> {
        const MAX_BULK_SCHEDULE_IDS: usize = 500;
        if req.pipeline_ids.is_empty() {
            return Err(ServerError::Validation(
                "pipeline_ids must contain at least one pipeline ID".to_owned(),
            ));
        }
        if req.pipeline_ids.len() > MAX_BULK_SCHEDULE_IDS {
            return Err(ServerError::Validation(format!(
                "pipeline_ids exceeds maximum batch size of {MAX_BULK_SCHEDULE_IDS}"
            )));
        }

        let mut unique_ids = Vec::with_capacity(req.pipeline_ids.len());
        let mut seen = BTreeSet::new();
        for id in req.pipeline_ids {
            if seen.insert(id) {
                unique_ids.push(id);
            }
        }

        let now = Timestamp::now();
        self.audited_write_optional(|guard| {
            let mut updated = Vec::new();
            let mut skipped = Vec::new();
            let mut errors = Vec::new();

            for pipeline_id in unique_ids {
                let (policy_id, has_cron, currently_enabled) =
                    match guard.pipelines.get(&pipeline_id) {
                        Some(p) => (p.policy_id, p.schedule_cron.is_some(), p.schedule_enabled),
                        None => {
                            errors.push(BulkPipelineScheduleError {
                                pipeline_id,
                                code: "not_found".to_owned(),
                                message: format!("pipeline `{pipeline_id}` not found"),
                            });
                            continue;
                        }
                    };

                if !has_cron {
                    skipped.push(BulkPipelineScheduleSkipped {
                        pipeline_id,
                        reason: "manual-only pipeline has no cron schedule".to_owned(),
                    });
                    continue;
                }

                if currently_enabled == req.schedule_enabled {
                    skipped.push(BulkPipelineScheduleSkipped {
                        pipeline_id,
                        reason: if req.schedule_enabled {
                            "schedule is already active".to_owned()
                        } else {
                            "schedule is already paused".to_owned()
                        },
                    });
                    continue;
                }

                if req.schedule_enabled
                    && let Some(policy) = guard.policies.get(&policy_id)
                    && policy.archived_at.is_some()
                {
                    errors.push(BulkPipelineScheduleError {
                        pipeline_id,
                        code: "conflict".to_owned(),
                        message: format!(
                            "archived policy `{}` cannot have its pipeline schedule enabled",
                            policy.name
                        ),
                    });
                    continue;
                }

                let Some(pipeline) = guard.pipelines.get_mut(&pipeline_id) else {
                    continue;
                };

                if req.schedule_enabled {
                    let Some(existing_cron) = pipeline.schedule_cron.as_deref() else {
                        continue;
                    };
                    let tz_res = match pipeline.schedule_timezone.as_deref() {
                        Some(name) => parse_timezone(name),
                        None => Ok(TimeZone::UTC),
                    };
                    match tz_res.and_then(|tz| {
                        CronSchedule::parse(existing_cron)
                            .and_then(|parsed| parsed.next_run_after_in_tz(now, &tz))
                    }) {
                        Ok(next_run_at) => {
                            pipeline.schedule_enabled = true;
                            pipeline.next_run_at = Some(next_run_at);
                            updated.push(pipeline.clone());
                        }
                        Err(err) => {
                            errors.push(BulkPipelineScheduleError {
                                pipeline_id,
                                code: "bad_request".to_owned(),
                                message: err.to_string(),
                            });
                        }
                    }
                } else {
                    pipeline.schedule_enabled = false;
                    pipeline.next_run_at = None;
                    updated.push(pipeline.clone());
                }
            }

            let audit_event = if !updated.is_empty() {
                let updated_ids: Vec<Uuid> = updated.iter().map(|p| p.id).collect();
                let skipped_ids: Vec<Uuid> = skipped.iter().map(|s| s.pipeline_id).collect();
                let error_ids: Vec<Uuid> = errors.iter().map(|e| e.pipeline_id).collect();
                Some(AuditEvent {
                    actor_id: Some(actor.id()),
                    actor_role: actor.primary_role_label(),
                    action: "pipeline.schedule.bulk_update".to_owned(),
                    resource_kind: "pipeline".to_owned(),
                    resource_id: "bulk".to_owned(),
                    metadata: json!({
                        "schedule_enabled": req.schedule_enabled,
                        "updated_ids": updated_ids,
                        "skipped_ids": skipped_ids,
                        "error_ids": error_ids,
                        "updated_count": updated.len(),
                        "skipped_count": skipped.len(),
                        "error_count": errors.len(),
                    }),
                })
            } else {
                None
            };

            Ok((
                BulkPipelineScheduleResponse {
                    updated,
                    skipped,
                    errors,
                },
                audit_event,
            ))
        })
        .await
    }

    async fn evaluate_scheduled_pipelines(
        &self,
        now: Timestamp,
    ) -> Result<Vec<ScheduledTickOutcome>> {
        let due_ids: Vec<Uuid> = {
            let guard = self.read()?;
            let mut due: Vec<(Timestamp, Uuid)> = guard
                .pipelines
                .values()
                .filter_map(|p| {
                    if p.schedule_enabled
                        && p.schedule_cron.is_some()
                        && let Some(next_run_at) = p.next_run_at
                        && next_run_at <= now
                    {
                        Some((next_run_at, p.id))
                    } else {
                        None
                    }
                })
                .collect();
            due.sort();
            due.into_iter().map(|(_, id)| id).collect()
        };

        let mut outcomes = Vec::with_capacity(due_ids.len());

        // Kept outside `audited_write*`: loops over due pipelines with per-iteration
        // permit reservation and delegates skip-event enqueuing to `StoreInner::skip_scheduled_pipeline`.
        for pipeline_id in due_ids {
            let audit_permit = self.reserve_audit_slot().await?;
            let maybe_outcome = {
                let mut guard = self.write()?;
                let Some(pipeline_snapshot) = guard.pipelines.get(&pipeline_id).cloned() else {
                    continue;
                };
                if !pipeline_snapshot.schedule_enabled {
                    continue;
                }
                let Some(scheduled_for) = pipeline_snapshot.next_run_at else {
                    continue;
                };
                if scheduled_for > now {
                    continue;
                }
                let Some(ref cron_expr) = pipeline_snapshot.schedule_cron else {
                    continue;
                };
                let parsed = match CronSchedule::parse(cron_expr) {
                    Ok(schedule) => schedule,
                    Err(err) => {
                        tracing::warn!(
                            pipeline_id = %pipeline_id,
                            error = %err,
                            "disabling pipeline with unparseable cron schedule"
                        );
                        if let Some(p) = guard.pipelines.get_mut(&pipeline_id) {
                            p.schedule_enabled = false;
                            p.next_run_at = None;
                        }
                        continue;
                    }
                };
                let tz = match pipeline_snapshot.schedule_timezone.as_deref() {
                    Some(name) => match parse_timezone(name) {
                        Ok(tz) => tz,
                        Err(err) => {
                            tracing::warn!(
                                pipeline_id = %pipeline_id,
                                error = %err,
                                "disabling pipeline with invalid schedule timezone"
                            );
                            if let Some(p) = guard.pipelines.get_mut(&pipeline_id) {
                                p.schedule_enabled = false;
                                p.next_run_at = None;
                            }
                            continue;
                        }
                    },
                    None => TimeZone::UTC,
                };
                let next_slot = parsed
                    .next_run_after_in_tz(now, &tz)
                    .map_err(|err| ServerError::Internal(err.to_string()))?;

                // Governance check: bound policy must be active (not archived) and version Approved.
                let policy_approved = guard
                    .policies
                    .get(&pipeline_snapshot.policy_id)
                    .filter(|policy| policy.archived_at.is_none())
                    .and_then(|policy| {
                        validate_policy_bindings(
                            policy,
                            pipeline_snapshot.connection_id,
                            pipeline_snapshot.sink_id,
                            pipeline_snapshot.target_mode,
                        )
                        .ok()?;
                        guard.policy_versions.get(&(
                            pipeline_snapshot.policy_id,
                            pipeline_snapshot.policy_version,
                        ))
                    })
                    .filter(|pv| pv.state == PolicyVersionState::Approved)
                    .cloned();

                if let Some(pv) = policy_approved {
                    // Overlap protection: skip if any run for this pipeline is planned/running/committing.
                    let active_run_id = guard
                        .find_blocking_active_run(pipeline_id)
                        .map(|run| run.id);

                    if let Some(active_id) = active_run_id {
                        guard.skip_scheduled_pipeline(
                            pipeline_id,
                            scheduled_for,
                            next_slot,
                            ScheduledSkipReason::ActiveRunOverlap {
                                active_run_id: active_id,
                            },
                            audit_permit,
                        )
                    } else {
                        let blocking_drift_ids =
                            guard.blocking_schema_change_ids(&pipeline_snapshot, &pv);
                        if !blocking_drift_ids.is_empty() {
                            guard.skip_scheduled_pipeline(
                                pipeline_id,
                                scheduled_for,
                                next_slot,
                                ScheduledSkipReason::SchemaDriftBlocked {
                                    drift_policy: pipeline_snapshot.drift_policy,
                                    blocking_schema_change_ids: blocking_drift_ids,
                                },
                                audit_permit,
                            )
                        } else {
                            let Some(conn) = guard
                                .connections
                                .get(&pipeline_snapshot.connection_id)
                                .cloned()
                            else {
                                continue;
                            };
                            let run_id = Uuid::new_v4();
                            let stage_id = format!("stage_{}", run_id.simple());
                            let planned =
                                guard.plan_and_index_run_partitions(run_id, &conn.kind, &pv, 4)?;

                            let partitions_total =
                                u32::try_from(planned.partitions.len()).unwrap_or(u32::MAX);
                            let run = Run {
                                id: run_id,
                                pipeline_id: Some(pipeline_id),
                                pipeline_name: Some(pipeline_snapshot.name.clone()),
                                snapshot_id: None,
                                policy_version_id: pv.id,
                                status: RunStatus::Planned,
                                read_mode: planned.read_mode,
                                stage_id: Some(stage_id),
                                commit_id: None,
                                key_versions: planned.key_versions,
                                rows_in: 0,
                                rows_out: 0,
                                bytes_written: 0,
                                triggered_by: pipeline_snapshot.created_by,
                                started_at: now,
                                finished_at: None,
                                partitions_total,
                                partitions_completed: 0,
                                partitions: planned.partitions,
                            };
                            guard.insert_run(run.clone());

                            let updated_pipeline = {
                                let Some(p) = guard.pipelines.get_mut(&pipeline_id) else {
                                    continue;
                                };
                                p.last_scheduled_at = Some(now);
                                p.next_run_at = Some(next_slot);
                                p.clone()
                            };

                            let audit_event = AuditEvent {
                                actor_id: None,
                                actor_role: "system:scheduler".to_owned(),
                                action: "run.start".to_owned(),
                                resource_kind: "run".to_owned(),
                                resource_id: run_id.to_string(),
                                metadata: json!({
                                    "trigger": "schedule",
                                    "pipeline_id": pipeline_id,
                                    "policy_version_id": pv.id,
                                    "partition_count": run.partitions.len(),
                                    "scheduled_for": scheduled_for,
                                    "next_run_at": next_slot,
                                }),
                            };
                            let audit_rx = audit_permit.enqueue(audit_event);
                            Some((
                                ScheduledTickOutcome::Started {
                                    pipeline: updated_pipeline,
                                    run: Box::new(run),
                                },
                                audit_rx,
                            ))
                        }
                    }
                } else {
                    guard.skip_scheduled_pipeline(
                        pipeline_id,
                        scheduled_for,
                        next_slot,
                        ScheduledSkipReason::PolicyNotApproved,
                        audit_permit,
                    )
                }
            };

            if let Some((outcome, audit_rx)) = maybe_outcome {
                await_audit_entry(audit_rx).await?;
                outcomes.push(outcome);
            }
        }

        Ok(outcomes)
    }

    async fn dry_run_pipeline(&self, pipeline_id: Uuid) -> Result<DryRunResponse> {
        let guard = self.read()?;
        let PipelineExecutionContext {
            pipeline,
            connection: conn,
            policy_version: pv,
        } = guard.resolve_pipeline_execution_context(pipeline_id)?;
        let (mode, planned) = plan_deterministic_partitions(&conn.kind, pv, 4)?;
        let partition_ids: Vec<String> = planned.into_iter().map(|p| p.partition_id).collect();
        let partition_count = partition_ids.len();
        let estimated_rows = u64::try_from(partition_count)
            .unwrap_or(0)
            .saturating_mul(1000);
        let estimated_bytes = estimated_rows.saturating_mul(256);

        let mut drift_changes: Vec<&SchemaChange> = guard
            .unresolved_schema_changes_by_connection
            .get(&pipeline.connection_id)
            .map(|ids| {
                ids.iter()
                    .filter_map(|id| guard.schema_changes.get(id))
                    .filter(|c| {
                        pipeline.drift_policy == DriftPolicy::BlockAll
                            || policy_definition_references_change(&pv.definition, c)
                            || c.affected_policy_ids.contains(&pipeline.policy_id)
                    })
                    .collect()
            })
            .unwrap_or_default();
        drift_changes.sort_by(|a, b| {
            schema_change_severity_rank(a.severity)
                .cmp(&schema_change_severity_rank(b.severity))
                .then_with(|| a.schema_name.cmp(&b.schema_name))
                .then_with(|| a.table_name.cmp(&b.table_name))
                .then_with(|| a.column_name.cmp(&b.column_name))
                .then_with(|| a.id.cmp(&b.id))
        });
        let warnings: Vec<String> = drift_changes
            .into_iter()
            .map(format_schema_drift_warning)
            .collect();

        Ok(DryRunResponse {
            pipeline_id,
            read_mode: mode,
            partition_count,
            estimated_bytes,
            estimated_rows,
            partition_ids,
            warnings,
        })
    }

    async fn start_run(
        &self,
        actor: &AuthUser,
        pipeline_id: Uuid,
        req: StartRunRequest,
    ) -> Result<Run> {
        self.audited_write(|guard| {
                let (pipeline, conn_kind, pv) = {
                    let ctx = guard.resolve_pipeline_execution_context(pipeline_id)?;
                    (
                        ctx.pipeline.clone(),
                        ctx.connection.kind.clone(),
                        ctx.policy_version.clone(),
                    )
                };

                if pv.state != PolicyVersionState::Approved {
                    return Err(ServerError::Validation(
                        "cannot start a run with an unapproved policy version".to_owned(),
                    ));
                }

                // Enforce configurable pipeline schema-drift gate before planning or leasing partitions.
                let blocking_ids = guard.blocking_schema_change_ids(&pipeline, &pv);
                if !blocking_ids.is_empty() {
                    let ids: Vec<String> = blocking_ids.iter().map(Uuid::to_string).collect();
                    return Err(ServerError::Conflict(format!(
                        "pipeline run blocked by drift_policy={} due to {} unresolved schema change(s): {}",
                        pipeline.drift_policy.as_str(),
                        ids.len(),
                        ids.join(", ")
                    )));
                }

                if let Some(sid) = req.snapshot_id {
                    let Some(snap) = guard.snapshots.get(&sid) else {
                        return Err(ServerError::NotFound {
                            resource: "snapshot",
                            id: sid.to_string(),
                        });
                    };
                    if snap.connection_id != pipeline.connection_id {
                        return Err(ServerError::Validation(format!(
                            "snapshot `{sid}` does not belong to pipeline connection `{}`",
                            pipeline.connection_id
                        )));
                    }
                }

                let run_id = Uuid::new_v4();
                let stage_id = format!("stage_{}", run_id.simple());
                let planned = guard.plan_and_index_run_partitions(
                    run_id,
                    &conn_kind,
                    &pv,
                    req.partition_count.unwrap_or(4),
                )?;

                let partitions_total = u32::try_from(planned.partitions.len()).unwrap_or(u32::MAX);
                let mut run = Run {
                    id: run_id,
                    pipeline_id: Some(pipeline_id),
                    pipeline_name: Some(pipeline.name.clone()),
                    snapshot_id: req.snapshot_id,
                    policy_version_id: pv.id,
                    status: RunStatus::Planned,
                    read_mode: planned.read_mode,
                    stage_id: Some(stage_id),
                    commit_id: None,
                    key_versions: planned.key_versions,
                    rows_in: 0,
                    rows_out: 0,
                    bytes_written: 0,
                    triggered_by: actor.id(),
                    started_at: Timestamp::now(),
                    finished_at: None,
                    partitions_total,
                    partitions_completed: 0,
                    partitions: Vec::new(),
                };
                guard.insert_run(run.clone());
                run.partitions = planned.partitions;
                let audit_event = AuditEvent {
                    actor_id: Some(actor.id()),
                    actor_role: actor.primary_role_label(),
                    action: "run.start".to_owned(),
                    resource_kind: "run".to_owned(),
                    resource_id: run_id.to_string(),
                    metadata: json!({
                        "pipeline_id": pipeline_id,
                        "policy_version_id": pv.id,
                        "partition_count": run.partitions.len()
                    }),
                };
                Ok((run, audit_event))
}).await
    }

    async fn list_runs(&self, params: RunListParams) -> Result<RunListResponse> {
        let params = params.normalized()?;
        let limit = params
            .limit
            .unwrap_or(DEFAULT_RUNS_PAGE_LIMIT)
            .clamp(1, MAX_RUNS_PAGE_LIMIT);
        let offset = params.offset.unwrap_or(0);
        let guard = self.read()?;
        let index: Option<&BTreeSet<(Timestamp, Uuid)>> = match params.pipeline_id {
            Some(pipeline_id) => guard.runs_by_pipeline.get(&pipeline_id),
            None => Some(&guard.runs_by_started_at),
        };
        let Some(index) = index else {
            return Ok(RunListResponse {
                runs: Vec::new(),
                total: 0,
                limit: u64::try_from(limit).unwrap_or(u64::MAX),
                offset: u64::try_from(offset).unwrap_or(u64::MAX),
                has_more: false,
            });
        };
        let include_partitions = params.include_partitions.unwrap_or(true);
        let mut total: usize = 0;
        let mut page: Vec<Run> = Vec::with_capacity(limit.min(index.len()));
        for (_, run_id) in index.iter().rev() {
            let Some(run) = guard.runs.get(run_id) else {
                continue;
            };
            if let Some(status) = params.status
                && run.status != status
            {
                continue;
            }
            if let Some(from) = params.from
                && run.started_at < from
            {
                continue;
            }
            if let Some(to) = params.to
                && run.started_at > to
            {
                continue;
            }
            if total >= offset && page.len() < limit {
                page.push(run.clone());
            }
            total += 1;
        }
        if include_partitions {
            for run in &mut page {
                run.partitions = guard.run_partitions_for(run.id);
            }
        }
        let start = offset.min(total);
        let end = start.saturating_add(limit).min(total);
        let has_more = end < total;
        Ok(RunListResponse {
            runs: page,
            total: u64::try_from(total).unwrap_or(u64::MAX),
            limit: u64::try_from(limit).unwrap_or(u64::MAX),
            offset: u64::try_from(offset).unwrap_or(u64::MAX),
            has_more,
        })
    }

    async fn get_run(&self, run_id: Uuid) -> Result<Run> {
        let guard = self.read()?;
        let mut run = guard
            .runs
            .get(&run_id)
            .cloned()
            .ok_or(ServerError::NotFound {
                resource: "run",
                id: run_id.to_string(),
            })?;
        run.partitions = guard.run_partitions_for(run_id);
        Ok(run)
    }

    async fn resolve_notification_scope(
        &self,
        resource_kind: &str,
        resource_id: &str,
        parent_id: Option<&str>,
        route_context: Option<&RealtimeEventRouteContext>,
    ) -> Result<ResolvedEventScope> {
        let mut scope = ResolvedEventScope::default();
        if let Some(ctx) = route_context {
            if let Some(pipeline_id) = ctx.pipeline_id {
                scope.push_pipeline(pipeline_id);
            }
            if let Some(env) = ctx.environment {
                scope.push_environment(env);
            }
        }

        // Fast path: non-fanout events (`pipeline` and `run`) with both `pipeline_id` and
        // `environment` already supplied in `route_context` need no store read lock at all.
        if matches!(resource_kind, "pipeline" | "run")
            && !scope.pipeline_ids.is_empty()
            && !scope.environments.is_empty()
        {
            return Ok(scope);
        }

        // Fast path: workspace-global events with no explicit `pipeline_id` need no store lookup.
        if !matches!(
            resource_kind,
            "pipeline" | "run" | "policy_version" | "policy" | "snapshot"
        ) && scope.pipeline_ids.is_empty()
        {
            return Ok(scope);
        }

        let guard = self.read()?;
        let mut policy_ids: Vec<Uuid> = Vec::new();
        match resource_kind {
            "pipeline" => {
                if let Ok(pipeline_id) = Uuid::parse_str(resource_id) {
                    scope.push_pipeline(pipeline_id);
                }
            }
            "run" => {
                if let Ok(run_id) = Uuid::parse_str(resource_id)
                    && let Some(run) = guard.runs.get(&run_id)
                    && let Some(pipeline_id) = run.pipeline_id
                {
                    scope.push_pipeline(pipeline_id);
                }
            }
            "policy_version" => {
                if let Some(parent_id) = parent_id
                    && let Ok(policy_id) = Uuid::parse_str(parent_id)
                {
                    policy_ids.push(policy_id);
                }
            }
            "policy" => {
                if let Ok(policy_id) = Uuid::parse_str(resource_id) {
                    policy_ids.push(policy_id);
                }
            }
            "snapshot" => {
                let conn_id = route_context
                    .and_then(|ctx| ctx.connection_id)
                    .or_else(|| parent_id.and_then(|raw| Uuid::parse_str(raw).ok()));
                if let Some(connection_id) = conn_id
                    && let Some(pipeline_ids) = guard.pipelines_by_connection.get(&connection_id)
                {
                    for &pipeline_id in pipeline_ids {
                        scope.push_pipeline(pipeline_id);
                    }
                }
            }
            _ => {}
        }

        let expand_pipelines_from_policies =
            scope.pipeline_ids.is_empty() && !policy_ids.is_empty();

        for &pipeline_id in &scope.pipeline_ids {
            if let Some(pipeline) = guard.pipelines.get(&pipeline_id)
                && !policy_ids.contains(&pipeline.policy_id)
            {
                policy_ids.push(pipeline.policy_id);
            }
        }

        if expand_pipelines_from_policies {
            for &policy_id in &policy_ids {
                if let Some(bound_pipelines) = guard.pipelines_by_policy.get(&policy_id) {
                    for &pipeline_id in bound_pipelines {
                        scope.push_pipeline(pipeline_id);
                    }
                }
            }
        }

        for &policy_id in &policy_ids {
            if let Some(policy) = guard.policies.get(&policy_id) {
                scope.push_environment(policy.environment);
            }
        }

        Ok(scope)
    }

    async fn commit_run(
        &self,
        actor: &AuthUser,
        run_id: Uuid,
        req: CommitRunRequest,
    ) -> Result<Run> {
        if req.commit_id.trim().is_empty() {
            return Err(ServerError::Validation(
                "commit_id must be non-empty".to_owned(),
            ));
        }
        // Kept outside `audited_write*`: enqueues `run.commit` on success and
        // `run.commit_rejected` on canary leak failure before returning `ServerError::Validation`.
        let audit_permit = self.reserve_audit_slot().await?;
        let outcome = {
            let mut guard = self.write()?;
            let parts = guard.run_partitions_for(run_id);
            if parts.is_empty() {
                return Err(ServerError::NotFound {
                    resource: "run",
                    id: run_id.to_string(),
                });
            }
            if !parts.iter().all(|p| p.status == PartitionStatus::Completed) {
                return Err(ServerError::Conflict(
                    "cannot commit run until all partitions are completed".to_owned(),
                ));
            }

            {
                let run = guard.runs.get(&run_id).ok_or(ServerError::NotFound {
                    resource: "run",
                    id: run_id.to_string(),
                })?;
                if matches!(run.status, RunStatus::Committed | RunStatus::Aborted) {
                    return Err(ServerError::Conflict(format!(
                        "run `{run_id}` is already in terminal state {:?}",
                        run.status
                    )));
                }
            }

            if !req.leak_scan_passed {
                let audit_rx = audit_permit.enqueue(AuditEvent {
                    actor_id: Some(actor.id()),
                    actor_role: actor.primary_role_label(),
                    action: "run.commit_rejected".to_owned(),
                    resource_kind: "run".to_owned(),
                    resource_id: run_id.to_string(),
                    metadata: json!({
                        "commit_id": req.commit_id,
                        "leak_scan_passed": false,
                        "reason": "canary leak scan failed"
                    }),
                });
                Err(audit_rx)
            } else {
                let (pipeline_id, policy_version_id, snapshot_id, key_versions, rows_in, rows_out) = {
                    let run = guard.runs.get_mut(&run_id).ok_or(ServerError::NotFound {
                        resource: "run",
                        id: run_id.to_string(),
                    })?;
                    run.status = RunStatus::Committed;
                    run.commit_id = Some(req.commit_id.clone());
                    run.finished_at = Some(Timestamp::now());
                    (
                        run.pipeline_id,
                        run.policy_version_id,
                        run.snapshot_id,
                        run.key_versions.clone(),
                        run.rows_in,
                        run.rows_out,
                    )
                };

                if let Some(pid) = pipeline_id
                    && let Some(pipeline) = guard.pipelines.get_mut(&pid)
                {
                    pipeline.consecutive_failures = 0;
                    pipeline.first_failure_at = None;
                    pipeline.failure_warning_sent_at = None;
                }

                let pv = guard
                    .policy_versions
                    .values()
                    .find(|v| v.id == policy_version_id)
                    .cloned()
                    .ok_or(ServerError::NotFound {
                        resource: "policy_version",
                        id: policy_version_id.to_string(),
                    })?;

                let snapshot_hash = snapshot_id
                    .and_then(|sid| guard.snapshots.get(&sid))
                    .and_then(|s| s.content_hash.clone())
                    .unwrap_or_else(|| pv.definition_hash.clone());

                let approver_ids: Vec<Uuid> = guard
                    .approvals
                    .get(&policy_version_id)
                    .map(|list| {
                        list.iter()
                            .filter(|a| a.decision == ApprovalDecision::Approved)
                            .map(|a| a.approver_id)
                            .collect()
                    })
                    .unwrap_or_default();

                let mut column_summary = Vec::new();
                for table in &pv.definition.tables {
                    let table_ref = format!("{}.{}", table.schema_name, table.table_name);
                    for col in &table.columns {
                        column_summary.push(ComplianceColumnSummary {
                            table: table_ref.clone(),
                            column: col.column.clone(),
                            classification: col
                                .classification
                                .map(|c| c.as_str().to_owned())
                                .unwrap_or_else(|| "unclassified".to_owned()),
                            rule: col.action,
                        });
                    }
                }

                // Ensure default lineage edges exist for every exported column if workers did not send them.
                let lineage_entries = guard.lineage.entry(run_id).or_default();
                if lineage_entries.is_empty() {
                    for table in &pv.definition.tables {
                        let table_ref = format!("{}.{}", table.schema_name, table.table_name);
                        for col in &table.columns {
                            if col.action == ColumnAction::Drop {
                                continue;
                            }
                            insert_lineage_edge_if_absent(
                                lineage_entries,
                                run_id,
                                policy_version_id,
                                ReportedLineageEdge {
                                    source_table: table_ref.clone(),
                                    source_column: col.column.clone(),
                                    rule: format!("{:?}", col.action).to_lowercase(),
                                    dest_table: table_ref.clone(),
                                    dest_column: col.column.clone(),
                                },
                            );
                        }
                    }
                }

                let mut report_hasher = Sha256::new();
                report_hasher.update(run_id.as_bytes());
                report_hasher.update(snapshot_hash.as_bytes());
                report_hasher.update(policy_version_id.as_bytes());
                report_hasher.update(rows_in.to_be_bytes());
                report_hasher.update(rows_out.to_be_bytes());
                let report_hash = hex::encode(report_hasher.finalize());

                let report = ComplianceReport {
                    id: Uuid::new_v4(),
                    run_id,
                    snapshot_hash,
                    policy_version_id,
                    approver_ids,
                    key_versions,
                    column_summary,
                    row_rule_hits: BTreeMap::new(),
                    leak_scan_passed: req.leak_scan_passed,
                    fuzzy_pages_measured: req.fuzzy_pages_measured,
                    rows_in,
                    rows_out,
                    report_hash,
                    created_at: Timestamp::now(),
                };
                guard.compliance_reports.insert(run_id, report.clone());

                let mut final_run =
                    guard
                        .runs
                        .get(&run_id)
                        .cloned()
                        .ok_or(ServerError::NotFound {
                            resource: "run",
                            id: run_id.to_string(),
                        })?;
                final_run.partitions = parts;
                let audit_event = AuditEvent {
                    actor_id: Some(actor.id()),
                    actor_role: actor.primary_role_label(),
                    action: "run.commit".to_owned(),
                    resource_kind: "run".to_owned(),
                    resource_id: run_id.to_string(),
                    metadata: json!({
                        "commit_id": req.commit_id,
                        "compliance_report_id": report.id,
                        "rows_in": rows_in,
                        "rows_out": rows_out
                    }),
                };
                let audit_rx = audit_permit.enqueue(audit_event);
                Ok((final_run, audit_rx))
            }
        };
        match outcome {
            Ok((result, audit_rx)) => {
                await_audit_entry(audit_rx).await?;
                Ok(result)
            }
            Err(audit_rx) => {
                await_audit_entry(audit_rx).await?;
                Err(ServerError::Validation(
                    "cannot commit run: canary leak scan failed".to_owned(),
                ))
            }
        }
    }

    async fn abort_run(&self, actor: &AuthUser, run_id: Uuid, req: AbortRunRequest) -> Result<Run> {
        if req.reason.trim().is_empty() {
            return Err(ServerError::Validation(
                "abort reason must be non-empty".to_owned(),
            ));
        }
        self.audited_write(|guard| {
            {
                let run = guard.runs.get_mut(&run_id).ok_or(ServerError::NotFound {
                    resource: "run",
                    id: run_id.to_string(),
                })?;
                if run.status == RunStatus::Committed {
                    return Err(ServerError::Conflict(
                        "cannot abort an already committed run".to_owned(),
                    ));
                }
                run.status = RunStatus::Aborted;
                run.finished_at = Some(Timestamp::now());
            }
            guard.deactivate_run_indexes(run_id);
            {
                let inner = &mut *guard;
                if let Some(entries) = inner.partitions_by_run.get(&run_id) {
                    for (_, part_row_id) in entries {
                        if let Some(part) = inner.partitions.get_mut(part_row_id)
                            && part.status != PartitionStatus::Completed
                        {
                            part.lease_owner = None;
                            part.lease_expires_at = None;
                        }
                    }
                }
            }

            let mut run = guard
                .runs
                .get(&run_id)
                .cloned()
                .ok_or(ServerError::NotFound {
                    resource: "run",
                    id: run_id.to_string(),
                })?;
            run.partitions = guard.run_partitions_for(run_id);
            let audit_event = AuditEvent {
                actor_id: Some(actor.id()),
                actor_role: actor.primary_role_label(),
                action: "run.abort".to_owned(),
                resource_kind: "run".to_owned(),
                resource_id: run_id.to_string(),
                metadata: json!({"reason": req.reason}),
            };
            Ok((run, audit_event))
        })
        .await
    }

    async fn retry_failed_partitions(
        &self,
        actor: &AuthUser,
        run_id: Uuid,
        req: RetryFailedPartitionsRequest,
    ) -> Result<Run> {
        let additional_attempts = req.additional_attempts.unwrap_or(DEFAULT_MAX_ATTEMPTS);
        if additional_attempts == 0 || additional_attempts > MAX_ADDITIONAL_ATTEMPTS {
            return Err(ServerError::Validation(format!(
                "additional_attempts must be between 1 and {MAX_ADDITIONAL_ATTEMPTS}"
            )));
        }
        if let Some(ref ids) = req.partition_ids
            && ids.is_empty()
        {
            return Err(ServerError::Validation(
                "partition_ids must not be empty when specified".to_owned(),
            ));
        }

        self.audited_write(|guard| {
                let policy_version_id = {
                    let run = guard.runs.get(&run_id).ok_or(ServerError::NotFound {
                        resource: "run",
                        id: run_id.to_string(),
                    })?;
                    if !matches!(run.status, RunStatus::Failed | RunStatus::Running) {
                        return Err(ServerError::Conflict(format!(
                            "cannot retry failed partitions for run `{run_id}` in status {:?}",
                            run.status
                        )));
                    }
                    if run
                        .stage_id
                        .as_deref()
                        .is_none_or(|stage_id| stage_id.trim().is_empty())
                    {
                        return Err(ServerError::Conflict(format!(
                            "cannot retry failed partitions for run `{run_id}`: no active stage_id"
                        )));
                    }
                    run.policy_version_id
                };

                let pv = guard
                    .policy_versions
                    .values()
                    .find(|v| v.id == policy_version_id)
                    .ok_or_else(|| {
                        ServerError::Conflict(format!(
                            "cannot retry run `{run_id}`: policy version `{policy_version_id}` no longer exists"
                        ))
                    })?;
                if pv.state != PolicyVersionState::Approved {
                    return Err(ServerError::Conflict(format!(
                        "cannot retry run `{run_id}`: policy version `{policy_version_id}` is {:?} and no longer approved",
                        pv.state
                    )));
                }
                if let Some(policy) = guard.policies.get(&pv.policy_id)
                    && policy.archived_at.is_some()
                {
                    return Err(ServerError::Conflict(format!(
                        "cannot retry run `{run_id}`: policy `{}` is archived",
                        policy.name
                    )));
                }

                let run_part_entries: Vec<(String, Uuid)> = guard
                    .partitions_by_run
                    .get(&run_id)
                    .map(|entries| entries.iter().cloned().collect())
                    .unwrap_or_default();

                let mut targeted_row_ids = BTreeSet::new();
                if let Some(requested_ids) = req.partition_ids {
                    for raw_id in requested_ids {
                        let req_id = raw_id.trim();
                        if req_id.is_empty() {
                            return Err(ServerError::Validation(
                                "partition_ids must not contain empty values".to_owned(),
                            ));
                        }
                        let matched = run_part_entries.iter().find_map(|(_, row_id)| {
                            let part = guard.partitions.get(row_id)?;
                            if part.partition_id == req_id || part.id.to_string() == req_id {
                                Some(*row_id)
                            } else {
                                None
                            }
                        });
                        let Some(row_id) = matched else {
                            return Err(ServerError::NotFound {
                                resource: "run_partition",
                                id: req_id.to_owned(),
                            });
                        };
                        let part = guard.partitions.get(&row_id).ok_or(ServerError::NotFound {
                            resource: "run_partition",
                            id: row_id.to_string(),
                        })?;
                        if part.status != PartitionStatus::Failed {
                            return Err(ServerError::Conflict(format!(
                                "partition `{}` is in status {:?} and cannot be retried",
                                part.partition_id, part.status
                            )));
                        }
                        targeted_row_ids.insert(row_id);
                    }
                } else {
                    for (_, row_id) in &run_part_entries {
                        if let Some(part) = guard.partitions.get(row_id)
                            && part.status == PartitionStatus::Failed
                        {
                            targeted_row_ids.insert(*row_id);
                        }
                    }
                }

                if targeted_row_ids.is_empty() {
                    return Err(ServerError::Conflict(format!(
                        "run `{run_id}` has no failed partitions to retry"
                    )));
                }

                let mut retried_partition_ids = Vec::with_capacity(targeted_row_ids.len());
                let mut stale_lease_expiries = Vec::new();
                for (_, row_id) in &run_part_entries {
                    if !targeted_row_ids.contains(row_id) {
                        continue;
                    }
                    if let Some(part) = guard.partitions.get_mut(row_id) {
                        if let Some(exp) = part.lease_expires_at {
                            stale_lease_expiries.push((exp, *row_id));
                        }
                        part.status = PartitionStatus::Pending;
                        part.lease_owner = None;
                        part.lease_expires_at = None;
                        part.error_kind = None;
                        part.error_detail = None;
                        part.max_attempts = part.max_attempts.saturating_add(additional_attempts);
                        retried_partition_ids.push(part.partition_id.clone());
                    }
                }
                for key in stale_lease_expiries {
                    guard.lease_expiries.remove(&key);
                }

                // Re-index all pending partitions (both newly retried and previously deactivated)
                // and restore lease expiry tracking for any still-leased partitions.
                let mut pending_to_index = Vec::new();
                let mut active_leases_to_index = Vec::new();
                for (_, row_id) in &run_part_entries {
                    if let Some(part) = guard.partitions.get(row_id) {
                        match part.status {
                            PartitionStatus::Pending => {
                                pending_to_index.push((part.partition_id.clone(), *row_id));
                            }
                            PartitionStatus::Leased => {
                                if let Some(exp) = part.lease_expires_at
                                    && part.attempts < part.max_attempts
                                {
                                    active_leases_to_index.push((exp, *row_id));
                                }
                            }
                            PartitionStatus::Completed | PartitionStatus::Failed => {}
                        }
                    }
                }
                let pending_before = guard
                    .pending_by_run
                    .get(&run_id)
                    .map_or(0, BTreeSet::len);
                for (partition_id, row_id) in pending_to_index {
                    guard.index_pending_partition(run_id, partition_id, row_id);
                }
                let requeued_pending_count = guard
                    .pending_by_run
                    .get(&run_id)
                    .map_or(0, BTreeSet::len)
                    .saturating_sub(pending_before);
                for key in active_leases_to_index {
                    guard.lease_expiries.insert(key);
                }

                if let Some(run) = guard.runs.get_mut(&run_id) {
                    run.status = RunStatus::Running;
                    run.finished_at = None;
                }

                let mut updated_run =
                    guard
                        .runs
                        .get(&run_id)
                        .cloned()
                        .ok_or(ServerError::NotFound {
                            resource: "run",
                            id: run_id.to_string(),
                        })?;
                updated_run.partitions = guard.run_partitions_for(run_id);

                let audit_event = AuditEvent {
                    actor_id: Some(actor.id()),
                    actor_role: actor.primary_role_label(),
                    action: "run.retry_failed".to_owned(),
                    resource_kind: "run".to_owned(),
                    resource_id: run_id.to_string(),
                    metadata: json!({
                        "retried_partition_ids": retried_partition_ids,
                        "additional_attempts": additional_attempts,
                        "requeued_pending_count": requeued_pending_count,
                    }),
                };
                Ok((updated_run, audit_event))
}).await
    }

    async fn get_compliance_report(&self, run_id: Uuid) -> Result<ComplianceReport> {
        let guard = self.read()?;
        guard
            .compliance_reports
            .get(&run_id)
            .cloned()
            .ok_or(ServerError::NotFound {
                resource: "compliance_report",
                id: run_id.to_string(),
            })
    }

    async fn get_lineage(&self, run_id: Uuid) -> Result<Vec<LineageEdge>> {
        let guard = self.read()?;
        if !guard.runs.contains_key(&run_id) {
            return Err(ServerError::NotFound {
                resource: "run",
                id: run_id.to_string(),
            });
        }
        Ok(guard
            .lineage
            .get(&run_id)
            .map(|edges| edges.values().cloned().collect())
            .unwrap_or_default())
    }

    async fn lease_next_partition(
        &self,
        req: LeasePartitionRequest,
        now: Timestamp,
    ) -> Result<Option<RunPartition>> {
        if req.worker_id.trim().is_empty() {
            return Err(ServerError::Validation(
                "worker_id must be non-empty".to_owned(),
            ));
        }
        let ttl_secs = clamp_lease_ttl(req.lease_ttl_secs);

        // Shared read-lock fast path for idle worker polls: avoid write-lock acquisition
        // when no pending partitions exist and no active lease has expired.
        {
            let guard = self.read()?;
            if !guard.has_leaseable_partition(req.run_id, now) {
                return Ok(None);
            }
        }

        let mut guard = self.write()?;

        // Pick deterministic earliest leaseable partition (pending OR expired lease) for active run.
        if let Some(rid) = req.run_id
            && !guard.is_run_active(rid)
        {
            return Ok(None);
        }

        let mut best: Option<(String, Uuid)> = match req.run_id {
            Some(rid) => guard
                .pending_by_run
                .get(&rid)
                .and_then(|set| set.first().cloned()),
            None => guard.pending_partitions.first().cloned(),
        };

        for &(_, part_row_id) in guard.lease_expiries.range(..=(now, Uuid::max())) {
            let Some(part) = guard.partitions.get(&part_row_id) else {
                continue;
            };
            if !req.run_id.is_none_or(|rid| part.run_id == rid) {
                continue;
            }
            if !guard.is_run_active(part.run_id)
                || part.status != PartitionStatus::Leased
                || !part.lease_expires_at.is_some_and(|exp| exp <= now)
                || part.attempts >= part.max_attempts
            {
                continue;
            }
            let is_better = match &best {
                None => true,
                Some((best_pid, best_id)) => {
                    (part.partition_id.as_str(), part.id) < (best_pid.as_str(), *best_id)
                }
            };
            if is_better {
                best = Some((part.partition_id.clone(), part.id));
            }
        }

        let Some((_, part_row_id)) = best else {
            return Ok(None);
        };

        let (old_status, old_exp, run_id, partition_id, new_exp, can_reclaim, leased) = {
            let part = guard
                .partitions
                .get_mut(&part_row_id)
                .ok_or(ServerError::NotFound {
                    resource: "run_partition",
                    id: part_row_id.to_string(),
                })?;
            let old_status = part.status;
            let old_exp = part.lease_expires_at;
            let new_exp = now + SignedDuration::from_secs(ttl_secs);
            part.status = PartitionStatus::Leased;
            part.lease_owner = Some(req.worker_id);
            part.lease_expires_at = Some(new_exp);
            part.attempts = part.attempts.saturating_add(1);
            let can_reclaim = part.attempts < part.max_attempts;
            (
                old_status,
                old_exp,
                part.run_id,
                part.partition_id.clone(),
                new_exp,
                can_reclaim,
                part.clone(),
            )
        };

        if old_status == PartitionStatus::Pending {
            guard.remove_pending_partition(run_id, &partition_id, part_row_id);
        }
        if let Some(exp) = old_exp {
            guard.lease_expiries.remove(&(exp, part_row_id));
        }
        if can_reclaim {
            guard.lease_expiries.insert((new_exp, part_row_id));
        }

        if let Some(run) = guard.runs.get_mut(&leased.run_id)
            && run.status == RunStatus::Planned
        {
            run.status = RunStatus::Running;
        }

        Ok(Some(leased))
    }

    async fn heartbeat_partition(
        &self,
        partition_row_id: Uuid,
        req: HeartbeatRequest,
        now: Timestamp,
    ) -> Result<RunPartition> {
        let ttl_secs = clamp_lease_ttl(req.lease_ttl_secs);
        let mut guard = self.write()?;
        let (run_id, old_exp, new_exp, can_reclaim, updated) = {
            let part =
                guard
                    .partitions
                    .get_mut(&partition_row_id)
                    .ok_or(ServerError::NotFound {
                        resource: "run_partition",
                        id: partition_row_id.to_string(),
                    })?;
            if part.status != PartitionStatus::Leased
                || part.lease_owner.as_deref() != Some(req.worker_id.as_str())
            {
                return Err(ServerError::Conflict(
                    "partition lease is no longer owned by this worker".to_owned(),
                ));
            }
            let old_exp = part.lease_expires_at;
            let new_exp = now + SignedDuration::from_secs(ttl_secs);
            part.lease_expires_at = Some(new_exp);
            if req.checkpoint.is_some() {
                part.checkpoint = req.checkpoint;
            }
            let can_reclaim = part.attempts < part.max_attempts;
            (part.run_id, old_exp, new_exp, can_reclaim, part.clone())
        };
        if let Some(exp) = old_exp {
            guard.lease_expiries.remove(&(exp, partition_row_id));
        }
        if can_reclaim && guard.is_run_active(run_id) {
            guard.lease_expiries.insert((new_exp, partition_row_id));
        }
        Ok(updated)
    }

    async fn complete_partition(
        &self,
        partition_row_id: Uuid,
        req: CompletePartitionRequest,
    ) -> Result<RunPartition> {
        let mut guard = self.write()?;
        let (run_id, already_completed) = {
            let part = guard
                .partitions
                .get(&partition_row_id)
                .ok_or(ServerError::NotFound {
                    resource: "run_partition",
                    id: partition_row_id.to_string(),
                })?;
            if part.status == PartitionStatus::Completed
                && part.write_manifest.as_ref() == Some(&req.write_manifest)
            {
                return Ok(part.clone());
            }
            if part.status != PartitionStatus::Leased
                || part.lease_owner.as_deref() != Some(req.worker_id.as_str())
            {
                return Err(ServerError::Conflict(
                    "partition lease is not owned by this worker".to_owned(),
                ));
            }
            (part.run_id, false)
        };

        let (old_exp, completed) = {
            let part =
                guard
                    .partitions
                    .get_mut(&partition_row_id)
                    .ok_or(ServerError::NotFound {
                        resource: "run_partition",
                        id: partition_row_id.to_string(),
                    })?;
            let old_exp = part.lease_expires_at;
            part.status = PartitionStatus::Completed;
            part.write_manifest = Some(req.write_manifest.clone());
            part.lease_owner = None;
            part.lease_expires_at = None;
            (old_exp, part.clone())
        };
        if let Some(exp) = old_exp {
            guard.lease_expiries.remove(&(exp, partition_row_id));
        }

        if !already_completed {
            let policy_version_id = if let Some(run) = guard.runs.get_mut(&run_id) {
                run.rows_in = run.rows_in.saturating_add(req.write_manifest.rows_in);
                run.rows_out = run.rows_out.saturating_add(req.write_manifest.rows_out);
                run.bytes_written = run
                    .bytes_written
                    .saturating_add(req.write_manifest.bytes_written);
                run.partitions_completed = run.partitions_completed.saturating_add(1);
                Some(run.policy_version_id)
            } else {
                None
            };

            if let Some(pvid) = policy_version_id
                && !req.lineage_edges.is_empty()
            {
                let entries = guard.lineage.entry(run_id).or_default();
                for edge in req.lineage_edges {
                    insert_lineage_edge_if_absent(entries, run_id, pvid, edge);
                }
            }

            let (has_active_partition, has_failed_partition) = guard
                .partitions_by_run
                .get(&run_id)
                .map(|entries| {
                    let mut has_active = false;
                    let mut has_failed = false;
                    for (_, row_id) in entries {
                        if let Some(part) = guard.partitions.get(row_id) {
                            match part.status {
                                PartitionStatus::Pending | PartitionStatus::Leased => {
                                    has_active = true;
                                }
                                PartitionStatus::Failed => {
                                    has_failed = true;
                                }
                                PartitionStatus::Completed => {}
                            }
                        }
                    }
                    (has_active, has_failed)
                })
                .unwrap_or((false, false));

            if !has_active_partition && has_failed_partition {
                let should_deactivate = if let Some(run) = guard.runs.get_mut(&run_id) {
                    if matches!(run.status, RunStatus::Running | RunStatus::Planned) {
                        run.status = RunStatus::Failed;
                        run.finished_at = Some(Timestamp::now());
                        true
                    } else {
                        false
                    }
                } else {
                    false
                };
                if should_deactivate {
                    guard.deactivate_run_indexes(run_id);
                }
            }
        }

        Ok(completed)
    }

    async fn fail_partition_at(
        &self,
        partition_row_id: Uuid,
        req: FailPartitionRequest,
        now: Timestamp,
    ) -> Result<FailPartitionOutcome> {
        let mut guard = self.write()?;
        let (run_id, partition_id, old_exp, terminal_failure, safe_error_kind, updated) = {
            let part =
                guard
                    .partitions
                    .get_mut(&partition_row_id)
                    .ok_or(ServerError::NotFound {
                        resource: "run_partition",
                        id: partition_row_id.to_string(),
                    })?;
            if part.status != PartitionStatus::Leased
                || part.lease_owner.as_deref() != Some(req.worker_id.as_str())
            {
                return Err(ServerError::Conflict(
                    "partition lease is not owned by this worker".to_owned(),
                ));
            }
            let old_exp = part.lease_expires_at;
            let can_retry = req.retryable && part.attempts < part.max_attempts;
            part.status = if can_retry {
                PartitionStatus::Pending
            } else {
                PartitionStatus::Failed
            };
            part.lease_owner = None;
            part.lease_expires_at = None;
            let safe_kind = crate::store::sanitize_error_detail(&req.error_kind);
            part.error_kind = Some(req.error_kind);
            part.error_detail = Some(crate::store::sanitize_error_detail(&req.error_detail));
            (
                part.run_id,
                part.partition_id.clone(),
                old_exp,
                !can_retry,
                safe_kind,
                part.clone(),
            )
        };

        if let Some(exp) = old_exp {
            guard.lease_expiries.remove(&(exp, partition_row_id));
        }

        let mut pipeline_alert = None;

        if terminal_failure {
            let transitioned_pipeline_id = if let Some(run) = guard.runs.get_mut(&run_id) {
                let already_failed = run.status == RunStatus::Failed;
                run.status = RunStatus::Failed;
                run.finished_at = Some(now);
                if already_failed {
                    None
                } else {
                    run.pipeline_id
                }
            } else {
                None
            };
            guard.deactivate_run_indexes(run_id);

            if let Some(pid) = transitioned_pipeline_id
                && let Some(pipeline) = guard.pipelines.get_mut(&pid)
            {
                if pipeline.consecutive_failures == 0 || pipeline.first_failure_at.is_none() {
                    pipeline.first_failure_at = Some(now);
                }
                pipeline.consecutive_failures = pipeline.consecutive_failures.saturating_add(1);

                if pipeline.schedule_cron.is_some()
                    && pipeline.schedule_enabled
                    && let Some(first_at) = pipeline.first_failure_at
                {
                    let elapsed_secs = now.as_second().saturating_sub(first_at.as_second());
                    let mut auto_disabled = false;

                    if let Some(disable_count) = pipeline.failure_auto_disable_count {
                        let required_secs = i64::from(pipeline.failure_auto_disable_window_hours)
                            .saturating_mul(3600);
                        if pipeline.consecutive_failures >= disable_count
                            && elapsed_secs >= required_secs
                        {
                            pipeline.schedule_enabled = false;
                            pipeline.next_run_at = None;
                            pipeline.auto_disabled_at = Some(now);
                            pipeline.auto_disable_reason = Some(format_auto_disable_reason(
                                pipeline.consecutive_failures,
                                pipeline.failure_auto_disable_window_hours,
                                &safe_error_kind,
                            ));
                            auto_disabled = true;
                            pipeline_alert = Some(PipelineFailureAlert::AutoDisabled {
                                pipeline: pipeline.clone(),
                            });
                        }
                    }

                    if !auto_disabled
                        && pipeline.failure_warning_sent_at.is_none()
                        && let Some(warn_count) = pipeline.failure_warning_count
                    {
                        let required_secs =
                            i64::from(pipeline.failure_warning_window_hours).saturating_mul(3600);
                        if pipeline.consecutive_failures >= warn_count
                            && elapsed_secs >= required_secs
                        {
                            pipeline.failure_warning_sent_at = Some(now);
                            pipeline_alert = Some(PipelineFailureAlert::Warning {
                                pipeline: pipeline.clone(),
                            });
                        }
                    }
                }
            }
        } else if guard.is_run_active(run_id) {
            guard.index_pending_partition(run_id, partition_id, partition_row_id);
        }

        Ok(FailPartitionOutcome {
            partition: updated,
            pipeline_alert,
        })
    }

    async fn push_partition_logs(
        &self,
        partition_row_id: Uuid,
        req: PushPartitionLogsRequest,
        now: Timestamp,
    ) -> Result<(Uuid, PushPartitionLogsResponse)> {
        if req.worker_id.trim().is_empty() {
            return Err(ServerError::Validation(
                "worker_id must not be empty".to_owned(),
            ));
        }
        if req.entries.len() > MAX_RUN_LOG_BATCH_ENTRIES {
            return Err(ServerError::Validation(format!(
                "log batch exceeds maximum of {MAX_RUN_LOG_BATCH_ENTRIES} entries"
            )));
        }
        let batch_bytes: usize = req.entries.iter().fold(0usize, |acc, item| {
            acc.saturating_add(item.stage.len())
                .saturating_add(item.message.len())
        });
        if batch_bytes > MAX_RUN_LOG_BATCH_BYTES {
            return Err(ServerError::Validation(format!(
                "log batch exceeds maximum of {MAX_RUN_LOG_BATCH_BYTES} bytes"
            )));
        }

        let (run_id, partition_id, attempt) = {
            let guard = self.read()?;
            let part = guard
                .partitions
                .get(&partition_row_id)
                .ok_or(ServerError::NotFound {
                    resource: "run_partition",
                    id: partition_row_id.to_string(),
                })?;
            if part.status != PartitionStatus::Leased
                || part.lease_owner.as_deref() != Some(req.worker_id.as_str())
                || part.lease_expires_at.is_some_and(|exp| exp <= now)
            {
                return Err(ServerError::Conflict(
                    "partition lease is not owned by this worker or has expired".to_owned(),
                ));
            }
            (part.run_id, part.partition_id.clone(), part.attempts.max(1))
        };

        #[cfg(test)]
        if let Some((entered, release)) = self
            .run_logs_sanitize_blocking_gate
            .lock()
            .ok()
            .and_then(|slot| slot.clone())
        {
            entered.wait();
            release.wait();
        }

        let worker_id = crate::store::sanitize_run_log_stage(&req.worker_id);
        let accepted = u32::try_from(req.entries.len()).unwrap_or(u32::MAX);
        let mut prepared_entries = Vec::with_capacity(req.entries.len());
        for item in req.entries {
            prepared_entries.push(RunLogEntry {
                seq: 0,
                timestamp: item.timestamp.unwrap_or(now),
                run_id,
                partition_id: partition_id.clone(),
                attempt,
                worker_id: worker_id.clone(),
                level: item.level,
                stage: crate::store::sanitize_run_log_stage(&item.stage),
                message: crate::store::sanitize_run_log_message(&item.message),
            });
        }

        let mut run_logs = self.run_logs_write()?;
        let buf = run_logs.entry(run_id).or_default();

        for entry in prepared_entries {
            buf.push_and_evict(entry);
        }

        let resp = PushPartitionLogsResponse {
            accepted,
            truncated: buf.truncated,
            total_retained: u32::try_from(buf.entries.len()).unwrap_or(u32::MAX),
        };
        Ok((run_id, resp))
    }

    async fn list_run_logs(
        &self,
        run_id: Uuid,
        params: RunLogListParams,
    ) -> Result<RunLogsResponse> {
        {
            let guard = self.read()?;
            if !guard.runs.contains_key(&run_id) {
                return Err(ServerError::NotFound {
                    resource: "run",
                    id: run_id.to_string(),
                });
            }
        }

        let limit = params
            .limit
            .unwrap_or(DEFAULT_RUN_LOGS_PAGE_LIMIT)
            .clamp(1, MAX_RUN_LOGS_PAGE_LIMIT);
        let partition_filter = params
            .partition_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let search_filter = params
            .q
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_ascii_lowercase);

        let run_logs = self.run_logs_read()?;
        let Some(buf) = run_logs.get(&run_id) else {
            return Ok(RunLogsResponse {
                run_id,
                entries: Vec::new(),
                total_retained: 0,
                total_matching: 0,
                truncated: false,
                dropped_count: 0,
                next_cursor: None,
                available_partitions: Vec::new(),
                available_attempts: Vec::new(),
            });
        };

        let available_partitions: Vec<String> = buf.partition_counts.keys().cloned().collect();
        let available_attempts: Vec<u32> = buf.attempt_counts.keys().copied().collect();
        let total_retained = u32::try_from(buf.entries.len()).unwrap_or(u32::MAX);

        let no_filters = partition_filter.is_none()
            && params.attempt.is_none()
            && params.level.is_none()
            && search_filter.is_none();

        let (page, total_matching, has_more) = if no_filters {
            let start = match params.cursor {
                Some(cursor) => buf.entries.partition_point(|e| e.seq <= cursor),
                None => 0,
            };
            let remaining = buf.entries.len().saturating_sub(start);
            let take_count = limit.min(remaining);
            let page: Vec<RunLogEntry> = buf
                .entries
                .range(start..start.saturating_add(take_count))
                .cloned()
                .collect();
            (page, total_retained, remaining > limit)
        } else if partition_filter.is_some_and(|pid| !buf.partition_counts.contains_key(pid))
            || params
                .attempt
                .is_some_and(|att| !buf.attempt_counts.contains_key(&att))
        {
            (Vec::new(), 0, false)
        } else {
            let mut total_matching: u32 = 0;
            let mut page = Vec::with_capacity(limit.min(buf.entries.len()));
            let mut has_more = false;
            let search_finder = search_filter
                .as_deref()
                .map(|q| AsciiCaseInsensitiveFinder::new(q.as_bytes()));

            for entry in &buf.entries {
                if let Some(pid) = partition_filter
                    && entry.partition_id != pid
                {
                    continue;
                }
                if let Some(att) = params.attempt
                    && entry.attempt != att
                {
                    continue;
                }
                if let Some(lvl) = params.level
                    && entry.level != lvl
                {
                    continue;
                }
                if let Some(ref finder) = search_finder {
                    let matched = finder.is_match(&entry.message)
                        || finder.is_match(&entry.stage)
                        || finder.is_match(&entry.partition_id)
                        || finder.is_match(&entry.worker_id);
                    if !matched {
                        continue;
                    }
                }

                total_matching = total_matching.saturating_add(1);

                if let Some(cursor) = params.cursor
                    && entry.seq <= cursor
                {
                    continue;
                }

                if page.len() < limit {
                    page.push(entry.clone());
                } else {
                    has_more = true;
                }
            }

            (page, total_matching, has_more)
        };

        let next_cursor = if has_more {
            page.last().map(|e| e.seq)
        } else {
            None
        };

        Ok(RunLogsResponse {
            run_id,
            entries: page,
            total_retained,
            total_matching,
            truncated: buf.truncated,
            dropped_count: buf.dropped_count,
            next_cursor,
            available_partitions,
            available_attempts,
        })
    }

    async fn list_run_logs_for_download(&self, run_id: Uuid) -> Result<(Vec<RunLogEntry>, bool)> {
        {
            let guard = self.read()?;
            if !guard.runs.contains_key(&run_id) {
                return Err(ServerError::NotFound {
                    resource: "run",
                    id: run_id.to_string(),
                });
            }
        }
        let run_logs = self.run_logs_read()?;
        let Some(buf) = run_logs.get(&run_id) else {
            return Ok((Vec::new(), false));
        };
        Ok((buf.entries.iter().cloned().collect(), buf.truncated))
    }

    async fn append_audit(&self, event: AuditEvent) -> Result<AuditEntry> {
        self.append_audit_event(event).await
    }

    async fn list_audit(&self, params: AuditListParams) -> Result<AuditListResponse> {
        let params = params.normalized()?;
        let limit = params
            .limit
            .unwrap_or(DEFAULT_AUDIT_PAGE_LIMIT)
            .clamp(1, MAX_AUDIT_PAGE_LIMIT);
        let offset = params.offset.unwrap_or(0);

        let (entries, total, has_more, checkpoint, captured_epoch, suffix) = {
            let log = self.audit_read()?;
            let full_total = log.entries.len();
            let (entries, total, has_more) = match log.candidate_indices(&params) {
                None => {
                    let total = full_total;
                    let start = offset.min(total);
                    let end = start.saturating_add(limit).min(total);
                    let entries = match params.order {
                        AuditSortOrder::Asc => log.entries[start..end].to_vec(),
                        AuditSortOrder::Desc => {
                            let desc_start = total.saturating_sub(end);
                            let desc_end = total.saturating_sub(start);
                            log.entries[desc_start..desc_end]
                                .iter()
                                .rev()
                                .cloned()
                                .collect()
                        }
                    };
                    (entries, total, end < total)
                }
                Some(candidates) => {
                    let mut total: usize = 0;
                    let mut entries = Vec::with_capacity(limit.min(candidates.len()));
                    match params.order {
                        AuditSortOrder::Asc => {
                            for idx in candidates.iter().copied() {
                                if let Some(entry) = log.entries.get(idx)
                                    && matches_audit_filters(entry, &params)
                                {
                                    if total >= offset && entries.len() < limit {
                                        entries.push(entry.clone());
                                    }
                                    total = total.saturating_add(1);
                                }
                            }
                        }
                        AuditSortOrder::Desc => {
                            for idx in candidates.iter().rev().copied() {
                                if let Some(entry) = log.entries.get(idx)
                                    && matches_audit_filters(entry, &params)
                                {
                                    if total >= offset && entries.len() < limit {
                                        entries.push(entry.clone());
                                    }
                                    total = total.saturating_add(1);
                                }
                            }
                        }
                    }
                    let end = offset.min(total).saturating_add(entries.len());
                    (entries, total, end < total)
                }
            };
            let checkpoint = if log.checkpoint.verified_len <= full_total {
                log.checkpoint.clone()
            } else {
                AuditVerifyCheckpoint::default()
            };
            let captured_epoch = log.mutation_epoch;
            let suffix = if checkpoint.verified_len < full_total {
                log.entries[checkpoint.verified_len..full_total].to_vec()
            } else {
                Vec::new()
            };
            (entries, total, has_more, checkpoint, captured_epoch, suffix)
        };

        let (chain_valid, pqc_verified) = if suffix.is_empty() {
            (checkpoint.chain_valid, checkpoint.pqc_verified)
        } else {
            let permit = self.acquire_audit_verify_permit().await?;
            let keys = {
                let pqc = self.pqc_read()?;
                pqc.audit_verifying_keys()
            };
            let start_seq = u64::try_from(checkpoint.verified_len)
                .ok()
                .and_then(|n| n.checked_add(1))
                .ok_or_else(|| ServerError::Internal("audit sequence overflow".to_owned()))?;
            let start_prev_hash = checkpoint.last_entry_hash.clone();
            let new_last_hash = suffix
                .last()
                .map(|e| e.entry_hash.clone())
                .unwrap_or_else(|| start_prev_hash.clone());
            let new_verified_len = checkpoint.verified_len.saturating_add(suffix.len());
            #[cfg(test)]
            let gate = self
                .audit_verify_blocking_gate
                .lock()
                .ok()
                .and_then(|slot| slot.clone());

            let verify = tokio::task::spawn_blocking(move || {
                // Keep the permit alive for the full duration of the blocking
                // ML-DSA-65 verification even if the caller's future is dropped.
                let _permit = permit;
                #[cfg(test)]
                if let Some((entered, release)) = gate {
                    entered.wait();
                    release.wait();
                }
                verify_chain_segment_with_pqc_decoded(&suffix, start_seq, &start_prev_hash, &keys)
            })
            .await
            .map_err(|e| ServerError::Internal(format!("audit verification task failed: {e}")))?;

            let combined_chain_valid = checkpoint.chain_valid && verify.chain_valid;
            let combined_pqc_verified =
                combined_chain_valid && checkpoint.pqc_verified && verify.pqc_signatures_valid;

            {
                let mut log = self.audit_write()?;
                if log.mutation_epoch == captured_epoch
                    && log.entries.len() >= new_verified_len
                    && (log.checkpoint.verified_len > log.entries.len()
                        || log.checkpoint.verified_len < new_verified_len)
                {
                    log.checkpoint = AuditVerifyCheckpoint {
                        verified_len: new_verified_len,
                        last_entry_hash: new_last_hash,
                        chain_valid: combined_chain_valid,
                        pqc_verified: combined_pqc_verified,
                    };
                }
            }

            (combined_chain_valid, combined_pqc_verified)
        };

        Ok(AuditListResponse {
            chain_valid,
            pqc_verified,
            entries,
            total: u64::try_from(total).unwrap_or(u64::MAX),
            limit: u64::try_from(limit).unwrap_or(u64::MAX),
            offset: u64::try_from(offset).unwrap_or(u64::MAX),
            has_more,
        })
    }

    async fn list_audit_export(
        &self,
        params: AuditListParams,
        max_rows: usize,
    ) -> Result<AuditExportResult> {
        let params = params.normalized()?;
        let cap = max_rows.clamp(1, MAX_AUDIT_EXPORT_LIMIT);
        let log = self.audit_read()?;
        let (entries, total_matching) = match log.candidate_indices(&params) {
            None => {
                let total_matching = log.entries.len();
                let take = cap.min(total_matching);
                (log.entries[..take].to_vec(), total_matching)
            }
            Some(candidates) => {
                let mut entries = Vec::with_capacity(cap.min(candidates.len()));
                let mut total_matching: usize = 0;
                for idx in candidates.iter().copied() {
                    if let Some(entry) = log.entries.get(idx)
                        && matches_audit_filters(entry, &params)
                    {
                        total_matching = total_matching.saturating_add(1);
                        if entries.len() < cap {
                            entries.push(entry.clone());
                        }
                    }
                }
                (entries, total_matching)
            }
        };
        Ok(AuditExportResult {
            truncated: total_matching > entries.len(),
            total_matching: u64::try_from(total_matching).unwrap_or(u64::MAX),
            entries,
        })
    }

    async fn verify_audit_log(&self) -> Result<AuditVerifyResponse> {
        let permit = self.acquire_audit_verify_permit().await?;
        let (entries, captured_epoch) = {
            let log = self.audit_read()?;
            (log.entries.clone(), log.mutation_epoch)
        };
        let keys = {
            let pqc = self.pqc_read()?;
            pqc.audit_verifying_keys()
        };

        let checked_len = entries.len();
        let last_hash = entries
            .last()
            .map(|e| e.entry_hash.clone())
            .unwrap_or_else(|| GENESIS_PREV_HASH.to_owned());
        #[cfg(test)]
        let gate = self
            .audit_verify_blocking_gate
            .lock()
            .ok()
            .and_then(|slot| slot.clone());

        let verify = tokio::task::spawn_blocking(move || {
            // Keep the permit alive for the full duration of the blocking
            // ML-DSA-65 verification even if the caller's future is dropped.
            let _permit = permit;
            #[cfg(test)]
            if let Some((entered, release)) = gate {
                entered.wait();
                release.wait();
            }
            verify_chain_with_pqc_decoded(&entries, &keys)
        })
        .await
        .map_err(|e| ServerError::Internal(format!("audit verification task failed: {e}")))?;

        {
            let mut log = self.audit_write()?;
            if log.mutation_epoch == captured_epoch
                && log.entries.len() >= checked_len
                && (log.checkpoint.verified_len > log.entries.len()
                    || log.checkpoint.verified_len < checked_len)
            {
                log.checkpoint = AuditVerifyCheckpoint {
                    verified_len: checked_len,
                    last_entry_hash: last_hash,
                    chain_valid: verify.chain_valid,
                    pqc_verified: verify.pqc_signatures_valid,
                };
            }
        }

        Ok(verify)
    }

    async fn render_duckdb_views(&self, sink_ref: &str) -> Result<String> {
        let guard = self.read()?;
        let sink = guard
            .sinks
            .values()
            .find(|s| s.name == sink_ref || s.id.to_string() == sink_ref)
            .ok_or(ServerError::NotFound {
                resource: "sink",
                id: sink_ref.to_owned(),
            })?;

        let base_url = sink
            .object_store_url
            .as_deref()
            .unwrap_or("s3://unbak-lake/warehouse");

        let tables: Vec<(String, String)> = guard
            .policies
            .values()
            .filter(|p| p.sink_id == sink.id)
            .filter_map(|p| {
                guard
                    .policy_versions
                    .range((p.id, 0)..=(p.id, u32::MAX))
                    .filter(|(_, pv)| pv.state == PolicyVersionState::Approved)
                    .max_by_key(|((_, v), _)| *v)
                    .map(|(_, pv)| {
                        pv.definition
                            .tables
                            .iter()
                            .map(|t| (t.schema_name.clone(), t.table_name.clone()))
                            .collect::<Vec<_>>()
                    })
            })
            .flatten()
            .collect();

        render_duckdb_views_sql(&sink.name, base_url, &tables)
    }

    async fn pqc_public_keys(&self) -> Result<PqcPublicKeysResponse> {
        let pqc = self.pqc_read()?;
        Ok(pqc.public_keys_response())
    }

    async fn issue_pqc_challenge(&self) -> Result<PqcChallengeResponse> {
        let key_id = {
            let pqc = self.pqc_read()?;
            pqc.credential_kem.key_id().to_owned()
        };
        let (mac_key, challenge_ttl) = {
            let replay = self
                .pqc_replay
                .lock()
                .map_err(|_| ServerError::Internal("PQC replay cache lock poisoned".to_owned()))?;
            (
                Zeroizing::new(*replay.challenge_mac_key),
                replay.challenge_ttl,
            )
        };
        let now = Timestamp::now();
        PqcReplayState::mint_challenge_token(&mac_key, challenge_ttl, key_id, now)
    }

    async fn decrypt_pqc_credential(
        &self,
        aad: &str,
        challenge: &str,
        envelope: &PqcEncryptedEnvelope,
    ) -> Result<ZeroizingSecret> {
        // Bound and decode untrusted base64 fields before acquiring any lock.
        let digest = PqcReplayState::envelope_replay_digest(envelope)?;

        let active_kem = {
            let pqc = self.pqc_read()?;
            Arc::clone(&pqc.credential_kem)
        };
        let active_key_id = active_kem.key_id().to_owned();

        // Phase 1: verify MAC, expiry, key_id, eviction watermark, and replay caches without
        // mutating `consumed_challenges`. Cheap corrupt-ciphertext floods fail at `decapsulate_open`
        // and can never churn `consumed_challenges`.
        {
            let mut replay = self
                .pqc_replay
                .lock()
                .map_err(|_| ServerError::Internal("PQC replay cache lock poisoned".to_owned()))?;
            let now = Timestamp::now();
            replay.validate_challenge(challenge, &envelope.key_id, &active_key_id, digest, now)?;
        }

        // Release all locks before running CPU-intensive ML-KEM-768 + AES-256-GCM decapsulation.
        let aad_owned = aad.to_owned();
        let envelope_owned = envelope.clone();
        let secret = tokio::task::spawn_blocking(move || {
            let secret_bytes =
                decapsulate_open(&active_kem, aad_owned.as_bytes(), &envelope_owned).map_err(
                    |e| {
                        ServerError::Validation(format!(
                            "failed to decapsulate ML-KEM-768 credential envelope (refresh /api/crypto/pqc-keys if rotated): {e}"
                        ))
                    },
                )?;
            let text = std::str::from_utf8(secret_bytes.expose_secret()).map_err(|_| {
                ServerError::Validation("decrypted credential is not valid UTF-8".to_owned())
            })?;
            Ok::<_, ServerError>(secret_string(text))
        })
        .await
        .map_err(|e| ServerError::Internal(format!("PQC decapsulation task failed: {e}")))??;

        // Phase 2: atomically re-validate and record both the consumed challenge nonce and the
        // seen envelope digest only after `decapsulate_open` succeeds.
        {
            let mut replay = self
                .pqc_replay
                .lock()
                .map_err(|_| ServerError::Internal("PQC replay cache lock poisoned".to_owned()))?;
            let now = Timestamp::now();
            replay.consume_challenge_and_record_envelope(
                challenge,
                &envelope.key_id,
                &active_key_id,
                digest,
                now,
            )?;
        }

        Ok(secret)
    }

    async fn mint_pqc_session_token(
        &self,
        user_id: Uuid,
        _name: &str,
        expires_at: Timestamp,
    ) -> Result<ZeroizingSecret> {
        {
            let guard = self.read()?;
            let user = guard.users.get(&user_id).ok_or(ServerError::NotFound {
                resource: "user",
                id: user_id.to_string(),
            })?;
            if !user.active {
                return Err(ServerError::Unauthorized(
                    "authenticated user account is inactive".to_owned(),
                ));
            }
        }

        let token_signing = {
            let pqc = self.pqc_read()?;
            Arc::clone(&pqc.token_signing)
        };

        let (token, _sig) = tokio::task::spawn_blocking(move || {
            mint_pqc_bearer_token(&token_signing, user_id, expires_at)
        })
        .await
        .map_err(|e| ServerError::Internal(format!("PQC token signing task failed: {e}")))??;

        let token_hash = hash_bearer_token(&token);
        {
            let mut guard = self.write()?;
            let user = guard.users.get(&user_id).ok_or(ServerError::NotFound {
                resource: "user",
                id: user_id.to_string(),
            })?;
            if !user.active {
                return Err(ServerError::Unauthorized(
                    "authenticated user account is inactive".to_owned(),
                ));
            }
            guard.insert_token_locked(
                token_hash,
                StoredToken {
                    user_id,
                    expires_at,
                    personal_token_id: None,
                },
            );
        }
        Ok(token)
    }

    async fn create_personal_api_token(
        &self,
        actor: &AuthUser,
        req: CreateApiTokenRequest,
    ) -> Result<CreateApiTokenResponse> {
        let (name, ttl_hours) = validate_api_token_request(&req.name, req.expires_in_days)?;
        let user_id = actor.id();

        {
            let guard = self.read()?;
            let user = guard.users.get(&user_id).ok_or_else(|| {
                ServerError::Unauthorized("authenticated user no longer exists".to_owned())
            })?;
            if !user.active {
                return Err(ServerError::Unauthorized(
                    "authenticated user account is inactive".to_owned(),
                ));
            }
            if guard.count_active_personal_tokens_locked(user_id, Timestamp::now())
                >= MAX_ACTIVE_API_TOKENS_PER_USER
            {
                return Err(ServerError::Conflict(format!(
                    "maximum of {MAX_ACTIVE_API_TOKENS_PER_USER} active personal API tokens per user reached"
                )));
            }
        }

        let token_signing = {
            let pqc = self.pqc_read()?;
            Arc::clone(&pqc.token_signing)
        };
        let pqc_key_id = token_signing.key_id().to_owned();
        let created_at = Timestamp::now();
        let expires_at = created_at + SignedDuration::from_hours(ttl_hours);

        let (token, _sig) = tokio::task::spawn_blocking(move || {
            mint_pqc_bearer_token(&token_signing, user_id, expires_at)
        })
        .await
        .map_err(|e| ServerError::Internal(format!("PQC token signing task failed: {e}")))??;

        let token_hash = hash_bearer_token(&token);
        let token_id = Uuid::new_v4();
        let summary = self.audited_write(|guard| {
            let user = guard.users.get(&user_id).ok_or_else(|| {
                ServerError::Unauthorized("authenticated user no longer exists".to_owned())
            })?;
            if !user.active {
                return Err(ServerError::Unauthorized(
                    "authenticated user account is inactive".to_owned(),
                ));
            }
            let now = Timestamp::now();
            guard.prune_expired_tokens_locked(now);
            guard.prune_inactive_personal_tokens_locked(user_id, now);
            if guard.count_active_personal_tokens_locked(user_id, now)
                >= MAX_ACTIVE_API_TOKENS_PER_USER
            {
                return Err(ServerError::Conflict(format!(
                    "maximum of {MAX_ACTIVE_API_TOKENS_PER_USER} active personal API tokens per user reached"
                )));
            }

            guard.insert_token_locked(
                token_hash,
                StoredToken {
                    user_id,
                    expires_at,
                    personal_token_id: Some(token_id),
                },
            );
            let stored = StoredPersonalToken {
                id: token_id,
                user_id,
                name,
                token_hash: TokenHashKey(token_hash),
                pqc_key_id: Some(pqc_key_id),
                created_at,
                expires_at,
                revoked_at: None,
            };
            let summary = stored.summary(now);
            guard.personal_tokens.insert(token_id, stored);
            guard
                .user_personal_tokens
                .entry(user_id)
                .or_default()
                .push(token_id);
let audit_event = AuditEvent {
                actor_id: Some(user_id),
                actor_role: actor.primary_role_label(),
                action: "auth.token.create".to_owned(),
                resource_kind: "api_token".to_owned(),
                resource_id: summary.id.to_string(),
                metadata: json!({
                    "token_id": summary.id,
                    "name": summary.name,
                    "expires_at": summary.expires_at,
                    "pqc_key_id": summary.pqc_key_id,
                    "token_signature_algorithm": PQC_SIG_ALGORITHM,
                }),
            };
Ok((summary, audit_event))
}).await?;

        Ok(CreateApiTokenResponse {
            token: summary,
            access_token: token.expose_secret().as_str().to_owned(),
            token_type: "Bearer".to_owned(),
            token_signature_algorithm: PQC_SIG_ALGORITHM.to_owned(),
        })
    }

    async fn list_personal_api_tokens(&self, user_id: Uuid) -> Result<Vec<ApiTokenSummary>> {
        let guard = self.read()?;
        let now = Timestamp::now();
        let mut items: Vec<ApiTokenSummary> = guard
            .user_personal_tokens
            .get(&user_id)
            .map(|ids| {
                ids.iter()
                    .filter_map(|id| guard.personal_tokens.get(id))
                    .map(|tok| tok.summary(now))
                    .collect()
            })
            .unwrap_or_default();
        items.sort_by(|a, b| {
            b.created_at
                .cmp(&a.created_at)
                .then_with(|| b.id.cmp(&a.id))
        });
        Ok(items)
    }

    async fn revoke_personal_api_token(
        &self,
        actor: &AuthUser,
        token_id: Uuid,
    ) -> Result<RevokeApiTokenResponse> {
        let user_id = actor.id();
        self.audited_write_optional(|guard| {
            let (owner_id, existing_revoked, name, token_hash, expires_at) =
                {
                    let rec = guard.personal_tokens.get(&token_id).ok_or_else(|| {
                        ServerError::NotFound {
                            resource: "api_token",
                            id: token_id.to_string(),
                        }
                    })?;
                    (
                        rec.user_id,
                        rec.revoked_at,
                        rec.name.clone(),
                        rec.token_hash,
                        rec.expires_at,
                    )
                };

            if owner_id != user_id {
                return Err(ServerError::NotFound {
                    resource: "api_token",
                    id: token_id.to_string(),
                });
            }

            if let Some(revoked_at) = existing_revoked {
                Ok((
                    RevokeApiTokenResponse {
                        id: token_id,
                        name,
                        revoked_at,
                        status: ApiTokenStatus::Revoked,
                    },
                    None,
                ))
            } else {
                let now = Timestamp::now();
                if let Some(rec) = guard.personal_tokens.get_mut(&token_id) {
                    rec.revoked_at = Some(now);
                }
                guard.revoke_single_token_hash_locked(user_id, token_hash);
                let response = RevokeApiTokenResponse {
                    id: token_id,
                    name,
                    revoked_at: now,
                    status: ApiTokenStatus::Revoked,
                };
                let audit_event = AuditEvent {
                    actor_id: Some(user_id),
                    actor_role: actor.primary_role_label(),
                    action: "auth.token.revoke".to_owned(),
                    resource_kind: "api_token".to_owned(),
                    resource_id: response.id.to_string(),
                    metadata: json!({
                        "token_id": response.id,
                        "name": response.name,
                        "expires_at": expires_at,
                    }),
                };
                Ok((response, Some(audit_event)))
            }
        })
        .await
    }

    async fn verify_pqc_token(&self, token: &ZeroizingSecret) -> Result<Uuid> {
        self.pqc_verify_count.fetch_add(1, Ordering::Relaxed);
        let keys = {
            let pqc = self.pqc_read()?;
            pqc.token_verifying_keys()
        };
        let token_owned = secret_string(token.expose_secret().as_str());
        tokio::task::spawn_blocking(move || verify_pqc_bearer_token_decoded(&token_owned, &keys))
            .await
            .map_err(|e| {
                ServerError::Internal(format!("PQC token verification task failed: {e}"))
            })?
    }

    async fn rotate_pqc_keys(
        &self,
        actor: &AuthUser,
        req: RotatePqcKeysRequest,
    ) -> Result<PqcPublicKeysResponse> {
        if req.reason.trim().is_empty() {
            return Err(ServerError::Validation(
                "rotation reason must be non-empty".to_owned(),
            ));
        }
        if !req.rotate_kem && !req.rotate_signing {
            return Err(ServerError::Validation(
                "at least one of rotate_kem or rotate_signing must be true".to_owned(),
            ));
        }

        let (summary, audit_rx) = {
            let _rot_guard = self.pqc_rotate_lock.lock().await;

            let (next_kem_ver, next_sig_ver) = {
                let pqc = self.pqc_read()?;
                (
                    pqc.kem_version.saturating_add(1),
                    pqc.sig_version.saturating_add(1),
                )
            };

            let rotate_kem = req.rotate_kem;
            let rotate_signing = req.rotate_signing;
            let (generated_kem, generated_signing) = tokio::task::spawn_blocking(move || {
                let next_kem = if rotate_kem {
                    let next_id = format!("pqc-kem-v{next_kem_ver}");
                    let kp = MlKem768Keypair::generate(&next_id).map_err(|e| {
                        ServerError::Crypto(format!("ML-KEM-768 rotation failed: {e}"))
                    })?;
                    Some(Arc::new(kp))
                } else {
                    None
                };

                let next_signing = if rotate_signing {
                    let next_audit = MlDsa65Keypair::generate(format!("pqc-audit-v{next_sig_ver}"))
                        .map_err(|e| {
                            ServerError::Crypto(format!("ML-DSA-65 audit rotation failed: {e}"))
                        })?;
                    let next_token = MlDsa65Keypair::generate(format!("pqc-token-v{next_sig_ver}"))
                        .map_err(|e| {
                            ServerError::Crypto(format!("ML-DSA-65 token rotation failed: {e}"))
                        })?;
                    Some((Arc::new(next_audit), Arc::new(next_token)))
                } else {
                    None
                };

                Ok::<_, ServerError>((next_kem, next_signing))
            })
            .await
            .map_err(|e| ServerError::Internal(format!("PQC key rotation task failed: {e}")))??;

            // Kept outside `audited_write*`: holds `pqc_rotate_lock`, runs `spawn_blocking`,
            // and locks `pqc_write()` + `pqc_replay` instead of `StoreInner` via `self.write()`.
            let audit_permit = self.reserve_audit_slot().await?;
            let now = Timestamp::now();
            let mut pqc = self.pqc_write()?;

            if let Some(next_kem) = generated_kem {
                pqc.kem_version = next_kem_ver;
                pqc.credential_kem = next_kem;
                pqc.credential_kem_created_at = now;
                let mut replay = self.pqc_replay.lock().map_err(|_| {
                    ServerError::Internal("PQC replay cache lock poisoned".to_owned())
                })?;
                replay.clear_pending_challenges()?;
            }

            if let Some((next_audit, next_token)) = generated_signing {
                let mut retired_audit = pqc.audit_signing_summary();
                retired_audit.active = false;
                retired_audit.rotated_at = Some(now);
                pqc.retired_signing_keys.push(retired_audit);

                let mut retired_token = pqc.token_signing_summary();
                retired_token.active = false;
                retired_token.rotated_at = Some(now);
                pqc.retired_signing_keys.push(retired_token);

                let mut audit_vks = (*pqc.audit_verifying_keys).clone();
                audit_vks.insert(
                    next_audit.key_id().to_owned(),
                    Arc::new(next_audit.verifying_key()),
                );
                let mut token_vks = (*pqc.token_verifying_keys).clone();
                token_vks.insert(
                    next_token.key_id().to_owned(),
                    Arc::new(next_token.verifying_key()),
                );

                pqc.sig_version = next_sig_ver;
                pqc.audit_signing = next_audit;
                pqc.audit_signing_created_at = now;
                pqc.token_signing = next_token;
                pqc.token_signing_created_at = now;
                pqc.audit_verifying_keys = Arc::new(audit_vks);
                pqc.token_verifying_keys = Arc::new(token_vks);
            }

            let summary = pqc.public_keys_response();
            let audit_rx = audit_permit.enqueue(AuditEvent {
                actor_id: Some(actor.id()),
                actor_role: actor.primary_role_label(),
                action: "pqc.keys.rotate".to_owned(),
                resource_kind: "pqc_key".to_owned(),
                resource_id: summary.audit_signing.key_id.clone(),
                metadata: json!({
                    "reason": req.reason,
                    "rotate_kem": req.rotate_kem,
                    "rotate_signing": req.rotate_signing,
                    "credential_kem_key_id": summary.credential_kem.key_id,
                    "audit_signing_key_id": summary.audit_signing.key_id,
                    "token_signing_key_id": summary.token_signing.key_id,
                    "high_risk": true
                }),
            });
            (summary, audit_rx)
        };

        await_audit_entry(audit_rx).await?;
        Ok(summary)
    }

    async fn list_users(&self) -> Result<Vec<UserProfile>> {
        let guard = self.read()?;
        let mut users: Vec<UserProfile> = guard
            .users
            .values()
            .map(|u| guard.user_profile(u))
            .collect();
        users.sort_by(|a, b| a.username.cmp(&b.username));
        Ok(users)
    }

    async fn get_user(&self, user_id: Uuid) -> Result<UserProfile> {
        let guard = self.read()?;
        guard
            .users
            .get(&user_id)
            .map(|u| guard.user_profile(u))
            .ok_or(ServerError::NotFound {
                resource: "user",
                id: user_id.to_string(),
            })
    }

    async fn create_user_admin(
        &self,
        actor: &AuthUser,
        username: String,
        display_name: String,
        password_hash: String,
        roles: Vec<String>,
        permission_overrides: Vec<PermissionOverride>,
        pqc_transport: &str,
    ) -> Result<UserProfile> {
        let trimmed_user = username.trim();
        validate_username(trimmed_user)?;
        let trimmed_display = display_name.trim();
        if trimmed_display.is_empty() {
            return Err(ServerError::Validation(
                "display_name must be non-empty".to_owned(),
            ));
        }
        validate_unique_overrides(&permission_overrides)?;

        self.audited_write(|guard| {
            let (_, actor_perms) = guard.actor_effective_state(actor, Permission::UsersManage)?;
            if guard.users.values().any(|u| u.username == trimmed_user) {
                return Err(ServerError::Conflict(format!(
                    "username `{trimmed_user}` already exists"
                )));
            }
            let validated_roles = guard.validate_roles_exist(&roles)?;
            let granted_perms =
                guard.effective_permissions_for(&validated_roles, &permission_overrides, None);
            let delegable_perms = delegable_permissions_for(&actor_perms);
            require_permission_subset(
                &delegable_perms,
                &granted_perms,
                "privilege escalation blocked: cannot grant permissions you do not hold",
            )?;

            let stored = StoredUser {
                id: Uuid::new_v4(),
                username: trimmed_user.to_owned(),
                display_name: trimmed_display.to_owned(),
                roles: validated_roles,
                permission_overrides,
                active: true,
                created_at: Timestamp::now(),
                password_hash: secret_string(password_hash),
            };
            let profile = guard.user_profile(&stored);
            let high_risk = profile.permissions.iter().any(|p| p.is_high_risk());
            guard.users.insert(stored.id, stored);
            let audit_event = AuditEvent {
                actor_id: Some(actor.id()),
                actor_role: actor.primary_role_label(),
                action: "user.create".to_owned(),
                resource_kind: "user".to_owned(),
                resource_id: profile.id.to_string(),
                metadata: json!({
                    "username": profile.username,
                    "roles": profile.roles,
                    "override_count": profile.permission_overrides.len(),
                    "transport_crypto": pqc_transport,
                    "high_risk": high_risk
                }),
            };
            Ok((profile, audit_event))
        })
        .await
    }

    async fn update_user(
        &self,
        actor: &AuthUser,
        user_id: Uuid,
        req: UpdateUserRequest,
    ) -> Result<UserProfile> {
        if let Some(ref overrides) = req.permission_overrides {
            validate_unique_overrides(overrides)?;
        }

        self.audited_write(|guard| {
                let (_, actor_perms) =
                    guard.actor_effective_state(actor, Permission::UsersManage)?;
                let (prev_active, prev_roles, prev_overrides, prev_perms, username) = {
                    let existing = guard.users.get(&user_id).ok_or(ServerError::NotFound {
                        resource: "user",
                        id: user_id.to_string(),
                    })?;
                    let perms = guard.effective_permissions_for(
                        &existing.roles,
                        &existing.permission_overrides,
                        None,
                    );
                    (
                        existing.active,
                        existing.roles.clone(),
                        existing.permission_overrides.clone(),
                        perms,
                        existing.username.clone(),
                    )
                };

                let next_active = req.active.unwrap_or(prev_active);
                let next_roles = match req.roles {
                    Some(ref r) => guard.validate_roles_exist(r)?,
                    None => prev_roles,
                };
                let next_overrides = req.permission_overrides.unwrap_or(prev_overrides);
                let next_perms =
                    guard.effective_permissions_for(&next_roles, &next_overrides, None);

                // Privilege-escalation guardrails (evaluated atomically under the store write lock).
                if user_id == actor.id() {
                    let escalated: Vec<&'static str> = next_perms
                        .iter()
                        .filter(|p| !prev_perms.contains(p))
                        .map(|p| p.as_str())
                        .collect();
                    if !escalated.is_empty() {
                        return Err(ServerError::Forbidden(format!(
                            "self-escalation blocked: cannot grant yourself new permission(s) [{}]",
                            escalated.join(", ")
                        )));
                    }
                    require_permission_subset(
                        &actor_perms,
                        &next_perms,
                        "privilege escalation blocked: cannot grant permissions you do not hold",
                    )?;
                } else {
                    let delegable_perms = delegable_permissions_for(&actor_perms);
                    require_permission_subset(
                        &delegable_perms,
                        &prev_perms,
                        "target-dominance violation: cannot modify a user with permissions you do not hold",
                    )?;
                    require_permission_subset(
                        &delegable_perms,
                        &next_perms,
                        "privilege escalation blocked: cannot grant permissions you do not hold",
                    )?;
                }

                // Guardrail 1: Self-lockout protection.
                if user_id == actor.id() {
                    if !next_active {
                        return Err(ServerError::Conflict(
                            "self-lockout protection: cannot deactivate your own account"
                                .to_owned(),
                        ));
                    }
                    if !has_full_admin_permissions(&next_perms) {
                        return Err(ServerError::Conflict(
                            "self-lockout protection: cannot remove your own users:manage or roles:manage permissions".to_owned(),
                        ));
                    }
                }

                // Guardrail 2: Last-active-admin lockout protection.
                let current_admins = guard.count_active_full_admins(None, None, None);
                if current_admins > 0 {
                    let remaining_admins = guard.count_active_full_admins(
                        None,
                        Some((user_id, next_active, &next_roles, &next_overrides)),
                        None,
                    );
                    if remaining_admins == 0 {
                        return Err(ServerError::Conflict(
                            "last-admin protection: at least one active user with users:manage and roles:manage must remain".to_owned(),
                        ));
                    }
                }

                if let Some(ref dn) = req.display_name
                    && dn.trim().is_empty()
                {
                    return Err(ServerError::Validation(
                        "display_name must be non-empty".to_owned(),
                    ));
                }

                let downgraded =
                    !next_active || prev_perms.iter().any(|old_p| !next_perms.contains(old_p));
                let newly_granted_high_risk = next_perms
                    .iter()
                    .any(|p| p.is_high_risk() && !prev_perms.contains(p));
                let high_risk = newly_granted_high_risk
                    || touches_approver_permissions(&prev_perms)
                    || touches_approver_permissions(&next_perms);

                if let Some(u) = guard.users.get_mut(&user_id) {
                    if let Some(dn) = req.display_name {
                        u.display_name = dn.trim().to_owned();
                    }
                    u.active = next_active;
                    u.roles = next_roles;
                    u.permission_overrides = next_overrides;
                }

                let revoked_sessions = if downgraded {
                    let revoked = guard.revoke_user_tokens_locked(user_id, true);
                    revoked
                        .revoked_sessions
                        .saturating_add(revoked.revoked_api_tokens)
                } else {
                    0
                };

                let updated = guard
                    .users
                    .get(&user_id)
                    .map(|u| guard.user_profile(u))
                    .ok_or(ServerError::NotFound {
                        resource: "user",
                        id: user_id.to_string(),
                    })?;
                let audit_event = AuditEvent {
                    actor_id: Some(actor.id()),
                    actor_role: actor.primary_role_label(),
                    action: "user.update".to_owned(),
                    resource_kind: "user".to_owned(),
                    resource_id: user_id.to_string(),
                    metadata: json!({
                        "username": username,
                        "active": updated.active,
                        "roles": updated.roles,
                        "override_count": updated.permission_overrides.len(),
                        "revoked_sessions": revoked_sessions,
                        "high_risk": high_risk
                    }),
                };
                Ok((updated, audit_event))
}).await
    }

    async fn reset_user_password(
        &self,
        actor: &AuthUser,
        user_id: Uuid,
        password_hash: String,
        pqc_transport: &str,
    ) -> Result<RevokeSessionsResponse> {
        self.audited_write(|guard| {
                let (_, actor_perms) =
                    guard.actor_effective_state(actor, Permission::UsersManage)?;
                let target_prev_perms = {
                    let user = guard.users.get(&user_id).ok_or(ServerError::NotFound {
                        resource: "user",
                        id: user_id.to_string(),
                    })?;
                    guard.effective_permissions_for(&user.roles, &user.permission_overrides, None)
                };
                let allowed_perms = if user_id == actor.id() {
                    actor_perms.clone()
                } else {
                    delegable_permissions_for(&actor_perms)
                };
                require_permission_subset(
                    &allowed_perms,
                    &target_prev_perms,
                    "target-dominance violation: cannot reset password for a user with permissions you do not hold",
                )?;

                let username = {
                    let user = guard.users.get_mut(&user_id).ok_or(ServerError::NotFound {
                        resource: "user",
                        id: user_id.to_string(),
                    })?;
                    user.password_hash = secret_string(password_hash);
                    user.username.clone()
                };
                let revoked = guard.revoke_user_tokens_locked(user_id, true);
                let revoked_count = revoked
                    .revoked_sessions
                    .saturating_add(revoked.revoked_api_tokens);
                let audit_event = AuditEvent {
                    actor_id: Some(actor.id()),
                    actor_role: actor.primary_role_label(),
                    action: "user.password_reset".to_owned(),
                    resource_kind: "user".to_owned(),
                    resource_id: user_id.to_string(),
                    metadata: json!({
                        "username": username,
                        "revoked_sessions": revoked_count,
                        "transport_crypto": pqc_transport,
                        "high_risk": true
                    }),
                };
                Ok((
                    RevokeSessionsResponse {
                        user_id,
                        revoked_count,
                    },
                    audit_event,
                ))
}).await
    }

    async fn revoke_user_sessions(
        &self,
        actor: &AuthUser,
        user_id: Uuid,
    ) -> Result<RevokeSessionsResponse> {
        self.audited_write(|guard| {
                let (_, actor_perms) =
                    guard.actor_effective_state(actor, Permission::UsersManage)?;
                let (username, target_prev_perms) = {
                    let user = guard.users.get(&user_id).ok_or(ServerError::NotFound {
                        resource: "user",
                        id: user_id.to_string(),
                    })?;
                    let perms = guard.effective_permissions_for(
                        &user.roles,
                        &user.permission_overrides,
                        None,
                    );
                    (user.username.clone(), perms)
                };
                let allowed_perms = if user_id == actor.id() {
                    actor_perms.clone()
                } else {
                    delegable_permissions_for(&actor_perms)
                };
                require_permission_subset(
                    &allowed_perms,
                    &target_prev_perms,
                    "target-dominance violation: cannot revoke sessions for a user with permissions you do not hold",
                )?;
                let high_risk = target_prev_perms.iter().any(|p| p.is_high_risk());
                let revoked = guard.revoke_user_tokens_locked(user_id, true);
                let revoked_count = revoked
                    .revoked_sessions
                    .saturating_add(revoked.revoked_api_tokens);
                let audit_event = AuditEvent {
                    actor_id: Some(actor.id()),
                    actor_role: actor.primary_role_label(),
                    action: "user.sessions_revoke".to_owned(),
                    resource_kind: "user".to_owned(),
                    resource_id: user_id.to_string(),
                    metadata: json!({
                        "username": username,
                        "revoked_count": revoked_count,
                        "high_risk": high_risk
                    }),
                };
                Ok((
                    RevokeSessionsResponse {
                        user_id,
                        revoked_count,
                    },
                    audit_event,
                ))
}).await
    }

    async fn change_own_password(
        &self,
        actor: &AuthUser,
        current_password: ZeroizingSecret,
        new_password: ZeroizingSecret,
        pqc_transport: &str,
        revoke_api_tokens: bool,
        argon2_limiter: &Argon2Limiter,
    ) -> Result<PasswordChangeRevocations> {
        validate_password_strength(&new_password)?;

        let stored_hash = {
            let guard = self.read()?;
            let user = guard.users.get(&actor.id()).ok_or_else(|| {
                ServerError::Unauthorized("invalid or expired bearer token".to_owned())
            })?;
            if !user.active {
                return Err(ServerError::Unauthorized(
                    "invalid or expired bearer token".to_owned(),
                ));
            }
            secret_string(user.password_hash.expose_secret().as_str())
        };

        let current_copy = secret_string(current_password.expose_secret().as_str());
        let stored_hash_for_verify = secret_string(stored_hash.expose_secret().as_str());
        if let Err(err) = argon2_limiter
            .try_verify_password_async(current_copy, stored_hash_for_verify)
            .await
        {
            return match err {
                ServerError::Unauthorized(_) => Err(ServerError::Unauthorized(
                    "current password is incorrect".to_owned(),
                )),
                other => Err(other),
            };
        }

        if bool::from(
            new_password
                .expose_secret()
                .as_bytes()
                .ct_eq(current_password.expose_secret().as_bytes()),
        ) {
            return Err(ServerError::Validation(
                "new password must be different from current password".to_owned(),
            ));
        }

        let new_hash = argon2_limiter.hash_password_async(new_password).await?;
        self.audited_write(|guard| {
            let user_id = actor.id();
            let username = {
                let user = guard.users.get_mut(&user_id).ok_or_else(|| {
                    ServerError::Unauthorized("invalid or expired bearer token".to_owned())
                })?;
                if !user.active {
                    return Err(ServerError::Unauthorized(
                        "invalid or expired bearer token".to_owned(),
                    ));
                }
                if !bool::from(
                    user.password_hash
                        .expose_secret()
                        .as_bytes()
                        .ct_eq(stored_hash.expose_secret().as_bytes()),
                ) {
                    return Err(ServerError::Conflict(
                        "password was modified concurrently; retry password change".to_owned(),
                    ));
                }
                user.password_hash = secret_string(new_hash);
                user.username.clone()
            };
            let revoked = guard.revoke_user_tokens_locked(user_id, revoke_api_tokens);
            let audit_event = AuditEvent {
                actor_id: Some(user_id),
                actor_role: actor.primary_role_label(),
                action: "auth.password_changed".to_owned(),
                resource_kind: "user".to_owned(),
                resource_id: user_id.to_string(),
                metadata: json!({
                    "username": username,
                    "revoked_sessions": revoked.revoked_sessions,
                    "revoked_api_tokens": revoked.revoked_api_tokens,
                    "transport_crypto": pqc_transport,
                    "token_signature_algorithm": PQC_SIG_ALGORITHM
                }),
            };
            Ok((revoked, audit_event))
        })
        .await
    }

    async fn logout_session(
        &self,
        actor: &AuthUser,
        token_hash: &[u8; 32],
    ) -> Result<LogoutResponse> {
        self.audited_write(|guard| {
            guard.revoke_single_token_locked(*token_hash);
            let audit_event = AuditEvent {
                actor_id: Some(actor.id()),
                actor_role: actor.primary_role_label(),
                action: "auth.logout".to_owned(),
                resource_kind: "user".to_owned(),
                resource_id: actor.id().to_string(),
                metadata: json!({
                    "username": actor.profile.username
                }),
            };
            Ok(((), audit_event))
        })
        .await?;
        Ok(LogoutResponse { logged_out: true })
    }

    async fn delete_user(&self, actor: &AuthUser, user_id: Uuid) -> Result<DeleteUserResponse> {
        self.audited_write(|guard| {
            let (_, actor_perms) = guard.actor_effective_state(actor, Permission::UsersManage)?;
            if user_id == actor.id() {
                return Err(ServerError::Conflict(
                    "self-lockout protection: cannot delete your own account".to_owned(),
                ));
            }
            let (existing_username, target_prev_perms) = {
                let user = guard.users.get(&user_id).ok_or(ServerError::NotFound {
                    resource: "user",
                    id: user_id.to_string(),
                })?;
                let perms =
                    guard.effective_permissions_for(&user.roles, &user.permission_overrides, None);
                (user.username.clone(), perms)
            };
            let delegable_perms = delegable_permissions_for(&actor_perms);
            require_permission_subset(
                &delegable_perms,
                &target_prev_perms,
                "target-dominance violation: cannot delete a user with permissions you do not hold",
            )?;

            let current_admins = guard.count_active_full_admins(None, None, None);
            if current_admins > 0 && guard.count_active_full_admins(Some(user_id), None, None) == 0
            {
                return Err(ServerError::Conflict(
                    "last-admin protection: cannot delete the last active administrator".to_owned(),
                ));
            }

            let revoked_tokens = guard.revoke_user_tokens_locked(user_id, true);
            let revoked = revoked_tokens
                .revoked_sessions
                .saturating_add(revoked_tokens.revoked_api_tokens);
            guard.remove_user_personal_tokens_locked(user_id);
            guard.users.remove(&user_id);
            let audit_event = AuditEvent {
                actor_id: Some(actor.id()),
                actor_role: actor.primary_role_label(),
                action: "user.delete".to_owned(),
                resource_kind: "user".to_owned(),
                resource_id: user_id.to_string(),
                metadata: json!({
                    "username": existing_username,
                    "revoked_sessions": revoked,
                    "high_risk": true
                }),
            };
            Ok((
                DeleteUserResponse {
                    user_id,
                    deleted: true,
                },
                audit_event,
            ))
        })
        .await
    }

    async fn list_roles(&self) -> Result<Vec<RoleRecord>> {
        let guard = self.read()?;
        let mut roles: Vec<RoleRecord> =
            guard.roles.values().map(|r| guard.role_record(r)).collect();
        roles.sort_by(|a, b| {
            b.built_in
                .cmp(&a.built_in)
                .then_with(|| a.name.cmp(&b.name))
        });
        Ok(roles)
    }

    async fn create_role(&self, actor: &AuthUser, req: CreateRoleRequest) -> Result<RoleRecord> {
        let slug = req.name.trim();
        validate_role_slug(slug)?;
        let display_name = req.display_name.trim();
        if display_name.is_empty() {
            return Err(ServerError::Validation(
                "role display_name must be non-empty".to_owned(),
            ));
        }
        let perms = dedup_permissions(&req.permissions);
        if perms.is_empty() {
            return Err(ServerError::Validation(
                "role must grant at least one permission".to_owned(),
            ));
        }

        self.audited_write(|guard| {
                let (_, actor_perms) =
                    guard.actor_effective_state(actor, Permission::RolesManage)?;
                require_permission_subset(
                    &actor_perms,
                    &perms,
                    "privilege escalation blocked: cannot create a role with permissions you do not hold",
                )?;
                if guard.roles.values().any(|r| r.name == slug) {
                    return Err(ServerError::Conflict(format!(
                        "role `{slug}` already exists"
                    )));
                }

                let now = Timestamp::now();
                let high_risk = perms.iter().any(|p| p.is_high_risk());
                let stored = StoredRole {
                    id: Uuid::new_v4(),
                    name: slug.to_owned(),
                    display_name: display_name.to_owned(),
                    description: req.description.trim().to_owned(),
                    built_in: false,
                    permissions: perms,
                    created_at: now,
                    updated_at: now,
                };
                let record = guard.role_record(&stored);
                guard.roles.insert(stored.id, stored);
                let audit_event = AuditEvent {
                    actor_id: Some(actor.id()),
                    actor_role: actor.primary_role_label(),
                    action: "role.create".to_owned(),
                    resource_kind: "role".to_owned(),
                    resource_id: record.id.to_string(),
                    metadata: json!({
                        "name": record.name,
                        "permissions": record.permissions,
                        "high_risk": high_risk
                    }),
                };
                Ok((record, audit_event))
}).await
    }

    async fn update_role(
        &self,
        actor: &AuthUser,
        role_id: Uuid,
        req: UpdateRoleRequest,
    ) -> Result<RoleRecord> {
        self.audited_write(|guard| {
                let (actor_roles, actor_perms) =
                    guard.actor_effective_state(actor, Permission::RolesManage)?;
                let (role_name, prev_perms) = {
                    let role = guard.roles.get(&role_id).ok_or(ServerError::NotFound {
                        resource: "role",
                        id: role_id.to_string(),
                    })?;
                    (role.name.clone(), role.permissions.clone())
                };
                require_permission_subset(
                    &actor_perms,
                    &prev_perms,
                    "target-dominance violation: cannot modify a role with permissions you do not hold",
                )?;

                if let Some(ref dn) = req.display_name
                    && dn.trim().is_empty()
                {
                    return Err(ServerError::Validation(
                        "role display_name must be non-empty".to_owned(),
                    ));
                }

                let mut revoked_sessions_total: u32 = 0;
                let mut newly_granted_high_risk = false;

                if let Some(ref raw_perms) = req.permissions {
                    let next_perms = dedup_permissions(raw_perms);
                    if next_perms.is_empty() {
                        return Err(ServerError::Validation(
                            "role must retain at least one permission".to_owned(),
                        ));
                    }
                    if actor_roles.iter().any(|r| r == &role_name) {
                        let added: Vec<&'static str> = next_perms
                            .iter()
                            .filter(|p| !prev_perms.contains(p))
                            .map(|p| p.as_str())
                            .collect();
                        if !added.is_empty() {
                            return Err(ServerError::Forbidden(format!(
                                "self-escalation blocked: cannot add permission(s) [{}] to a role assigned to your own account",
                                added.join(", ")
                            )));
                        }
                    }
                    require_permission_subset(
                        &actor_perms,
                        &next_perms,
                        "privilege escalation blocked: cannot assign permissions you do not hold to a role",
                    )?;
                    if role_name == Role::Admin.as_str() && !has_full_admin_permissions(&next_perms)
                    {
                        return Err(ServerError::Validation(
                            "built-in admin role must retain users:manage and roles:manage permissions"
                                .to_owned(),
                        ));
                    }

                    let current_admins = guard.count_active_full_admins(None, None, None);
                    if current_admins > 0
                        && guard.count_active_full_admins(None, None, Some((role_id, &next_perms)))
                            == 0
                    {
                        return Err(ServerError::Conflict(
                            "last-admin protection: editing this role would leave zero active administrators"
                                .to_owned(),
                        ));
                    }

                    let shrunk = prev_perms.iter().any(|p| !next_perms.contains(p));
                    newly_granted_high_risk = next_perms
                        .iter()
                        .any(|p| p.is_high_risk() && !prev_perms.contains(p));

                    if let Some(role) = guard.roles.get_mut(&role_id) {
                        role.permissions = next_perms;
                        role.updated_at = Timestamp::now();
                    }

                    if shrunk {
                        let affected_users: Vec<Uuid> = guard
                            .users
                            .values()
                            .filter(|u| u.roles.iter().any(|r| r == &role_name))
                            .map(|u| u.id)
                            .collect();
                        for uid in affected_users {
                            let revoked = guard.revoke_user_tokens_locked(uid, true);
                            revoked_sessions_total = revoked_sessions_total.saturating_add(
                                revoked
                                    .revoked_sessions
                                    .saturating_add(revoked.revoked_api_tokens),
                            );
                        }
                    }
                }

                if let Some(role) = guard.roles.get_mut(&role_id) {
                    if let Some(dn) = req.display_name {
                        role.display_name = dn.trim().to_owned();
                        role.updated_at = Timestamp::now();
                    }
                    if let Some(desc) = req.description {
                        role.description = desc.trim().to_owned();
                        role.updated_at = Timestamp::now();
                    }
                }

                let updated = guard
                    .roles
                    .get(&role_id)
                    .map(|r| guard.role_record(r))
                    .ok_or(ServerError::NotFound {
                        resource: "role",
                        id: role_id.to_string(),
                    })?;
                let audit_event = AuditEvent {
                    actor_id: Some(actor.id()),
                    actor_role: actor.primary_role_label(),
                    action: "role.update".to_owned(),
                    resource_kind: "role".to_owned(),
                    resource_id: role_id.to_string(),
                    metadata: json!({
                        "name": updated.name,
                        "permissions": updated.permissions,
                        "revoked_sessions": revoked_sessions_total,
                        "high_risk": newly_granted_high_risk
                    }),
                };
                Ok((updated, audit_event))
}).await
    }

    async fn delete_role(&self, actor: &AuthUser, role_id: Uuid) -> Result<DeleteRoleResponse> {
        self.audited_write(|guard| {
                let (_, actor_perms) =
                    guard.actor_effective_state(actor, Permission::RolesManage)?;
                let (role_name, built_in, prev_perms) = {
                    let role = guard.roles.get(&role_id).ok_or(ServerError::NotFound {
                        resource: "role",
                        id: role_id.to_string(),
                    })?;
                    (role.name.clone(), role.built_in, role.permissions.clone())
                };
                require_permission_subset(
                    &actor_perms,
                    &prev_perms,
                    "target-dominance violation: cannot delete a role with permissions you do not hold",
                )?;

                if built_in {
                    return Err(ServerError::Conflict(format!(
                        "built-in role `{role_name}` cannot be deleted"
                    )));
                }

                let assigned_count = guard
                    .users
                    .values()
                    .filter(|u| u.roles.iter().any(|r| r == &role_name))
                    .count();
                if assigned_count > 0 {
                    return Err(ServerError::Conflict(format!(
                        "role `{role_name}` is still assigned to {assigned_count} user(s); reassign them before deleting"
                    )));
                }

                guard.roles.remove(&role_id);
                let audit_event = AuditEvent {
                    actor_id: Some(actor.id()),
                    actor_role: actor.primary_role_label(),
                    action: "role.delete".to_owned(),
                    resource_kind: "role".to_owned(),
                    resource_id: role_id.to_string(),
                    metadata: json!({
                        "name": role_name
                    }),
                };
                Ok((
                    DeleteRoleResponse {
                        role_id,
                        deleted: true,
                    },
                    audit_event,
                ))
}).await
    }

    async fn list_notification_channels(&self) -> Result<Vec<NotificationChannel>> {
        let guard = self.read()?;
        let mut channels: Vec<NotificationChannel> =
            guard.notification_channels.values().cloned().collect();
        channels.sort_by_key(|c| (c.created_at, c.id));
        Ok(channels)
    }

    async fn get_notification_channel(&self, channel_id: Uuid) -> Result<NotificationChannel> {
        let guard = self.read()?;
        guard
            .notification_channels
            .get(&channel_id)
            .cloned()
            .ok_or_else(|| ServerError::NotFound {
                resource: "notification_channel",
                id: channel_id.to_string(),
            })
    }

    async fn create_notification_channel(
        &self,
        actor: &AuthUser,
        req: CreateNotificationChannelRequest,
    ) -> Result<NotificationChannel> {
        let name = validate_notification_channel_name(&req.name)?;
        let url = validate_notification_webhook_url(&req.url)?;
        let events = validate_notification_events(&req.events)?;
        let pipeline_ids = validate_notification_pipeline_ids(&req.pipeline_ids)?;
        let environments = validate_notification_environments(&req.environments);

        self.audited_write(|guard| {
            if guard.notification_channels.len() >= MAX_NOTIFICATION_CHANNELS {
                return Err(ServerError::Validation(format!(
                    "maximum of {MAX_NOTIFICATION_CHANNELS} notification channels reached"
                )));
            }
            validate_notification_secret_reference(
                guard,
                actor,
                req.kind,
                req.secret_id,
                None,
                false,
            )?;
            for &pipeline_id in &pipeline_ids {
                if !guard.pipelines.contains_key(&pipeline_id) {
                    return Err(ServerError::NotFound {
                        resource: "pipeline",
                        id: pipeline_id.to_string(),
                    });
                }
            }
            if guard
                .notification_channels
                .values()
                .any(|c| c.name.eq_ignore_ascii_case(&name))
            {
                return Err(ServerError::Conflict(format!(
                    "notification channel named `{name}` already exists"
                )));
            }
            let now = Timestamp::now();
            let channel = NotificationChannel {
                id: Uuid::new_v4(),
                name,
                kind: req.kind,
                url,
                events,
                pipeline_ids,
                environments,
                enabled: req.enabled,
                secret_id: req.secret_id,
                created_at: now,
                updated_at: now,
            };
            guard
                .notification_channels
                .insert(channel.id, channel.clone());
            let audit_event = AuditEvent {
                actor_id: Some(actor.id()),
                actor_role: actor.primary_role_label(),
                action: "notification.channel.create".to_owned(),
                resource_kind: "notification_channel".to_owned(),
                resource_id: channel.id.to_string(),
                metadata: json!({
                    "name": channel.name,
                    "kind": channel.kind,
                    "enabled": channel.enabled,
                    "events_count": channel.events.len(),
                    "pipeline_ids_count": channel.pipeline_ids.len(),
                    "environments": channel.environments,
                    "signed": channel.secret_id.is_some(),
                }),
            };
            Ok((channel, audit_event))
        })
        .await
    }

    async fn update_notification_channel(
        &self,
        actor: &AuthUser,
        channel_id: Uuid,
        req: UpdateNotificationChannelRequest,
    ) -> Result<NotificationChannel> {
        let next_name = match req.name {
            Some(ref raw) => Some(validate_notification_channel_name(raw)?),
            None => None,
        };
        let next_url = match req.url {
            Some(ref raw) => Some(validate_notification_webhook_url(raw)?),
            None => None,
        };
        let next_events = match req.events {
            Some(ref evs) => Some(validate_notification_events(evs)?),
            None => None,
        };
        let next_pipeline_ids = match req.pipeline_ids {
            Some(ref ids) => Some(validate_notification_pipeline_ids(ids)?),
            None => None,
        };
        let next_environments = req
            .environments
            .as_deref()
            .map(validate_notification_environments);

        self.audited_write(|guard| {
            let (existing_kind, existing_url, existing_secret_id) = guard
                .notification_channels
                .get(&channel_id)
                .map(|existing| (existing.kind, existing.url.clone(), existing.secret_id))
                .ok_or_else(|| ServerError::NotFound {
                    resource: "notification_channel",
                    id: channel_id.to_string(),
                })?;
            let next_kind = req.kind.unwrap_or(existing_kind);
            let next_secret_id = match req.secret_id {
                Some(opt) => opt,
                None => existing_secret_id,
            };
            let url_changed = next_url.as_ref().is_some_and(|u| u != &existing_url);
            validate_notification_secret_reference(
                guard,
                actor,
                next_kind,
                next_secret_id,
                existing_secret_id,
                url_changed,
            )?;
            if let Some(ref pipeline_ids) = next_pipeline_ids {
                for &pipeline_id in pipeline_ids {
                    if !guard.pipelines.contains_key(&pipeline_id) {
                        return Err(ServerError::NotFound {
                            resource: "pipeline",
                            id: pipeline_id.to_string(),
                        });
                    }
                }
            }
            if let Some(ref name) = next_name
                && guard
                    .notification_channels
                    .values()
                    .any(|c| c.id != channel_id && c.name.eq_ignore_ascii_case(name))
            {
                return Err(ServerError::Conflict(format!(
                    "notification channel named `{name}` already exists"
                )));
            }
            let updated = {
                let entry = guard
                    .notification_channels
                    .get_mut(&channel_id)
                    .ok_or_else(|| ServerError::NotFound {
                        resource: "notification_channel",
                        id: channel_id.to_string(),
                    })?;
                if let Some(name) = next_name {
                    entry.name = name;
                }
                if let Some(kind) = req.kind {
                    entry.kind = kind;
                }
                if let Some(url) = next_url {
                    entry.url = url;
                }
                if let Some(events) = next_events {
                    entry.events = events;
                }
                if let Some(pipeline_ids) = next_pipeline_ids {
                    entry.pipeline_ids = pipeline_ids;
                }
                if let Some(environments) = next_environments {
                    entry.environments = environments;
                }
                if let Some(enabled) = req.enabled {
                    entry.enabled = enabled;
                }
                if let Some(secret_opt) = req.secret_id {
                    entry.secret_id = secret_opt;
                }
                entry.updated_at = Timestamp::now();
                entry.clone()
            };
            let audit_event = AuditEvent {
                actor_id: Some(actor.id()),
                actor_role: actor.primary_role_label(),
                action: "notification.channel.update".to_owned(),
                resource_kind: "notification_channel".to_owned(),
                resource_id: updated.id.to_string(),
                metadata: json!({
                    "name": updated.name,
                    "kind": updated.kind,
                    "enabled": updated.enabled,
                    "events_count": updated.events.len(),
                    "pipeline_ids_count": updated.pipeline_ids.len(),
                    "environments": updated.environments,
                    "signed": updated.secret_id.is_some(),
                }),
            };
            Ok((updated, audit_event))
        })
        .await
    }

    async fn delete_notification_channel(
        &self,
        actor: &AuthUser,
        channel_id: Uuid,
    ) -> Result<DeleteNotificationChannelResponse> {
        self.audited_write(|guard| {
            let removed = guard
                .notification_channels
                .remove(&channel_id)
                .ok_or_else(|| ServerError::NotFound {
                    resource: "notification_channel",
                    id: channel_id.to_string(),
                })?;
            let audit_event = AuditEvent {
                actor_id: Some(actor.id()),
                actor_role: actor.primary_role_label(),
                action: "notification.channel.delete".to_owned(),
                resource_kind: "notification_channel".to_owned(),
                resource_id: removed.id.to_string(),
                metadata: json!({
                    "name": removed.name,
                    "kind": removed.kind,
                }),
            };
            Ok((
                DeleteNotificationChannelResponse {
                    id: removed.id,
                    deleted: true,
                },
                audit_event,
            ))
        })
        .await
    }

    async fn record_notification_delivery(&self, mut delivery: NotificationDelivery) -> Result<()> {
        delivery.error_detail = delivery
            .error_detail
            .map(|raw| sanitize_error_detail(&raw))
            .filter(|s| !s.is_empty());
        delivery.request_payload_preview = delivery
            .request_payload_preview
            .map(|raw| sanitize_text_bounded_bytes(&raw, MAX_NOTIFICATION_PAYLOAD_PREVIEW_BYTES))
            .filter(|s| !s.is_empty());
        delivery.response_body_snippet = delivery
            .response_body_snippet
            .map(|raw| sanitize_text_bounded_bytes(&raw, MAX_NOTIFICATION_RESPONSE_SNIPPET_BYTES))
            .filter(|s| !s.is_empty());
        let mut queue = self
            .notification_deliveries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        while queue.len() >= MAX_NOTIFICATION_DELIVERIES {
            queue.pop_front();
        }
        queue.push_back(delivery);
        Ok(())
    }

    async fn get_notification_delivery(&self, delivery_id: Uuid) -> Result<NotificationDelivery> {
        let queue = self
            .notification_deliveries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        queue
            .iter()
            .rev()
            .find(|d| d.id == delivery_id)
            .cloned()
            .ok_or_else(|| ServerError::NotFound {
                resource: "notification_delivery",
                id: delivery_id.to_string(),
            })
    }

    async fn list_notification_deliveries(
        &self,
        channel_id: Option<Uuid>,
        limit: Option<usize>,
    ) -> Result<Vec<NotificationDelivery>> {
        let cap = limit
            .unwrap_or(DEFAULT_NOTIFICATION_DELIVERIES_LIMIT)
            .clamp(1, MAX_NOTIFICATION_DELIVERIES);
        let queue = self
            .notification_deliveries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let items = queue
            .iter()
            .rev()
            .filter(|d| channel_id.is_none_or(|cid| d.channel_id == cid))
            .take(cap)
            .cloned()
            .collect();
        Ok(items)
    }

    async fn unwrap_secret_bytes(
        &self,
        secret_id: Uuid,
        is_allowed_purpose: for<'a> fn(&'a str) -> bool,
    ) -> Result<SecretBytes> {
        let wrapped = {
            let guard = self.read()?;
            let stored = guard
                .secrets
                .get(&secret_id)
                .ok_or_else(|| ServerError::NotFound {
                    resource: "secret",
                    id: secret_id.to_string(),
                })?;
            if !is_allowed_purpose(&stored.meta.purpose) {
                return Err(ServerError::Validation(
                    "secret purpose is not permitted for this operation".to_owned(),
                ));
            }
            match &stored.material {
                StoredSecretMaterial::Envelope(w) => w.expose_secret().clone(),
                StoredSecretMaterial::PreWrapped { .. } => {
                    return Err(ServerError::Validation(
                        "secret was uploaded pre-wrapped without server-managed envelope metadata"
                            .to_owned(),
                    ));
                }
            }
        };
        let cipher = EnvelopeCipher::new(Arc::clone(&self.kek_provider));
        cipher.unwrap_secret(&wrapped).await.map_err(map_key_error)
    }
}

/// Scoped approver permissions that an active full administrator holding both `users:manage`
/// and `roles:manage` may delegate to (or manage on) *another* user account without holding
/// those permissions themselves.
///
/// Strict non-self-escalation and unconditional four-eyes enforcement still prevent an admin
/// from ever granting these permissions to themselves or approving their own policy versions,
/// and narrow `users:manage`-only roles (without `roles:manage`) receive no delegation.
const DELEGABLE_APPROVER_PERMISSIONS: &[Permission] =
    &[Permission::SamplesUnmask, Permission::PoliciesApprove];

fn delegable_permissions_for(actor_perms: &[Permission]) -> Vec<Permission> {
    let mut set: BTreeSet<Permission> = actor_perms.iter().copied().collect();
    if has_full_admin_permissions(actor_perms) {
        set.extend(DELEGABLE_APPROVER_PERMISSIONS.iter().copied());
    }
    set.into_iter().collect()
}

fn touches_approver_permissions(perms: &[Permission]) -> bool {
    perms
        .iter()
        .any(|p| DELEGABLE_APPROVER_PERMISSIONS.contains(p))
}

fn require_permission_subset(
    actor_perms: &[Permission],
    required_subset: &[Permission],
    context: &str,
) -> Result<()> {
    let missing: Vec<&'static str> = required_subset
        .iter()
        .copied()
        .filter(|p| !actor_perms.contains(p))
        .collect::<BTreeSet<_>>()
        .into_iter()
        .map(Permission::as_str)
        .collect();
    if missing.is_empty() {
        Ok(())
    } else {
        Err(ServerError::Forbidden(format!(
            "{context}: caller lacks permission(s) [{}]",
            missing.join(", ")
        )))
    }
}

fn dedup_permissions(perms: &[Permission]) -> Vec<Permission> {
    let set: BTreeSet<Permission> = perms.iter().copied().collect();
    set.into_iter().collect()
}

fn validate_unique_overrides(overrides: &[PermissionOverride]) -> Result<()> {
    let mut seen = BTreeSet::new();
    for ov in overrides {
        if !seen.insert(ov.permission) {
            return Err(ServerError::Validation(format!(
                "duplicate permission override for `{}`",
                ov.permission.as_str()
            )));
        }
        // Keep clippy aware PermissionEffect variants are validated via serde.
        let _ = matches!(ov.effect, PermissionEffect::Grant | PermissionEffect::Deny);
    }
    Ok(())
}

fn parse_incoming_schedule_cron(
    schedule_cron: Option<Option<String>>,
) -> Result<Option<Option<CronSchedule>>> {
    match schedule_cron {
        None => Ok(None),
        Some(None) => Ok(Some(None)),
        Some(Some(raw)) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                Ok(Some(None))
            } else {
                let parsed = CronSchedule::parse(trimmed)
                    .map_err(|err| ServerError::BadRequest(err.to_string()))?;
                Ok(Some(Some(parsed)))
            }
        }
    }
}

fn format_auto_disable_reason(
    consecutive_failures: u32,
    window_hours: u32,
    safe_error_kind: &str,
) -> String {
    let window_label = if window_hours.is_multiple_of(24) {
        let days = window_hours / 24;
        if days == 1 {
            "1 day".to_owned()
        } else {
            format!("{days} days")
        }
    } else if window_hours == 1 {
        "1 hour".to_owned()
    } else {
        format!("{window_hours} hours")
    };
    let kind = safe_error_kind.trim();
    if kind.is_empty() {
        format!(
            "Schedule auto-paused after {consecutive_failures} consecutive failures over {window_label}."
        )
    } else {
        format!(
            "Schedule auto-paused after {consecutive_failures} consecutive failures over {window_label} (last error: {kind})."
        )
    }
}

fn parse_incoming_schedule_timezone(
    schedule_timezone: Option<Option<String>>,
) -> Result<Option<Option<(String, TimeZone)>>> {
    match schedule_timezone {
        None => Ok(None),
        Some(None) => Ok(Some(None)),
        Some(Some(raw)) => {
            if raw.chars().any(|c| c.is_ascii_control()) {
                return Err(ServerError::BadRequest(
                    "schedule_timezone must not contain control characters".to_owned(),
                ));
            }
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                Ok(Some(None))
            } else {
                let tz = parse_timezone(trimmed)
                    .map_err(|err| ServerError::BadRequest(err.to_string()))?;
                Ok(Some(Some((trimmed.to_owned(), tz))))
            }
        }
    }
}

fn resolve_stored_timezone(schedule_timezone: Option<&str>) -> Result<TimeZone> {
    match schedule_timezone {
        Some(name) => parse_timezone(name).map_err(|err| ServerError::BadRequest(err.to_string())),
        None => Ok(TimeZone::UTC),
    }
}

fn validate_policy_bindings(
    policy: &Policy,
    connection_id: Uuid,
    sink_id: Uuid,
    target_mode: TargetMode,
) -> Result<()> {
    if connection_id != policy.connection_id {
        return Err(ServerError::Validation(format!(
            "pipeline connection_id `{connection_id}` does not match policy `{}` connection_id `{}`",
            policy.id, policy.connection_id
        )));
    }
    if sink_id != policy.sink_id {
        return Err(ServerError::Validation(format!(
            "pipeline sink_id `{sink_id}` does not match policy `{}` sink_id `{}`",
            policy.id, policy.sink_id
        )));
    }
    if target_mode != policy.target_mode {
        return Err(ServerError::Validation(format!(
            "pipeline target_mode `{}` does not match policy `{}` target_mode `{}`",
            target_mode_label(target_mode),
            policy.id,
            target_mode_label(policy.target_mode),
        )));
    }
    Ok(())
}

fn target_mode_label(mode: TargetMode) -> &'static str {
    match mode {
        TargetMode::Raw => "raw",
        TargetMode::Lake => "lake",
    }
}

fn run_status_label(status: RunStatus) -> &'static str {
    match status {
        RunStatus::Planned => "planned",
        RunStatus::Running => "running",
        RunStatus::Committing => "committing",
        RunStatus::Committed => "committed",
        RunStatus::Failed => "failed",
        RunStatus::Aborted => "aborted",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::{hash_password_async, secret_string};
    use crate::models::{
        ClassificationLabel, PolicyColumnRule, PolicyDefinition, PolicyEnvironment,
        PolicyTableRule, Role, TargetMode,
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
        AuthUser { profile }
    }

    #[tokio::test]
    async fn lease_queue_reclaims_expired_leases_and_is_idempotent_on_complete() {
        let store = InMemoryStore::new();
        let op = mk_user(&store, "op", vec![Role::Operator]).await;
        let steward = mk_user(&store, "steward", vec![Role::DataSteward]).await;
        let approver = mk_user(&store, "approver", vec![Role::Approver]).await;

        let conn = store
            .create_connection(
                &op,
                CreateConnectionRequest {
                    name: "src-bak".to_owned(),
                    kind: "mssql-bak".to_owned(),
                    config: json!({}),
                    secret_id: None,
                },
            )
            .await
            .expect("conn");
        let sink = store
            .create_sink(
                &op,
                CreateSinkRequest {
                    name: "ch-dev".to_owned(),
                    kind: "clickhouse".to_owned(),
                    object_store_url: None,
                    config: json!({}),
                    secret_id: None,
                },
            )
            .await
            .expect("sink");

        let policy = store
            .create_policy(
                &steward,
                CreatePolicyRequest {
                    name: "patients-lower".to_owned(),
                    description: "lower env".to_owned(),
                    connection_id: conn.id,
                    sink_id: sink.id,
                    environment: PolicyEnvironment::LowerEnv,
                    target_mode: TargetMode::Lake,
                },
            )
            .await
            .expect("policy");

        let pv = store
            .create_policy_version(
                &steward,
                policy.id,
                CreatePolicyVersionRequest {
                    definition: PolicyDefinition {
                        subsetting: None,
                        tables: vec![PolicyTableRule {
                            mode: crate::models::TableMode::DeIdentify,
                            schema_name: "dbo".to_owned(),
                            table_name: "patients".to_owned(),
                            entity_type: Some("patient".to_owned()),
                            entity_key_column: Some("patient_id".to_owned()),
                            columns: vec![
                                PolicyColumnRule {
                                    column: "patient_id".to_owned(),
                                    classification: Some(ClassificationLabel::PhiDirect),
                                    action: ColumnAction::Tokenize,
                                    entity_type: Some("patient".to_owned()),
                                    key_name: Some("tok-key".to_owned()),
                                    transform_params: None,
                                    preset_id: None,
                                },
                                PolicyColumnRule {
                                    column: "status".to_owned(),
                                    classification: Some(ClassificationLabel::Public),
                                    action: ColumnAction::Keep,
                                    entity_type: None,
                                    key_name: None,
                                    transform_params: None,
                                    preset_id: None,
                                },
                            ],
                            rows: vec![],
                        }],
                    },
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

        let pipeline = store
            .create_pipeline(
                &op,
                CreatePipelineRequest {
                    name: "pipe-1".to_owned(),
                    connection_id: conn.id,
                    sink_id: sink.id,
                    policy_id: policy.id,
                    policy_version: pv.version,
                    target_mode: TargetMode::Lake,
                    drift_policy: None,
                    schedule_cron: None,
                    schedule_timezone: None,
                },
            )
            .await
            .expect("pipeline");

        let run = store
            .start_run(
                &op,
                pipeline.id,
                StartRunRequest {
                    snapshot_id: None,
                    partition_count: Some(1),
                },
            )
            .await
            .expect("run");
        assert_eq!(run.partitions.len(), 1);

        let t0 = Timestamp::now();
        let leased = store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: "worker-a".to_owned(),
                    run_id: Some(run.id),
                    lease_ttl_secs: Some(10),
                },
                t0,
            )
            .await
            .expect("lease")
            .expect("some partition");
        assert_eq!(leased.lease_owner.as_deref(), Some("worker-a"));
        assert_eq!(leased.attempts, 1);

        // Before expiry, another worker gets None.
        let none = store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: "worker-b".to_owned(),
                    run_id: Some(run.id),
                    lease_ttl_secs: Some(10),
                },
                t0 + SignedDuration::from_secs(5),
            )
            .await
            .expect("lease");
        assert!(none.is_none());

        // After expiry, worker-b reclaims the partition!
        let reclaimed = store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: "worker-b".to_owned(),
                    run_id: Some(run.id),
                    lease_ttl_secs: Some(30),
                },
                t0 + SignedDuration::from_secs(11),
            )
            .await
            .expect("reclaim")
            .expect("reclaimed partition");
        assert_eq!(reclaimed.id, leased.id);
        assert_eq!(reclaimed.lease_owner.as_deref(), Some("worker-b"));
        assert_eq!(reclaimed.attempts, 2);

        // Idempotent completion: calling twice with the same manifest succeeds and counts rows once.
        let manifest = crate::models::PartitionWriteManifest {
            partition_id: reclaimed.partition_id.clone(),
            rows_in: 100,
            rows_out: 100,
            bytes_written: 4096,
            artifact_ids: vec!["block-1".to_owned()],
        };
        store
            .complete_partition(
                reclaimed.id,
                CompletePartitionRequest {
                    worker_id: "worker-b".to_owned(),
                    write_manifest: manifest.clone(),
                    lineage_edges: vec![],
                },
            )
            .await
            .expect("complete 1");
        store
            .complete_partition(
                reclaimed.id,
                CompletePartitionRequest {
                    worker_id: "worker-b".to_owned(),
                    write_manifest: manifest,
                    lineage_edges: vec![],
                },
            )
            .await
            .expect("complete 2 idempotent");

        let final_run = store.get_run(run.id).await.expect("get run");
        assert_eq!(final_run.rows_in, 100);
        assert_eq!(final_run.rows_out, 100);
        assert_eq!(final_run.bytes_written, 4096);
    }

    #[tokio::test]
    async fn tamper_detection_flags_modified_audit_log() {
        let store = InMemoryStore::new();
        let op = mk_user(&store, "op", vec![Role::Operator]).await;
        store
            .create_connection(
                &op,
                CreateConnectionRequest {
                    name: "c1".to_owned(),
                    kind: "mssql-bak".to_owned(),
                    config: json!({}),
                    secret_id: None,
                },
            )
            .await
            .expect("conn");

        let before_list = store
            .list_audit(AuditListParams::default())
            .await
            .expect("audit");
        assert!(before_list.chain_valid);
        assert!(before_list.pqc_verified);
        let before_verify = store.verify_audit_log().await.expect("verify");
        assert!(before_verify.chain_valid);
        assert!(before_verify.pqc_signatures_valid);

        store.tamper_audit_for_test(0, "tampered.action");

        let after_list = store
            .list_audit(AuditListParams::default())
            .await
            .expect("audit");
        assert!(!after_list.chain_valid);
        assert!(!after_list.pqc_verified);
        let after_verify = store.verify_audit_log().await.expect("verify");
        assert!(!after_verify.chain_valid);
        assert!(!after_verify.pqc_signatures_valid);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn concurrent_audit_verification_does_not_stall_store_reads_and_writes() {
        use tokio::sync::Barrier;

        let store = Arc::new(InMemoryStore::new());
        let op = mk_user(&store, "op_conc", vec![Role::Operator]).await;

        for i in 0..20_u32 {
            store
                .append_audit(AuditEvent {
                    actor_id: Some(op.id()),
                    actor_role: op.primary_role_label(),
                    action: "concurrency.seed".to_owned(),
                    resource_kind: "seed".to_owned(),
                    resource_id: format!("seed-{i}"),
                    metadata: json!({"i": i}),
                })
                .await
                .expect("seed audit");
        }

        // Deterministic lock-decoupling proof: hold `StoreInner`'s exclusive write lock on a
        // dedicated OS thread while `verify_audit_log` and `list_audit` run to completion
        // (would deadlock if either acquired `StoreInner`'s lock).
        {
            let (locked_tx, locked_rx) = oneshot::channel();
            let (release_tx, release_rx) = oneshot::channel::<()>();
            let lock_store = Arc::clone(&store);
            let holder = std::thread::spawn(move || {
                let _exclusive_inner_guard = lock_store.write().expect("lock StoreInner");
                let _ = locked_tx.send(());
                let _ = release_rx.blocking_recv();
            });
            locked_rx
                .await
                .expect("holder acquired StoreInner write lock");

            let verify_report = store
                .verify_audit_log()
                .await
                .expect("verify_audit_log must not lock StoreInner");
            assert!(verify_report.chain_valid && verify_report.pqc_signatures_valid);
            assert_eq!(verify_report.entries_checked, 20);

            let list_report = store
                .list_audit(AuditListParams::default())
                .await
                .expect("list_audit must not lock StoreInner");
            assert!(list_report.chain_valid && list_report.pqc_verified);
            assert_eq!(list_report.entries.len(), 20);

            let _ = release_tx.send(());
            holder.join().expect("lock holder thread join");
        }

        // Barrier-synchronized concurrent audit verification alongside store reads & writes.
        let barrier = Arc::new(Barrier::new(3));
        let mut tasks = Vec::new();

        for idx in 0..2_u8 {
            let s = Arc::clone(&store);
            let b = Arc::clone(&barrier);
            tasks.push(tokio::spawn(async move {
                b.wait().await;
                for _ in 0..3 {
                    if idx == 0 {
                        let r = s.verify_audit_log().await.expect("verify_audit_log");
                        assert!(r.chain_valid && r.pqc_signatures_valid);
                    } else {
                        let r = s
                            .list_audit(AuditListParams::default())
                            .await
                            .expect("list_audit");
                        assert!(r.chain_valid && r.pqc_verified);
                    }
                }
            }));
        }

        barrier.wait().await;
        for i in 0..10_u32 {
            let _ = store.list_connections().await.expect("list_connections");
            store
                .create_user(NewUser {
                    username: format!("conc_user_{i}"),
                    display_name: "Conc".to_owned(),
                    password_hash: "dummy".to_owned(),
                    roles: vec![Role::Viewer],
                })
                .await
                .expect("create_user");
        }

        for task in tasks {
            task.await.expect("audit task join");
        }

        let final_verify = store.verify_audit_log().await.expect("final verify");
        assert!(final_verify.chain_valid);
        assert!(final_verify.pqc_signatures_valid);
        assert_eq!(final_verify.entries_checked, 20);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn cancelled_mutation_still_records_audit_entry_in_commit_order() {
        use std::future::Future;
        use std::pin::pin;
        use std::task::{Context, Poll};

        let store = Arc::new(InMemoryStore::new());
        let op = mk_user(&store, "op_cancel", vec![Role::Operator]).await;

        // Hold `audit_log` write lock so the background audit-signing worker blocks before
        // completing the queued audit item, while `StoreInner` remains completely unlocked.
        let audit_hold = store.audit_log.write().expect("hold audit_log");

        {
            let mut fut = pin!(store.create_connection(
                &op,
                CreateConnectionRequest {
                    name: "conn-cancelled".to_owned(),
                    kind: "mssql-bak".to_owned(),
                    config: json!({}),
                    secret_id: None,
                },
            ));
            let waker = std::task::Waker::noop();
            let mut cx = Context::from_waker(waker);
            // Poll once: reserves slot (ready), commits connection under `StoreInner` write lock,
            // enqueues `AuditEvent` onto the FIFO channel, drops `StoreInner` lock, and suspends
            // awaiting the `oneshot` reply because the audit worker is paused on `audit_hold`.
            let poll = fut.as_mut().poll(&mut cx);
            assert!(
                matches!(poll, Poll::Pending),
                "mutation should suspend awaiting audit worker while audit_log is held"
            );
            // Drop `fut` here — simulating client disconnect / request cancellation!
        }

        // Release `audit_log` so the worker can drain the queued event.
        drop(audit_hold);

        // Enqueue a subsequent dependent mutation; FIFO ordering guarantees the cancelled
        // `connection.create` audit entry is recorded strictly before this entry.
        store
            .upsert_doc(
                &op,
                UpsertDocRequest {
                    object_kind: DocObjectKind::Table,
                    object_ref: "dbo.after_cancel".to_owned(),
                    description: "Follow-up mutation".to_owned(),
                    owner: None,
                    tags: vec![],
                },
            )
            .await
            .expect("follow-up upsert_doc");

        // The committed connection exists AND its audit record was NOT dropped on cancellation.
        let conns = store.list_connections().await.expect("list_connections");
        assert_eq!(conns.len(), 1);
        assert_eq!(conns[0].name, "conn-cancelled");

        let audit = store
            .list_audit(AuditListParams::default())
            .await
            .expect("list_audit");
        assert!(audit.chain_valid);
        assert!(audit.pqc_verified);
        assert_eq!(audit.entries.len(), 2);
        assert_eq!(audit.entries[0].seq, 1);
        assert_eq!(audit.entries[0].action, "connection.create");
        assert_eq!(audit.entries[1].seq, 2);
        assert_eq!(audit.entries[1].action, "catalog.doc.upsert");
    }

    #[tokio::test]
    async fn audit_verify_semaphore_returns_too_many_requests_when_saturated() {
        let store = InMemoryStore::with_audit_verify_limits_for_test(1, Duration::ZERO);
        let steward = mk_user(&store, "steward.limit", vec![Role::DataSteward]).await;

        store
            .upsert_doc(
                &steward,
                UpsertDocRequest {
                    object_kind: DocObjectKind::Table,
                    object_ref: "dbo.limit_test".to_owned(),
                    description: "Limit test".to_owned(),
                    owner: None,
                    tags: vec![],
                },
            )
            .await
            .expect("upsert doc");

        let held_permit = store
            .audit_verify_semaphore
            .clone()
            .acquire_owned()
            .await
            .expect("acquire test permit");

        let verify_err = store
            .verify_audit_log()
            .await
            .expect_err("saturated verify must return 429");
        assert!(matches!(verify_err, ServerError::TooManyRequests(_)));

        let list_err = store
            .list_audit(AuditListParams::default())
            .await
            .expect_err("saturated cold list_audit must return 429");
        assert!(matches!(list_err, ServerError::TooManyRequests(_)));

        drop(held_permit);

        let verify_ok = store.verify_audit_log().await.expect("verify after drop");
        assert!(verify_ok.chain_valid);
        assert!(verify_ok.pqc_signatures_valid);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn audit_verify_permit_stays_held_when_caller_future_is_cancelled() {
        let store = InMemoryStore::with_audit_verify_limits_for_test(1, Duration::ZERO);
        let steward = mk_user(&store, "steward.cancel_permit", vec![Role::DataSteward]).await;

        store
            .upsert_doc(
                &steward,
                UpsertDocRequest {
                    object_kind: DocObjectKind::Table,
                    object_ref: "dbo.cancel_permit_test".to_owned(),
                    description: "Cancel permit test".to_owned(),
                    owner: None,
                    tags: vec![],
                },
            )
            .await
            .expect("upsert doc");

        // 1. Cancel `verify_audit_log` mid-verification: permit must remain held until the
        //    blocking ML-DSA-65 verification closure finishes.
        let entered = Arc::new(std::sync::Barrier::new(2));
        let release = Arc::new(std::sync::Barrier::new(2));
        store.set_audit_verify_blocking_gate_for_test(Some((
            Arc::clone(&entered),
            Arc::clone(&release),
        )));

        let store_verify = store.clone();
        let verify_handle = tokio::spawn(async move { store_verify.verify_audit_log().await });

        tokio::task::spawn_blocking(move || entered.wait())
            .await
            .expect("wait for verify_audit_log blocking entry");

        // Simulate client disconnect by aborting and awaiting the request task.
        verify_handle.abort();
        let join_err = verify_handle.await.expect_err("task should be cancelled");
        assert!(join_err.is_cancelled());

        assert_eq!(
            store.audit_verify_semaphore.available_permits(),
            0,
            "permit must stay held inside spawn_blocking after verify_audit_log cancellation"
        );
        let err = store
            .verify_audit_log()
            .await
            .expect_err("concurrent verify must see 429 while cancelled blocking task runs");
        assert!(matches!(err, ServerError::TooManyRequests(_)));

        // Release the in-flight blocking task and wait for its permit to be returned.
        store.set_audit_verify_blocking_gate_for_test(None);
        tokio::task::spawn_blocking(move || release.wait())
            .await
            .expect("release verify_audit_log blocking task");
        let permit = store
            .audit_verify_semaphore
            .clone()
            .acquire_owned()
            .await
            .expect("permit released once blocking task finishes");
        drop(permit);

        // 2. Cancel cold `list_audit` mid-verification: permit must likewise remain held.
        //    Append a new entry so `list_audit` has an unverified suffix to verify.
        store
            .upsert_doc(
                &steward,
                UpsertDocRequest {
                    object_kind: DocObjectKind::Table,
                    object_ref: "dbo.cancel_permit_test_2".to_owned(),
                    description: "Cancel permit test 2".to_owned(),
                    owner: None,
                    tags: vec![],
                },
            )
            .await
            .expect("upsert second doc");

        let entered = Arc::new(std::sync::Barrier::new(2));
        let release = Arc::new(std::sync::Barrier::new(2));
        store.set_audit_verify_blocking_gate_for_test(Some((
            Arc::clone(&entered),
            Arc::clone(&release),
        )));

        let store_list = store.clone();
        let list_handle =
            tokio::spawn(async move { store_list.list_audit(AuditListParams::default()).await });

        tokio::task::spawn_blocking(move || entered.wait())
            .await
            .expect("wait for list_audit blocking entry");

        list_handle.abort();
        let join_err = list_handle.await.expect_err("task should be cancelled");
        assert!(join_err.is_cancelled());

        assert_eq!(
            store.audit_verify_semaphore.available_permits(),
            0,
            "permit must stay held inside spawn_blocking after list_audit cancellation"
        );
        let err = store
            .list_audit(AuditListParams::default())
            .await
            .expect_err("concurrent cold list_audit must see 429 while cancelled task runs");
        assert!(matches!(err, ServerError::TooManyRequests(_)));

        store.set_audit_verify_blocking_gate_for_test(None);
        tokio::task::spawn_blocking(move || release.wait())
            .await
            .expect("release list_audit blocking task");
        let permit = store
            .audit_verify_semaphore
            .clone()
            .acquire_owned()
            .await
            .expect("permit released once list_audit blocking task finishes");
        drop(permit);

        let audit = store
            .list_audit(AuditListParams::default())
            .await
            .expect("list_audit after release");
        assert!(audit.chain_valid);
        assert!(audit.pqc_verified);
        assert_eq!(audit.entries.len(), 2);
    }

    #[tokio::test]
    async fn incremental_audit_checkpoint_advances_and_invalidates_on_tamper() {
        let store = InMemoryStore::new();
        let steward = mk_user(&store, "steward.ckpt", vec![Role::DataSteward]).await;

        for idx in 0..5 {
            store
                .upsert_doc(
                    &steward,
                    UpsertDocRequest {
                        object_kind: DocObjectKind::Table,
                        object_ref: format!("dbo.ckpt_table_{idx}"),
                        description: format!("Checkpoint table {idx}"),
                        owner: None,
                        tags: vec![],
                    },
                )
                .await
                .expect("upsert doc");
        }

        let first = store
            .list_audit(AuditListParams::default())
            .await
            .expect("first list_audit");
        assert!(first.chain_valid);
        assert!(first.pqc_verified);
        assert_eq!(first.entries.len(), 5);
        assert_eq!(store.audit_read().expect("read").checkpoint.verified_len, 5);

        // Warm list_audit succeeds even when the verification semaphore is saturated because
        // no unverified suffix exists.
        let held_permits = store
            .audit_verify_semaphore
            .clone()
            .acquire_many_owned(
                u32::try_from(MAX_CONCURRENT_AUDIT_VERIFICATIONS).expect("fits u32"),
            )
            .await
            .expect("saturate semaphore");
        let warm = store
            .list_audit(AuditListParams::default())
            .await
            .expect("warm list_audit");
        assert!(warm.chain_valid);
        assert!(warm.pqc_verified);
        assert_eq!(warm.entries.len(), 5);
        drop(held_permits);

        // Appending new entries advances the checkpoint incrementally.
        for idx in 5..8 {
            store
                .upsert_doc(
                    &steward,
                    UpsertDocRequest {
                        object_kind: DocObjectKind::Table,
                        object_ref: format!("dbo.ckpt_table_{idx}"),
                        description: format!("Checkpoint table {idx}"),
                        owner: None,
                        tags: vec![],
                    },
                )
                .await
                .expect("upsert doc");
        }
        let after_append = store
            .list_audit(AuditListParams::default())
            .await
            .expect("after append");
        assert!(after_append.chain_valid);
        assert!(after_append.pqc_verified);
        assert_eq!(after_append.entries.len(), 8);
        assert_eq!(store.audit_read().expect("read").checkpoint.verified_len, 8);

        // Tampering an already-checkpointed entry invalidates the checkpoint.
        store.tamper_audit_for_test(0, "tampered.action");
        assert_eq!(store.audit_read().expect("read").checkpoint.verified_len, 0);
        let tampered = store
            .list_audit(AuditListParams::default())
            .await
            .expect("after tamper");
        assert!(!tampered.chain_valid);
        assert!(!tampered.pqc_verified);
    }

    #[tokio::test]
    async fn list_audit_pagination_clamping_and_incremental_checkpoint() {
        let store = InMemoryStore::new();
        let steward = mk_user(&store, "steward.page", vec![Role::DataSteward]).await;

        for idx in 0..12 {
            store
                .upsert_doc(
                    &steward,
                    UpsertDocRequest {
                        object_kind: DocObjectKind::Table,
                        object_ref: format!("dbo.page_table_{idx}"),
                        description: format!("Page table {idx}"),
                        owner: None,
                        tags: vec![],
                    },
                )
                .await
                .expect("upsert doc");
        }

        let page1 = store
            .list_audit(AuditListParams {
                limit: Some(5),
                offset: Some(0),
                ..Default::default()
            })
            .await
            .expect("page 1");
        assert!(page1.chain_valid);
        assert!(page1.pqc_verified);
        assert_eq!(page1.total, 12);
        assert_eq!(page1.limit, 5);
        assert_eq!(page1.offset, 0);
        assert!(page1.has_more);
        assert_eq!(page1.entries.len(), 5);
        assert_eq!(page1.entries[0].seq, 1);
        assert_eq!(page1.entries[4].seq, 5);

        let page3 = store
            .list_audit(AuditListParams {
                limit: Some(5),
                offset: Some(10),
                ..Default::default()
            })
            .await
            .expect("page 3");
        assert!(page3.chain_valid);
        assert!(page3.pqc_verified);
        assert_eq!(page3.total, 12);
        assert!(!page3.has_more);
        assert_eq!(page3.entries.len(), 2);
        assert_eq!(page3.entries[0].seq, 11);
        assert_eq!(page3.entries[1].seq, 12);

        // Out-of-bounds offset and clamped limit bounds.
        let clamped_low = store
            .list_audit(AuditListParams {
                limit: Some(0),
                offset: Some(999),
                ..Default::default()
            })
            .await
            .expect("clamped low");
        assert_eq!(clamped_low.limit, 1);
        assert!(clamped_low.entries.is_empty());
        assert!(!clamped_low.has_more);

        let clamped_high = store
            .list_audit(AuditListParams {
                limit: Some(MAX_AUDIT_PAGE_LIMIT + 100),
                offset: Some(0),
                ..Default::default()
            })
            .await
            .expect("clamped high");
        assert_eq!(
            clamped_high.limit,
            u64::try_from(MAX_AUDIT_PAGE_LIMIT).unwrap_or(u64::MAX)
        );
        assert_eq!(clamped_high.entries.len(), 12);

        // Appending new entries advances the checkpoint incrementally.
        for idx in 12..14 {
            store
                .upsert_doc(
                    &steward,
                    UpsertDocRequest {
                        object_kind: DocObjectKind::Table,
                        object_ref: format!("dbo.page_table_{idx}"),
                        description: format!("Page table {idx}"),
                        owner: None,
                        tags: vec![],
                    },
                )
                .await
                .expect("upsert doc");
        }
        let after_append = store
            .list_audit(AuditListParams {
                limit: Some(5),
                offset: Some(10),
                ..Default::default()
            })
            .await
            .expect("after append");
        assert!(after_append.chain_valid);
        assert!(after_append.pqc_verified);
        assert_eq!(after_append.total, 14);
        assert_eq!(after_append.entries.len(), 4);

        // Tampering an already-checkpointed entry invalidates the checkpoint.
        store.tamper_audit_for_test(0, "tampered.action");
        let tampered = store
            .list_audit(AuditListParams {
                limit: Some(5),
                offset: Some(0),
                ..Default::default()
            })
            .await
            .expect("after tamper");
        assert!(!tampered.chain_valid);
        assert!(!tampered.pqc_verified);
    }

    #[tokio::test]
    async fn list_audit_desc_order_slices_newest_first_while_export_stays_ascending() {
        let store = InMemoryStore::new();
        let admin = mk_user(&store, "order_admin", vec![Role::Admin]).await;

        for idx in 1..=150 {
            store
                .append_audit(AuditEvent {
                    actor_id: Some(admin.id()),
                    actor_role: "admin".to_owned(),
                    action: format!("audit.event.{idx}"),
                    resource_kind: "policy".to_owned(),
                    resource_id: format!("pol-{idx}"),
                    metadata: json!({ "idx": idx }),
                })
                .await
                .expect("append audit entry");
        }

        let desc_page1 = store
            .list_audit(AuditListParams {
                limit: Some(100),
                offset: Some(0),
                order: AuditSortOrder::Desc,
                ..Default::default()
            })
            .await
            .expect("desc page 1");
        assert!(desc_page1.chain_valid);
        assert!(desc_page1.pqc_verified);
        assert_eq!(desc_page1.total, 150);
        assert_eq!(desc_page1.limit, 100);
        assert_eq!(desc_page1.offset, 0);
        assert!(desc_page1.has_more);
        assert_eq!(desc_page1.entries.len(), 100);
        assert_eq!(desc_page1.entries.first().map(|e| e.seq), Some(150));
        assert_eq!(desc_page1.entries.last().map(|e| e.seq), Some(51));

        let desc_page2 = store
            .list_audit(AuditListParams {
                limit: Some(100),
                offset: Some(100),
                order: AuditSortOrder::Desc,
                ..Default::default()
            })
            .await
            .expect("desc page 2");
        assert!(!desc_page2.has_more);
        assert_eq!(desc_page2.entries.len(), 50);
        assert_eq!(desc_page2.entries.first().map(|e| e.seq), Some(50));
        assert_eq!(desc_page2.entries.last().map(|e| e.seq), Some(1));

        let asc_page1 = store
            .list_audit(AuditListParams {
                limit: Some(100),
                offset: Some(0),
                ..Default::default()
            })
            .await
            .expect("asc page 1");
        assert_eq!(asc_page1.entries.first().map(|e| e.seq), Some(1));
        assert_eq!(asc_page1.entries.last().map(|e| e.seq), Some(100));

        let exported = store
            .list_audit_export(
                AuditListParams {
                    order: AuditSortOrder::Desc,
                    ..Default::default()
                },
                150,
            )
            .await
            .expect("export");
        assert_eq!(exported.entries.len(), 150);
        assert_eq!(exported.entries.first().map(|e| e.seq), Some(1));
        assert_eq!(exported.entries.last().map(|e| e.seq), Some(150));
    }

    #[tokio::test]
    async fn list_audit_filters_and_export_preserve_global_chain_integrity() {
        let store = InMemoryStore::new();
        let admin = mk_user(&store, "filter_admin", vec![Role::Admin]).await;
        let steward = mk_user(&store, "filter_steward", vec![Role::DataSteward]).await;

        let e1 = store
            .append_audit(AuditEvent {
                actor_id: Some(admin.id()),
                actor_role: "admin".to_owned(),
                action: "policy.approve".to_owned(),
                resource_kind: "policy".to_owned(),
                resource_id: "pol-1".to_owned(),
                metadata: json!({"version": 1}),
            })
            .await
            .expect("append e1");
        let e2 = store
            .append_audit(AuditEvent {
                actor_id: Some(steward.id()),
                actor_role: "data_steward".to_owned(),
                action: "doc.upsert".to_owned(),
                resource_kind: "doc".to_owned(),
                resource_id: "dbo.patients".to_owned(),
                metadata: json!({}),
            })
            .await
            .expect("append e2");
        let e3 = store
            .append_audit(AuditEvent {
                actor_id: Some(admin.id()),
                actor_role: "admin".to_owned(),
                action: "policy.create".to_owned(),
                resource_kind: "policy".to_owned(),
                resource_id: "pol-2".to_owned(),
                metadata: json!({}),
            })
            .await
            .expect("append e3");

        // Invalid date range returns BadRequest (400).
        let invalid = store
            .list_audit(AuditListParams {
                from: Some(e3.occurred_at + SignedDuration::from_secs(60)),
                to: Some(e1.occurred_at),
                ..Default::default()
            })
            .await;
        assert!(matches!(invalid, Err(ServerError::BadRequest(_))));

        // Filter by actor_id + action prefix + resource_kind + actor_role (case-insensitive).
        let filtered = store
            .list_audit(AuditListParams {
                limit: Some(1),
                offset: Some(0),
                order: AuditSortOrder::Asc,
                actor_id: Some(admin.id()),
                actor_role: Some("ADMIN".to_owned()),
                action: Some("policy.".to_owned()),
                resource_kind: Some("POLICY".to_owned()),
                resource_id: None,
                from: Some(e1.occurred_at),
                to: Some(e3.occurred_at),
            })
            .await
            .expect("filtered list");
        assert!(filtered.chain_valid);
        assert!(filtered.pqc_verified);
        assert_eq!(filtered.total, 2);
        assert!(filtered.has_more);
        assert_eq!(filtered.entries.len(), 1);
        assert_eq!(filtered.entries[0].id, e1.id);

        // Filter by resource_id (trimmed, case-insensitive) narrows to exact resource.
        let by_resource = store
            .list_audit(AuditListParams {
                resource_id: Some("  POL-2  ".to_owned()),
                ..Default::default()
            })
            .await
            .expect("filtered by resource_id");
        assert!(by_resource.chain_valid);
        assert!(by_resource.pqc_verified);
        assert_eq!(by_resource.total, 1);
        assert!(!by_resource.has_more);
        assert_eq!(by_resource.entries.len(), 1);
        assert_eq!(by_resource.entries[0].id, e3.id);

        // Export respects resource_id filtering as well.
        let exported_by_resource = store
            .list_audit_export(
                AuditListParams {
                    resource_id: Some("DBO.PATIENTS".to_owned()),
                    ..Default::default()
                },
                10,
            )
            .await
            .expect("export filtered by resource_id");
        assert_eq!(exported_by_resource.total_matching, 1);
        assert!(!exported_by_resource.truncated);
        assert_eq!(exported_by_resource.entries.len(), 1);
        assert_eq!(exported_by_resource.entries[0].id, e2.id);

        // Export enforces bounded cap and reports truncation accurately.
        let exported = store
            .list_audit_export(
                AuditListParams {
                    action: Some("policy.".to_owned()),
                    ..Default::default()
                },
                1,
            )
            .await
            .expect("bounded export");
        assert_eq!(exported.entries.len(), 1);
        assert_eq!(exported.total_matching, 2);
        assert!(exported.truncated);

        // Tampering an entry outside the filtered subset still flips global chain_valid to false.
        let e2_idx = usize::try_from(e2.seq - 1).expect("seq index");
        store.tamper_audit_for_test(e2_idx, "tampered.outside.filter");
        let after_tamper = store
            .list_audit(AuditListParams {
                action: Some("policy.".to_owned()),
                ..Default::default()
            })
            .await
            .expect("filtered after tamper");
        assert_eq!(after_tamper.total, 2);
        assert!(!after_tamper.chain_valid);
        assert!(!after_tamper.pqc_verified);
    }

    #[tokio::test]
    async fn list_audit_unfiltered_fast_path_pagination_and_export_bounds() {
        let store = InMemoryStore::new();

        // Empty log: Asc, Desc, out-of-bounds offset, and export must not underflow.
        for order in [AuditSortOrder::Asc, AuditSortOrder::Desc] {
            for offset in [0, 10] {
                let page = store
                    .list_audit(AuditListParams {
                        limit: Some(5),
                        offset: Some(offset),
                        order,
                        ..Default::default()
                    })
                    .await
                    .expect("empty list_audit");
                assert!(page.chain_valid);
                assert!(page.pqc_verified);
                assert_eq!(page.total, 0);
                assert!(!page.has_more);
                assert!(page.entries.is_empty());
            }
        }
        let empty_export = store
            .list_audit_export(AuditListParams::default(), 5)
            .await
            .expect("empty export");
        assert_eq!(empty_export.total_matching, 0);
        assert!(!empty_export.truncated);
        assert!(empty_export.entries.is_empty());

        // Populate 7 entries and verify unfiltered Asc, Desc, whitespace-only filters, and export.
        let actor = Uuid::new_v4();
        for idx in 1..=7 {
            store
                .append_audit(AuditEvent {
                    actor_id: Some(actor),
                    actor_role: "admin".to_owned(),
                    action: format!("policy.step.{idx}"),
                    resource_kind: "policy".to_owned(),
                    resource_id: format!("pol-{idx}"),
                    metadata: json!({ "idx": idx }),
                })
                .await
                .expect("append audit");
        }

        // Asc: middle page, partial last page, offset == total, offset > total.
        let asc_mid = store
            .list_audit(AuditListParams {
                limit: Some(3),
                offset: Some(2),
                order: AuditSortOrder::Asc,
                // Whitespace-only filters normalize to None and use the unfiltered fast path.
                actor_role: Some("   ".to_owned()),
                action: Some("\t".to_owned()),
                resource_kind: Some(" ".to_owned()),
                resource_id: Some("".to_owned()),
                ..Default::default()
            })
            .await
            .expect("asc mid");
        assert_eq!(asc_mid.total, 7);
        assert!(asc_mid.has_more);
        assert_eq!(
            asc_mid.entries.iter().map(|e| e.seq).collect::<Vec<_>>(),
            vec![3, 4, 5]
        );

        let asc_tail = store
            .list_audit(AuditListParams {
                limit: Some(3),
                offset: Some(6),
                order: AuditSortOrder::Asc,
                ..Default::default()
            })
            .await
            .expect("asc tail");
        assert_eq!(asc_tail.total, 7);
        assert!(!asc_tail.has_more);
        assert_eq!(
            asc_tail.entries.iter().map(|e| e.seq).collect::<Vec<_>>(),
            vec![7]
        );

        // Desc: first page, middle page, partial last page, offset == total, offset > total.
        let desc_mid = store
            .list_audit(AuditListParams {
                limit: Some(3),
                offset: Some(2),
                order: AuditSortOrder::Desc,
                ..Default::default()
            })
            .await
            .expect("desc mid");
        assert_eq!(desc_mid.total, 7);
        assert!(desc_mid.has_more);
        assert_eq!(
            desc_mid.entries.iter().map(|e| e.seq).collect::<Vec<_>>(),
            vec![5, 4, 3]
        );

        let desc_tail = store
            .list_audit(AuditListParams {
                limit: Some(3),
                offset: Some(5),
                order: AuditSortOrder::Desc,
                ..Default::default()
            })
            .await
            .expect("desc tail");
        assert_eq!(desc_tail.total, 7);
        assert!(!desc_tail.has_more);
        assert_eq!(
            desc_tail.entries.iter().map(|e| e.seq).collect::<Vec<_>>(),
            vec![2, 1]
        );

        for offset in [7, 100] {
            for order in [AuditSortOrder::Asc, AuditSortOrder::Desc] {
                let past_end = store
                    .list_audit(AuditListParams {
                        limit: Some(3),
                        offset: Some(offset),
                        order,
                        ..Default::default()
                    })
                    .await
                    .expect("past end");
                assert_eq!(past_end.total, 7);
                assert!(!past_end.has_more);
                assert!(past_end.entries.is_empty());
            }
        }

        // Unfiltered export truncation counts: cap < total, cap == total, cap > total.
        let export_trunc = store
            .list_audit_export(AuditListParams::default(), 4)
            .await
            .expect("export truncated");
        assert_eq!(export_trunc.total_matching, 7);
        assert!(export_trunc.truncated);
        assert_eq!(
            export_trunc
                .entries
                .iter()
                .map(|e| e.seq)
                .collect::<Vec<_>>(),
            vec![1, 2, 3, 4]
        );

        let export_exact = store
            .list_audit_export(AuditListParams::default(), 7)
            .await
            .expect("export exact");
        assert_eq!(export_exact.total_matching, 7);
        assert!(!export_exact.truncated);
        assert_eq!(export_exact.entries.len(), 7);

        let export_over = store
            .list_audit_export(AuditListParams::default(), 20)
            .await
            .expect("export over");
        assert_eq!(export_over.total_matching, 7);
        assert!(!export_over.truncated);
        assert_eq!(export_over.entries.len(), 7);
    }

    #[tokio::test]
    async fn list_audit_secondary_indexes_match_linear_filter_parity() {
        let store = InMemoryStore::new();
        let actor_a = Uuid::new_v4();
        let actor_b = Uuid::new_v4();
        let actor_missing = Uuid::new_v4();

        // Seed entries with mixed-case roles/kinds/ids, case-sensitive action prefixes,
        // anonymous (actor_id = None) events, and non-monotonic occurred_at timestamps
        // (simulating wall-clock adjustments and duplicate timestamps).
        let base_ts = Timestamp::from_second(1_700_000_000).expect("valid base timestamp");
        let specs = [
            (
                Some(actor_a),
                "Admin",
                "policy.approve",
                "Policy",
                "Pol-1",
                20_i64,
            ),
            (
                Some(actor_b),
                "Data_Steward",
                "doc.upsert",
                "DOC",
                "dbo.Patients",
                5,
            ),
            (
                Some(actor_a),
                "ADMIN",
                "policy.create",
                "policy",
                "pol-2",
                20,
            ),
            (
                None,
                "Anonymous",
                "auth.login.failed",
                "Session",
                "sess-9",
                10,
            ),
            (
                Some(actor_b),
                "data_steward",
                "Policy.Approve",
                "Policy",
                "POL-1",
                30,
            ),
            (Some(actor_a), "admin", "policy_other", "Run", "run-42", 1),
            (
                Some(actor_b),
                "Admin",
                "policy.version.submit",
                "policy",
                "pol-2",
                10,
            ),
            (
                None,
                "anonymous",
                "auth.login.locked",
                "session",
                "SESS-9",
                15,
            ),
        ];

        {
            let mut log = store.audit_write().expect("audit write");
            for (idx, (actor_id, role, action, kind, res_id, ts_offset)) in
                specs.into_iter().enumerate()
            {
                let seq = u64::try_from(idx + 1).expect("seq");
                log.push(AuditEntry {
                    seq,
                    id: Uuid::new_v4(),
                    occurred_at: base_ts + SignedDuration::from_secs(ts_offset),
                    actor_id,
                    actor_role: role.to_owned(),
                    action: action.to_owned(),
                    resource_kind: kind.to_owned(),
                    resource_id: res_id.to_owned(),
                    metadata: json!({ "seq": seq }),
                    prev_hash: GENESIS_PREV_HASH.to_owned(),
                    entry_hash: format!("hash-{seq}"),
                    pqc_key_id: None,
                    pqc_algorithm: None,
                    pqc_signature_b64: None,
                });
            }
        }

        let all_entries: Vec<AuditEntry> = store.audit_read().expect("audit read").entries.clone();

        let filter_cases: Vec<AuditListParams> = vec![
            // Unfiltered
            AuditListParams::default(),
            // Single filters
            AuditListParams {
                actor_id: Some(actor_a),
                ..Default::default()
            },
            AuditListParams {
                actor_id: Some(actor_missing),
                ..Default::default()
            },
            AuditListParams {
                actor_role: Some("admin".to_owned()),
                ..Default::default()
            },
            AuditListParams {
                actor_role: Some("ANONYMOUS".to_owned()),
                ..Default::default()
            },
            AuditListParams {
                actor_role: Some("nonexistent".to_owned()),
                ..Default::default()
            },
            AuditListParams {
                action: Some("policy.".to_owned()),
                ..Default::default()
            },
            AuditListParams {
                action: Some("Policy.".to_owned()),
                ..Default::default()
            },
            AuditListParams {
                action: Some("POLICY.".to_owned()),
                ..Default::default()
            },
            AuditListParams {
                action: Some("auth.login.".to_owned()),
                ..Default::default()
            },
            AuditListParams {
                resource_kind: Some("POLICY".to_owned()),
                ..Default::default()
            },
            AuditListParams {
                resource_id: Some("pol-1".to_owned()),
                ..Default::default()
            },
            AuditListParams {
                resource_id: Some("DBO.PATIENTS".to_owned()),
                ..Default::default()
            },
            // Time bounds (including non-monotonic timestamps)
            AuditListParams {
                from: Some(base_ts + SignedDuration::from_secs(10)),
                ..Default::default()
            },
            AuditListParams {
                to: Some(base_ts + SignedDuration::from_secs(15)),
                ..Default::default()
            },
            AuditListParams {
                from: Some(base_ts + SignedDuration::from_secs(10)),
                to: Some(base_ts + SignedDuration::from_secs(20)),
                ..Default::default()
            },
            AuditListParams {
                from: Some(base_ts + SignedDuration::from_secs(100)),
                to: Some(base_ts + SignedDuration::from_secs(200)),
                ..Default::default()
            },
            // Combined filters (including selective exact + broad range, and empty intersection)
            AuditListParams {
                actor_id: Some(actor_a),
                actor_role: Some("ADMIN".to_owned()),
                action: Some("policy.".to_owned()),
                ..Default::default()
            },
            AuditListParams {
                actor_role: Some("admin".to_owned()),
                resource_kind: Some("policy".to_owned()),
                resource_id: Some("POL-2".to_owned()),
                from: Some(base_ts + SignedDuration::from_secs(10)),
                to: Some(base_ts + SignedDuration::from_secs(20)),
                ..Default::default()
            },
            AuditListParams {
                actor_id: Some(actor_a),
                resource_id: Some("dbo.patients".to_owned()),
                ..Default::default()
            },
            AuditListParams {
                action: Some("policy.".to_owned()),
                from: Some(base_ts + SignedDuration::from_secs(10)),
                to: Some(base_ts + SignedDuration::from_secs(25)),
                ..Default::default()
            },
            AuditListParams {
                actor_role: Some("anonymous".to_owned()),
                action: Some("auth.".to_owned()),
                resource_kind: Some("SESSION".to_owned()),
                resource_id: Some("sess-9".to_owned()),
                from: Some(base_ts + SignedDuration::from_secs(10)),
                to: Some(base_ts + SignedDuration::from_secs(15)),
                ..Default::default()
            },
        ];

        for base_case in filter_cases {
            let normalized = base_case.normalized().expect("normalize");
            let expected_asc: Vec<&AuditEntry> = all_entries
                .iter()
                .filter(|entry| matches_audit_filters(entry, &normalized))
                .collect();
            let expected_desc: Vec<&AuditEntry> = all_entries
                .iter()
                .rev()
                .filter(|entry| matches_audit_filters(entry, &normalized))
                .collect();

            for (order, expected) in [
                (AuditSortOrder::Asc, &expected_asc),
                (AuditSortOrder::Desc, &expected_desc),
            ] {
                for (limit, offset) in [(1, 0), (2, 0), (2, 1), (2, 2), (10, 0), (3, 10)] {
                    let mut query = base_case.clone();
                    query.order = order;
                    query.limit = Some(limit);
                    query.offset = Some(offset);

                    let actual = store.list_audit(query).await.expect("list_audit");
                    let start = offset.min(expected.len());
                    let end = start.saturating_add(limit).min(expected.len());
                    let expected_seqs: Vec<u64> =
                        expected[start..end].iter().map(|e| e.seq).collect();
                    let actual_seqs: Vec<u64> = actual.entries.iter().map(|e| e.seq).collect();

                    assert_eq!(
                        actual.total,
                        u64::try_from(expected.len()).unwrap_or(u64::MAX),
                        "total mismatch for {base_case:?} order={order:?}"
                    );
                    assert_eq!(
                        actual.has_more,
                        end < expected.len(),
                        "has_more mismatch for {base_case:?} order={order:?} limit={limit} offset={offset}"
                    );
                    assert_eq!(
                        actual_seqs, expected_seqs,
                        "entries mismatch for {base_case:?} order={order:?} limit={limit} offset={offset}"
                    );
                }
            }

            // Verify list_audit_export parity and truncation across caps.
            for cap in [1, 2, 10] {
                let mut query = base_case.clone();
                query.order = AuditSortOrder::Desc; // export must always stay Asc
                let exported = store
                    .list_audit_export(query, cap)
                    .await
                    .expect("list_audit_export");
                let expected_take = cap.min(expected_asc.len());
                let expected_seqs: Vec<u64> = expected_asc[..expected_take]
                    .iter()
                    .map(|e| e.seq)
                    .collect();
                let actual_seqs: Vec<u64> = exported.entries.iter().map(|e| e.seq).collect();

                assert_eq!(
                    exported.total_matching,
                    u64::try_from(expected_asc.len()).unwrap_or(u64::MAX),
                    "export total_matching mismatch for {base_case:?}"
                );
                assert_eq!(
                    exported.truncated,
                    expected_asc.len() > expected_take,
                    "export truncated mismatch for {base_case:?} cap={cap}"
                );
                assert_eq!(
                    actual_seqs, expected_seqs,
                    "export entries mismatch for {base_case:?} cap={cap}"
                );
            }
        }
    }

    #[tokio::test]
    async fn tamper_audit_for_test_keeps_action_index_aligned() {
        let store = InMemoryStore::new();
        let actor = Uuid::new_v4();

        let e1 = store
            .append_audit(AuditEvent {
                actor_id: Some(actor),
                actor_role: "admin".to_owned(),
                action: "policy.approve".to_owned(),
                resource_kind: "policy".to_owned(),
                resource_id: "pol-1".to_owned(),
                metadata: json!({}),
            })
            .await
            .expect("append e1");
        let e2 = store
            .append_audit(AuditEvent {
                actor_id: Some(actor),
                actor_role: "admin".to_owned(),
                action: "policy.create".to_owned(),
                resource_kind: "policy".to_owned(),
                resource_id: "pol-2".to_owned(),
                metadata: json!({}),
            })
            .await
            .expect("append e2");

        // Tamper e1's action to a new prefix.
        store.tamper_audit_for_test(0, "tampered.action");

        let policy_after = store
            .list_audit(AuditListParams {
                action: Some("policy.".to_owned()),
                ..Default::default()
            })
            .await
            .expect("policy query after tamper");
        assert!(!policy_after.chain_valid);
        assert!(!policy_after.pqc_verified);
        assert_eq!(policy_after.total, 1);
        assert_eq!(policy_after.entries.len(), 1);
        assert_eq!(policy_after.entries[0].id, e2.id);

        let tampered_after = store
            .list_audit(AuditListParams {
                action: Some("tampered.".to_owned()),
                ..Default::default()
            })
            .await
            .expect("tampered query after tamper");
        assert!(!tampered_after.chain_valid);
        assert!(!tampered_after.pqc_verified);
        assert_eq!(tampered_after.total, 1);
        assert_eq!(tampered_after.entries.len(), 1);
        assert_eq!(tampered_after.entries[0].id, e1.id);

        let tampered_export = store
            .list_audit_export(
                AuditListParams {
                    action: Some("tampered.".to_owned()),
                    ..Default::default()
                },
                10,
            )
            .await
            .expect("tampered export");
        assert_eq!(tampered_export.total_matching, 1);
        assert!(!tampered_export.truncated);
        assert_eq!(tampered_export.entries[0].id, e1.id);

        // Moving e1 back to "policy.approve" restores sorted seq ordering in the action index.
        store.tamper_audit_for_test(0, "policy.approve");
        let restored = store
            .list_audit(AuditListParams {
                action: Some("policy.".to_owned()),
                ..Default::default()
            })
            .await
            .expect("policy query after restore");
        assert_eq!(restored.total, 2);
        assert_eq!(
            restored.entries.iter().map(|e| e.seq).collect::<Vec<_>>(),
            vec![e1.seq, e2.seq]
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn concurrent_pqc_key_rotations_are_monotonic_and_preserve_retired_token_verification() {
        let store = Arc::new(InMemoryStore::new());
        let admin = Arc::new(mk_user(&store, "pqc_admin", vec![Role::Admin]).await);

        let exp = Timestamp::now() + SignedDuration::from_hours(1);
        let initial_token = store
            .mint_pqc_session_token(admin.id(), "initial", exp)
            .await
            .expect("mint initial token");

        let rotations = 4_usize;
        let mut handles = Vec::with_capacity(rotations);
        for i in 0..rotations {
            let s = Arc::clone(&store);
            let a = Arc::clone(&admin);
            handles.push(tokio::spawn(async move {
                s.rotate_pqc_keys(
                    &a,
                    RotatePqcKeysRequest {
                        rotate_kem: true,
                        rotate_signing: true,
                        reason: format!("concurrent-rotation-{i}"),
                    },
                )
                .await
                .expect("rotate pqc keys")
            }));
        }

        // Concurrently verify the pre-rotation token while rotations are executing.
        let verify_store = Arc::clone(&store);
        let verify_tok = secret_string(initial_token.expose_secret().as_str());
        let expected_uid = admin.id();
        let verifier = tokio::spawn(async move {
            for _ in 0..20 {
                let uid = verify_store
                    .verify_pqc_token(&verify_tok)
                    .await
                    .expect("retired key token must remain valid during rotation");
                assert_eq!(uid, expected_uid);
            }
        });

        let mut kem_ids = BTreeSet::new();
        let mut audit_ids = BTreeSet::new();
        let mut token_ids = BTreeSet::new();
        for h in handles {
            let resp = h.await.expect("rotation join");
            kem_ids.insert(resp.credential_kem.key_id);
            audit_ids.insert(resp.audit_signing.key_id);
            token_ids.insert(resp.token_signing.key_id);
        }
        verifier.await.expect("verifier join");

        // Strictly monotonic versions: v2, v3, v4, v5 (initial was v1).
        for v in 2..=(rotations + 1) {
            assert!(kem_ids.contains(&format!("pqc-kem-v{v}")));
            assert!(audit_ids.contains(&format!("pqc-audit-v{v}")));
            assert!(token_ids.contains(&format!("pqc-token-v{v}")));
        }

        // Pre-rotation token still verifies after all rotations complete.
        assert_eq!(
            store
                .verify_pqc_token(&initial_token)
                .await
                .expect("initial token still verifies"),
            admin.id()
        );

        // Fresh token signed with newest key also verifies.
        let fresh_token = store
            .mint_pqc_session_token(admin.id(), "fresh", exp)
            .await
            .expect("mint fresh token");
        assert_eq!(
            store
                .verify_pqc_token(&fresh_token)
                .await
                .expect("fresh token verifies"),
            admin.id()
        );

        // Audit log across all key rotations remains intact and PQC-verified.
        let report = store
            .verify_audit_log()
            .await
            .expect("verify rotated audit");
        assert!(report.chain_valid);
        assert!(report.pqc_signatures_valid);
        assert_eq!(
            report.entries_checked,
            u64::try_from(rotations).unwrap_or(0)
        );
    }

    #[tokio::test]
    async fn actor_effective_state_fails_closed_when_deleted_or_demoted_concurrently() {
        let store = InMemoryStore::new();
        let primary_admin = mk_user(&store, "primary.admin", vec![Role::Admin]).await;
        let stale_admin = mk_user(&store, "stale.admin", vec![Role::Admin]).await;
        let viewer = mk_user(&store, "target.viewer", vec![Role::Viewer]).await;

        // Concurrently strip stale_admin down to Viewer while caller holds stale AuthUser snapshot.
        store
            .update_user(
                &primary_admin,
                stale_admin.id(),
                UpdateUserRequest {
                    display_name: None,
                    active: None,
                    roles: Some(vec![Role::Viewer.as_str().to_owned()]),
                    permission_overrides: None,
                },
            )
            .await
            .expect("demote stale_admin");

        // Stale AuthUser still has Admin permissions in memory, but store write lock re-checks
        // UsersManage / RolesManage against freshly loaded state and returns Forbidden.
        let err = store
            .revoke_user_sessions(&stale_admin, viewer.id())
            .await
            .expect_err("demoted actor must be rejected for UsersManage");
        assert!(
            matches!(err, ServerError::Forbidden(_)),
            "expected Forbidden, got {err:?}"
        );

        let err = store
            .create_role(
                &stale_admin,
                CreateRoleRequest {
                    name: "stale_role".to_owned(),
                    display_name: "Stale Role".to_owned(),
                    description: String::new(),
                    permissions: vec![Permission::CatalogRead],
                },
            )
            .await
            .expect_err("demoted actor must be rejected for RolesManage");
        assert!(
            matches!(err, ServerError::Forbidden(_)),
            "expected Forbidden, got {err:?}"
        );

        // Concurrently delete stale_admin; subsequent calls with stale AuthUser fail closed with Unauthorized.
        store
            .delete_user(&primary_admin, stale_admin.id())
            .await
            .expect("delete stale_admin");

        let err = store
            .revoke_user_sessions(&stale_admin, viewer.id())
            .await
            .expect_err("deleted actor must fail closed");
        assert!(
            matches!(err, ServerError::Unauthorized(_)),
            "expected Unauthorized, got {err:?}"
        );

        let err = store
            .delete_role(&stale_admin, Role::Viewer.built_in_id())
            .await
            .expect_err("deleted actor must fail closed on role mutation");
        assert!(
            matches!(err, ServerError::Unauthorized(_)),
            "expected Unauthorized, got {err:?}"
        );
    }

    #[tokio::test]
    async fn dry_run_and_start_run_enforce_parent_policy_bindings_and_existence() {
        let store = InMemoryStore::new();
        let op = mk_user(&store, "op", vec![Role::Operator]).await;
        let steward = mk_user(&store, "steward", vec![Role::DataSteward]).await;
        let approver = mk_user(&store, "approver", vec![Role::Approver]).await;

        let conn_a = store
            .create_connection(
                &op,
                CreateConnectionRequest {
                    name: "conn-a".to_owned(),
                    kind: "mssql-bak".to_owned(),
                    config: json!({}),
                    secret_id: None,
                },
            )
            .await
            .expect("conn_a");
        let conn_b = store
            .create_connection(
                &op,
                CreateConnectionRequest {
                    name: "conn-b".to_owned(),
                    kind: "mssql-bak".to_owned(),
                    config: json!({}),
                    secret_id: None,
                },
            )
            .await
            .expect("conn_b");
        let sink_a = store
            .create_sink(
                &op,
                CreateSinkRequest {
                    name: "sink-a".to_owned(),
                    kind: "clickhouse".to_owned(),
                    object_store_url: None,
                    config: json!({}),
                    secret_id: None,
                },
            )
            .await
            .expect("sink_a");
        let sink_b = store
            .create_sink(
                &op,
                CreateSinkRequest {
                    name: "sink-b".to_owned(),
                    kind: "iceberg".to_owned(),
                    object_store_url: Some("s3://synthetic-dev".to_owned()),
                    config: json!({}),
                    secret_id: None,
                },
            )
            .await
            .expect("sink_b");

        let policy = store
            .create_policy(
                &steward,
                CreatePolicyRequest {
                    name: "prod-pol".to_owned(),
                    description: String::new(),
                    connection_id: conn_a.id,
                    sink_id: sink_a.id,
                    environment: PolicyEnvironment::ProdAnalytics,
                    target_mode: TargetMode::Raw,
                },
            )
            .await
            .expect("policy");
        let pv = store
            .create_policy_version(
                &steward,
                policy.id,
                CreatePolicyVersionRequest {
                    definition: PolicyDefinition {
                        subsetting: None,
                        tables: vec![PolicyTableRule {
                            mode: crate::models::TableMode::DeIdentify,
                            schema_name: "dbo".to_owned(),
                            table_name: "patients".to_owned(),
                            entity_type: None,
                            entity_key_column: None,
                            columns: vec![PolicyColumnRule {
                                column: "mrn".to_owned(),
                                classification: Some(ClassificationLabel::PhiDirect),
                                action: ColumnAction::Keep,
                                entity_type: None,
                                key_name: None,
                                transform_params: None,
                                preset_id: None,
                            }],
                            rows: vec![],
                        }],
                    },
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
                    comment: "ok".to_owned(),
                },
            )
            .await
            .expect("approve");

        let pipeline = store
            .create_pipeline(
                &op,
                CreatePipelineRequest {
                    name: "valid-pipe".to_owned(),
                    connection_id: conn_a.id,
                    sink_id: sink_a.id,
                    policy_id: policy.id,
                    policy_version: pv.version,
                    target_mode: TargetMode::Raw,
                    drift_policy: None,
                    schedule_cron: None,
                    schedule_timezone: None,
                },
            )
            .await
            .expect("valid pipeline");

        // Mutate stored pipeline bindings directly to verify defense-in-depth in dry_run and start_run.
        for (mut_conn, mut_sink, mut_mode, expected_field) in [
            (conn_b.id, sink_a.id, TargetMode::Raw, "connection_id"),
            (conn_a.id, sink_b.id, TargetMode::Raw, "sink_id"),
            (conn_a.id, sink_a.id, TargetMode::Lake, "target_mode"),
        ] {
            {
                let mut guard = store.write().expect("write");
                let p = guard.pipelines.get_mut(&pipeline.id).expect("pipeline");
                p.connection_id = mut_conn;
                p.sink_id = mut_sink;
                p.target_mode = mut_mode;
            }
            let dry_err = store
                .dry_run_pipeline(pipeline.id)
                .await
                .expect_err("dry_run must reject mismatched binding");
            assert!(
                matches!(&dry_err, ServerError::Validation(msg) if msg.contains(expected_field)),
                "unexpected dry_run error: {dry_err:?}"
            );
            let run_err = store
                .start_run(
                    &op,
                    pipeline.id,
                    StartRunRequest {
                        snapshot_id: None,
                        partition_count: Some(1),
                    },
                )
                .await
                .expect_err("start_run must reject mismatched binding");
            assert!(
                matches!(&run_err, ServerError::Validation(msg) if msg.contains(expected_field)),
                "unexpected start_run error: {run_err:?}"
            );
        }

        // Remove parent policy while policy_version still exists -> NotFound across all three methods.
        {
            let mut guard = store.write().expect("write");
            let p = guard.pipelines.get_mut(&pipeline.id).expect("pipeline");
            p.connection_id = conn_a.id;
            p.sink_id = sink_a.id;
            p.target_mode = TargetMode::Raw;
            guard.policies.remove(&policy.id);
        }

        let create_err = store
            .create_pipeline(
                &op,
                CreatePipelineRequest {
                    name: "orphan-pipe".to_owned(),
                    connection_id: conn_a.id,
                    sink_id: sink_a.id,
                    policy_id: policy.id,
                    policy_version: pv.version,
                    target_mode: TargetMode::Raw,
                    drift_policy: None,
                    schedule_cron: None,
                    schedule_timezone: None,
                },
            )
            .await
            .expect_err("create_pipeline must return NotFound for missing parent policy");
        assert!(matches!(
            create_err,
            ServerError::NotFound {
                resource: "policy",
                ..
            }
        ));

        let dry_err = store
            .dry_run_pipeline(pipeline.id)
            .await
            .expect_err("dry_run must return NotFound for missing parent policy");
        assert!(matches!(
            dry_err,
            ServerError::NotFound {
                resource: "policy",
                ..
            }
        ));

        let run_err = store
            .start_run(
                &op,
                pipeline.id,
                StartRunRequest {
                    snapshot_id: None,
                    partition_count: Some(1),
                },
            )
            .await
            .expect_err("start_run must return NotFound for missing parent policy");
        assert!(matches!(
            run_err,
            ServerError::NotFound {
                resource: "policy",
                ..
            }
        ));
    }

    fn mk_table_policy_def(tables: &[(&str, &str)]) -> PolicyDefinition {
        PolicyDefinition {
            subsetting: None,
            tables: tables
                .iter()
                .map(|(schema, table)| PolicyTableRule {
                    mode: crate::models::TableMode::DeIdentify,
                    schema_name: (*schema).to_owned(),
                    table_name: (*table).to_owned(),
                    entity_type: None,
                    entity_key_column: None,
                    columns: vec![PolicyColumnRule {
                        column: "id".to_owned(),
                        classification: Some(ClassificationLabel::Public),
                        action: ColumnAction::Keep,
                        entity_type: None,
                        key_name: None,
                        transform_params: None,
                        preset_id: None,
                    }],
                    rows: vec![],
                })
                .collect(),
        }
    }

    async fn setup_lake_policy(
        store: &InMemoryStore,
        sink_name: &str,
    ) -> (AuthUser, AuthUser, Policy) {
        let op = mk_user(store, "op-duckdb", vec![Role::Operator]).await;
        let steward = mk_user(store, "steward-duckdb", vec![Role::DataSteward]).await;
        let approver = mk_user(store, "approver-duckdb", vec![Role::Approver]).await;

        let conn = store
            .create_connection(
                &op,
                CreateConnectionRequest {
                    name: format!("src-{sink_name}"),
                    kind: "mssql-bak".to_owned(),
                    config: json!({}),
                    secret_id: None,
                },
            )
            .await
            .expect("conn");
        let sink = store
            .create_sink(
                &op,
                CreateSinkRequest {
                    name: sink_name.to_owned(),
                    kind: "iceberg".to_owned(),
                    object_store_url: Some("s3://synthetic-lake/warehouse".to_owned()),
                    config: json!({}),
                    secret_id: None,
                },
            )
            .await
            .expect("sink");
        let policy = store
            .create_policy(
                &steward,
                CreatePolicyRequest {
                    name: format!("policy-{sink_name}"),
                    description: "lake policy".to_owned(),
                    connection_id: conn.id,
                    sink_id: sink.id,
                    environment: PolicyEnvironment::LowerEnv,
                    target_mode: TargetMode::Lake,
                },
            )
            .await
            .expect("policy");

        (steward, approver, policy)
    }

    #[tokio::test]
    async fn duckdb_views_omit_unapproved_only_policy() {
        let store = InMemoryStore::new();
        let (steward, approver, policy) = setup_lake_policy(&store, "lake-unapproved").await;

        let v1 = store
            .create_policy_version(
                &steward,
                policy.id,
                CreatePolicyVersionRequest {
                    definition: mk_table_policy_def(&[("dbo", "draft_only_tbl")]),
                },
            )
            .await
            .expect("v1 draft");

        // Draft v1 must not appear in DuckDB views.
        let sql_draft = store
            .render_duckdb_views("lake-unapproved")
            .await
            .expect("render draft");
        assert!(!sql_draft.contains("CREATE OR REPLACE VIEW"));
        assert!(!sql_draft.contains("dbo_draft_only_tbl"));
        assert!(sql_draft.contains("No published Iceberg tables registered yet"));

        // InReview v1 must not appear in DuckDB views.
        store
            .submit_policy_version(&steward, policy.id, v1.version)
            .await
            .expect("submit v1");
        let sql_review = store
            .render_duckdb_views("lake-unapproved")
            .await
            .expect("render in_review");
        assert!(!sql_review.contains("CREATE OR REPLACE VIEW"));
        assert!(!sql_review.contains("dbo_draft_only_tbl"));

        // Rejected v1 must not appear in DuckDB views.
        store
            .reject_policy_version(
                &approver,
                policy.id,
                v1.version,
                ApprovalDecisionRequest {
                    comment: "rejected".to_owned(),
                },
            )
            .await
            .expect("reject v1");
        let sql_rejected = store
            .render_duckdb_views("lake-unapproved")
            .await
            .expect("render rejected");
        assert!(!sql_rejected.contains("CREATE OR REPLACE VIEW"));
        assert!(!sql_rejected.contains("dbo_draft_only_tbl"));
    }

    #[tokio::test]
    async fn duckdb_views_keep_approved_v1_when_newer_version_is_unapproved() {
        let store = InMemoryStore::new();
        let (steward, approver, policy) = setup_lake_policy(&store, "lake-v1-fallback").await;

        let v1 = store
            .create_policy_version(
                &steward,
                policy.id,
                CreatePolicyVersionRequest {
                    definition: mk_table_policy_def(&[("dbo", "v1_approved_tbl")]),
                },
            )
            .await
            .expect("v1");
        store
            .submit_policy_version(&steward, policy.id, v1.version)
            .await
            .expect("submit v1");
        store
            .approve_policy_version(
                &approver,
                policy.id,
                v1.version,
                ApprovalDecisionRequest {
                    comment: "approve v1".to_owned(),
                },
            )
            .await
            .expect("approve v1");

        // Create v2 in Draft state; views must still reflect approved v1 only.
        let v2 = store
            .create_policy_version(
                &steward,
                policy.id,
                CreatePolicyVersionRequest {
                    definition: mk_table_policy_def(&[("dbo", "v2_unapproved_tbl")]),
                },
            )
            .await
            .expect("v2");
        let sql_with_draft = store
            .render_duckdb_views("lake-v1-fallback")
            .await
            .expect("render with draft v2");
        assert!(sql_with_draft.contains("CREATE OR REPLACE VIEW \"dbo_v1_approved_tbl\""));
        assert!(!sql_with_draft.contains("dbo_v2_unapproved_tbl"));

        // Submit and reject v2; views must still reflect approved v1 only.
        store
            .submit_policy_version(&steward, policy.id, v2.version)
            .await
            .expect("submit v2");
        store
            .reject_policy_version(
                &approver,
                policy.id,
                v2.version,
                ApprovalDecisionRequest {
                    comment: "reject v2".to_owned(),
                },
            )
            .await
            .expect("reject v2");
        let sql_with_rejected = store
            .render_duckdb_views("lake-v1-fallback")
            .await
            .expect("render with rejected v2");
        assert!(sql_with_rejected.contains("CREATE OR REPLACE VIEW \"dbo_v1_approved_tbl\""));
        assert!(!sql_with_rejected.contains("dbo_v2_unapproved_tbl"));
    }

    #[tokio::test]
    async fn duckdb_views_use_highest_approved_version() {
        let store = InMemoryStore::new();
        let (steward, approver, policy) = setup_lake_policy(&store, "lake-v2-supersedes").await;

        let v1 = store
            .create_policy_version(
                &steward,
                policy.id,
                CreatePolicyVersionRequest {
                    definition: mk_table_policy_def(&[("dbo", "v1_old_tbl")]),
                },
            )
            .await
            .expect("v1");
        store
            .submit_policy_version(&steward, policy.id, v1.version)
            .await
            .expect("submit v1");
        store
            .approve_policy_version(
                &approver,
                policy.id,
                v1.version,
                ApprovalDecisionRequest {
                    comment: "approve v1".to_owned(),
                },
            )
            .await
            .expect("approve v1");

        let v2 = store
            .create_policy_version(
                &steward,
                policy.id,
                CreatePolicyVersionRequest {
                    definition: mk_table_policy_def(&[("dbo", "v2_current_tbl")]),
                },
            )
            .await
            .expect("v2");
        store
            .submit_policy_version(&steward, policy.id, v2.version)
            .await
            .expect("submit v2");
        store
            .approve_policy_version(
                &approver,
                policy.id,
                v2.version,
                ApprovalDecisionRequest {
                    comment: "approve v2".to_owned(),
                },
            )
            .await
            .expect("approve v2");

        let sql = store
            .render_duckdb_views("lake-v2-supersedes")
            .await
            .expect("render v2");
        assert!(sql.contains("CREATE OR REPLACE VIEW \"dbo_v2_current_tbl\""));
        assert!(!sql.contains("dbo_v1_old_tbl"));
    }

    fn synthetic_token_hash(seed: u64) -> [u8; 32] {
        let mut hasher = Sha256::new();
        hasher.update(b"unbak:test-token:");
        hasher.update(seed.to_le_bytes());
        let digest = hasher.finalize();
        let mut out = [0u8; 32];
        out.copy_from_slice(&digest);
        out
    }

    async fn mk_fast_user(store: &InMemoryStore, username: &str, roles: Vec<Role>) -> AuthUser {
        let profile = store
            .create_user(NewUser {
                username: username.to_owned(),
                display_name: username.to_owned(),
                password_hash: "$argon2id$synthetic-placeholder".to_owned(),
                roles,
            })
            .await
            .expect("create user");
        AuthUser { profile }
    }

    #[tokio::test]
    async fn token_lookup_uses_constant_time_key_and_rejects_near_miss() {
        use std::collections::hash_map::DefaultHasher;

        let store = InMemoryStore::new();
        let user = mk_fast_user(&store, "alice", vec![Role::Operator]).await;
        let valid_hash = synthetic_token_hash(1);
        let mut near_miss = valid_hash;
        near_miss[31] ^= 0x01;

        let key_a = TokenHashKey(valid_hash);
        let key_b = TokenHashKey(valid_hash);
        let key_near = TokenHashKey(near_miss);
        assert!(key_a == key_b);
        assert!(key_a != key_near);

        let mut ha = DefaultHasher::new();
        key_a.hash(&mut ha);
        let mut hb = DefaultHasher::new();
        key_b.hash(&mut hb);
        assert_eq!(ha.finish(), hb.finish());

        let expires = Timestamp::now() + SignedDuration::from_secs(3600);
        store
            .store_token(user.id(), "primary", valid_hash, expires)
            .await
            .expect("store token");

        let profile = store
            .authenticate_token(&valid_hash)
            .await
            .expect("valid token should authenticate");
        assert_eq!(profile.id, user.id());
        assert_eq!(profile.active_sessions, 1);

        let err = store
            .authenticate_token(&near_miss)
            .await
            .expect_err("near-miss token hash must be rejected");
        assert!(matches!(err, ServerError::Unauthorized(_)));
    }

    #[tokio::test]
    async fn session_revocation_counts_unexpired_and_clears_indexes() {
        let store = InMemoryStore::new();
        let admin = mk_fast_user(&store, "admin", vec![Role::Admin]).await;
        let target = mk_fast_user(&store, "target", vec![Role::Operator]).await;
        let other = mk_fast_user(&store, "other", vec![Role::Operator]).await;

        let now = Timestamp::now();
        let future = now + SignedDuration::from_secs(3600);
        let past = now - SignedDuration::from_secs(60);

        let h1 = synthetic_token_hash(10);
        let h2 = synthetic_token_hash(11);
        let h_expired = synthetic_token_hash(12);
        let h_other = synthetic_token_hash(13);

        store
            .store_token(target.id(), "t1", h1, future)
            .await
            .expect("t1");
        store
            .store_token(target.id(), "t2", h2, future)
            .await
            .expect("t2");
        store
            .store_token(other.id(), "other", h_other, future)
            .await
            .expect("other");
        // Insert the expired token last so it is still present before revocation.
        store
            .store_token(target.id(), "expired", h_expired, past)
            .await
            .expect("expired");

        let profile = store.get_user(target.id()).await.expect("get user");
        assert_eq!(profile.active_sessions, 2);

        let revoked = store
            .revoke_user_sessions(&admin, target.id())
            .await
            .expect("revoke");
        assert_eq!(revoked.revoked_count, 2);

        assert!(store.authenticate_token(&h1).await.is_err());
        assert!(store.authenticate_token(&h2).await.is_err());
        assert!(store.authenticate_token(&h_expired).await.is_err());
        assert_eq!(
            store
                .authenticate_token(&h_other)
                .await
                .expect("other token unaffected")
                .id,
            other.id()
        );

        // Second revocation reports zero sessions.
        let second = store
            .revoke_user_sessions(&admin, target.id())
            .await
            .expect("second revoke");
        assert_eq!(second.revoked_count, 0);

        // Indexes must contain no residual entries for target.
        let guard = store.read().expect("read");
        assert!(!guard.user_tokens.contains_key(&target.id()));
        assert_eq!(guard.tokens_by_hash.len(), 1);
        assert_eq!(guard.token_expiries.len(), 1);
    }

    #[tokio::test]
    async fn expired_tokens_are_rejected_immediately_and_pruned_on_write() {
        let store = InMemoryStore::new();
        let u1 = mk_fast_user(&store, "u1", vec![Role::Operator]).await;
        let u2 = mk_fast_user(&store, "u2", vec![Role::Operator]).await;

        let now = Timestamp::now();
        let past = now - SignedDuration::from_secs(30);
        let future = now + SignedDuration::from_secs(3600);

        let expired_hash = synthetic_token_hash(20);
        store
            .store_token(u1.id(), "old", expired_hash, past)
            .await
            .expect("store expired");

        // Even before a pruning write occurs, expired tokens are rejected and not counted.
        assert!(store.authenticate_token(&expired_hash).await.is_err());
        assert_eq!(
            store.get_user(u1.id()).await.expect("u1").active_sessions,
            0
        );

        // A subsequent token write prunes expired entries and removes empty user_tokens sets.
        let fresh_hash = synthetic_token_hash(21);
        store
            .store_token(u2.id(), "fresh", fresh_hash, future)
            .await
            .expect("store fresh");

        let guard = store.read().expect("read");
        assert!(
            !guard
                .tokens_by_hash
                .contains_key(&TokenHashKey(expired_hash))
        );
        assert!(!guard.user_tokens.contains_key(&u1.id()));
        assert_eq!(guard.tokens_by_hash.len(), 1);
        assert_eq!(guard.token_expiries.len(), 1);
    }

    #[tokio::test]
    async fn duplicate_token_hash_replacement_keeps_all_indexes_consistent() {
        let store = InMemoryStore::new();
        let admin = mk_fast_user(&store, "admin", vec![Role::Admin]).await;
        let u1 = mk_fast_user(&store, "u1", vec![Role::Operator]).await;
        let u2 = mk_fast_user(&store, "u2", vec![Role::Operator]).await;

        let now = Timestamp::now();
        let t1 = now + SignedDuration::from_secs(600);
        let t2 = now + SignedDuration::from_secs(1200);
        let dup_hash = synthetic_token_hash(30);

        store
            .store_token(u1.id(), "first", dup_hash, t1)
            .await
            .expect("first");
        store
            .store_token(u2.id(), "replacement", dup_hash, t2)
            .await
            .expect("replacement");

        let authed = store
            .authenticate_token(&dup_hash)
            .await
            .expect("replacement authenticates as u2");
        assert_eq!(authed.id, u2.id());
        assert_eq!(
            store.get_user(u1.id()).await.expect("u1").active_sessions,
            0
        );
        assert_eq!(
            store.get_user(u2.id()).await.expect("u2").active_sessions,
            1
        );

        {
            let guard = store.read().expect("read");
            assert!(!guard.user_tokens.contains_key(&u1.id()));
            assert_eq!(guard.tokens_by_hash.len(), 1);
            assert_eq!(guard.token_expiries.len(), 1);
            assert!(guard.token_expiries.contains(&(t2, dup_hash)));
            assert!(!guard.token_expiries.contains(&(t1, dup_hash)));
        }

        let revoked = store
            .revoke_user_sessions(&admin, u2.id())
            .await
            .expect("revoke u2");
        assert_eq!(revoked.revoked_count, 1);

        let guard = store.read().expect("read");
        assert!(guard.tokens_by_hash.is_empty());
        assert!(guard.user_tokens.is_empty());
        assert!(guard.token_expiries.is_empty());
    }

    #[tokio::test]
    async fn indexed_token_operations_benchmark_with_10k_expired_and_revoked_tokens() {
        use std::time::Instant;

        let store = InMemoryStore::new();
        let admin = mk_fast_user(&store, "bench-admin", vec![Role::Admin]).await;
        let active_user = mk_fast_user(&store, "bench-active", vec![Role::Operator]).await;
        let revoked_user = mk_fast_user(&store, "bench-revoked", vec![Role::Operator]).await;

        let custom_role = store
            .create_role(
                &admin,
                CreateRoleRequest {
                    name: "bench_role".to_owned(),
                    display_name: "Bench Role".to_owned(),
                    description: "Benchmark role".to_owned(),
                    permissions: vec![Permission::ConnectionsManage, Permission::CatalogRead],
                },
            )
            .await
            .expect("create custom role");

        let mut role_users = Vec::new();
        for i in 0..20u32 {
            let u = store
                .create_user_admin(
                    &admin,
                    format!("bench-user-{i}"),
                    format!("Bench User {i}"),
                    "$argon2id$synthetic-placeholder".to_owned(),
                    vec![custom_role.name.clone()],
                    vec![],
                    "direct",
                )
                .await
                .expect("create bench user");
            role_users.push(u.id);
        }

        let now = Timestamp::now();
        let future = now + SignedDuration::from_secs(3600);
        let past = now - SignedDuration::from_secs(300);

        // Seed 5,000 tokens for revoked_user and revoke them immediately.
        for i in 0..5_000u64 {
            let hash = synthetic_token_hash(100_000 + i);
            store
                .store_token(revoked_user.id(), "rev", hash, future)
                .await
                .expect("seed revoked token");
        }
        let revoked = store
            .revoke_user_sessions(&admin, revoked_user.id())
            .await
            .expect("revoke 5k");
        assert_eq!(revoked.revoked_count, 5_000);

        // Seed 5,000 expired tokens directly (simulating tokens that expired between writes).
        {
            let mut guard = store.write().expect("write");
            for i in 0..5_000u64 {
                let hash = synthetic_token_hash(200_000 + i);
                let key = TokenHashKey(hash);
                let exp = past - SignedDuration::from_secs(i64::try_from(i % 60).unwrap_or(0));
                guard.tokens_by_hash.insert(
                    key,
                    StoredToken {
                        user_id: revoked_user.id(),
                        expires_at: exp,
                        personal_token_id: None,
                    },
                );
                guard
                    .user_tokens
                    .entry(revoked_user.id())
                    .or_default()
                    .insert(key);
                guard.token_expiries.insert((exp, hash));
            }
        }

        // Seed one active token for active_user and each role_user without pruning yet.
        let active_hash = synthetic_token_hash(300_000);
        {
            let mut guard = store.write().expect("write");
            let active_key = TokenHashKey(active_hash);
            guard.tokens_by_hash.insert(
                active_key,
                StoredToken {
                    user_id: active_user.id(),
                    expires_at: future,
                    personal_token_id: None,
                },
            );
            guard
                .user_tokens
                .entry(active_user.id())
                .or_default()
                .insert(active_key);
            guard.token_expiries.insert((future, active_hash));

            for (idx, uid) in role_users.iter().enumerate() {
                let h = synthetic_token_hash(300_001 + u64::try_from(idx).unwrap_or(0));
                let k = TokenHashKey(h);
                guard.tokens_by_hash.insert(
                    k,
                    StoredToken {
                        user_id: *uid,
                        expires_at: future,
                        personal_token_id: None,
                    },
                );
                guard.user_tokens.entry(*uid).or_default().insert(k);
                guard.token_expiries.insert((future, h));
            }
        }

        // Measure before pruning (5,000 expired tokens still resident in maps).
        let t_auth_before = Instant::now();
        for _ in 0..100 {
            let p = store
                .authenticate_token(&active_hash)
                .await
                .expect("auth before prune");
            assert_eq!(p.id, active_user.id());
        }
        let auth_before_elapsed = t_auth_before.elapsed();

        let t_list_before = Instant::now();
        let listed_before = store.list_users().await.expect("list before prune");
        let list_before_elapsed = t_list_before.elapsed();
        assert_eq!(listed_before.len(), 23);

        // Trigger automatic expiry pruning via a normal token write.
        let post_prune_hash = synthetic_token_hash(400_000);
        store
            .store_token(active_user.id(), "trigger-prune", post_prune_hash, future)
            .await
            .expect("trigger prune");

        {
            let guard = store.read().expect("read");
            // Only active_user (2 tokens) + 20 role_users (1 token each) should remain.
            assert_eq!(guard.tokens_by_hash.len(), 22);
            assert_eq!(guard.token_expiries.len(), 22);
            assert!(!guard.user_tokens.contains_key(&revoked_user.id()));
        }

        // Measure after pruning.
        let t_auth_after = Instant::now();
        for _ in 0..100 {
            let p = store
                .authenticate_token(&active_hash)
                .await
                .expect("auth after prune");
            assert_eq!(p.id, active_user.id());
        }
        let auth_after_elapsed = t_auth_after.elapsed();

        let t_list_after = Instant::now();
        let listed_after = store.list_users().await.expect("list after prune");
        let list_after_elapsed = t_list_after.elapsed();
        assert_eq!(listed_after.len(), 23);

        let t_role = Instant::now();
        store
            .update_role(
                &admin,
                custom_role.id,
                UpdateRoleRequest {
                    display_name: None,
                    description: None,
                    permissions: Some(vec![Permission::ConnectionsManage]),
                },
            )
            .await
            .expect("shrink role");
        let role_elapsed = t_role.elapsed();

        // All 20 role_users' sessions were revoked by shrinking the role.
        {
            let guard = store.read().expect("read");
            assert_eq!(guard.tokens_by_hash.len(), 2);
            assert_eq!(guard.token_expiries.len(), 2);
        }

        // Guard against severe regressions while remaining safe on slow debug CI runners.
        assert!(
            auth_before_elapsed.as_secs() < 2 && auth_after_elapsed.as_secs() < 2,
            "authenticate_token latency too high: before={auth_before_elapsed:?}, after={auth_after_elapsed:?}"
        );
        assert!(
            list_before_elapsed.as_secs() < 2 && list_after_elapsed.as_secs() < 2,
            "list_users latency too high: before={list_before_elapsed:?}, after={list_after_elapsed:?}"
        );
        assert!(
            role_elapsed.as_secs() < 2,
            "update_role latency too high: {role_elapsed:?}"
        );
    }

    #[test]
    fn pqc_stateless_challenges_survive_flood_and_enforce_mac_expiry_rotation_and_single_use() {
        let mut replay = PqcReplayState::new();
        let now = Timestamp::now();

        // Issue a legitimate challenge, then flood >4,096 unauthenticated challenges.
        let victim = replay
            .issue_challenge("pqc-kem-v1".to_owned(), now)
            .expect("issue victim challenge");
        for _ in 0..4112 {
            let _ = replay
                .issue_challenge("pqc-kem-v1".to_owned(), now)
                .expect("flood issue_challenge");
        }
        assert!(
            replay.consumed_challenges.is_empty(),
            "issuing unredeemed challenges must not allocate replay cache state"
        );

        // Tampered token (flipped character in MAC tag) must fail verification.
        let mut tampered = victim.challenge.clone();
        let tail = tampered.pop().expect("non-empty token");
        tampered.push(if tail == 'A' { 'B' } else { 'A' });
        assert!(
            replay
                .validate_challenge(&tampered, "pqc-kem-v1", "pqc-kem-v1", [1u8; 32], now)
                .is_err(),
            "tampered challenge token must be rejected"
        );

        // Oversized token must be rejected before base64 decoding.
        let oversized = "A".repeat(MAX_PQC_CHALLENGE_B64_LEN + 1);
        assert!(
            replay
                .validate_challenge(&oversized, "pqc-kem-v1", "pqc-kem-v1", [2u8; 32], now)
                .is_err(),
            "oversized challenge token must be rejected"
        );

        // Phase 1 validation succeeds without mutating `consumed_challenges` or `seen_envelopes`.
        replay
            .validate_challenge(
                &victim.challenge,
                "pqc-kem-v1",
                "pqc-kem-v1",
                [3u8; 32],
                now,
            )
            .expect("victim challenge must remain valid after challenge flood");
        assert!(
            replay.consumed_challenges.is_empty(),
            "phase 1 validation must not mutate consumed_challenges before decapsulate_open"
        );
        assert!(replay.seen_envelopes.is_empty());

        // Phase 2 commits both `consumed_challenges` and `seen_envelopes` atomically.
        replay
            .consume_challenge_and_record_envelope(
                &victim.challenge,
                "pqc-kem-v1",
                "pqc-kem-v1",
                [3u8; 32],
                now,
            )
            .expect("phase 2 consume must succeed");
        assert_eq!(replay.consumed_challenges.len(), 1);
        assert_eq!(replay.seen_envelopes.len(), 1);

        // Redeeming the same challenge token twice fails (even with a distinct envelope digest).
        let replay_err = replay
            .validate_challenge(
                &victim.challenge,
                "pqc-kem-v1",
                "pqc-kem-v1",
                [4u8; 32],
                now,
            )
            .expect_err("second redemption of same challenge must fail");
        assert!(
            replay_err.to_string().contains("already-used"),
            "unexpected replay error: {replay_err}"
        );

        // Expired challenge returns the specific expiry error.
        let expired_token = replay
            .issue_challenge("pqc-kem-v1".to_owned(), now)
            .expect("issue token for expiry test");
        let after_ttl = now + SignedDuration::from_secs(DEFAULT_PQC_CHALLENGE_TTL_SECS + 1);
        let expired_err = replay
            .validate_challenge(
                &expired_token.challenge,
                "pqc-kem-v1",
                "pqc-kem-v1",
                [5u8; 32],
                after_ttl,
            )
            .expect_err("expired challenge must fail");
        assert!(
            expired_err.to_string().contains("has expired"),
            "expected expiry error, got: {expired_err}"
        );

        // Rotating the challenge MAC key invalidates previously issued tokens and clears consumed cache.
        let pre_rotation = replay
            .issue_challenge("pqc-kem-v1".to_owned(), now)
            .expect("issue pre-rotation token");
        replay
            .clear_pending_challenges()
            .expect("rotate challenge MAC key");
        assert!(replay.consumed_challenges.is_empty());
        assert!(replay.min_valid_expires_at.is_none());
        assert!(
            replay
                .validate_challenge(
                    &pre_rotation.challenge,
                    "pqc-kem-v1",
                    "pqc-kem-v1",
                    [6u8; 32],
                    now,
                )
                .is_err(),
            "token issued before MAC key rotation must be rejected"
        );
    }

    #[test]
    fn pqc_consumed_challenges_enforces_capacity_bound_and_monotonic_eviction_watermark() {
        let mut replay = PqcReplayState::new();
        let base_now = Timestamp::now();
        let extra = 16;
        let total = MAX_CONSUMED_PQC_CHALLENGES + extra;
        let mut issued = Vec::with_capacity(total);

        for idx in 0..total {
            // Advance timestamp by 1 ms per token so all tokens stay well within the 60 s TTL
            // while having strictly increasing `expires_at` timestamps.
            let t = base_now + SignedDuration::from_millis(idx as i64);
            let resp = replay
                .issue_challenge("pqc-kem-v1".to_owned(), t)
                .expect("issue_challenge");
            let verified = replay
                .verify_challenge_token(&resp.challenge)
                .expect("verify_challenge_token");
            let mut digest = [0u8; 32];
            digest[..8].copy_from_slice(&(idx as u64).to_be_bytes());
            replay
                .consume_challenge_and_record_envelope(
                    &resp.challenge,
                    "pqc-kem-v1",
                    "pqc-kem-v1",
                    digest,
                    t,
                )
                .expect("consume challenge");
            issued.push((resp.challenge, verified.nonce, verified.expires_at));
        }

        let after_all = base_now + SignedDuration::from_millis(total as i64);
        assert_eq!(
            replay.consumed_challenges.len(),
            MAX_CONSUMED_PQC_CHALLENGES
        );
        assert_eq!(replay.consumed_order.len(), MAX_CONSUMED_PQC_CHALLENGES);

        let expected_watermark = issued[extra - 1].2;
        assert_eq!(
            replay.min_valid_expires_at,
            Some(expected_watermark),
            "eviction watermark must advance to the highest evicted unexpired expires_at"
        );

        for (idx, (token, evicted_nonce, _)) in issued[..extra].iter().enumerate() {
            assert!(
                !replay.consumed_challenges.contains_key(evicted_nonce),
                "oldest consumed nonce should have been FIFO-evicted"
            );
            // Even though the nonce was evicted from `consumed_challenges` and the envelope digest
            // is brand new, replaying the evicted token MUST be rejected by `min_valid_expires_at`.
            let mut fresh_digest = [0xAAu8; 32];
            fresh_digest[..8].copy_from_slice(&(idx as u64).to_be_bytes());
            let err = replay
                .validate_challenge(token, "pqc-kem-v1", "pqc-kem-v1", fresh_digest, after_all)
                .expect_err("evicted unexpired challenge must remain unreplayable via watermark");
            assert!(
                err.to_string().contains("already-used"),
                "unexpected error for watermark-rejected evicted token: {err}"
            );
        }
        for (_, retained_nonce, _) in &issued[extra..] {
            assert!(
                replay.consumed_challenges.contains_key(retained_nonce),
                "most recent consumed nonces must remain cached"
            );
        }

        // A newly minted token (with `expires_at > min_valid_expires_at`) is still accepted.
        let fresh = replay
            .issue_challenge("pqc-kem-v1".to_owned(), after_all)
            .expect("issue fresh challenge");
        replay
            .validate_challenge(
                &fresh.challenge,
                "pqc-kem-v1",
                "pqc-kem-v1",
                [0xFFu8; 32],
                after_all,
            )
            .expect("fresh challenge newer than eviction watermark must succeed");

        // Rotating keys via `clear_pending_challenges` resets `min_valid_expires_at`.
        replay
            .clear_pending_challenges()
            .expect("clear_pending_challenges");
        assert!(replay.min_valid_expires_at.is_none());
    }

    #[test]
    fn pqc_seen_envelopes_enforces_capacity_bound_with_fifo_eviction() {
        let mut replay = PqcReplayState::new();
        let now = Timestamp::now();
        let extra = 16;
        let total = MAX_SEEN_PQC_ENVELOPES + extra;
        let mut digests = Vec::with_capacity(total);

        for idx in 0..total {
            let mut digest = [0u8; 32];
            digest[..8].copy_from_slice(&(idx as u64).to_be_bytes());
            replay.record_seen_envelope(digest, now);
            digests.push(digest);
        }

        assert_eq!(replay.seen_envelopes.len(), MAX_SEEN_PQC_ENVELOPES);
        assert_eq!(replay.seen_order.len(), MAX_SEEN_PQC_ENVELOPES);

        for evicted in &digests[..extra] {
            assert!(
                !replay.seen_envelopes.contains_key(evicted),
                "oldest envelope digest should have been FIFO-evicted"
            );
        }
        for retained in &digests[extra..] {
            assert!(
                replay.seen_envelopes.contains_key(retained),
                "most recent envelope digests must remain cached"
            );
        }
    }

    #[test]
    fn pqc_envelope_replay_digest_bounds_base64_and_length_prefixes_fields() {
        let oversized_ct = PqcEncryptedEnvelope {
            key_id: "pqc-kem-v1".to_owned(),
            algorithm: unbak_keys::PQC_CREDENTIAL_ENVELOPE_ALGORITHM.to_owned(),
            kem_ciphertext_b64: "A".repeat(MAX_PQC_KEM_CT_B64_LEN + 1),
            nonce_b64: STANDARD.encode([0u8; 12]),
            ciphertext_b64: STANDARD.encode([0u8; 32]),
            challenge: Some("chal".to_owned()),
        };
        assert!(PqcReplayState::envelope_replay_digest(&oversized_ct).is_err());

        let oversized_nonce = PqcEncryptedEnvelope {
            key_id: "pqc-kem-v1".to_owned(),
            algorithm: unbak_keys::PQC_CREDENTIAL_ENVELOPE_ALGORITHM.to_owned(),
            kem_ciphertext_b64: STANDARD.encode([0u8; 32]),
            nonce_b64: "A".repeat(MAX_PQC_NONCE_B64_LEN + 1),
            ciphertext_b64: STANDARD.encode([0u8; 32]),
            challenge: Some("chal".to_owned()),
        };
        assert!(PqcReplayState::envelope_replay_digest(&oversized_nonce).is_err());

        // Length-prefixing prevents boundary ambiguity even when key_id contains NUL bytes.
        let env_a = PqcEncryptedEnvelope {
            key_id: "a\0b".to_owned(),
            algorithm: unbak_keys::PQC_CREDENTIAL_ENVELOPE_ALGORITHM.to_owned(),
            kem_ciphertext_b64: STANDARD.encode(b"c"),
            nonce_b64: STANDARD.encode([1u8; 12]),
            ciphertext_b64: STANDARD.encode([0u8; 32]),
            challenge: Some("chal".to_owned()),
        };
        let env_b = PqcEncryptedEnvelope {
            key_id: "a".to_owned(),
            algorithm: unbak_keys::PQC_CREDENTIAL_ENVELOPE_ALGORITHM.to_owned(),
            kem_ciphertext_b64: STANDARD.encode(b"b\0c"),
            nonce_b64: STANDARD.encode([1u8; 12]),
            ciphertext_b64: STANDARD.encode([0u8; 32]),
            challenge: Some("chal".to_owned()),
        };
        let d_a = PqcReplayState::envelope_replay_digest(&env_a).expect("digest a");
        let d_b = PqcReplayState::envelope_replay_digest(&env_b).expect("digest b");
        assert_ne!(d_a, d_b);
    }

    async fn setup_lineage_test_pipeline(
        store: &InMemoryStore,
        tables: Vec<PolicyTableRule>,
    ) -> (AuthUser, Pipeline) {
        let steward = mk_user(store, "lin-steward", vec![Role::DataSteward]).await;
        let approver = mk_user(store, "lin-approver", vec![Role::Approver]).await;
        let op = mk_user(store, "lin-op", vec![Role::Operator]).await;

        let conn = store
            .create_connection(
                &op,
                CreateConnectionRequest {
                    name: "lin-src".to_owned(),
                    kind: "mssql-bak".to_owned(),
                    config: json!({}),
                    secret_id: None,
                },
            )
            .await
            .expect("conn");
        let sink = store
            .create_sink(
                &op,
                CreateSinkRequest {
                    name: "lin-dst".to_owned(),
                    kind: "iceberg".to_owned(),
                    config: json!({}),
                    secret_id: None,
                    object_store_url: Some("s3://bucket/lineage-test".to_owned()),
                },
            )
            .await
            .expect("sink");
        let policy = store
            .create_policy(
                &steward,
                CreatePolicyRequest {
                    name: "lin-policy".to_owned(),
                    description: "lineage deduplication test".to_owned(),
                    connection_id: conn.id,
                    sink_id: sink.id,
                    environment: PolicyEnvironment::LowerEnv,
                    target_mode: TargetMode::Lake,
                },
            )
            .await
            .expect("policy");
        let pv = store
            .create_policy_version(
                &steward,
                policy.id,
                CreatePolicyVersionRequest {
                    definition: PolicyDefinition {
                        tables,
                        subsetting: None,
                    },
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
        let pipeline = store
            .create_pipeline(
                &op,
                CreatePipelineRequest {
                    name: "lin-pipe".to_owned(),
                    connection_id: conn.id,
                    sink_id: sink.id,
                    policy_id: policy.id,
                    policy_version: pv.version,
                    target_mode: TargetMode::Lake,
                    drift_policy: None,
                    schedule_cron: None,
                    schedule_timezone: None,
                },
            )
            .await
            .expect("pipeline");
        (op, pipeline)
    }

    #[tokio::test]
    async fn complete_partition_deduplicates_lineage_across_1024_partitions() {
        let store = InMemoryStore::new();
        let columns: Vec<PolicyColumnRule> = (0..10)
            .map(|i| PolicyColumnRule {
                column: format!("col_{i:02}"),
                classification: Some(ClassificationLabel::Public),
                action: ColumnAction::Keep,
                entity_type: None,
                key_name: None,
                transform_params: None,
                preset_id: None,
            })
            .collect();
        let (op, pipeline) = setup_lineage_test_pipeline(
            &store,
            vec![PolicyTableRule {
                mode: crate::models::TableMode::DeIdentify,
                schema_name: "dbo".to_owned(),
                table_name: "patients".to_owned(),
                entity_type: None,
                entity_key_column: None,
                columns,
                rows: vec![],
            }],
        )
        .await;

        let forward_edges: Vec<ReportedLineageEdge> = (0..10)
            .map(|i| ReportedLineageEdge {
                source_table: "dbo.patients".to_owned(),
                source_column: format!("col_{i:02}"),
                rule: "keep".to_owned(),
                dest_table: "dbo.patients".to_owned(),
                dest_column: format!("col_{i:02}"),
            })
            .collect();
        let mut reverse_edges = forward_edges.clone();
        reverse_edges.reverse();

        // Run 1: single partition baseline.
        let single_run = store
            .start_run(
                &op,
                pipeline.id,
                StartRunRequest {
                    snapshot_id: None,
                    partition_count: Some(1),
                },
            )
            .await
            .expect("single run");
        let t0 = Timestamp::now();
        let p0 = store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: "worker-1".to_owned(),
                    run_id: Some(single_run.id),
                    lease_ttl_secs: Some(60),
                },
                t0,
            )
            .await
            .expect("lease")
            .expect("partition");
        store
            .complete_partition(
                p0.id,
                CompletePartitionRequest {
                    worker_id: "worker-1".to_owned(),
                    write_manifest: crate::models::PartitionWriteManifest {
                        partition_id: p0.partition_id,
                        rows_in: 10,
                        rows_out: 10,
                        bytes_written: 128,
                        artifact_ids: vec![],
                    },
                    lineage_edges: reverse_edges.clone(),
                },
            )
            .await
            .expect("complete single");
        let single_lineage = store.get_lineage(single_run.id).await.expect("lineage");
        assert_eq!(single_lineage.len(), 10);
        let single_bytes = serde_json::to_vec(&single_lineage)
            .expect("serialize single")
            .len();

        // Run 2: 1,024 partitions reporting the same 10 projected columns on every partition.
        let large_run = store
            .start_run(
                &op,
                pipeline.id,
                StartRunRequest {
                    snapshot_id: None,
                    partition_count: Some(1024),
                },
            )
            .await
            .expect("large run");
        assert_eq!(large_run.partitions.len(), 1024);

        let mut first_edge_ids: Vec<Uuid> = Vec::new();
        for idx in 0..1024usize {
            let leased = store
                .lease_next_partition(
                    LeasePartitionRequest {
                        worker_id: "worker-1".to_owned(),
                        run_id: Some(large_run.id),
                        lease_ttl_secs: Some(60),
                    },
                    t0,
                )
                .await
                .expect("lease")
                .expect("partition");
            let edges_for_partition = if idx % 2 == 0 {
                reverse_edges.clone()
            } else {
                forward_edges.clone()
            };
            store
                .complete_partition(
                    leased.id,
                    CompletePartitionRequest {
                        worker_id: "worker-1".to_owned(),
                        write_manifest: crate::models::PartitionWriteManifest {
                            partition_id: leased.partition_id,
                            rows_in: 10,
                            rows_out: 10,
                            bytes_written: 128,
                            artifact_ids: vec![],
                        },
                        lineage_edges: edges_for_partition,
                    },
                )
                .await
                .expect("complete");
            if idx == 0 {
                first_edge_ids = store
                    .get_lineage(large_run.id)
                    .await
                    .expect("lineage after first partition")
                    .into_iter()
                    .map(|e| e.id)
                    .collect();
            }
        }

        let large_lineage = store.get_lineage(large_run.id).await.expect("lineage");
        assert_eq!(
            large_lineage.len(),
            10,
            "1,024 partitions with 10 projected columns must store exactly 10 unique edges"
        );

        // Deterministic lexicographical ordering independent of worker report order.
        let expected_cols: Vec<String> = (0..10).map(|i| format!("col_{i:02}")).collect();
        let actual_cols: Vec<String> = large_lineage
            .iter()
            .map(|e| e.source_column.clone())
            .collect();
        assert_eq!(actual_cols, expected_cols);

        // First-seen edge IDs are preserved across subsequent duplicate reports.
        let final_edge_ids: Vec<Uuid> = large_lineage.iter().map(|e| e.id).collect();
        assert_eq!(final_edge_ids, first_edge_ids);

        // Serialized payload size stays constant as partition count scales from 1 to 1,024.
        let large_bytes = serde_json::to_vec(&large_lineage)
            .expect("serialize large")
            .len();
        assert!(
            large_bytes.abs_diff(single_bytes) <= 100,
            "serialized payload should stay constant across partition counts: single={single_bytes}, large={large_bytes}"
        );
    }

    #[tokio::test]
    async fn commit_run_fallback_lineage_deduplicates_and_skips_dropped_columns() {
        let store = InMemoryStore::new();
        let (op, pipeline) = setup_lineage_test_pipeline(
            &store,
            vec![
                PolicyTableRule {
                    mode: crate::models::TableMode::DeIdentify,
                    schema_name: "dbo".to_owned(),
                    table_name: "visits".to_owned(),
                    entity_type: None,
                    entity_key_column: None,
                    columns: vec![
                        PolicyColumnRule {
                            column: "visit_date".to_owned(),
                            classification: Some(ClassificationLabel::Public),
                            action: ColumnAction::Keep,
                            entity_type: None,
                            key_name: None,
                            transform_params: None,
                            preset_id: None,
                        },
                        PolicyColumnRule {
                            column: "raw_notes".to_owned(),
                            classification: Some(ClassificationLabel::PhiDirect),
                            action: ColumnAction::Drop,
                            entity_type: None,
                            key_name: None,
                            transform_params: None,
                            preset_id: None,
                        },
                        PolicyColumnRule {
                            column: "id".to_owned(),
                            classification: Some(ClassificationLabel::Public),
                            action: ColumnAction::Keep,
                            entity_type: None,
                            key_name: None,
                            transform_params: None,
                            preset_id: None,
                        },
                    ],
                    rows: vec![],
                },
                PolicyTableRule {
                    mode: crate::models::TableMode::DeIdentify,
                    schema_name: "dbo".to_owned(),
                    table_name: "accounts".to_owned(),
                    entity_type: None,
                    entity_key_column: None,
                    columns: vec![PolicyColumnRule {
                        column: "account_id".to_owned(),
                        classification: Some(ClassificationLabel::Public),
                        action: ColumnAction::Keep,
                        entity_type: None,
                        key_name: None,
                        transform_params: None,
                        preset_id: None,
                    }],
                    rows: vec![],
                },
            ],
        )
        .await;

        let run = store
            .start_run(
                &op,
                pipeline.id,
                StartRunRequest {
                    snapshot_id: None,
                    partition_count: Some(2),
                },
            )
            .await
            .expect("run");

        let t0 = Timestamp::now();
        for _ in 0..run.partitions.len() {
            let leased = store
                .lease_next_partition(
                    LeasePartitionRequest {
                        worker_id: "worker-1".to_owned(),
                        run_id: Some(run.id),
                        lease_ttl_secs: Some(60),
                    },
                    t0,
                )
                .await
                .expect("lease")
                .expect("partition");
            store
                .complete_partition(
                    leased.id,
                    CompletePartitionRequest {
                        worker_id: "worker-1".to_owned(),
                        write_manifest: crate::models::PartitionWriteManifest {
                            partition_id: leased.partition_id,
                            rows_in: 5,
                            rows_out: 5,
                            bytes_written: 64,
                            artifact_ids: vec![],
                        },
                        lineage_edges: vec![],
                    },
                )
                .await
                .expect("complete");
        }

        store
            .commit_run(
                &op,
                run.id,
                CommitRunRequest {
                    commit_id: "commit-fallback".to_owned(),
                    leak_scan_passed: true,
                    fuzzy_pages_measured: 0,
                },
            )
            .await
            .expect("commit");

        let lineage = store.get_lineage(run.id).await.expect("lineage");
        let tuples: Vec<(&str, &str, &str)> = lineage
            .iter()
            .map(|e| {
                (
                    e.source_table.as_str(),
                    e.source_column.as_str(),
                    e.rule.as_str(),
                )
            })
            .collect();
        assert_eq!(
            tuples,
            vec![
                ("dbo.accounts", "account_id", "keep"),
                ("dbo.visits", "id", "keep"),
                ("dbo.visits", "visit_date", "keep"),
            ]
        );
    }

    #[tokio::test]
    async fn pqc_uploaded_secret_is_wrapped_under_kek_and_survives_kek_rotation() {
        use base64::Engine as _;
        use unbak_keys::encapsulate_seal;

        let store = InMemoryStore::new();
        let admin = store
            .create_user(NewUser {
                username: "key.admin".to_owned(),
                display_name: "Key Admin".to_owned(),
                password_hash: "unused".to_owned(),
                roles: vec![Role::Admin],
            })
            .await
            .expect("admin user");
        let auth = AuthUser { profile: admin };

        let pqc_keys = store.pqc_public_keys().await.expect("pqc keys");
        let challenge = store.issue_pqc_challenge().await.expect("pqc challenge");
        let kem_pk = base64::engine::general_purpose::STANDARD
            .decode(&pqc_keys.credential_kem.public_key_b64)
            .expect("decode kem pk");

        let plaintext = "synthetic-db-password-roundtrip-2026!";
        let aad = format!(
            "keys.create:pg-cred:connection_credential:{}",
            challenge.challenge
        );
        let mut env = encapsulate_seal(
            &kem_pk,
            &pqc_keys.credential_kem.key_id,
            aad.as_bytes(),
            plaintext.as_bytes(),
        )
        .expect("seal secret");
        env.challenge = Some(challenge.challenge);

        let created = store
            .create_secret(
                &auth,
                CreateSecretRequest {
                    name: "pg-cred".to_owned(),
                    purpose: "connection_credential".to_owned(),
                    kek_id: Some("kek-2026-q1".to_owned()),
                    ciphertext_hex: None,
                    wrapped_dek_hex: None,
                    pqc_encrypted_secret: Some(env),
                },
            )
            .await
            .expect("create_secret");

        let unwrapped = store
            .unwrap_secret_for_test(created.id)
            .await
            .expect("unwrap secret");
        assert_eq!(unwrapped.expose_secret(), plaintext.as_bytes());

        // Rotating the KEK re-wraps the DEK so the secret remains decryptable under the new KEK.
        let rotated = store
            .rotate_secret(
                &auth,
                created.id,
                RotateSecretRequest {
                    kek_id: "kek-2026-q2".to_owned(),
                    reason: "scheduled KEK rotation".to_owned(),
                },
            )
            .await
            .expect("rotate_secret");
        assert_eq!(rotated.version, 2);
        assert_eq!(rotated.kek_id, "kek-2026-q2");

        let unwrapped_after_rotate = store
            .unwrap_secret_for_test(created.id)
            .await
            .expect("unwrap secret after rotation");
        assert_eq!(unwrapped_after_rotate.expose_secret(), plaintext.as_bytes());
    }

    fn simple_public_table_rules() -> Vec<PolicyTableRule> {
        vec![PolicyTableRule {
            mode: crate::models::TableMode::DeIdentify,
            schema_name: "dbo".to_owned(),
            table_name: "events".to_owned(),
            entity_type: None,
            entity_key_column: None,
            columns: vec![PolicyColumnRule {
                column: "id".to_owned(),
                classification: Some(ClassificationLabel::Public),
                action: ColumnAction::Keep,
                entity_type: None,
                key_name: None,
                transform_params: None,
                preset_id: None,
            }],
            rows: vec![],
        }]
    }

    #[tokio::test]
    async fn partition_indexes_preserve_deterministic_tie_breaking_across_runs() {
        let store = InMemoryStore::new();
        let (op, pipeline) = setup_lineage_test_pipeline(&store, simple_public_table_rules()).await;

        let run_a = store
            .start_run(
                &op,
                pipeline.id,
                StartRunRequest {
                    snapshot_id: None,
                    partition_count: Some(2),
                },
            )
            .await
            .expect("start run_a");
        let run_b = store
            .start_run(
                &op,
                pipeline.id,
                StartRunRequest {
                    snapshot_id: None,
                    partition_count: Some(2),
                },
            )
            .await
            .expect("start run_b");

        // Both runs share identical partition_id values, so cross-run tie-breaking
        // must order by (partition_id, id) ascending.
        let mut expected_all: Vec<(String, Uuid)> = run_a
            .partitions
            .iter()
            .chain(run_b.partitions.iter())
            .map(|p| (p.partition_id.clone(), p.id))
            .collect();
        expected_all.sort();

        // First lease a specific run (run_b) and verify only run_b partitions are returned
        // in deterministic (partition_id, id) order while run_a stays indexed.
        let t0 = Timestamp::now();
        let mut expected_b: Vec<(String, Uuid)> = run_b
            .partitions
            .iter()
            .map(|p| (p.partition_id.clone(), p.id))
            .collect();
        expected_b.sort();

        let b0 = store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: "worker-b".to_owned(),
                    run_id: Some(run_b.id),
                    lease_ttl_secs: Some(60),
                },
                t0,
            )
            .await
            .expect("lease b0")
            .expect("partition b0");
        assert_eq!((b0.partition_id.clone(), b0.id), expected_b[0]);

        // Re-fail b0 retryably so all 4 partitions are pending again.
        store
            .fail_partition(
                b0.id,
                FailPartitionRequest {
                    worker_id: "worker-b".to_owned(),
                    error_kind: "transient".to_owned(),
                    error_detail: "retry".to_owned(),
                    retryable: true,
                },
            )
            .await
            .expect("retryable fail b0");

        // Now lease all 4 partitions without a run_id filter and confirm exact
        // (partition_id, id) ordering across both runs.
        let mut leased_order = Vec::new();
        for _ in 0..4 {
            let p = store
                .lease_next_partition(
                    LeasePartitionRequest {
                        worker_id: "worker-all".to_owned(),
                        run_id: None,
                        lease_ttl_secs: Some(60),
                    },
                    t0,
                )
                .await
                .expect("lease")
                .expect("partition");
            leased_order.push((p.partition_id, p.id));
        }
        assert_eq!(leased_order, expected_all);
        assert!(
            store
                .lease_next_partition(
                    LeasePartitionRequest {
                        worker_id: "worker-all".to_owned(),
                        run_id: None,
                        lease_ttl_secs: Some(60),
                    },
                    t0,
                )
                .await
                .expect("idle poll")
                .is_none()
        );

        let fetched_a = store.get_run(run_a.id).await.expect("get run_a");
        let fetched_a_keys: Vec<(String, Uuid)> = fetched_a
            .partitions
            .into_iter()
            .map(|p| (p.partition_id, p.id))
            .collect();
        let mut expected_a: Vec<(String, Uuid)> = run_a
            .partitions
            .into_iter()
            .map(|p| (p.partition_id, p.id))
            .collect();
        expected_a.sort();
        assert_eq!(fetched_a_keys, expected_a);
    }

    #[tokio::test]
    async fn partition_indexes_handle_expired_reclamation_vs_pending_and_late_worker_ops() {
        let store = InMemoryStore::new();
        let (op, pipeline) = setup_lineage_test_pipeline(&store, simple_public_table_rules()).await;

        let run = store
            .start_run(
                &op,
                pipeline.id,
                StartRunRequest {
                    snapshot_id: None,
                    partition_count: Some(3),
                },
            )
            .await
            .expect("start run");
        assert_eq!(run.partitions.len(), 3);

        let t0 = Timestamp::now();
        // Lease p0 and p1 with short TTL; p2 remains pending.
        let p0 = store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: "worker-1".to_owned(),
                    run_id: Some(run.id),
                    lease_ttl_secs: Some(10),
                },
                t0,
            )
            .await
            .expect("lease p0")
            .expect("p0");
        let p1 = store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: "worker-2".to_owned(),
                    run_id: Some(run.id),
                    lease_ttl_secs: Some(10),
                },
                t0,
            )
            .await
            .expect("lease p1")
            .expect("p1");
        assert!(p0.partition_id < p1.partition_id);

        // Advance past expiry so both p0 and p1 are expired while p2 is still pending.
        let t1 = t0 + SignedDuration::from_secs(15);
        let reclaimed_p0 = store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: "worker-3".to_owned(),
                    run_id: None,
                    lease_ttl_secs: Some(10),
                },
                t1,
            )
            .await
            .expect("reclaim p0")
            .expect("p0 reclaimed");
        assert_eq!(reclaimed_p0.id, p0.id);
        assert_eq!(reclaimed_p0.attempts, 2);
        assert_eq!(reclaimed_p0.lease_owner.as_deref(), Some("worker-3"));

        // Non-chosen expired partition p1 must NOT have been mutated by lease_next_partition,
        // so worker-2 can still send a late heartbeat to renew it.
        let renewed_p1 = store
            .heartbeat_partition(
                p1.id,
                HeartbeatRequest {
                    worker_id: "worker-2".to_owned(),
                    lease_ttl_secs: Some(60),
                    checkpoint: Some(json!({"offset": 42})),
                },
                t1,
            )
            .await
            .expect("late heartbeat on un-reclaimed expired lease must succeed");
        assert_eq!(renewed_p1.status, PartitionStatus::Leased);
        assert_eq!(renewed_p1.lease_owner.as_deref(), Some("worker-2"));

        // Next poll at t1 must skip renewed p1 and lease pending p2.
        let p2 = store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: "worker-4".to_owned(),
                    run_id: Some(run.id),
                    lease_ttl_secs: Some(10),
                },
                t1,
            )
            .await
            .expect("lease p2")
            .expect("p2");
        assert_ne!(p2.id, p0.id);
        assert_ne!(p2.id, p1.id);

        // Advance past p1's renewed expiry and confirm worker-2 can still complete its
        // un-reclaimed expired lease, removing it from lease_expiries.
        let t2 = t1 + SignedDuration::from_secs(120);
        let completed_p1 = store
            .complete_partition(
                p1.id,
                CompletePartitionRequest {
                    worker_id: "worker-2".to_owned(),
                    write_manifest: crate::models::PartitionWriteManifest {
                        partition_id: p1.partition_id.clone(),
                        rows_in: 10,
                        rows_out: 10,
                        bytes_written: 64,
                        artifact_ids: vec![],
                    },
                    lineage_edges: vec![],
                },
            )
            .await
            .expect("late complete on un-reclaimed expired lease must succeed");
        assert_eq!(completed_p1.status, PartitionStatus::Completed);

        // Reclaim p0 for its 3rd and final attempt (attempts == max_attempts == 3).
        let final_p0 = store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: "worker-5".to_owned(),
                    run_id: Some(run.id),
                    lease_ttl_secs: Some(10),
                },
                t2,
            )
            .await
            .expect("reclaim p0 final attempt")
            .expect("p0 final");
        assert_eq!(final_p0.id, p0.id);
        assert_eq!(final_p0.attempts, DEFAULT_MAX_ATTEMPTS);

        // Because p0 has reached max_attempts, it must not be indexed in lease_expiries,
        // even after a heartbeat.
        store
            .heartbeat_partition(
                p0.id,
                HeartbeatRequest {
                    worker_id: "worker-5".to_owned(),
                    lease_ttl_secs: Some(10),
                    checkpoint: None,
                },
                t2,
            )
            .await
            .expect("heartbeat on final attempt");
        {
            let guard = store.read().expect("read");
            assert!(
                !guard.lease_expiries.iter().any(|(_, id)| *id == p0.id),
                "partition at max_attempts must not be tracked in lease_expiries"
            );
            assert!(
                !guard.lease_expiries.iter().any(|(_, id)| *id == p1.id),
                "completed partition must not be tracked in lease_expiries"
            );
        }

        // After p0's final attempt expires, lease_next_partition must skip p0 and reclaim p2.
        let t3 = t2 + SignedDuration::from_secs(30);
        let reclaimed_p2 = store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: "worker-6".to_owned(),
                    run_id: Some(run.id),
                    lease_ttl_secs: Some(60),
                },
                t3,
            )
            .await
            .expect("reclaim p2")
            .expect("p2 reclaimed");
        assert_eq!(reclaimed_p2.id, p2.id);
        assert_eq!(reclaimed_p2.attempts, 2);
    }

    #[tokio::test]
    async fn partition_indexes_handle_retryable_and_terminal_failures_and_run_aborts() {
        let store = InMemoryStore::new();
        let (op, pipeline) = setup_lineage_test_pipeline(&store, simple_public_table_rules()).await;

        let run1 = store
            .start_run(
                &op,
                pipeline.id,
                StartRunRequest {
                    snapshot_id: None,
                    partition_count: Some(3),
                },
            )
            .await
            .expect("start run1");

        let t0 = Timestamp::now();
        let p0 = store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: "w1".to_owned(),
                    run_id: Some(run1.id),
                    lease_ttl_secs: Some(60),
                },
                t0,
            )
            .await
            .expect("lease p0")
            .expect("p0");
        let p1 = store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: "w2".to_owned(),
                    run_id: Some(run1.id),
                    lease_ttl_secs: Some(60),
                },
                t0,
            )
            .await
            .expect("lease p1")
            .expect("p1");

        // Retryable failure re-indexes p0 into pending sets.
        let failed_retryable = store
            .fail_partition(
                p0.id,
                FailPartitionRequest {
                    worker_id: "w1".to_owned(),
                    error_kind: "io".to_owned(),
                    error_detail: "transient".to_owned(),
                    retryable: true,
                },
            )
            .await
            .expect("retryable fail");
        assert_eq!(failed_retryable.status, PartitionStatus::Pending);

        let re_leased_p0 = store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: "w3".to_owned(),
                    run_id: Some(run1.id),
                    lease_ttl_secs: Some(60),
                },
                t0,
            )
            .await
            .expect("re-lease p0")
            .expect("p0 re-leased");
        assert_eq!(re_leased_p0.id, p0.id);
        assert_eq!(re_leased_p0.attempts, 2);

        // Terminal failure marks run1 Failed and deactivates all its indexes (pending + leased).
        let failed_terminal = store
            .fail_partition(
                p0.id,
                FailPartitionRequest {
                    worker_id: "w3".to_owned(),
                    error_kind: "corrupt".to_owned(),
                    error_detail: "fatal".to_owned(),
                    retryable: false,
                },
            )
            .await
            .expect("terminal fail");
        assert_eq!(failed_terminal.status, PartitionStatus::Failed);
        assert_eq!(
            store.get_run(run1.id).await.expect("get run1").status,
            RunStatus::Failed
        );
        {
            let guard = store.read().expect("read");
            assert!(guard.pending_partitions.is_empty());
            assert!(guard.pending_by_run.is_empty());
            assert!(guard.lease_expiries.is_empty());
        }

        // Late heartbeat on another leased partition of the failed run must NOT re-insert
        // into lease_expiries, and a late retryable failure must NOT re-insert into pending sets.
        store
            .heartbeat_partition(
                p1.id,
                HeartbeatRequest {
                    worker_id: "w2".to_owned(),
                    lease_ttl_secs: Some(60),
                    checkpoint: None,
                },
                t0 + SignedDuration::from_secs(5),
            )
            .await
            .expect("late heartbeat on failed run");
        {
            let guard = store.read().expect("read");
            assert!(guard.lease_expiries.is_empty());
        }

        store
            .fail_partition(
                p1.id,
                FailPartitionRequest {
                    worker_id: "w2".to_owned(),
                    error_kind: "io".to_owned(),
                    error_detail: "late retryable".to_owned(),
                    retryable: true,
                },
            )
            .await
            .expect("late retryable fail on failed run");
        {
            let guard = store.read().expect("read");
            assert!(guard.pending_partitions.is_empty());
            assert!(guard.pending_by_run.is_empty());
            assert!(guard.lease_expiries.is_empty());
        }
        assert!(
            store
                .lease_next_partition(
                    LeasePartitionRequest {
                        worker_id: "w4".to_owned(),
                        run_id: None,
                        lease_ttl_secs: Some(60),
                    },
                    t0 + SignedDuration::from_secs(120),
                )
                .await
                .expect("poll after terminal failure")
                .is_none()
        );

        // Run abort deactivates all indexes, clears leases on non-completed partitions,
        // and preserves completed partitions and run_partitions_for order.
        let run2 = store
            .start_run(
                &op,
                pipeline.id,
                StartRunRequest {
                    snapshot_id: None,
                    partition_count: Some(3),
                },
            )
            .await
            .expect("start run2");
        let q0 = store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: "w1".to_owned(),
                    run_id: Some(run2.id),
                    lease_ttl_secs: Some(60),
                },
                t0,
            )
            .await
            .expect("lease q0")
            .expect("q0");
        store
            .complete_partition(
                q0.id,
                CompletePartitionRequest {
                    worker_id: "w1".to_owned(),
                    write_manifest: crate::models::PartitionWriteManifest {
                        partition_id: q0.partition_id.clone(),
                        rows_in: 1,
                        rows_out: 1,
                        bytes_written: 16,
                        artifact_ids: vec![],
                    },
                    lineage_edges: vec![],
                },
            )
            .await
            .expect("complete q0");
        let q1 = store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: "w2".to_owned(),
                    run_id: Some(run2.id),
                    lease_ttl_secs: Some(60),
                },
                t0,
            )
            .await
            .expect("lease q1")
            .expect("q1");

        let aborted = store
            .abort_run(
                &op,
                run2.id,
                AbortRunRequest {
                    reason: "operator cancelled".to_owned(),
                },
            )
            .await
            .expect("abort run2");
        assert_eq!(aborted.status, RunStatus::Aborted);
        assert_eq!(aborted.partitions.len(), 3);
        let aborted_q0 = aborted
            .partitions
            .iter()
            .find(|p| p.id == q0.id)
            .expect("q0 present");
        assert_eq!(aborted_q0.status, PartitionStatus::Completed);
        let aborted_q1 = aborted
            .partitions
            .iter()
            .find(|p| p.id == q1.id)
            .expect("q1 present");
        assert!(aborted_q1.lease_owner.is_none());
        assert!(aborted_q1.lease_expires_at.is_none());

        {
            let guard = store.read().expect("read");
            assert!(guard.pending_partitions.is_empty());
            assert!(guard.pending_by_run.is_empty());
            assert!(guard.lease_expiries.is_empty());
        }
        assert!(
            store
                .lease_next_partition(
                    LeasePartitionRequest {
                        worker_id: "w3".to_owned(),
                        run_id: None,
                        lease_ttl_secs: Some(60),
                    },
                    t0 + SignedDuration::from_secs(120),
                )
                .await
                .expect("poll after abort")
                .is_none()
        );
    }

    #[tokio::test]
    async fn indexed_partition_operations_benchmark_with_10k_historical_partitions() {
        let store = InMemoryStore::new();
        let (op, pipeline) = setup_lineage_test_pipeline(&store, simple_public_table_rules()).await;

        // Create one real run to obtain a valid policy_version_id and template partition spec.
        let sample_run = store
            .start_run(
                &op,
                pipeline.id,
                StartRunRequest {
                    snapshot_id: None,
                    partition_count: Some(4),
                },
            )
            .await
            .expect("start sample_run");
        let t0 = Timestamp::now();
        for _ in 0..4 {
            let p = store
                .lease_next_partition(
                    LeasePartitionRequest {
                        worker_id: "worker-seed".to_owned(),
                        run_id: Some(sample_run.id),
                        lease_ttl_secs: Some(60),
                    },
                    t0,
                )
                .await
                .expect("lease")
                .expect("partition");
            store
                .complete_partition(
                    p.id,
                    CompletePartitionRequest {
                        worker_id: "worker-seed".to_owned(),
                        write_manifest: crate::models::PartitionWriteManifest {
                            partition_id: p.partition_id,
                            rows_in: 1,
                            rows_out: 1,
                            bytes_written: 16,
                            artifact_ids: vec![],
                        },
                        lineage_edges: vec![],
                    },
                )
                .await
                .expect("complete");
        }
        let committed_sample = store
            .commit_run(
                &op,
                sample_run.id,
                CommitRunRequest {
                    commit_id: "commit-sample".to_owned(),
                    leak_scan_passed: true,
                    fuzzy_pages_measured: 0,
                },
            )
            .await
            .expect("commit sample_run");
        assert_eq!(committed_sample.partitions.len(), 4);

        // Seed 10,240 historical completed partitions across 10 committed runs.
        let template_spec = committed_sample.partitions[0].spec.clone();
        {
            let mut guard = store.write().expect("write");
            for run_idx in 0..10u32 {
                let hist_run_id = Uuid::new_v4();
                let mut by_run = BTreeSet::new();
                for part_idx in 0..1_024u32 {
                    let part_id = Uuid::new_v4();
                    let partition_id = format!("dbo.events:p{part_idx:04}");
                    by_run.insert((partition_id.clone(), part_id));
                    guard.partitions.insert(
                        part_id,
                        RunPartition {
                            id: part_id,
                            run_id: hist_run_id,
                            partition_id,
                            table_schema: "dbo".to_owned(),
                            table_name: "events".to_owned(),
                            spec: template_spec.clone(),
                            status: PartitionStatus::Completed,
                            lease_owner: None,
                            lease_expires_at: None,
                            attempts: 1,
                            max_attempts: DEFAULT_MAX_ATTEMPTS,
                            checkpoint: None,
                            write_manifest: None,
                            error_kind: None,
                            error_detail: None,
                        },
                    );
                }
                guard.partitions_by_run.insert(hist_run_id, by_run);
                guard.insert_run(Run {
                    id: hist_run_id,
                    pipeline_id: Some(pipeline.id),
                    pipeline_name: Some(pipeline.name.clone()),
                    snapshot_id: None,
                    policy_version_id: committed_sample.policy_version_id,
                    status: RunStatus::Committed,
                    read_mode: committed_sample.read_mode,
                    stage_id: Some(format!("stage_hist_{run_idx}")),
                    commit_id: Some(format!("commit_hist_{run_idx}")),
                    key_versions: BTreeMap::new(),
                    rows_in: 1024,
                    rows_out: 1024,
                    bytes_written: 16_384,
                    triggered_by: op.id(),
                    started_at: t0,
                    finished_at: Some(t0),
                    partitions_total: 1024,
                    partitions_completed: 1024,
                    partitions: Vec::new(),
                });
            }
            assert!(guard.partitions.len() >= 10_244);
            assert_eq!(guard.partitions_by_run.len(), 11);
            assert_eq!(
                guard
                    .partitions_by_run
                    .get(&sample_run.id)
                    .map(BTreeSet::len),
                Some(4)
            );
            assert!(guard.pending_partitions.is_empty());
            assert!(guard.pending_by_run.is_empty());
            assert!(guard.lease_expiries.is_empty());
        }

        // Exercise 500 idle lease_next_partition polls with >10,000 historical completed partitions.
        for _ in 0..500 {
            let leased = store
                .lease_next_partition(
                    LeasePartitionRequest {
                        worker_id: "worker-idle".to_owned(),
                        run_id: None,
                        lease_ttl_secs: Some(60),
                    },
                    t0,
                )
                .await
                .expect("idle poll");
            assert!(leased.is_none());
        }

        // Exercise 200 get_run calls on the 4-partition run alongside >10,000 historical partitions.
        for _ in 0..200 {
            let fetched = store.get_run(sample_run.id).await.expect("get_run");
            assert_eq!(fetched.partitions.len(), 4);
        }

        // Re-verify active index cardinality invariants remain O(1) / empty after repeated polls.
        {
            let guard = store.read().expect("read");
            assert_eq!(guard.partitions_by_run.len(), 11);
            assert_eq!(
                guard
                    .partitions_by_run
                    .get(&sample_run.id)
                    .map(BTreeSet::len),
                Some(4)
            );
            assert!(guard.pending_partitions.is_empty());
            assert!(guard.pending_by_run.is_empty());
            assert!(guard.lease_expiries.is_empty());
        }
    }

    fn mk_catalog_table(
        schema_name: &str,
        table_name: &str,
        columns: Vec<(Uuid, &str, Option<&str>)>,
    ) -> CatalogTableDto {
        use crate::models::CatalogColumnDto;

        CatalogTableDto {
            id: Uuid::new_v4(),
            schema_name: schema_name.to_owned(),
            table_name: table_name.to_owned(),
            primary_key: Vec::new(),
            estimated_rows: Some(100),
            estimated_bytes: Some(4096),
            description: None,
            columns: columns
                .into_iter()
                .enumerate()
                .map(|(idx, (id, name, label))| CatalogColumnDto {
                    id,
                    ordinal: u32::try_from(idx).unwrap_or(u32::MAX),
                    name: name.to_owned(),
                    native_type: "nvarchar(64)".to_owned(),
                    logical_type: "string".to_owned(),
                    nullable: true,
                    is_primary_key: false,
                    unsupported_reason: None,
                    classification_label: label.map(str::to_owned),
                    description: None,
                })
                .collect(),
            foreign_keys: Vec::new(),
        }
    }

    #[tokio::test]
    async fn classification_index_respects_snapshot_precedence_unclassified_newer_and_older_reviews()
     {
        use crate::models::{CompleteDiscoveryJobRequest, ReportedClassificationSuggestion};

        let store = InMemoryStore::new();
        let reviewer =
            mk_fast_user(&store, "reviewer", vec![Role::DataSteward, Role::Operator]).await;
        let conn = store
            .create_connection(
                &reviewer,
                CreateConnectionRequest {
                    name: "conn-precedence".to_owned(),
                    kind: "mssql-bak".to_owned(),
                    config: json!({"bucket": "synthetic-bucket"}),
                    secret_id: None,
                },
            )
            .await
            .expect("create connection");

        let t0 = Timestamp::from_second(1_700_000_000).expect("t0");
        let t1 = Timestamp::from_second(1_700_000_100).expect("t1");
        let t2 = Timestamp::from_second(1_700_000_200).expect("t2");

        let col_snap0 = Uuid::new_v4();
        let col_snap1 = Uuid::new_v4();
        let col_snap2 = Uuid::new_v4();

        let snap0 = SourceSnapshot {
            id: Uuid::from_u128(10),
            connection_id: conn.id,
            snapshot_key: "snap-0.bak".to_owned(),
            database_name: Some("clinical_synth".to_owned()),
            backup_lsn: None,
            content_hash: None,
            discovered_at: t0,
        };
        let snap1 = SourceSnapshot {
            id: Uuid::from_u128(20),
            connection_id: conn.id,
            snapshot_key: "snap-1.bak".to_owned(),
            database_name: Some("clinical_synth".to_owned()),
            backup_lsn: None,
            content_hash: None,
            discovered_at: t1,
        };
        let snap2 = SourceSnapshot {
            id: Uuid::from_u128(30),
            connection_id: conn.id,
            snapshot_key: "snap-2.bak".to_owned(),
            database_name: Some("clinical_synth".to_owned()),
            backup_lsn: None,
            content_hash: None,
            discovered_at: t2,
        };

        // Insert snap0 (Public) -> snap1 (PhiDirect) -> snap2 (unclassified).
        {
            let mut guard = store.write().expect("write");
            let tables0 = vec![mk_catalog_table(
                "dbo",
                "patients",
                vec![(col_snap0, "ssn", Some("public"))],
            )];
            guard.insert_snapshot(snap0.clone());
            guard.index_snapshot_catalog(&snap0, &tables0);
            guard.catalog_tables.insert(snap0.id, Arc::new(tables0));

            assert_eq!(
                guard.latest_classification_for_column_name(conn.id, "dbo", "patients", "ssn"),
                Some(ClassificationLabel::Public)
            );

            let tables1 = vec![mk_catalog_table(
                "dbo",
                "patients",
                vec![(col_snap1, "ssn", Some("phi.direct"))],
            )];
            guard.insert_snapshot(snap1.clone());
            guard.index_snapshot_catalog(&snap1, &tables1);
            guard.catalog_tables.insert(snap1.id, Arc::new(tables1));

            assert_eq!(
                guard.latest_classification_for_column_name(conn.id, "dbo", "patients", "ssn"),
                Some(ClassificationLabel::PhiDirect)
            );

            // Newer snapshot leaves `ssn` unclassified: must retain snap1's PhiDirect label.
            let tables2 = vec![mk_catalog_table(
                "dbo",
                "patients",
                vec![(col_snap2, "ssn", None)],
            )];
            guard.insert_snapshot(snap2.clone());
            guard.index_snapshot_catalog(&snap2, &tables2);
            guard.catalog_tables.insert(snap2.id, Arc::new(tables2));

            assert_eq!(
                guard.latest_classification_for_column_name(conn.id, "dbo", "patients", "ssn"),
                Some(ClassificationLabel::PhiDirect)
            );
        }

        // Reviewing an older snapshot (snap0) must NOT overwrite newer snap1's label.
        let older_sug = store
            .register_classification_suggestion(NewClassificationSuggestion {
                snapshot_id: snap0.id,
                column_id: col_snap0,
                table_ref: "dbo.patients".to_owned(),
                column_name: "ssn".to_owned(),
                suggested_label: ClassificationLabel::Confidential,
                detector: "heuristic".to_owned(),
                score: 0.9,
                match_rate: None,
                masked_samples: Vec::new(),
                unmasked_samples: Sensitive::new(Zeroizing::new(Vec::new())),
            })
            .await
            .expect("register older suggestion");
        store
            .review_classification(
                &reviewer,
                older_sug.id,
                ReviewClassificationRequest {
                    decision: ReviewDecision::Override,
                    label: Some(ClassificationLabel::Public),
                    rationale: Some("older snapshot review".to_owned()),
                },
            )
            .await
            .expect("review older snapshot");
        {
            let guard = store.read().expect("read");
            assert_eq!(
                guard.latest_classification_for_column_name(conn.id, "dbo", "patients", "ssn"),
                Some(ClassificationLabel::PhiDirect)
            );
        }

        // Reviewing the newest snapshot (snap2) DOES update the latest label, and a second review
        // on the same snapshot overwrites it via `>=`.
        let newest_sug = store
            .register_classification_suggestion(NewClassificationSuggestion {
                snapshot_id: snap2.id,
                column_id: col_snap2,
                table_ref: "dbo.patients".to_owned(),
                column_name: "ssn".to_owned(),
                suggested_label: ClassificationLabel::Secret,
                detector: "heuristic".to_owned(),
                score: 0.99,
                match_rate: None,
                masked_samples: Vec::new(),
                unmasked_samples: Sensitive::new(Zeroizing::new(Vec::new())),
            })
            .await
            .expect("register newest suggestion");
        store
            .review_classification(
                &reviewer,
                newest_sug.id,
                ReviewClassificationRequest {
                    decision: ReviewDecision::Accept,
                    label: None,
                    rationale: Some("promote to secret".to_owned()),
                },
            )
            .await
            .expect("accept newest");
        {
            let guard = store.read().expect("read");
            assert_eq!(
                guard.latest_classification_for_column_name(conn.id, "dbo", "patients", "ssn"),
                Some(ClassificationLabel::Secret)
            );
        }
        store
            .review_classification(
                &reviewer,
                newest_sug.id,
                ReviewClassificationRequest {
                    decision: ReviewDecision::Override,
                    label: Some(ClassificationLabel::Pii),
                    rationale: Some("override on same snapshot".to_owned()),
                },
            )
            .await
            .expect("override newest");
        {
            let guard = store.read().expect("read");
            assert_eq!(
                guard.latest_classification_for_column_name(conn.id, "dbo", "patients", "ssn"),
                Some(ClassificationLabel::Pii)
            );
        }

        // A suggestion whose column_id is absent from catalog_tables must be ignored by the index.
        let orphan_col = Uuid::new_v4();
        let orphan_sug = store
            .register_classification_suggestion(NewClassificationSuggestion {
                snapshot_id: snap2.id,
                column_id: orphan_col,
                table_ref: "dbo.patients".to_owned(),
                column_name: "ghost_col".to_owned(),
                suggested_label: ClassificationLabel::Secret,
                detector: "heuristic".to_owned(),
                score: 0.5,
                match_rate: None,
                masked_samples: Vec::new(),
                unmasked_samples: Sensitive::new(Zeroizing::new(Vec::new())),
            })
            .await
            .expect("register orphan suggestion");
        store
            .review_classification(
                &reviewer,
                orphan_sug.id,
                ReviewClassificationRequest {
                    decision: ReviewDecision::Accept,
                    label: None,
                    rationale: None,
                },
            )
            .await
            .expect("review orphan suggestion");
        {
            let guard = store.read().expect("read");
            assert_eq!(
                guard.latest_classification_for_column_name(
                    conn.id,
                    "dbo",
                    "patients",
                    "ghost_col"
                ),
                None
            );
        }

        // complete_discovery_job must also index the newly discovered snapshot's tables & columns.
        let job = store
            .enqueue_discovery_job(&reviewer, conn.id)
            .await
            .expect("enqueue discovery");
        let leased = store
            .lease_next_discovery_job(
                LeaseDiscoveryJobRequest {
                    worker_id: "worker-disc".to_owned(),
                    lease_ttl_secs: Some(60),
                },
                Timestamp::now(),
            )
            .await
            .expect("lease discovery")
            .expect("leased job");
        assert_eq!(leased.job.id, job.id);

        let col_disc = Uuid::new_v4();
        store
            .complete_discovery_job(
                &reviewer,
                job.id,
                CompleteDiscoveryJobRequest {
                    worker_id: "worker-disc".to_owned(),
                    snapshot_key: "snap-discovery.bak".to_owned(),
                    database_name: Some("clinical_synth".to_owned()),
                    backup_lsn: None,
                    tables: vec![mk_catalog_table(
                        "dbo",
                        "patients",
                        vec![(col_disc, "notes", Some("free_text_possible_phi"))],
                    )],
                    suggestions: vec![ReportedClassificationSuggestion {
                        table_ref: "dbo.patients".to_owned(),
                        column_name: "notes".to_owned(),
                        suggested_label: ClassificationLabel::FreeTextPossiblePhi,
                        detector: "name".to_owned(),
                        score: 0.85,
                        match_rate: None,
                        masked_samples: Vec::new(),
                    }],
                },
            )
            .await
            .expect("complete discovery job");
        {
            let guard = store.read().expect("read");
            assert_eq!(
                guard.latest_classification_for_column_name(conn.id, "dbo", "patients", "notes"),
                Some(ClassificationLabel::FreeTextPossiblePhi)
            );
        }
    }

    fn mk_single_col_policy_def(
        schema_name: &str,
        table_name: &str,
        column: &str,
        classification: Option<ClassificationLabel>,
        action: ColumnAction,
    ) -> crate::models::PolicyDefinition {
        use crate::models::{PolicyColumnRule, PolicyDefinition, PolicyTableRule};

        PolicyDefinition {
            subsetting: None,
            tables: vec![PolicyTableRule {
                mode: crate::models::TableMode::DeIdentify,
                schema_name: schema_name.to_owned(),
                table_name: table_name.to_owned(),
                entity_type: None,
                entity_key_column: None,
                columns: vec![PolicyColumnRule {
                    column: column.to_owned(),
                    classification,
                    action,
                    entity_type: None,
                    key_name: None,
                    transform_params: None,
                    preset_id: None,
                }],
                rows: Vec::new(),
            }],
        }
    }

    #[tokio::test]
    async fn policy_version_create_and_approve_bypass_prod_and_enforce_lower_env_conflicts() {
        let store = InMemoryStore::new();
        let author = mk_fast_user(&store, "author", vec![Role::DataSteward, Role::Operator]).await;
        let approver = mk_fast_user(&store, "approver", vec![Role::Approver]).await;

        let conn = store
            .create_connection(
                &author,
                CreateConnectionRequest {
                    name: "conn-policy-val".to_owned(),
                    kind: "mssql-bak".to_owned(),
                    config: json!({"bucket": "synthetic-bucket"}),
                    secret_id: None,
                },
            )
            .await
            .expect("create connection");
        let sink = store
            .create_sink(
                &author,
                CreateSinkRequest {
                    name: "sink-policy-val".to_owned(),
                    kind: "iceberg".to_owned(),
                    object_store_url: Some("s3://synthetic-lake/warehouse".to_owned()),
                    config: json!({}),
                    secret_id: None,
                },
            )
            .await
            .expect("create sink");

        let ssn_col = Uuid::new_v4();
        let city_col = Uuid::new_v4();
        let snap = store
            .register_snapshot(
                conn.id,
                "snap-v1.bak".to_owned(),
                Some("clinical_synth".to_owned()),
                None,
                vec![mk_catalog_table(
                    "dbo",
                    "patients",
                    vec![
                        (ssn_col, "ssn", Some("phi.direct")),
                        (city_col, "city", Some("public")),
                    ],
                )],
            )
            .await
            .expect("register snapshot");

        // ProdAnalytics policy allows unclassified Keep even when catalog has phi.direct.
        let prod_policy = store
            .create_policy(
                &author,
                CreatePolicyRequest {
                    name: "prod-analytics-policy".to_owned(),
                    description: String::new(),
                    connection_id: conn.id,
                    sink_id: sink.id,
                    environment: PolicyEnvironment::ProdAnalytics,
                    target_mode: TargetMode::Lake,
                },
            )
            .await
            .expect("create prod policy");
        let prod_def = mk_single_col_policy_def("dbo", "patients", "ssn", None, ColumnAction::Keep);
        let prod_v1 = store
            .create_policy_version(
                &author,
                prod_policy.id,
                CreatePolicyVersionRequest {
                    definition: prod_def,
                },
            )
            .await
            .expect("create prod v1");
        store
            .submit_policy_version(&author, prod_policy.id, prod_v1.version)
            .await
            .expect("submit prod v1");
        let prod_approved = store
            .approve_policy_version(
                &approver,
                prod_policy.id,
                prod_v1.version,
                ApprovalDecisionRequest {
                    comment: String::new(),
                },
            )
            .await
            .expect("approve prod v1");
        assert_eq!(
            prod_approved.policy_version.state,
            PolicyVersionState::Approved
        );

        // LowerEnv policy rejects conflicting classification on create_policy_version.
        let lower_policy = store
            .create_policy(
                &author,
                CreatePolicyRequest {
                    name: "lower-env-policy".to_owned(),
                    description: String::new(),
                    connection_id: conn.id,
                    sink_id: sink.id,
                    environment: PolicyEnvironment::LowerEnv,
                    target_mode: TargetMode::Lake,
                },
            )
            .await
            .expect("create lower policy");
        let conflicting_def = mk_single_col_policy_def(
            "dbo",
            "patients",
            "ssn",
            Some(ClassificationLabel::Public),
            ColumnAction::Keep,
        );
        let err = store
            .create_policy_version(
                &author,
                lower_policy.id,
                CreatePolicyVersionRequest {
                    definition: conflicting_def,
                },
            )
            .await
            .expect_err("lower-env conflict must be rejected");
        assert!(matches!(err, ServerError::Validation(_)));

        // LowerEnv policy valid at draft creation is re-validated on approve_policy_version:
        // if `city` is reclassified to `phi.direct` before approval, approval must fail.
        let city_keep_def =
            mk_single_col_policy_def("dbo", "patients", "city", None, ColumnAction::Keep);
        let lower_v1 = store
            .create_policy_version(
                &author,
                lower_policy.id,
                CreatePolicyVersionRequest {
                    definition: city_keep_def,
                },
            )
            .await
            .expect("create lower v1 while city is public");
        store
            .submit_policy_version(&author, lower_policy.id, lower_v1.version)
            .await
            .expect("submit lower v1");

        let city_sug = store
            .register_classification_suggestion(NewClassificationSuggestion {
                snapshot_id: snap.id,
                column_id: city_col,
                table_ref: "dbo.patients".to_owned(),
                column_name: "city".to_owned(),
                suggested_label: ClassificationLabel::PhiDirect,
                detector: "review".to_owned(),
                score: 1.0,
                match_rate: None,
                masked_samples: Vec::new(),
                unmasked_samples: Sensitive::new(Zeroizing::new(Vec::new())),
            })
            .await
            .expect("register city suggestion");
        store
            .review_classification(
                &author,
                city_sug.id,
                ReviewClassificationRequest {
                    decision: ReviewDecision::Accept,
                    label: None,
                    rationale: Some("city reclassified as phi.direct".to_owned()),
                },
            )
            .await
            .expect("reclassify city");

        let approve_err = store
            .approve_policy_version(
                &approver,
                lower_policy.id,
                lower_v1.version,
                ApprovalDecisionRequest {
                    comment: String::new(),
                },
            )
            .await
            .expect_err("approval must reject keep after phi.direct reclassification");
        assert!(matches!(approve_err, ServerError::Validation(_)));

        // LowerEnv policy with compliant Tokenize action succeeds on create and approve.
        let safe_def =
            mk_single_col_policy_def("dbo", "patients", "ssn", None, ColumnAction::Tokenize);
        let lower_v2 = store
            .create_policy_version(
                &author,
                lower_policy.id,
                CreatePolicyVersionRequest {
                    definition: safe_def,
                },
            )
            .await
            .expect("create compliant lower v2");
        store
            .submit_policy_version(&author, lower_policy.id, lower_v2.version)
            .await
            .expect("submit lower v2");
        let lower_approved = store
            .approve_policy_version(
                &approver,
                lower_policy.id,
                lower_v2.version,
                ApprovalDecisionRequest {
                    comment: String::new(),
                },
            )
            .await
            .expect("approve compliant lower v2");
        assert_eq!(
            lower_approved.policy_version.state,
            PolicyVersionState::Approved
        );
    }

    #[tokio::test]
    async fn classification_index_scales_across_large_snapshot_history() {
        let store = InMemoryStore::new();
        let author = mk_fast_user(
            &store,
            "scale-author",
            vec![Role::DataSteward, Role::Operator],
        )
        .await;
        let approver = mk_fast_user(&store, "scale-approver", vec![Role::Approver]).await;

        let conn = store
            .create_connection(
                &author,
                CreateConnectionRequest {
                    name: "conn-large-history".to_owned(),
                    kind: "mssql-bak".to_owned(),
                    config: json!({"bucket": "synthetic-bucket"}),
                    secret_id: None,
                },
            )
            .await
            .expect("create connection");
        let sink = store
            .create_sink(
                &author,
                CreateSinkRequest {
                    name: "sink-large-history".to_owned(),
                    kind: "iceberg".to_owned(),
                    object_store_url: Some("s3://synthetic-lake/warehouse".to_owned()),
                    config: json!({}),
                    secret_id: None,
                },
            )
            .await
            .expect("create sink");

        const SNAPSHOT_COUNT: usize = 500;
        const COLS_PER_SNAPSHOT: usize = 20;
        let base_ts = 1_700_000_000i64;
        {
            let mut guard = store.write().expect("write");
            for snap_idx in 0..SNAPSHOT_COUNT {
                let snap = SourceSnapshot {
                    id: Uuid::from_u128(1_000 + snap_idx as u128),
                    connection_id: conn.id,
                    snapshot_key: format!("hist-{snap_idx:04}.bak"),
                    database_name: Some("clinical_synth".to_owned()),
                    backup_lsn: None,
                    content_hash: None,
                    discovered_at: Timestamp::from_second(base_ts + snap_idx as i64)
                        .expect("timestamp"),
                };
                let label = if snap_idx + 1 == SNAPSHOT_COUNT {
                    Some("phi.direct")
                } else {
                    Some("public")
                };
                let cols: Vec<(Uuid, String, Option<&str>)> = (0..COLS_PER_SNAPSHOT)
                    .map(|col_idx| {
                        let col_label = if col_idx == 0 { label } else { Some("public") };
                        (Uuid::new_v4(), format!("col_{col_idx:02}"), col_label)
                    })
                    .collect();
                let table = mk_catalog_table(
                    "dbo",
                    "patients",
                    cols.iter()
                        .map(|(id, name, lbl)| (*id, name.as_str(), *lbl))
                        .collect(),
                );
                let tables = vec![table];
                guard.insert_snapshot(snap.clone());
                guard.index_snapshot_catalog(&snap, &tables);
                guard.catalog_tables.insert(snap.id, Arc::new(tables));
            }

            assert_eq!(guard.snapshots.len(), SNAPSHOT_COUNT);
            assert_eq!(
                guard.column_locations.len(),
                SNAPSHOT_COUNT * COLS_PER_SNAPSHOT
            );
            // Index cardinality is bounded by unique column names, not historical snapshot count.
            let indexed_cols = guard
                .latest_classifications_by_connection
                .get(&conn.id)
                .and_then(|schemas| schemas.get("dbo"))
                .and_then(|tables| tables.get("patients"))
                .map(BTreeMap::len);
            assert_eq!(indexed_cols, Some(COLS_PER_SNAPSHOT));
            assert_eq!(
                guard.latest_classification_for_column_name(conn.id, "dbo", "patients", "col_00"),
                Some(ClassificationLabel::PhiDirect)
            );
        }

        let lower_policy = store
            .create_policy(
                &author,
                CreatePolicyRequest {
                    name: "scale-lower-policy".to_owned(),
                    description: String::new(),
                    connection_id: conn.id,
                    sink_id: sink.id,
                    environment: PolicyEnvironment::LowerEnv,
                    target_mode: TargetMode::Lake,
                },
            )
            .await
            .expect("create lower policy");
        let prod_policy = store
            .create_policy(
                &author,
                CreatePolicyRequest {
                    name: "scale-prod-policy".to_owned(),
                    description: String::new(),
                    connection_id: conn.id,
                    sink_id: sink.id,
                    environment: PolicyEnvironment::ProdAnalytics,
                    target_mode: TargetMode::Lake,
                },
            )
            .await
            .expect("create prod policy");

        let safe_lower_def =
            mk_single_col_policy_def("dbo", "patients", "col_00", None, ColumnAction::Tokenize);
        let prod_def =
            mk_single_col_policy_def("dbo", "patients", "col_00", None, ColumnAction::Keep);

        for _ in 0..25 {
            let lv = store
                .create_policy_version(
                    &author,
                    lower_policy.id,
                    CreatePolicyVersionRequest {
                        definition: safe_lower_def.clone(),
                    },
                )
                .await
                .expect("create lower version");
            store
                .submit_policy_version(&author, lower_policy.id, lv.version)
                .await
                .expect("submit lower version");
            store
                .approve_policy_version(
                    &approver,
                    lower_policy.id,
                    lv.version,
                    ApprovalDecisionRequest {
                        comment: String::new(),
                    },
                )
                .await
                .expect("approve lower version");

            let pv = store
                .create_policy_version(
                    &author,
                    prod_policy.id,
                    CreatePolicyVersionRequest {
                        definition: prod_def.clone(),
                    },
                )
                .await
                .expect("create prod version");
            store
                .submit_policy_version(&author, prod_policy.id, pv.version)
                .await
                .expect("submit prod version");
            store
                .approve_policy_version(
                    &approver,
                    prod_policy.id,
                    pv.version,
                    ApprovalDecisionRequest {
                        comment: String::new(),
                    },
                )
                .await
                .expect("approve prod version");
        }
    }

    #[tokio::test]
    async fn list_runs_include_partitions_false_skips_hydration_and_tracks_counts_idempotently() {
        let store = InMemoryStore::new();
        let (op, pipeline) = setup_lineage_test_pipeline(&store, simple_public_table_rules()).await;

        let started = store
            .start_run(
                &op,
                pipeline.id,
                StartRunRequest {
                    snapshot_id: None,
                    partition_count: Some(3),
                },
            )
            .await
            .expect("start_run");
        assert_eq!(started.partitions.len(), 3);
        assert_eq!(started.partitions_total, 3);
        assert_eq!(started.partitions_completed, 0);

        // Lease and complete one partition, then send an idempotent retry of the same completion.
        let leased = store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: "worker-counts".to_owned(),
                    run_id: Some(started.id),
                    lease_ttl_secs: Some(60),
                },
                Timestamp::now(),
            )
            .await
            .expect("lease_next_partition")
            .expect("leased partition");
        let manifest = crate::models::PartitionWriteManifest {
            partition_id: leased.partition_id.clone(),
            rows_in: 100,
            rows_out: 95,
            bytes_written: 2_048,
            artifact_ids: vec!["art-1".to_owned()],
        };
        let complete_req = CompletePartitionRequest {
            worker_id: "worker-counts".to_owned(),
            write_manifest: manifest,
            lineage_edges: Vec::new(),
        };
        store
            .complete_partition(leased.id, complete_req.clone())
            .await
            .expect("first complete_partition");
        store
            .complete_partition(leased.id, complete_req)
            .await
            .expect("idempotent retry complete_partition");

        // include_partitions = false returns empty partitions with accurate counts.
        let slim = store
            .list_runs(RunListParams {
                pipeline_id: Some(pipeline.id),
                include_partitions: Some(false),
                ..Default::default()
            })
            .await
            .expect("list_runs include_partitions=false");
        assert_eq!(slim.runs.len(), 1);
        assert_eq!(slim.total, 1);
        assert!(!slim.has_more);
        assert!(slim.runs[0].partitions.is_empty());
        assert_eq!(slim.runs[0].partitions_total, 3);
        assert_eq!(slim.runs[0].partitions_completed, 1);

        // Default (None) and Some(true) hydrate partitions and return matching counts.
        for flag in [None, Some(true)] {
            let full = store
                .list_runs(RunListParams {
                    pipeline_id: Some(pipeline.id),
                    include_partitions: flag,
                    ..Default::default()
                })
                .await
                .expect("list_runs full");
            assert_eq!(full.runs.len(), 1);
            assert_eq!(full.total, 1);
            assert!(!full.has_more);
            assert_eq!(full.runs[0].partitions.len(), 3);
            assert_eq!(full.runs[0].partitions_total, 3);
            assert_eq!(full.runs[0].partitions_completed, 1);
        }

        // get_run still hydrates full partitions with matching counts.
        let detail = store.get_run(started.id).await.expect("get_run");
        assert_eq!(detail.partitions.len(), 3);
        assert_eq!(detail.partitions_total, 3);
        assert_eq!(detail.partitions_completed, 1);
    }

    #[tokio::test]
    async fn bulk_schedule_rejects_resuming_pipeline_bound_to_archived_policy() {
        let store = InMemoryStore::new();
        let (op, pipeline) = setup_lineage_test_pipeline(&store, simple_public_table_rules()).await;

        store
            .update_pipeline_schedule(
                &op,
                pipeline.id,
                UpdatePipelineScheduleRequest {
                    schedule_cron: Some(Some("0 2 * * *".to_owned())),
                    schedule_timezone: None,
                    schedule_enabled: Some(false),
                    failure_warning_count: None,
                    failure_warning_window_hours: None,
                    failure_auto_disable_count: None,
                    failure_auto_disable_window_hours: None,
                },
            )
            .await
            .expect("set paused schedule");

        // Simulate a pipeline whose bound policy is archived (e.g. imported/migrated state).
        {
            let mut guard = store.write().expect("write");
            let policy = guard.policies.get_mut(&pipeline.policy_id).expect("policy");
            policy.archived_at = Some(Timestamp::now());
        }

        let res = store
            .bulk_update_pipeline_schedule(
                &op,
                BulkPipelineScheduleRequest {
                    pipeline_ids: vec![pipeline.id],
                    schedule_enabled: true,
                },
            )
            .await
            .expect("bulk_update_pipeline_schedule");
        assert!(res.updated.is_empty());
        assert!(res.skipped.is_empty());
        assert_eq!(res.errors.len(), 1);
        assert_eq!(res.errors[0].pipeline_id, pipeline.id);
        assert_eq!(res.errors[0].code, "conflict");
        assert!(res.errors[0].message.contains("archived policy"));
    }

    #[tokio::test]
    async fn list_runs_strips_stale_partitions_and_matches_ordering_and_filters() {
        let store = InMemoryStore::new();
        let (op, pipeline_a) =
            setup_lineage_test_pipeline(&store, simple_public_table_rules()).await;

        // 1. start_run returns populated partitions, while StoreInner.runs stores empty partitions.
        let started_a = store
            .start_run(
                &op,
                pipeline_a.id,
                StartRunRequest {
                    snapshot_id: None,
                    partition_count: Some(3),
                },
            )
            .await
            .expect("start_run a");
        assert_eq!(started_a.partitions.len(), 3);
        {
            let guard = store.read().expect("read");
            let stored = guard.runs.get(&started_a.id).expect("stored run a");
            assert!(
                stored.partitions.is_empty(),
                "StoreInner.runs must store empty partitions after start_run"
            );
            assert!(
                guard
                    .runs_by_started_at
                    .contains(&(started_a.started_at, started_a.id))
            );
            assert!(
                guard
                    .runs_by_pipeline
                    .get(&pipeline_a.id)
                    .is_some_and(|set| set.contains(&(started_a.started_at, started_a.id)))
            );
        }

        // Complete all partitions of started_a and commit; verify get_run and commit_run hydrate.
        let t0 = Timestamp::now();
        for _ in 0..3 {
            let leased = store
                .lease_next_partition(
                    LeasePartitionRequest {
                        worker_id: "worker-test".to_owned(),
                        run_id: Some(started_a.id),
                        lease_ttl_secs: Some(60),
                    },
                    t0,
                )
                .await
                .expect("lease")
                .expect("partition");
            store
                .complete_partition(
                    leased.id,
                    CompletePartitionRequest {
                        worker_id: "worker-test".to_owned(),
                        write_manifest: crate::models::PartitionWriteManifest {
                            partition_id: leased.partition_id,
                            rows_in: 10,
                            rows_out: 10,
                            bytes_written: 64,
                            artifact_ids: vec![],
                        },
                        lineage_edges: vec![],
                    },
                )
                .await
                .expect("complete");
        }
        let fetched_before_commit = store.get_run(started_a.id).await.expect("get_run");
        assert_eq!(fetched_before_commit.partitions.len(), 3);
        assert!(
            fetched_before_commit
                .partitions
                .iter()
                .all(|p| p.status == PartitionStatus::Completed)
        );
        let committed = store
            .commit_run(
                &op,
                started_a.id,
                CommitRunRequest {
                    commit_id: "commit-a".to_owned(),
                    leak_scan_passed: true,
                    fuzzy_pages_measured: 0,
                },
            )
            .await
            .expect("commit_run");
        assert_eq!(committed.partitions.len(), 3);
        assert!(
            committed
                .partitions
                .iter()
                .all(|p| p.status == PartitionStatus::Completed)
        );

        // Start a second run and abort it; verify abort_run hydrates partitions.
        let started_abort = store
            .start_run(
                &op,
                pipeline_a.id,
                StartRunRequest {
                    snapshot_id: None,
                    partition_count: Some(2),
                },
            )
            .await
            .expect("start_run abort");
        let aborted = store
            .abort_run(
                &op,
                started_abort.id,
                AbortRunRequest {
                    reason: "operator cancelled".to_owned(),
                },
            )
            .await
            .expect("abort_run");
        assert_eq!(aborted.partitions.len(), 2);
        assert_eq!(aborted.status, RunStatus::Aborted);

        // 2. Seed additional runs across two pipelines, multiple statuses, and tied timestamps.
        let pipeline_b = Uuid::new_v4();
        let unknown_pipeline = Uuid::new_v4();
        let tied_ts = t0 + SignedDuration::from_secs(100);
        let earlier_ts = t0 - SignedDuration::from_secs(100);
        let latest_ts = t0 + SignedDuration::from_secs(200);
        let template_spec = committed.partitions[0].spec.clone();

        let seeded_specs = [
            (
                Uuid::from_u128(0x1001),
                pipeline_a.id,
                RunStatus::Running,
                tied_ts,
            ),
            (
                Uuid::from_u128(0x1005),
                pipeline_a.id,
                RunStatus::Committed,
                tied_ts,
            ),
            (
                Uuid::from_u128(0x1003),
                pipeline_b,
                RunStatus::Running,
                tied_ts,
            ),
            (
                Uuid::from_u128(0x1004),
                pipeline_b,
                RunStatus::Committed,
                earlier_ts,
            ),
            (
                Uuid::from_u128(0x1002),
                pipeline_b,
                RunStatus::Failed,
                latest_ts,
            ),
        ];

        {
            let mut guard = store.write().expect("write");
            for (run_id, pipe_id, status, ts) in seeded_specs {
                let part_id = Uuid::new_v4();
                let part = RunPartition {
                    id: part_id,
                    run_id,
                    partition_id: "dbo.events:p0000".to_owned(),
                    table_schema: "dbo".to_owned(),
                    table_name: "events".to_owned(),
                    spec: template_spec.clone(),
                    status: PartitionStatus::Completed,
                    lease_owner: None,
                    lease_expires_at: None,
                    attempts: 1,
                    max_attempts: DEFAULT_MAX_ATTEMPTS,
                    checkpoint: None,
                    write_manifest: None,
                    error_kind: None,
                    error_detail: None,
                };
                guard.partitions.insert(part_id, part.clone());
                guard
                    .partitions_by_run
                    .entry(run_id)
                    .or_default()
                    .insert((part.partition_id.clone(), part_id));

                // Deliberately pass non-empty partitions into insert_run to confirm stripping.
                guard.insert_run(Run {
                    id: run_id,
                    pipeline_id: Some(pipe_id),
                    pipeline_name: Some(pipeline_a.name.clone()),
                    snapshot_id: None,
                    policy_version_id: committed.policy_version_id,
                    status,
                    read_mode: committed.read_mode,
                    stage_id: Some(format!("stage_{run_id}")),
                    commit_id: None,
                    key_versions: BTreeMap::new(),
                    rows_in: 1,
                    rows_out: 1,
                    bytes_written: 16,
                    triggered_by: op.id(),
                    started_at: ts,
                    finished_at: None,
                    partitions_total: 1,
                    partitions_completed: 1,
                    partitions: vec![part],
                });
            }
            assert!(
                guard.runs.values().all(|r| r.partitions.is_empty()),
                "all runs in StoreInner.runs must have empty partitions"
            );
        }

        // Reference implementation matching the original sort/filter semantics.
        let reference_ids = |pipeline_id: Option<Uuid>,
                             status: Option<RunStatus>,
                             limit: usize,
                             offset: usize|
         -> Vec<Uuid> {
            let guard = store.read().expect("read");
            let mut matching: Vec<&Run> = guard
                .runs
                .values()
                .filter(|r| pipeline_id.is_none_or(|pid| r.pipeline_id == Some(pid)))
                .filter(|r| status.is_none_or(|st| r.status == st))
                .collect();
            matching.sort_by(|a, b| {
                b.started_at
                    .cmp(&a.started_at)
                    .then_with(|| b.id.cmp(&a.id))
            });
            matching
                .into_iter()
                .skip(offset)
                .take(limit)
                .map(|r| r.id)
                .collect()
        };

        let pipeline_filters = [
            None,
            Some(pipeline_a.id),
            Some(pipeline_b),
            Some(unknown_pipeline),
        ];
        let status_filters = [
            None,
            Some(RunStatus::Planned),
            Some(RunStatus::Running),
            Some(RunStatus::Committed),
            Some(RunStatus::Aborted),
            Some(RunStatus::Failed),
        ];
        let page_params = [(1, 0), (2, 0), (2, 1), (3, 2), (50, 0), (10, 100)];

        for pipeline_id in pipeline_filters {
            for status in status_filters {
                for (limit, offset) in page_params {
                    let expected = reference_ids(pipeline_id, status, limit, offset);
                    let actual = store
                        .list_runs(RunListParams {
                            pipeline_id,
                            status,
                            limit: Some(limit),
                            offset: Some(offset),
                            include_partitions: None,
                            ..Default::default()
                        })
                        .await
                        .expect("list_runs");
                    let actual_ids: Vec<Uuid> = actual.runs.iter().map(|r| r.id).collect();
                    assert_eq!(
                        actual_ids, expected,
                        "mismatch for pipeline_id={pipeline_id:?}, status={status:?}, limit={limit}, offset={offset}"
                    );
                    for run in &actual.runs {
                        assert!(
                            !run.partitions.is_empty(),
                            "returned page run {} must have hydrated partitions",
                            run.id
                        );
                    }
                }
            }
        }

        // Explicitly verify tie-breaking order (id DESC) for the three runs sharing `tied_ts`.
        let all_runs = store
            .list_runs(RunListParams {
                limit: Some(50),
                offset: Some(0),
                ..Default::default()
            })
            .await
            .expect("list all");
        let tied_ids: Vec<Uuid> = all_runs
            .runs
            .iter()
            .filter(|r| r.started_at == tied_ts)
            .map(|r| r.id)
            .collect();
        assert_eq!(
            tied_ids,
            vec![
                Uuid::from_u128(0x1005),
                Uuid::from_u128(0x1003),
                Uuid::from_u128(0x1001),
            ],
            "runs with equal started_at must tie-break by id DESC"
        );
    }

    #[tokio::test]
    async fn list_runs_large_history_with_1024_partitions_hydrates_only_requested_page() {
        let store = InMemoryStore::new();
        let (op, pipeline) = setup_lineage_test_pipeline(&store, simple_public_table_rules()).await;

        let live_run = store
            .start_run(
                &op,
                pipeline.id,
                StartRunRequest {
                    snapshot_id: None,
                    partition_count: Some(1_024),
                },
            )
            .await
            .expect("start 1024-partition run");
        assert_eq!(live_run.partitions.len(), 1_024);

        let template_spec = live_run.partitions[0].spec.clone();
        let base_ts = live_run.started_at + SignedDuration::from_secs(1);

        // Seed 20 historical runs with 1,024 partitions each via insert_run (passing stale
        // partitions to prove insert_run clears them).
        let mut expected_newest_first = Vec::with_capacity(21);
        {
            let mut guard = store.write().expect("write");
            for run_idx in 0..20u32 {
                let hist_run_id = Uuid::new_v4();
                let mut by_run = BTreeSet::new();
                let mut stale_parts = Vec::with_capacity(1_024);
                for part_idx in 0..1_024u32 {
                    let part_id = Uuid::new_v4();
                    let partition_id = format!("dbo.events:p{part_idx:04}");
                    let part = RunPartition {
                        id: part_id,
                        run_id: hist_run_id,
                        partition_id: partition_id.clone(),
                        table_schema: "dbo".to_owned(),
                        table_name: "events".to_owned(),
                        spec: template_spec.clone(),
                        status: PartitionStatus::Completed,
                        lease_owner: None,
                        lease_expires_at: None,
                        attempts: 1,
                        max_attempts: DEFAULT_MAX_ATTEMPTS,
                        checkpoint: None,
                        write_manifest: None,
                        error_kind: None,
                        error_detail: None,
                    };
                    by_run.insert((partition_id, part_id));
                    guard.partitions.insert(part_id, part.clone());
                    stale_parts.push(part);
                }
                guard.partitions_by_run.insert(hist_run_id, by_run);
                let ts = base_ts + SignedDuration::from_secs(i64::from(run_idx));
                guard.insert_run(Run {
                    id: hist_run_id,
                    pipeline_id: Some(pipeline.id),
                    pipeline_name: Some(pipeline.name.clone()),
                    snapshot_id: None,
                    policy_version_id: live_run.policy_version_id,
                    status: RunStatus::Committed,
                    read_mode: live_run.read_mode,
                    stage_id: Some(format!("stage_1024_{run_idx}")),
                    commit_id: Some(format!("commit_1024_{run_idx}")),
                    key_versions: BTreeMap::new(),
                    rows_in: 1_024,
                    rows_out: 1_024,
                    bytes_written: 16_384,
                    triggered_by: op.id(),
                    started_at: ts,
                    finished_at: Some(ts),
                    partitions_total: 1_024,
                    partitions_completed: 1_024,
                    partitions: stale_parts,
                });
                expected_newest_first.push(hist_run_id);
            }
            expected_newest_first.reverse();
            expected_newest_first.push(live_run.id);

            assert_eq!(guard.runs.len(), 21);
            assert_eq!(guard.runs_by_started_at.len(), 21);
            assert_eq!(
                guard.runs_by_pipeline.get(&pipeline.id).map(BTreeSet::len),
                Some(21)
            );
            assert!(
                guard.runs.values().all(|r| r.partitions.is_empty()),
                "StoreInner.runs must never retain duplicate partitions"
            );
        }

        // Request a small page of 3 runs at offset 2 and verify exact IDs and full hydration.
        let page = store
            .list_runs(RunListParams {
                pipeline_id: Some(pipeline.id),
                limit: Some(3),
                offset: Some(2),
                ..Default::default()
            })
            .await
            .expect("list_runs page");
        let page_ids: Vec<Uuid> = page.runs.iter().map(|r| r.id).collect();
        assert_eq!(page_ids, expected_newest_first[2..5]);
        assert_eq!(page.total, 21);
        assert_eq!(page.limit, 3);
        assert_eq!(page.offset, 2);
        assert!(page.has_more);
        for run in &page.runs {
            assert_eq!(run.partitions.len(), 1_024);
        }

        // Stored runs remain stripped after listing.
        {
            let guard = store.read().expect("read");
            assert!(guard.runs.values().all(|r| r.partitions.is_empty()));
        }
    }

    #[tokio::test]
    async fn resolve_kek_provider_fails_closed_on_invalid_file_and_falls_back_only_when_unset() {
        let tmp = std::env::temp_dir().join(format!("unbak-store-kek-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).expect("mkdir");

        // 1. MissingEnvVar falls back to EphemeralKekProvider.
        let ephemeral = resolve_kek_provider_with(|| {
            Err(KeyError::MissingEnvVar {
                var: unbak_keys::UNBAK_KEK_FILE_ENV,
            })
        })
        .expect("MissingEnvVar must fall back to ephemeral KEK provider");
        assert_eq!(
            ephemeral.active_kek_id().await.expect("active id"),
            "default"
        );
        assert!(
            ephemeral.get_kek("any-ephemeral-id").await.is_ok(),
            "ephemeral provider should synthesize KEKs on demand"
        );

        // 2. Missing file fails closed with KeyError::Io.
        let missing_path = tmp.join("missing.kek");
        let err = resolve_kek_provider_with(|| FileKekProvider::from_path(&missing_path, true))
            .err()
            .expect("missing KEK file must fail closed");
        assert!(
            matches!(err, KeyError::Io { .. }),
            "expected KeyError::Io for missing KEK file, got: {err:?}"
        );

        // 3. Malformed file (even with 0600 permissions) fails closed with KeyError::InvalidKeyFile.
        let malformed_path = tmp.join("malformed.kek");
        std::fs::write(&malformed_path, "{not-valid-json").expect("write malformed");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            std::fs::set_permissions(&malformed_path, std::fs::Permissions::from_mode(0o600))
                .expect("chmod 0600");
        }
        let err = resolve_kek_provider_with(|| FileKekProvider::from_path(&malformed_path, true))
            .err()
            .expect("malformed KEK file must fail closed");
        assert!(
            matches!(err, KeyError::InvalidKeyFile { .. }),
            "expected KeyError::InvalidKeyFile, got: {err:?}"
        );

        // 4. Mode 0644 KEK file fails closed with KeyError::InsecurePermissions on Unix, while
        //    0600 succeeds and enforces the configured keyring.
        let valid_path = tmp.join("valid.kek");
        let synthetic_key_hex = "42".repeat(KEK_LEN);
        std::fs::write(
            &valid_path,
            format!(
                "{{\"active_kek_id\":\"kek-v1\",\"keys\":{{\"kek-v1\":\"{synthetic_key_hex}\"}}}}"
            ),
        )
        .expect("write valid kek");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            std::fs::set_permissions(&valid_path, std::fs::Permissions::from_mode(0o644))
                .expect("chmod 0644");
            let err = resolve_kek_provider_with(|| FileKekProvider::from_path(&valid_path, true))
                .err()
                .expect("0644 KEK file must fail closed");
            assert!(
                matches!(err, KeyError::InsecurePermissions { mode: 0o644, .. }),
                "expected KeyError::InsecurePermissions(0644), got: {err:?}"
            );
            assert!(
                !err.to_string().contains(&synthetic_key_hex),
                "error message must never leak key material"
            );

            std::fs::set_permissions(&valid_path, std::fs::Permissions::from_mode(0o600))
                .expect("chmod 0600");
        }

        let loaded = resolve_kek_provider_with(|| FileKekProvider::from_path(&valid_path, true))
            .expect("0600 KEK file must load");
        assert_eq!(loaded.active_kek_id().await.expect("active id"), "kek-v1");
        assert!(
            matches!(
                loaded.get_kek("unconfigured-kek-marker").await,
                Err(KeyError::KekNotFound { .. })
            ),
            "loaded FileKekProvider must reject unconfigured kek_id"
        );

        // 5. InMemoryStore::try_from_env succeeds with ephemeral provider when UNBAK_KEK_FILE is unset.
        if std::env::var_os(unbak_keys::UNBAK_KEK_FILE_ENV).is_none() {
            let store = InMemoryStore::try_from_env()
                .expect("try_from_env should succeed when UNBAK_KEK_FILE is unset");
            assert_eq!(
                store
                    .kek_provider
                    .active_kek_id()
                    .await
                    .expect("ephemeral active_kek_id"),
                "default"
            );
        }

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[derive(Clone)]
    struct SharedLogBuffer(Arc<StdMutex<Vec<u8>>>);

    impl std::io::Write for SharedLogBuffer {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.0
                .lock()
                .expect("lock log buffer")
                .extend_from_slice(buf);
            Ok(buf.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for SharedLogBuffer {
        type Writer = Self;

        fn make_writer(&'a self) -> Self::Writer {
            self.clone()
        }
    }

    #[test]
    fn resolve_kek_provider_emits_warning_only_on_ephemeral_fallback() {
        let buf = Arc::new(StdMutex::new(Vec::new()));
        let subscriber = tracing_subscriber::fmt()
            .with_ansi(false)
            .with_max_level(tracing::Level::WARN)
            .with_writer(SharedLogBuffer(Arc::clone(&buf)))
            .finish();
        let _ephemeral = tracing::subscriber::with_default(subscriber, || {
            resolve_kek_provider_with(|| {
                Err(KeyError::MissingEnvVar {
                    var: unbak_keys::UNBAK_KEK_FILE_ENV,
                })
            })
        })
        .expect("MissingEnvVar must fall back to EphemeralKekProvider");

        let logged = String::from_utf8(buf.lock().expect("lock").clone()).expect("utf8");
        assert!(
            logged.contains("WARN")
                && logged.contains("ephemeral")
                && logged.contains("unbak-worker")
                && logged.contains("UNBAK_KEK_FILE"),
            "expected startup warning mentioning ephemeral keys and external worker probes, got: {logged}"
        );

        let tmp = std::env::temp_dir().join(format!("unbak-store-kek-warn-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).expect("mkdir");
        let valid_path = tmp.join("valid.kek");
        let synthetic_key_hex = "42".repeat(KEK_LEN);
        std::fs::write(
            &valid_path,
            format!(
                "{{\"active_kek_id\":\"kek-v1\",\"keys\":{{\"kek-v1\":\"{synthetic_key_hex}\"}}}}"
            ),
        )
        .expect("write valid kek");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            std::fs::set_permissions(&valid_path, std::fs::Permissions::from_mode(0o400))
                .expect("chmod 0400");
        }

        let valid_buf = Arc::new(StdMutex::new(Vec::new()));
        let valid_sub = tracing_subscriber::fmt()
            .with_ansi(false)
            .with_max_level(tracing::Level::WARN)
            .with_writer(SharedLogBuffer(Arc::clone(&valid_buf)))
            .finish();
        let _loaded = tracing::subscriber::with_default(valid_sub, || {
            resolve_kek_provider_with(|| FileKekProvider::from_path(&valid_path, true))
        })
        .expect("valid KEK file must load");
        let valid_logged =
            String::from_utf8(valid_buf.lock().expect("lock").clone()).expect("utf8");
        assert!(
            valid_logged.is_empty(),
            "expected no warning when valid KEK file is loaded, got: {valid_logged}"
        );

        let _ = std::fs::remove_dir_all(&tmp);
    }

    async fn mk_discovery_connection(
        store: &InMemoryStore,
        actor: &AuthUser,
        name: &str,
    ) -> Connection {
        store
            .create_connection(
                actor,
                CreateConnectionRequest {
                    name: name.to_owned(),
                    kind: "mssql-bak".to_owned(),
                    config: json!({}),
                    secret_id: None,
                },
            )
            .await
            .expect("create discovery test connection")
    }

    fn assert_discovery_indexes_consistent(store: &InMemoryStore) {
        let guard = store.read().expect("read store for invariant check");
        let mut expected_pending = BTreeSet::new();
        let mut expected_expiries = BTreeSet::new();
        let mut expected_active = HashMap::new();
        let mut expected_terminal = BTreeSet::new();
        let mut expected_by_conn: BTreeMap<Uuid, BTreeSet<(Timestamp, Uuid)>> = BTreeMap::new();

        for job in guard.discovery_jobs.values() {
            let key = (job.created_at, job.id);
            expected_by_conn
                .entry(job.connection_id)
                .or_default()
                .insert(key);
            match job.status {
                DiscoveryJobStatus::Pending => {
                    expected_pending.insert(key);
                    assert_eq!(expected_active.insert(job.connection_id, job.id), None);
                }
                DiscoveryJobStatus::Leased => {
                    let exp = job
                        .lease_expires_at
                        .expect("leased discovery job must have lease_expires_at");
                    expected_expiries.insert((exp, job.id));
                    assert_eq!(expected_active.insert(job.connection_id, job.id), None);
                }
                DiscoveryJobStatus::Completed
                | DiscoveryJobStatus::Failed
                | DiscoveryJobStatus::Cancelled => {
                    expected_terminal.insert(key);
                }
            }
        }

        assert_eq!(guard.pending_discovery_jobs, expected_pending);
        assert_eq!(guard.discovery_lease_expiries, expected_expiries);
        assert_eq!(guard.active_discovery_by_connection, expected_active);
        assert_eq!(guard.terminal_discovery_jobs, expected_terminal);
        assert_eq!(guard.discovery_jobs_by_connection, expected_by_conn);
    }

    #[tokio::test]
    async fn discovery_job_indexes_preserve_deterministic_tie_breaking_and_listing_order() {
        let store = InMemoryStore::new();
        let op = mk_user(&store, "op", vec![Role::Operator]).await;
        let conn_a = mk_discovery_connection(&store, &op, "disc-conn-a").await;
        let conn_b = mk_discovery_connection(&store, &op, "disc-conn-b").await;
        let conn_c = mk_discovery_connection(&store, &op, "disc-conn-c").await;

        let t0 = Timestamp::now();
        let id_low = Uuid::from_u128(1);
        let id_high = Uuid::from_u128(2);
        let id_later = Uuid::from_u128(3);
        let id_conn_a_term = Uuid::from_u128(4);
        {
            let mut guard = store.write().expect("write");
            // Insert higher UUID first at the same timestamp to verify deterministic (created_at, id) ordering.
            for (id, connection_id, created_at) in [
                (id_high, conn_b.id, t0),
                (id_low, conn_a.id, t0),
                (id_later, conn_c.id, t0 + SignedDuration::from_secs(1)),
            ] {
                guard.insert_pending_discovery_job(DiscoveryJob {
                    id,
                    connection_id,
                    status: DiscoveryJobStatus::Pending,
                    requested_by: Some(op.id()),
                    lease_owner: None,
                    lease_expires_at: None,
                    snapshot_id: None,
                    tables_discovered: 0,
                    suggestions_registered: 0,
                    error_detail: None,
                    created_at,
                    started_at: None,
                    finished_at: None,
                });
            }
            // Add an older terminal job on conn_a to verify list_discovery_jobs descending order.
            let old_ts = t0 - SignedDuration::from_secs(5);
            guard.discovery_jobs.insert(
                id_conn_a_term,
                DiscoveryJob {
                    id: id_conn_a_term,
                    connection_id: conn_a.id,
                    status: DiscoveryJobStatus::Failed,
                    requested_by: Some(op.id()),
                    lease_owner: Some("w0".to_owned()),
                    lease_expires_at: None,
                    snapshot_id: None,
                    tables_discovered: 0,
                    suggestions_registered: 0,
                    error_detail: Some("prior failure".to_owned()),
                    created_at: old_ts,
                    started_at: Some(old_ts),
                    finished_at: Some(old_ts),
                },
            );
            guard
                .terminal_discovery_jobs
                .insert((old_ts, id_conn_a_term));
            guard
                .discovery_jobs_by_connection
                .entry(conn_a.id)
                .or_default()
                .insert((old_ts, id_conn_a_term));
        }
        assert_discovery_indexes_consistent(&store);

        let mut leased_ids = Vec::new();
        for idx in 0..3 {
            let leased = store
                .lease_next_discovery_job(
                    LeaseDiscoveryJobRequest {
                        worker_id: format!("worker-{idx}"),
                        lease_ttl_secs: Some(60),
                    },
                    t0 + SignedDuration::from_secs(2),
                )
                .await
                .expect("lease")
                .expect("job");
            leased_ids.push(leased.job.id);
        }
        assert_eq!(leased_ids, vec![id_low, id_high, id_later]);
        assert_discovery_indexes_consistent(&store);

        let listed_a = store
            .list_discovery_jobs(conn_a.id)
            .await
            .expect("list conn_a");
        let listed_a_ids: Vec<Uuid> = listed_a.into_iter().map(|j| j.id).collect();
        assert_eq!(listed_a_ids, vec![id_low, id_conn_a_term]);
    }

    #[tokio::test]
    async fn discovery_job_indexes_handle_expired_reclamation_heartbeat_and_idempotent_complete() {
        let store = InMemoryStore::new();
        let op = mk_user(&store, "op", vec![Role::Operator]).await;
        let conn1 = mk_discovery_connection(&store, &op, "disc-reclaim-1").await;
        let conn2 = mk_discovery_connection(&store, &op, "disc-reclaim-2").await;

        let j1 = store
            .enqueue_discovery_job(&op, conn1.id)
            .await
            .expect("enqueue j1");
        // Duplicate active enqueue on same connection must fail with Conflict without mutating indexes.
        let dup_err = store
            .enqueue_discovery_job(&op, conn1.id)
            .await
            .expect_err("duplicate active discovery job");
        assert!(matches!(dup_err, ServerError::Conflict(_)));
        assert_discovery_indexes_consistent(&store);

        let t0 = j1.created_at + SignedDuration::from_secs(1);
        let leased_j1 = store
            .lease_next_discovery_job(
                LeaseDiscoveryJobRequest {
                    worker_id: "worker-1".to_owned(),
                    lease_ttl_secs: Some(10),
                },
                t0,
            )
            .await
            .expect("lease j1")
            .expect("j1 leased");
        assert_eq!(leased_j1.job.id, j1.id);

        // Enqueue a newer pending job j2 on conn2 after j1.
        let j2 = store
            .enqueue_discovery_job(&op, conn2.id)
            .await
            .expect("enqueue j2");
        assert!(j1.created_at <= j2.created_at);

        // Advance past j1's lease expiry: expired j1 has earlier (created_at, id) than pending j2,
        // so j1 must win the lease over j2.
        let t1 = t0 + SignedDuration::from_secs(15);
        let reclaimed_j1 = store
            .lease_next_discovery_job(
                LeaseDiscoveryJobRequest {
                    worker_id: "worker-2".to_owned(),
                    lease_ttl_secs: Some(10),
                },
                t1,
            )
            .await
            .expect("reclaim j1")
            .expect("j1 reclaimed");
        assert_eq!(reclaimed_j1.job.id, j1.id);
        assert_eq!(reclaimed_j1.job.lease_owner.as_deref(), Some("worker-2"));
        assert_discovery_indexes_consistent(&store);

        // Heartbeat from stale worker-1 must fail with Conflict and leave indexes intact.
        let stale_hb = store
            .heartbeat_discovery_job(
                j1.id,
                HeartbeatDiscoveryJobRequest {
                    worker_id: "worker-1".to_owned(),
                    lease_ttl_secs: Some(60),
                },
                t1 + SignedDuration::from_secs(2),
            )
            .await
            .expect_err("stale worker heartbeat");
        assert!(matches!(stale_hb, ServerError::Conflict(_)));
        assert_discovery_indexes_consistent(&store);

        // Heartbeat from worker-2 extends j1's expiry and removes the old expiry entry.
        let hb_j1 = store
            .heartbeat_discovery_job(
                j1.id,
                HeartbeatDiscoveryJobRequest {
                    worker_id: "worker-2".to_owned(),
                    lease_ttl_secs: Some(60),
                },
                t1 + SignedDuration::from_secs(5),
            )
            .await
            .expect("heartbeat j1");
        assert_eq!(
            hb_j1.lease_expires_at,
            Some(t1 + SignedDuration::from_secs(65))
        );
        assert_discovery_indexes_consistent(&store);

        // At t1 + 15s (past j1's pre-heartbeat expiry), j1 must NOT be reclaimed; pending j2 is leased instead.
        let leased_j2 = store
            .lease_next_discovery_job(
                LeaseDiscoveryJobRequest {
                    worker_id: "worker-3".to_owned(),
                    lease_ttl_secs: Some(30),
                },
                t1 + SignedDuration::from_secs(15),
            )
            .await
            .expect("lease j2")
            .expect("j2 leased");
        assert_eq!(leased_j2.job.id, j2.id);
        assert_discovery_indexes_consistent(&store);

        // Complete j1 and verify idempotent retry leaves indexes untouched.
        let complete_req = CompleteDiscoveryJobRequest {
            worker_id: "worker-2".to_owned(),
            snapshot_key: "snap-disc-1".to_owned(),
            database_name: Some("appdb".to_owned()),
            backup_lsn: None,
            tables: vec![],
            suggestions: vec![],
        };
        let completed_first = store
            .complete_discovery_job(&op, j1.id, complete_req.clone())
            .await
            .expect("complete j1");
        assert_eq!(completed_first.job.status, DiscoveryJobStatus::Completed);
        assert_discovery_indexes_consistent(&store);

        let completed_retry = store
            .complete_discovery_job(&op, j1.id, complete_req)
            .await
            .expect("idempotent complete retry");
        assert_eq!(completed_retry.snapshot.id, completed_first.snapshot.id);
        assert_discovery_indexes_consistent(&store);

        // Fail j2 and verify terminal transition clears active and lease expiry indexes.
        let failed_j2 = store
            .fail_discovery_job(
                &op,
                j2.id,
                FailDiscoveryJobRequest {
                    worker_id: "worker-3".to_owned(),
                    error_detail: "source unreachable".to_owned(),
                },
            )
            .await
            .expect("fail j2");
        assert_eq!(failed_j2.status, DiscoveryJobStatus::Failed);
        assert_discovery_indexes_consistent(&store);
    }

    #[tokio::test]
    async fn discovery_job_indexes_enforce_capacity_caps_eviction_and_connection_deletion() {
        let store = InMemoryStore::new();
        let op = mk_user(&store, "op", vec![Role::Operator]).await;
        let extra_conn = mk_discovery_connection(&store, &op, "disc-cap-extra").await;
        let t0 = Timestamp::now();

        // 1. Active queue cap (`MAX_ACTIVE_DISCOVERY_JOBS`).
        {
            let mut guard = store.write().expect("write");
            for idx in 0..MAX_ACTIVE_DISCOVERY_JOBS {
                let job_id = Uuid::from_u128(10_000 + idx as u128);
                let conn_id = Uuid::from_u128(20_000 + idx as u128);
                guard.insert_pending_discovery_job(DiscoveryJob {
                    id: job_id,
                    connection_id: conn_id,
                    status: DiscoveryJobStatus::Pending,
                    requested_by: Some(op.id()),
                    lease_owner: None,
                    lease_expires_at: None,
                    snapshot_id: None,
                    tables_discovered: 0,
                    suggestions_registered: 0,
                    error_detail: None,
                    created_at: t0 + SignedDuration::from_secs(idx as i64),
                    started_at: None,
                    finished_at: None,
                });
            }
        }
        assert_discovery_indexes_consistent(&store);
        let cap_err = store
            .enqueue_discovery_job(&op, extra_conn.id)
            .await
            .expect_err("active cap must reject with 429");
        assert!(matches!(cap_err, ServerError::TooManyRequests(_)));
        assert_discovery_indexes_consistent(&store);

        // 2. Retained cap (`MAX_DISCOVERY_JOBS`) evicts oldest terminal job and prunes empty per-connection sets.
        let oldest_conn_id = Uuid::from_u128(30_000);
        let oldest_job_id = Uuid::from_u128(40_000);
        let shared_term_conn_id = Uuid::from_u128(30_001);
        {
            let mut guard = store.write().expect("write");
            guard.discovery_jobs.clear();
            guard.pending_discovery_jobs.clear();
            guard.discovery_lease_expiries.clear();
            guard.active_discovery_by_connection.clear();
            guard.terminal_discovery_jobs.clear();
            guard.discovery_jobs_by_connection.clear();

            for idx in 0..MAX_DISCOVERY_JOBS {
                let job_id = if idx == 0 {
                    oldest_job_id
                } else {
                    Uuid::from_u128(40_000 + idx as u128)
                };
                let conn_id = if idx == 0 {
                    oldest_conn_id
                } else {
                    shared_term_conn_id
                };
                let created_at = t0 + SignedDuration::from_secs(idx as i64);
                guard.discovery_jobs.insert(
                    job_id,
                    DiscoveryJob {
                        id: job_id,
                        connection_id: conn_id,
                        status: DiscoveryJobStatus::Completed,
                        requested_by: Some(op.id()),
                        lease_owner: Some("w-seed".to_owned()),
                        lease_expires_at: None,
                        snapshot_id: None,
                        tables_discovered: 0,
                        suggestions_registered: 0,
                        error_detail: None,
                        created_at,
                        started_at: Some(created_at),
                        finished_at: Some(created_at),
                    },
                );
                guard.terminal_discovery_jobs.insert((created_at, job_id));
                guard
                    .discovery_jobs_by_connection
                    .entry(conn_id)
                    .or_default()
                    .insert((created_at, job_id));
            }
        }
        assert_discovery_indexes_consistent(&store);

        let newly_enqueued = store
            .enqueue_discovery_job(&op, extra_conn.id)
            .await
            .expect("enqueue evicting oldest terminal job");
        {
            let guard = store.read().expect("read");
            assert_eq!(guard.discovery_jobs.len(), MAX_DISCOVERY_JOBS);
            assert!(!guard.discovery_jobs.contains_key(&oldest_job_id));
            assert!(
                !guard
                    .discovery_jobs_by_connection
                    .contains_key(&oldest_conn_id),
                "empty per-connection set must be pruned after eviction"
            );
        }
        assert_discovery_indexes_consistent(&store);

        // 3. Connection deletion rejects while a leased discovery job is active, then cleans up
        // indexes once terminal.
        let leased = store
            .lease_next_discovery_job(
                LeaseDiscoveryJobRequest {
                    worker_id: "w-clean".to_owned(),
                    lease_ttl_secs: Some(60),
                },
                newly_enqueued.created_at + SignedDuration::from_secs(1),
            )
            .await
            .expect("lease")
            .expect("job");
        assert_eq!(leased.job.id, newly_enqueued.id);

        let del_active_err = store
            .delete_connection(&op, extra_conn.id)
            .await
            .expect_err("delete connection with leased discovery job");
        assert!(matches!(del_active_err, ServerError::Conflict(_)));
        assert_discovery_indexes_consistent(&store);

        store
            .fail_discovery_job(
                &op,
                newly_enqueued.id,
                FailDiscoveryJobRequest {
                    worker_id: "w-clean".to_owned(),
                    error_detail: "cancelled".to_owned(),
                },
            )
            .await
            .expect("fail job");

        let deleted = store
            .delete_connection(&op, extra_conn.id)
            .await
            .expect("delete connection after terminal discovery job");
        assert!(deleted.deleted);
        {
            let guard = store.read().expect("read");
            assert!(!guard.discovery_jobs.contains_key(&newly_enqueued.id));
            assert!(
                !guard
                    .discovery_jobs_by_connection
                    .contains_key(&extra_conn.id)
            );
        }
        assert_discovery_indexes_consistent(&store);
    }

    #[tokio::test]
    async fn discovery_job_cancel_transitions_pending_and_leased_and_rejects_stale_worker() {
        let store = InMemoryStore::new();
        let op = mk_user(&store, "op-cancel", vec![Role::Operator]).await;
        let conn = mk_discovery_connection(&store, &op, "disc-cancel-conn").await;

        // 1. Cancel a pending job -> status becomes Cancelled, active slot cleared, audit logged.
        let pending = store
            .enqueue_discovery_job(&op, conn.id)
            .await
            .expect("enqueue pending");
        let cancelled_pending = store
            .cancel_discovery_job(&op, conn.id, pending.id)
            .await
            .expect("cancel pending");
        assert_eq!(cancelled_pending.status, DiscoveryJobStatus::Cancelled);
        assert!(cancelled_pending.finished_at.is_some());
        assert!(cancelled_pending.lease_expires_at.is_none());
        assert_discovery_indexes_consistent(&store);

        // Cancelling an already-cancelled job returns 409 Conflict.
        let double_cancel = store
            .cancel_discovery_job(&op, conn.id, pending.id)
            .await
            .expect_err("double cancel must conflict");
        assert!(matches!(double_cancel, ServerError::Conflict(_)));

        // 2. Immediately enqueue a new scan, lease it, then cancel while leased.
        let second = store
            .enqueue_discovery_job(&op, conn.id)
            .await
            .expect("re-enqueue after cancel");
        let leased = store
            .lease_next_discovery_job(
                LeaseDiscoveryJobRequest {
                    worker_id: "w-stale".to_owned(),
                    lease_ttl_secs: Some(60),
                },
                second.created_at + SignedDuration::from_secs(1),
            )
            .await
            .expect("lease second")
            .expect("leased second");
        assert_eq!(leased.job.id, second.id);

        let cancelled_leased = store
            .cancel_discovery_job(&op, conn.id, second.id)
            .await
            .expect("cancel leased");
        assert_eq!(cancelled_leased.status, DiscoveryJobStatus::Cancelled);
        assert!(cancelled_leased.lease_expires_at.is_none());
        assert_discovery_indexes_consistent(&store);

        // Stale worker heartbeat, complete, and fail callbacks are all rejected with 409 Conflict.
        let hb_err = store
            .heartbeat_discovery_job(
                second.id,
                HeartbeatDiscoveryJobRequest {
                    worker_id: "w-stale".to_owned(),
                    lease_ttl_secs: Some(60),
                },
                second.created_at + SignedDuration::from_secs(2),
            )
            .await
            .expect_err("stale heartbeat must conflict");
        assert!(matches!(hb_err, ServerError::Conflict(_)));

        let comp_err = store
            .complete_discovery_job(
                &op,
                second.id,
                CompleteDiscoveryJobRequest {
                    worker_id: "w-stale".to_owned(),
                    snapshot_key: "snap-stale".to_owned(),
                    database_name: Some("db".to_owned()),
                    backup_lsn: None,
                    tables: vec![],
                    suggestions: vec![],
                },
            )
            .await
            .expect_err("stale complete must conflict");
        assert!(matches!(comp_err, ServerError::Conflict(_)));

        let fail_err = store
            .fail_discovery_job(
                &op,
                second.id,
                FailDiscoveryJobRequest {
                    worker_id: "w-stale".to_owned(),
                    error_detail: "late failure".to_owned(),
                },
            )
            .await
            .expect_err("stale fail must conflict");
        assert!(matches!(fail_err, ServerError::Conflict(_)));
        assert_discovery_indexes_consistent(&store);
    }

    #[tokio::test]
    async fn discovery_job_pending_ttl_reaper_expires_after_300s_and_unlocks_connection() {
        let store = InMemoryStore::new();
        let op = mk_user(&store, "op-ttl", vec![Role::Operator]).await;
        let conn = mk_discovery_connection(&store, &op, "disc-ttl-conn").await;

        let job = store
            .enqueue_discovery_job(&op, conn.id)
            .await
            .expect("enqueue");

        // Before 300s: not reaped.
        let not_yet = store
            .reap_expired_pending_discovery_jobs(
                job.created_at + SignedDuration::from_secs(DISCOVERY_JOB_PENDING_TTL_SECS - 1),
            )
            .await
            .expect("reap before ttl");
        assert!(not_yet.is_empty());

        // At 300s: reaped to Failed with timeout diagnostic and active slot unlocked.
        let expired_at = job.created_at + SignedDuration::from_secs(DISCOVERY_JOB_PENDING_TTL_SECS);
        let reaped = store
            .reap_expired_pending_discovery_jobs(expired_at)
            .await
            .expect("reap at ttl");
        assert_eq!(reaped.len(), 1);
        assert_eq!(reaped[0].id, job.id);
        assert_eq!(reaped[0].status, DiscoveryJobStatus::Failed);
        assert_eq!(reaped[0].finished_at, Some(expired_at));
        assert!(
            reaped[0]
                .error_detail
                .as_deref()
                .is_some_and(|d| d.contains("300s"))
        );
        assert_discovery_indexes_consistent(&store);

        // Connection is immediately unlocked for a fresh scan.
        let fresh = store
            .enqueue_discovery_job(&op, conn.id)
            .await
            .expect("enqueue after expiry");
        assert_eq!(fresh.status, DiscoveryJobStatus::Pending);

        // Worker lease at `fresh.created_at + 300s` reaps the expired pending job instead of leasing it.
        let leased = store
            .lease_next_discovery_job(
                LeaseDiscoveryJobRequest {
                    worker_id: "w-late".to_owned(),
                    lease_ttl_secs: Some(60),
                },
                fresh.created_at + SignedDuration::from_secs(DISCOVERY_JOB_PENDING_TTL_SECS),
            )
            .await
            .expect("lease after ttl");
        assert!(leased.is_none());
        assert_discovery_indexes_consistent(&store);
    }

    #[tokio::test]
    async fn delete_connection_auto_cancels_pending_discovery_job_and_cleans_indexes() {
        let store = InMemoryStore::new();
        let op = mk_user(&store, "op-del-pend", vec![Role::Operator]).await;
        let conn = mk_discovery_connection(&store, &op, "disc-del-pending-conn").await;

        let job = store
            .enqueue_discovery_job(&op, conn.id)
            .await
            .expect("enqueue");
        assert_eq!(job.status, DiscoveryJobStatus::Pending);

        let deleted = store
            .delete_connection(&op, conn.id)
            .await
            .expect("delete connection with pending discovery job");
        assert!(deleted.deleted);
        {
            let guard = store.read().expect("read");
            assert!(!guard.discovery_jobs.contains_key(&job.id));
            assert!(!guard.active_discovery_by_connection.contains_key(&conn.id));
            assert!(!guard.discovery_jobs_by_connection.contains_key(&conn.id));
        }
        assert_discovery_indexes_consistent(&store);
    }

    #[tokio::test]
    async fn discovery_job_idle_lease_poll_uses_shared_read_lock_fast_path() {
        let store = std::sync::Arc::new(InMemoryStore::new());
        let op = mk_user(&store, "op", vec![Role::Operator]).await;
        let conn = mk_discovery_connection(&store, &op, "disc-read-lock").await;
        let t0 = Timestamp::now();

        // Helper that holds a shared `store.read()` lock on a separate OS thread while
        // `lease_next_discovery_job` runs. If the idle poll attempted `self.write()`, it would
        // block on the reader thread waiting for `release_tx`.
        async fn assert_idle_poll_succeeds_under_shared_read_lock(
            store: &std::sync::Arc<InMemoryStore>,
            now: Timestamp,
        ) {
            let (ready_tx, ready_rx) = std::sync::mpsc::channel();
            let (release_tx, release_rx) = std::sync::mpsc::channel();
            let reader_store = std::sync::Arc::clone(store);
            let handle = std::thread::spawn(move || {
                let _guard = reader_store.read().expect("acquire shared read lock");
                ready_tx.send(()).expect("signal reader ready");
                release_rx.recv().expect("wait for release signal");
            });
            ready_rx.recv().expect("reader lock acquired");

            let polled = store
                .lease_next_discovery_job(
                    LeaseDiscoveryJobRequest {
                        worker_id: "idle-worker".to_owned(),
                        lease_ttl_secs: Some(60),
                    },
                    now,
                )
                .await
                .expect("idle poll must succeed under shared read lock");
            assert!(polled.is_none());

            release_tx.send(()).expect("release reader lock");
            handle.join().expect("join reader thread");
        }

        // Case 1: Completely empty discovery queue.
        assert_idle_poll_succeeds_under_shared_read_lock(&store, t0).await;

        // Case 2: Active leased job whose lease has not yet expired.
        let job = store
            .enqueue_discovery_job(&op, conn.id)
            .await
            .expect("enqueue");
        let leased = store
            .lease_next_discovery_job(
                LeaseDiscoveryJobRequest {
                    worker_id: "worker-1".to_owned(),
                    lease_ttl_secs: Some(60),
                },
                t0,
            )
            .await
            .expect("lease")
            .expect("job");
        assert_eq!(leased.job.id, job.id);

        assert_idle_poll_succeeds_under_shared_read_lock(
            &store,
            t0 + SignedDuration::from_secs(30),
        )
        .await;

        // Once the lease expires, polling without the reader lock reclaims the job.
        let reclaimed = store
            .lease_next_discovery_job(
                LeaseDiscoveryJobRequest {
                    worker_id: "worker-2".to_owned(),
                    lease_ttl_secs: Some(60),
                },
                t0 + SignedDuration::from_secs(60),
            )
            .await
            .expect("reclaim")
            .expect("reclaimed job");
        assert_eq!(reclaimed.job.id, job.id);
        assert_eq!(reclaimed.job.lease_owner.as_deref(), Some("worker-2"));
        assert_discovery_indexes_consistent(&store);
    }

    #[tokio::test]
    async fn partition_idle_lease_poll_uses_shared_read_lock_fast_path() {
        let store = std::sync::Arc::new(InMemoryStore::new());
        let (op, pipeline) = setup_lineage_test_pipeline(&store, simple_public_table_rules()).await;
        let t0 = Timestamp::now();

        // Hold a shared `store.read()` lock on a separate OS thread while `lease_next_partition`
        // runs. If the idle poll attempted `self.write()`, it would deadlock waiting on the
        // reader thread blocked on `release_rx`.
        async fn assert_idle_poll_succeeds_under_shared_read_lock(
            store: &std::sync::Arc<InMemoryStore>,
            run_id: Option<Uuid>,
            now: Timestamp,
        ) {
            let (ready_tx, ready_rx) = std::sync::mpsc::channel();
            let (release_tx, release_rx) = std::sync::mpsc::channel();
            let reader_store = std::sync::Arc::clone(store);
            let handle = std::thread::spawn(move || {
                let _guard = reader_store.read().expect("acquire shared read lock");
                ready_tx.send(()).expect("signal reader ready");
                release_rx.recv().expect("wait for release signal");
            });
            ready_rx.recv().expect("reader lock acquired");

            let polled = store
                .lease_next_partition(
                    LeasePartitionRequest {
                        worker_id: "idle-worker".to_owned(),
                        run_id,
                        lease_ttl_secs: Some(60),
                    },
                    now,
                )
                .await
                .expect("idle partition poll must succeed under shared read lock");
            assert!(polled.is_none());

            release_tx.send(()).expect("release reader lock");
            handle.join().expect("join reader thread");
        }

        // Case 1: Empty partition queue (unfiltered and run-filtered).
        assert_idle_poll_succeeds_under_shared_read_lock(&store, None, t0).await;
        assert_idle_poll_succeeds_under_shared_read_lock(&store, Some(Uuid::new_v4()), t0).await;

        // Case 2: Active lease whose lease has not yet expired.
        let run1 = store
            .start_run(
                &op,
                pipeline.id,
                StartRunRequest {
                    snapshot_id: None,
                    partition_count: Some(1),
                },
            )
            .await
            .expect("start run1");
        let leased1 = store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: "worker-1".to_owned(),
                    run_id: Some(run1.id),
                    lease_ttl_secs: Some(60),
                },
                t0,
            )
            .await
            .expect("lease run1")
            .expect("run1 partition");
        assert_eq!(leased1.attempts, 1);

        let t_mid = t0 + SignedDuration::from_secs(30);
        assert_idle_poll_succeeds_under_shared_read_lock(&store, None, t_mid).await;
        assert_idle_poll_succeeds_under_shared_read_lock(&store, Some(run1.id), t_mid).await;

        // Case 3: Another active run has no leaseable partitions even when run1's lease expires.
        let run2 = store
            .start_run(
                &op,
                pipeline.id,
                StartRunRequest {
                    snapshot_id: None,
                    partition_count: Some(1),
                },
            )
            .await
            .expect("start run2");
        let leased2 = store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: "worker-2".to_owned(),
                    run_id: Some(run2.id),
                    lease_ttl_secs: Some(120),
                },
                t0,
            )
            .await
            .expect("lease run2")
            .expect("run2 partition");
        assert_eq!(leased2.attempts, 1);

        // At t1 = t0 + 60s, run1's lease has expired, while run2's lease is still active.
        let t1 = t0 + SignedDuration::from_secs(60);
        assert_idle_poll_succeeds_under_shared_read_lock(&store, Some(run2.id), t1).await;

        // Case 4: Expired lease on run1 still reclaims once no reader lock blocks writes.
        let reclaimed = store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: "worker-3".to_owned(),
                    run_id: Some(run1.id),
                    lease_ttl_secs: Some(60),
                },
                t1,
            )
            .await
            .expect("reclaim run1")
            .expect("reclaimed run1 partition");
        assert_eq!(reclaimed.id, leased1.id);
        assert_eq!(reclaimed.attempts, 2);
        assert_eq!(reclaimed.lease_owner.as_deref(), Some("worker-3"));

        // Case 5: Aborted/cancelled run uses shared read-lock fast path even past lease expiry.
        store
            .abort_run(
                &op,
                run2.id,
                AbortRunRequest {
                    reason: "cancelled for read-lock fast path test".to_owned(),
                },
            )
            .await
            .expect("abort run2");
        let t_after_run2_exp = t0 + SignedDuration::from_secs(180);
        assert_idle_poll_succeeds_under_shared_read_lock(&store, Some(run2.id), t_after_run2_exp)
            .await;

        // Case 6: Lease at max_attempts (3) uses shared read-lock fast path even after expiry.
        let t2 = t1 + SignedDuration::from_secs(60);
        let final_attempt = store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: "worker-4".to_owned(),
                    run_id: Some(run1.id),
                    lease_ttl_secs: Some(60),
                },
                t2,
            )
            .await
            .expect("lease final attempt")
            .expect("final attempt partition");
        assert_eq!(final_attempt.id, leased1.id);
        assert_eq!(final_attempt.attempts, DEFAULT_MAX_ATTEMPTS);

        let t3 = t2 + SignedDuration::from_secs(120);
        assert_idle_poll_succeeds_under_shared_read_lock(&store, None, t3).await;
        assert_idle_poll_succeeds_under_shared_read_lock(&store, Some(run1.id), t3).await;
    }

    fn assert_snapshot_and_suggestion_indexes_consistent(store: &InMemoryStore) {
        let guard = store.read().expect("read");

        let mut expected_snaps_by_conn: BTreeMap<Uuid, BTreeSet<SnapshotOrderKey>> =
            BTreeMap::new();
        let mut expected_keys: HashMap<(Uuid, String), Uuid> = HashMap::new();
        for snap in guard.snapshots.values() {
            expected_snaps_by_conn
                .entry(snap.connection_id)
                .or_default()
                .insert((snap.discovered_at, snap.id));
            expected_keys.insert((snap.connection_id, snap.snapshot_key.clone()), snap.id);
        }
        assert_eq!(guard.snapshots_by_connection, expected_snaps_by_conn);
        assert_eq!(guard.snapshot_keys_by_connection, expected_keys);

        let mut expected_sugs_by_snap: BTreeMap<Uuid, BTreeSet<SuggestionOrderKey>> =
            BTreeMap::new();
        for sug in guard.suggestions.values() {
            expected_sugs_by_snap
                .entry(sug.snapshot_id)
                .or_default()
                .insert((sug.table_ref.clone(), sug.column_name.clone(), sug.id));
        }
        assert_eq!(guard.suggestions_by_snapshot, expected_sugs_by_snap);
    }

    #[tokio::test]
    async fn snapshot_and_suggestion_secondary_index_consistency_and_tie_breaking() {
        use crate::models::{
            PolicyColumnRule, PolicyPreviewRequest, PolicyTableRule,
            ReportedClassificationSuggestion, ReviewClassificationRequest, ReviewDecision,
        };

        let store = InMemoryStore::new();
        let admin = mk_fast_user(&store, "idx-admin", vec![Role::Admin]).await;
        let sink = store
            .create_sink(
                &admin,
                CreateSinkRequest {
                    name: "idx-sink".to_owned(),
                    kind: "iceberg".to_owned(),
                    object_store_url: Some("s3://synthetic-lake/idx".to_owned()),
                    config: json!({}),
                    secret_id: None,
                },
            )
            .await
            .expect("create sink");
        let conn = store
            .create_connection(
                &admin,
                CreateConnectionRequest {
                    name: "idx-conn".to_owned(),
                    kind: "postgres".to_owned(),
                    config: json!({"host": "localhost", "port": 5432, "database": "synth"}),
                    secret_id: None,
                },
            )
            .await
            .expect("create conn");
        let empty_conn = store
            .create_connection(
                &admin,
                CreateConnectionRequest {
                    name: "idx-empty-conn".to_owned(),
                    kind: "postgres".to_owned(),
                    config: json!({"host": "localhost", "port": 5432, "database": "synth"}),
                    secret_id: None,
                },
            )
            .await
            .expect("create empty conn");

        // Deleting a connection with zero snapshots succeeds.
        store
            .delete_connection(&admin, empty_conn.id)
            .await
            .expect("delete empty conn");

        // Insert two snapshots with the exact same timestamp to test deterministic tie-breaking by id.
        let same_ts = Timestamp::from_second(1_700_000_100).expect("ts");
        let low_id = Uuid::from_u128(10);
        let high_id = Uuid::from_u128(20);
        let low_col = Uuid::new_v4();
        let high_col = Uuid::new_v4();
        {
            let mut guard = store.write().expect("write");
            let low_snap = SourceSnapshot {
                id: low_id,
                connection_id: conn.id,
                snapshot_key: "same-ts-low.bak".to_owned(),
                database_name: Some("synth".to_owned()),
                backup_lsn: None,
                content_hash: None,
                discovered_at: same_ts,
            };
            let high_snap = SourceSnapshot {
                id: high_id,
                connection_id: conn.id,
                snapshot_key: "same-ts-high.bak".to_owned(),
                database_name: Some("synth".to_owned()),
                backup_lsn: None,
                content_hash: None,
                discovered_at: same_ts,
            };
            let low_tables = vec![mk_catalog_table(
                "dbo",
                "patients",
                vec![(low_col, "email", Some("public"))],
            )];
            let high_tables = vec![mk_catalog_table(
                "dbo",
                "patients",
                vec![(high_col, "email", Some("phi.direct"))],
            )];
            // Insert high_snap first to prove index ordering is by (discovered_at, id), not insertion order.
            guard.insert_snapshot(high_snap.clone());
            guard.index_snapshot_catalog(&high_snap, &high_tables);
            guard
                .catalog_tables
                .insert(high_snap.id, Arc::new(high_tables));

            guard.insert_snapshot(low_snap.clone());
            guard.index_snapshot_catalog(&low_snap, &low_tables);
            guard
                .catalog_tables
                .insert(low_snap.id, Arc::new(low_tables));
        }
        assert_snapshot_and_suggestion_indexes_consistent(&store);

        // Both list_snapshots and list_connections_overview must return (discovered_at, id) ascending order.
        let listed = store.list_snapshots(conn.id).await.expect("list_snapshots");
        assert_eq!(
            listed.iter().map(|s| s.id).collect::<Vec<_>>(),
            vec![low_id, high_id]
        );
        let overview = store
            .list_connections_overview()
            .await
            .expect("list_connections_overview");
        let conn_overview = overview
            .iter()
            .find(|o| o.connection.id == conn.id)
            .expect("conn overview");
        assert_eq!(
            conn_overview
                .snapshots
                .iter()
                .map(|s| s.id)
                .collect::<Vec<_>>(),
            vec![low_id, high_id]
        );

        // delete_connection must reject with the exact snapshot reference count.
        let del_err = store
            .delete_connection(&admin, conn.id)
            .await
            .expect_err("delete referenced connection must fail");
        assert!(
            matches!(del_err, ServerError::Conflict(ref msg) if msg.contains("2 snapshot(s)")),
            "unexpected error: {del_err:?}"
        );

        // Policy preview with snapshot_id = None must pick high_id (tie-break by id).
        let policy = store
            .create_policy(
                &admin,
                CreatePolicyRequest {
                    name: "tie-break-policy".to_owned(),
                    description: String::new(),
                    connection_id: conn.id,
                    sink_id: sink.id,
                    environment: PolicyEnvironment::LowerEnv,
                    target_mode: TargetMode::Lake,
                },
            )
            .await
            .expect("create policy");
        let preview_req = PolicyPreviewRequest {
            snapshot_id: None,
            table_rule: PolicyTableRule {
                mode: crate::models::TableMode::DeIdentify,
                schema_name: "dbo".to_owned(),
                table_name: "patients".to_owned(),
                entity_type: None,
                entity_key_column: None,
                columns: vec![PolicyColumnRule {
                    column: "email".to_owned(),
                    classification: Some(ClassificationLabel::PhiDirect),
                    action: ColumnAction::Tokenize,
                    entity_type: None,
                    key_name: None,
                    transform_params: None,
                    preset_id: None,
                }],
                rows: Vec::new(),
            },
            column: Some("email".to_owned()),
            use_unmasked: false,
            reason: None,
        };
        let preview_ctx = store
            .load_policy_preview_context(&admin, policy.id, &preview_req)
            .await
            .expect("preview context");
        assert_eq!(preview_ctx.snapshot_id, Some(high_id));

        // register_snapshot updates secondary indexes as well.
        let reg_col = Uuid::new_v4();
        let reg_snap = store
            .register_snapshot(
                conn.id,
                "registered-snap.bak".to_owned(),
                Some("synth".to_owned()),
                None,
                vec![mk_catalog_table(
                    "dbo",
                    "patients",
                    vec![(reg_col, "email", Some("phi.direct"))],
                )],
            )
            .await
            .expect("register_snapshot");
        assert_snapshot_and_suggestion_indexes_consistent(&store);

        // complete_discovery_job rejects duplicate (connection_id, snapshot_key) without mutating indexes.
        let job = store
            .enqueue_discovery_job(&admin, conn.id)
            .await
            .expect("enqueue");
        let _leased = store
            .lease_next_discovery_job(
                LeaseDiscoveryJobRequest {
                    worker_id: "idx-worker".to_owned(),
                    lease_ttl_secs: Some(60),
                },
                Timestamp::now(),
            )
            .await
            .expect("lease")
            .expect("leased");
        let dup_err = store
            .complete_discovery_job(
                &admin,
                job.id,
                CompleteDiscoveryJobRequest {
                    worker_id: "idx-worker".to_owned(),
                    snapshot_key: "registered-snap.bak".to_owned(),
                    database_name: Some("synth".to_owned()),
                    backup_lsn: None,
                    tables: vec![],
                    suggestions: vec![],
                },
            )
            .await
            .expect_err("duplicate snapshot_key must conflict");
        assert!(matches!(dup_err, ServerError::Conflict(_)));
        assert_snapshot_and_suggestion_indexes_consistent(&store);

        // Completing with a fresh key succeeds and populates suggestions_by_snapshot.
        let completed_col = Uuid::new_v4();
        let completed = store
            .complete_discovery_job(
                &admin,
                job.id,
                CompleteDiscoveryJobRequest {
                    worker_id: "idx-worker".to_owned(),
                    snapshot_key: "completed-snap.bak".to_owned(),
                    database_name: Some("synth".to_owned()),
                    backup_lsn: None,
                    tables: vec![mk_catalog_table(
                        "dbo",
                        "patients",
                        vec![(completed_col, "email", None)],
                    )],
                    suggestions: vec![ReportedClassificationSuggestion {
                        table_ref: "dbo.patients".to_owned(),
                        column_name: "email".to_owned(),
                        suggested_label: ClassificationLabel::PhiDirect,
                        detector: "regex".to_owned(),
                        score: 0.91,
                        match_rate: Some(0.9),
                        masked_samples: vec!["a***@example.test".to_owned()],
                    }],
                },
            )
            .await
            .expect("complete discovery job");
        assert_snapshot_and_suggestion_indexes_consistent(&store);

        // Review the completed suggestion and also register a manual suggestion on reg_snap.
        let completed_sugs = store
            .list_classifications(completed.snapshot.id, true)
            .await
            .expect("list completed suggestions");
        assert_eq!(completed_sugs.len(), 1);
        store
            .review_classification(
                &admin,
                completed_sugs[0].id,
                ReviewClassificationRequest {
                    decision: ReviewDecision::Accept,
                    label: None,
                    rationale: Some("confirmed".to_owned()),
                },
            )
            .await
            .expect("review classification");
        let after_review = store
            .list_classifications(completed.snapshot.id, false)
            .await
            .expect("list after review");
        assert_eq!(after_review[0].status, SuggestionStatus::Accepted);
        assert!(after_review[0].approved_classification.is_some());
        assert!(after_review[0].masked_samples.is_empty());

        let _manual_sug = store
            .register_classification_suggestion(NewClassificationSuggestion {
                snapshot_id: reg_snap.id,
                column_id: reg_col,
                table_ref: "dbo.patients".to_owned(),
                column_name: "email".to_owned(),
                suggested_label: ClassificationLabel::PhiDirect,
                detector: "manual".to_owned(),
                score: 0.8,
                match_rate: None,
                masked_samples: vec!["m***@example.test".to_owned()],
                unmasked_samples: Sensitive::new(Zeroizing::new(Vec::new())),
            })
            .await
            .expect("register manual suggestion");
        assert_snapshot_and_suggestion_indexes_consistent(&store);
    }

    #[tokio::test]
    async fn list_classifications_ordering_and_masked_samples_gating() {
        let store = InMemoryStore::new();
        let admin = mk_fast_user(&store, "order-admin", vec![Role::Admin]).await;
        let conn = store
            .create_connection(
                &admin,
                CreateConnectionRequest {
                    name: "order-conn".to_owned(),
                    kind: "postgres".to_owned(),
                    config: json!({"host": "localhost", "port": 5432, "database": "synth"}),
                    secret_id: None,
                },
            )
            .await
            .expect("create conn");

        let col_id = Uuid::new_v4();
        let snap_a = store
            .register_snapshot(
                conn.id,
                "order-a.bak".to_owned(),
                Some("synth".to_owned()),
                None,
                vec![mk_catalog_table(
                    "dbo",
                    "patients",
                    vec![(col_id, "email", None)],
                )],
            )
            .await
            .expect("snap_a");
        let snap_b = store
            .register_snapshot(
                conn.id,
                "order-b.bak".to_owned(),
                Some("synth".to_owned()),
                None,
                vec![mk_catalog_table(
                    "dbo",
                    "patients",
                    vec![(col_id, "email", None)],
                )],
            )
            .await
            .expect("snap_b");

        // Register suggestions intentionally out of (table_ref, column_name) order, plus a tie on
        // ("dbo.alpha", "col_a") and an unrelated suggestion on snap_b.
        let entries = [
            (snap_a.id, "dbo.zeta", "col_z", vec!["z-sample"]),
            (snap_a.id, "dbo.alpha", "col_b", vec!["ab-sample"]),
            (snap_a.id, "dbo.alpha", "col_a", vec!["aa-sample-1"]),
            (snap_a.id, "dbo.alpha", "col_a", vec!["aa-sample-2"]),
            (snap_b.id, "dbo.alpha", "col_a", vec!["other-snap"]),
        ];
        for (sid, table_ref, col_name, samples) in entries {
            store
                .register_classification_suggestion(NewClassificationSuggestion {
                    snapshot_id: sid,
                    column_id: col_id,
                    table_ref: table_ref.to_owned(),
                    column_name: col_name.to_owned(),
                    suggested_label: ClassificationLabel::Confidential,
                    detector: "heuristic".to_owned(),
                    score: 0.75,
                    match_rate: Some(0.75),
                    masked_samples: samples.into_iter().map(str::to_owned).collect(),
                    unmasked_samples: Sensitive::new(Zeroizing::new(Vec::new())),
                })
                .await
                .expect("register suggestion");
        }

        let without_samples = store
            .list_classifications(snap_a.id, false)
            .await
            .expect("list without samples");
        let with_samples = store
            .list_classifications(snap_a.id, true)
            .await
            .expect("list with samples");

        assert_eq!(without_samples.len(), 4);
        assert_eq!(with_samples.len(), 4);

        // Identical ordering by (table_ref, column_name, id).
        let keys_without: Vec<(&str, &str, Uuid)> = without_samples
            .iter()
            .map(|s| (s.table_ref.as_str(), s.column_name.as_str(), s.id))
            .collect();
        let keys_with: Vec<(&str, &str, Uuid)> = with_samples
            .iter()
            .map(|s| (s.table_ref.as_str(), s.column_name.as_str(), s.id))
            .collect();
        assert_eq!(keys_without, keys_with);
        let mut expected_keys = keys_with.clone();
        expected_keys.sort();
        assert_eq!(keys_with, expected_keys);

        // When include_masked_samples is false, masked_samples must be empty; when true, non-empty.
        assert!(without_samples.iter().all(|s| s.masked_samples.is_empty()));
        assert!(with_samples.iter().all(|s| !s.masked_samples.is_empty()));
        assert_snapshot_and_suggestion_indexes_consistent(&store);
    }

    #[tokio::test]
    async fn snapshot_and_suggestion_secondary_index_scaling() {
        use std::time::Instant;

        use crate::models::{PolicyColumnRule, PolicyPreviewRequest, PolicyTableRule};

        let store = InMemoryStore::new();
        let admin = mk_fast_user(&store, "bench-admin", vec![Role::Admin]).await;
        let sink = store
            .create_sink(
                &admin,
                CreateSinkRequest {
                    name: "scale-idx-sink".to_owned(),
                    kind: "iceberg".to_owned(),
                    object_store_url: Some("s3://synthetic-lake/scale-idx".to_owned()),
                    config: json!({}),
                    secret_id: None,
                },
            )
            .await
            .expect("create sink");

        // Target connection with a small, fixed workload: 2 snapshots and 10 suggestions on the latest.
        let target_conn = store
            .create_connection(
                &admin,
                CreateConnectionRequest {
                    name: "target-conn".to_owned(),
                    kind: "postgres".to_owned(),
                    config: json!({"host": "localhost", "port": 5432, "database": "synth"}),
                    secret_id: None,
                },
            )
            .await
            .expect("create target conn");

        let target_col_id = Uuid::new_v4();
        let target_table = mk_catalog_table(
            "dbo",
            "patients",
            vec![(target_col_id, "email", Some("phi.direct"))],
        );
        let _old_snap = store
            .register_snapshot(
                target_conn.id,
                "target-snap-0.bak".to_owned(),
                Some("synth".to_owned()),
                None,
                vec![target_table.clone()],
            )
            .await
            .expect("register old target snap");
        let target_snap = store
            .register_snapshot(
                target_conn.id,
                "target-snap-1.bak".to_owned(),
                Some("synth".to_owned()),
                None,
                vec![target_table.clone()],
            )
            .await
            .expect("register target snap");

        for i in 0..10 {
            store
                .register_classification_suggestion(NewClassificationSuggestion {
                    snapshot_id: target_snap.id,
                    column_id: target_col_id,
                    table_ref: if i == 0 {
                        "dbo.patients".to_owned()
                    } else {
                        format!("dbo.other_table_{i:02}")
                    },
                    column_name: if i == 0 {
                        "email".to_owned()
                    } else {
                        format!("col_{i:02}")
                    },
                    suggested_label: ClassificationLabel::PhiDirect,
                    detector: "regex".to_owned(),
                    score: 0.95,
                    match_rate: Some(0.95),
                    masked_samples: vec![
                        "m***@example.test".to_owned(),
                        "n***@example.test".to_owned(),
                        "o***@example.test".to_owned(),
                    ],
                    unmasked_samples: Sensitive::new(Zeroizing::new(Vec::new())),
                })
                .await
                .expect("register target suggestion");
        }

        let target_policy = store
            .create_policy(
                &admin,
                CreatePolicyRequest {
                    name: "target-preview-policy".to_owned(),
                    description: String::new(),
                    connection_id: target_conn.id,
                    sink_id: sink.id,
                    environment: PolicyEnvironment::LowerEnv,
                    target_mode: TargetMode::Lake,
                },
            )
            .await
            .expect("create target policy");

        // Populate unrelated background connections with many historical snapshots and suggestions.
        const BG_CONNECTIONS: usize = 20;
        const SNAPS_PER_BG_CONN: usize = 60;
        const SUGS_PER_BG_SNAP: usize = 20;
        for c in 0..BG_CONNECTIONS {
            let bg_conn = store
                .create_connection(
                    &admin,
                    CreateConnectionRequest {
                        name: format!("bg-conn-{c:02}"),
                        kind: "postgres".to_owned(),
                        config: json!({"host": "localhost", "port": 5432, "database": "synth"}),
                        secret_id: None,
                    },
                )
                .await
                .expect("create bg conn");
            for s in 0..SNAPS_PER_BG_CONN {
                let col_id = Uuid::new_v4();
                let snap = store
                    .register_snapshot(
                        bg_conn.id,
                        format!("bg-{c:02}-snap-{s:04}.bak"),
                        Some("synth".to_owned()),
                        None,
                        vec![mk_catalog_table(
                            "dbo",
                            "events",
                            vec![(col_id, "payload", None)],
                        )],
                    )
                    .await
                    .expect("register bg snap");
                for k in 0..SUGS_PER_BG_SNAP {
                    store
                        .register_classification_suggestion(NewClassificationSuggestion {
                            snapshot_id: snap.id,
                            column_id: col_id,
                            table_ref: format!("dbo.bg_table_{:02}", k % 5),
                            column_name: format!("col_{k:02}"),
                            suggested_label: ClassificationLabel::Confidential,
                            detector: "heuristic".to_owned(),
                            score: 0.7,
                            match_rate: Some(0.5),
                            masked_samples: vec![
                                "mask-a".to_owned(),
                                "mask-b".to_owned(),
                                "mask-c".to_owned(),
                            ],
                            unmasked_samples: Sensitive::new(Zeroizing::new(Vec::new())),
                        })
                        .await
                        .expect("register bg suggestion");
                }
            }
        }

        const ITERS: usize = 50;
        let t_list = Instant::now();
        for _ in 0..ITERS {
            let items = store
                .list_classifications(target_snap.id, false)
                .await
                .expect("list_classifications");
            assert_eq!(items.len(), 10);
            assert!(items.iter().all(|s| s.masked_samples.is_empty()));
        }
        let list_elapsed = t_list.elapsed();

        let preview_req = PolicyPreviewRequest {
            snapshot_id: None,
            table_rule: PolicyTableRule {
                mode: crate::models::TableMode::DeIdentify,
                schema_name: "dbo".to_owned(),
                table_name: "patients".to_owned(),
                entity_type: None,
                entity_key_column: None,
                columns: vec![PolicyColumnRule {
                    column: "email".to_owned(),
                    classification: Some(ClassificationLabel::PhiDirect),
                    action: ColumnAction::Tokenize,
                    entity_type: None,
                    key_name: None,
                    transform_params: None,
                    preset_id: None,
                }],
                rows: Vec::new(),
            },
            column: Some("email".to_owned()),
            use_unmasked: false,
            reason: None,
        };
        let t_preview = Instant::now();
        for _ in 0..ITERS {
            let ctx = store
                .load_policy_preview_context(&admin, target_policy.id, &preview_req)
                .await
                .expect("load_policy_preview_context");
            assert_eq!(ctx.snapshot_id, Some(target_snap.id));
            assert!(ctx.column_samples.contains_key("email"));
        }
        let preview_elapsed = t_preview.elapsed();

        let t_complete = Instant::now();
        for i in 0..5 {
            let job = store
                .enqueue_discovery_job(&admin, target_conn.id)
                .await
                .expect("enqueue");
            let leased = store
                .lease_next_discovery_job(
                    LeaseDiscoveryJobRequest {
                        worker_id: "bench-worker".to_owned(),
                        lease_ttl_secs: Some(60),
                    },
                    Timestamp::now(),
                )
                .await
                .expect("lease")
                .expect("leased job");
            assert_eq!(leased.job.id, job.id);
            let completed = store
                .complete_discovery_job(
                    &admin,
                    job.id,
                    CompleteDiscoveryJobRequest {
                        worker_id: "bench-worker".to_owned(),
                        snapshot_key: format!("target-complete-{i}.bak"),
                        database_name: Some("synth".to_owned()),
                        backup_lsn: None,
                        tables: vec![target_table.clone()],
                        suggestions: vec![],
                    },
                )
                .await
                .expect("complete discovery job");
            assert!(!completed.idempotent_retry);
        }
        let complete_elapsed = t_complete.elapsed();

        assert_snapshot_and_suggestion_indexes_consistent(&store);
        {
            let guard = store.read().expect("read");
            assert_eq!(
                guard
                    .snapshots_by_connection
                    .get(&target_conn.id)
                    .map(BTreeSet::len),
                Some(7)
            );
            assert_eq!(
                guard
                    .suggestions_by_snapshot
                    .get(&target_snap.id)
                    .map(BTreeSet::len),
                Some(10)
            );
        }

        eprintln!(
            "BENCHMARK (bg: {} snaps, {} suggestions): list_classifications(x{})={:?} ({:?}/op), load_policy_preview_context(x{})={:?} ({:?}/op), complete_discovery_job(x5)={:?} ({:?}/op)",
            BG_CONNECTIONS * SNAPS_PER_BG_CONN,
            BG_CONNECTIONS * SNAPS_PER_BG_CONN * SUGS_PER_BG_SNAP,
            ITERS,
            list_elapsed,
            list_elapsed / ITERS as u32,
            ITERS,
            preview_elapsed,
            preview_elapsed / ITERS as u32,
            complete_elapsed,
            complete_elapsed / 5,
        );
    }

    async fn setup_retry_test_pipeline(
        store: &InMemoryStore,
        op: &AuthUser,
        approver: &AuthUser,
        suffix: &str,
    ) -> (Uuid, Uuid, Uuid) {
        let conn = store
            .create_connection(
                op,
                CreateConnectionRequest {
                    name: format!("conn-retry-{suffix}"),
                    kind: "postgres".to_owned(),
                    config: json!({"host": "pg-synth.local", "database": "synth"}),
                    secret_id: None,
                },
            )
            .await
            .expect("create connection");
        let sink = store
            .create_sink(
                op,
                CreateSinkRequest {
                    name: format!("sink-retry-{suffix}"),
                    kind: "clickhouse".to_owned(),
                    object_store_url: None,
                    config: json!({"host": "ch-synth.local", "database": "synth"}),
                    secret_id: None,
                },
            )
            .await
            .expect("create sink");
        let policy = store
            .create_policy(
                op,
                CreatePolicyRequest {
                    name: format!("policy-retry-{suffix}"),
                    description: "synthetic retry policy".to_owned(),
                    connection_id: conn.id,
                    sink_id: sink.id,
                    environment: PolicyEnvironment::LowerEnv,
                    target_mode: TargetMode::Raw,
                },
            )
            .await
            .expect("create policy");
        let pv = store
            .create_policy_version(
                op,
                policy.id,
                CreatePolicyVersionRequest {
                    definition: mk_single_col_policy_def(
                        "dbo",
                        "Patients",
                        "patient_id",
                        Some(ClassificationLabel::Public),
                        ColumnAction::Keep,
                    ),
                },
            )
            .await
            .expect("create policy version");
        store
            .submit_policy_version(op, policy.id, pv.version)
            .await
            .expect("submit policy version");
        store
            .approve_policy_version(
                approver,
                policy.id,
                pv.version,
                ApprovalDecisionRequest {
                    comment: "approved for synthetic retry test".to_owned(),
                },
            )
            .await
            .expect("approve policy version");
        let pipe = store
            .create_pipeline(
                op,
                CreatePipelineRequest {
                    name: format!("pipe-retry-{suffix}"),
                    connection_id: conn.id,
                    policy_id: policy.id,
                    policy_version: pv.version,
                    sink_id: sink.id,
                    target_mode: TargetMode::Raw,
                    drift_policy: Some(DriftPolicy::Warn),
                    schedule_cron: None,
                    schedule_timezone: None,
                },
            )
            .await
            .expect("create pipeline");
        (pipe.id, policy.id, pv.id)
    }

    #[tokio::test]
    async fn retry_failed_partitions_requeues_unfinished_preserves_completed_and_commits() {
        use crate::models::PartitionWriteManifest;

        let store = InMemoryStore::new();
        let op = mk_fast_user(&store, "op-retry", vec![Role::DataSteward, Role::Operator]).await;
        let approver = mk_fast_user(&store, "app-retry", vec![Role::Approver]).await;
        let (pipe_id, _, _) = setup_retry_test_pipeline(&store, &op, &approver, "full").await;

        let run = store
            .start_run(
                &op,
                pipe_id,
                StartRunRequest {
                    snapshot_id: None,
                    partition_count: Some(3),
                },
            )
            .await
            .expect("start run");
        assert_eq!(run.partitions.len(), 3);
        let t0 = Timestamp::now();

        // Lease and complete partition 0.
        let p0 = store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: "worker-1".to_owned(),
                    run_id: Some(run.id),
                    lease_ttl_secs: Some(60),
                },
                t0,
            )
            .await
            .expect("lease p0")
            .expect("p0 leased");
        let p0_manifest = PartitionWriteManifest {
            partition_id: p0.partition_id.clone(),
            rows_in: 120,
            rows_out: 115,
            bytes_written: 4096,
            artifact_ids: vec!["block-p0".to_owned()],
        };
        store
            .complete_partition(
                p0.id,
                CompletePartitionRequest {
                    worker_id: "worker-1".to_owned(),
                    write_manifest: p0_manifest.clone(),
                    lineage_edges: vec![ReportedLineageEdge {
                        source_table: "dbo.Patients".to_owned(),
                        source_column: "patient_id".to_owned(),
                        rule: "pass".to_owned(),
                        dest_table: "dbo.Patients".to_owned(),
                        dest_column: "patient_id".to_owned(),
                    }],
                },
            )
            .await
            .expect("complete p0");

        // Lease partition 1, persist a checkpoint, then fail it terminally (partition 2 stays Pending).
        let p1 = store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: "worker-2".to_owned(),
                    run_id: Some(run.id),
                    lease_ttl_secs: Some(60),
                },
                t0,
            )
            .await
            .expect("lease p1")
            .expect("p1 leased");
        let saved_checkpoint = json!({"batch": 42, "last_key": "k-42"});
        store
            .heartbeat_partition(
                p1.id,
                HeartbeatRequest {
                    worker_id: "worker-2".to_owned(),
                    lease_ttl_secs: Some(60),
                    checkpoint: Some(saved_checkpoint.clone()),
                },
                t0,
            )
            .await
            .expect("heartbeat p1");
        store
            .fail_partition(
                p1.id,
                FailPartitionRequest {
                    worker_id: "worker-2".to_owned(),
                    error_kind: "transient".to_owned(),
                    error_detail: "sink write timeout".to_owned(),
                    retryable: false,
                },
            )
            .await
            .expect("fail p1");

        // Run is failed and no partition can be leased while failed.
        let failed = store.get_run(run.id).await.expect("get failed run");
        assert_eq!(failed.status, RunStatus::Failed);
        assert!(failed.finished_at.is_some());
        assert!(
            store
                .lease_next_partition(
                    LeasePartitionRequest {
                        worker_id: "worker-3".to_owned(),
                        run_id: Some(run.id),
                        lease_ttl_secs: Some(60),
                    },
                    t0,
                )
                .await
                .expect("lease while failed")
                .is_none()
        );

        // Retry failed partitions in place.
        let retried = store
            .retry_failed_partitions(&op, run.id, RetryFailedPartitionsRequest::default())
            .await
            .expect("retry failed partitions");
        assert_eq!(retried.status, RunStatus::Running);
        assert!(retried.finished_at.is_none());
        assert_eq!(retried.rows_in, 120);
        assert_eq!(retried.rows_out, 115);
        assert_eq!(retried.bytes_written, 4096);

        let p0_after = retried.partitions.iter().find(|p| p.id == p0.id).unwrap();
        assert_eq!(p0_after.status, PartitionStatus::Completed);
        assert_eq!(p0_after.write_manifest.as_ref(), Some(&p0_manifest));

        let p1_after = retried.partitions.iter().find(|p| p.id == p1.id).unwrap();
        assert_eq!(p1_after.status, PartitionStatus::Pending);
        assert_eq!(p1_after.attempts, 1);
        assert_eq!(p1_after.max_attempts, DEFAULT_MAX_ATTEMPTS * 2);
        assert!(p1_after.lease_owner.is_none());
        assert!(p1_after.lease_expires_at.is_none());
        assert!(p1_after.error_kind.is_none());
        assert!(p1_after.error_detail.is_none());
        assert_eq!(p1_after.checkpoint, Some(saved_checkpoint));

        // Audit log contains signed run.retry_failed entry with actor and retried partition IDs.
        let audit = store
            .list_audit(AuditListParams {
                action: Some("run.retry_failed".to_owned()),
                ..Default::default()
            })
            .await
            .expect("list audit");
        assert_eq!(audit.entries.len(), 1);
        assert_eq!(audit.entries[0].actor_id, Some(op.id()));
        assert_eq!(audit.entries[0].resource_id, run.id.to_string());
        assert_eq!(
            audit.entries[0].metadata["retried_partition_ids"],
            json!([p1.partition_id])
        );

        // Workers lease ONLY the two unfinished partitions (p1 and p2), never p0.
        let mut leased_ids = Vec::new();
        while let Some(part) = store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: "worker-recovery".to_owned(),
                    run_id: Some(run.id),
                    lease_ttl_secs: Some(60),
                },
                t0,
            )
            .await
            .expect("lease recovered")
        {
            assert_ne!(part.id, p0.id, "completed partition must not be re-leased");
            leased_ids.push(part.id);
            store
                .complete_partition(
                    part.id,
                    CompletePartitionRequest {
                        worker_id: "worker-recovery".to_owned(),
                        write_manifest: PartitionWriteManifest {
                            partition_id: part.partition_id.clone(),
                            rows_in: 100,
                            rows_out: 100,
                            bytes_written: 2048,
                            artifact_ids: vec![format!("block-{}", part.partition_id)],
                        },
                        lineage_edges: vec![],
                    },
                )
                .await
                .expect("complete recovered partition");
        }
        assert_eq!(leased_ids.len(), 2);

        // Commit succeeds and compliance report totals match exact sum without double counting.
        let committed = store
            .commit_run(
                &op,
                run.id,
                CommitRunRequest {
                    commit_id: "commit-recovered-1".to_owned(),
                    leak_scan_passed: true,
                    fuzzy_pages_measured: 0,
                },
            )
            .await
            .expect("commit recovered run");
        assert_eq!(committed.status, RunStatus::Committed);
        assert_eq!(committed.rows_in, 320);
        assert_eq!(committed.rows_out, 315);
        assert_eq!(committed.bytes_written, 4096 + 2048 * 2);

        let report = store
            .get_compliance_report(run.id)
            .await
            .expect("compliance report");
        assert_eq!(report.rows_in, 320);
        assert_eq!(report.rows_out, 315);
        assert!(report.leak_scan_passed);

        let lineage = store.get_lineage(run.id).await.expect("lineage");
        assert_eq!(lineage.len(), 1);
    }

    #[tokio::test]
    async fn retry_failed_partitions_enforces_guardrails_and_single_partition_targeting() {
        let store = InMemoryStore::new();
        let op = mk_fast_user(&store, "op-guard", vec![Role::DataSteward, Role::Operator]).await;
        let approver = mk_fast_user(&store, "app-guard", vec![Role::Approver]).await;
        let (pipe_id, policy_id, _) =
            setup_retry_test_pipeline(&store, &op, &approver, "guard").await;
        let t0 = Timestamp::now();

        let run = store
            .start_run(
                &op,
                pipe_id,
                StartRunRequest {
                    snapshot_id: None,
                    partition_count: Some(2),
                },
            )
            .await
            .expect("start run");

        // Planned run -> 409 Conflict.
        let err = store
            .retry_failed_partitions(&op, run.id, RetryFailedPartitionsRequest::default())
            .await
            .expect_err("planned run cannot retry");
        assert!(matches!(err, ServerError::Conflict(_)));

        // Validation: additional_attempts == 0 or empty partition_ids -> Validation error.
        let err = store
            .retry_failed_partitions(
                &op,
                run.id,
                RetryFailedPartitionsRequest {
                    partition_ids: None,
                    additional_attempts: Some(0),
                },
            )
            .await
            .expect_err("zero additional_attempts rejected");
        assert!(matches!(err, ServerError::Validation(_)));

        let err = store
            .retry_failed_partitions(
                &op,
                run.id,
                RetryFailedPartitionsRequest {
                    partition_ids: Some(vec![]),
                    additional_attempts: None,
                },
            )
            .await
            .expect_err("empty partition_ids rejected");
        assert!(matches!(err, ServerError::Validation(_)));

        // Lease p0 -> run is Running -> 409 Conflict.
        let p0 = store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: "w1".to_owned(),
                    run_id: Some(run.id),
                    lease_ttl_secs: Some(60),
                },
                t0,
            )
            .await
            .expect("lease p0")
            .expect("p0");
        let err = store
            .retry_failed_partitions(&op, run.id, RetryFailedPartitionsRequest::default())
            .await
            .expect_err("running run cannot retry");
        assert!(matches!(err, ServerError::Conflict(_)));

        // Fail p0 terminally -> run becomes Failed.
        store
            .fail_partition(
                p0.id,
                FailPartitionRequest {
                    worker_id: "w1".to_owned(),
                    error_kind: "transient".to_owned(),
                    error_detail: "timeout".to_owned(),
                    retryable: false,
                },
            )
            .await
            .expect("fail p0");

        // Unknown partition ID -> NotFound.
        let err = store
            .retry_failed_partitions(
                &op,
                run.id,
                RetryFailedPartitionsRequest {
                    partition_ids: Some(vec!["does-not-exist".to_owned()]),
                    additional_attempts: None,
                },
            )
            .await
            .expect_err("unknown partition rejected");
        assert!(matches!(err, ServerError::NotFound { .. }));

        // Missing stage_id -> Conflict.
        {
            let mut guard = store.write().expect("write lock");
            guard.runs.get_mut(&run.id).unwrap().stage_id = None;
        }
        let err = store
            .retry_failed_partitions(&op, run.id, RetryFailedPartitionsRequest::default())
            .await
            .expect_err("missing stage_id rejected");
        assert!(matches!(err, ServerError::Conflict(_)));
        {
            let mut guard = store.write().expect("write lock");
            guard.runs.get_mut(&run.id).unwrap().stage_id = Some("stage_restored".to_owned());
        }

        // Single-partition retry by partition_id with custom additional_attempts succeeds.
        let retried = store
            .retry_failed_partitions(
                &op,
                run.id,
                RetryFailedPartitionsRequest {
                    partition_ids: Some(vec![p0.partition_id.clone()]),
                    additional_attempts: Some(2),
                },
            )
            .await
            .expect("single partition retry");
        let p0_retried = retried.partitions.iter().find(|p| p.id == p0.id).unwrap();
        assert_eq!(p0_retried.max_attempts, DEFAULT_MAX_ATTEMPTS + 2);
        assert_eq!(p0_retried.status, PartitionStatus::Pending);

        // Fail again and retire the policy version by approving v2 -> retry rejected with Conflict.
        let p0_re = store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: "w2".to_owned(),
                    run_id: Some(run.id),
                    lease_ttl_secs: Some(60),
                },
                t0,
            )
            .await
            .expect("re-lease p0")
            .expect("p0_re");
        store
            .fail_partition(
                p0_re.id,
                FailPartitionRequest {
                    worker_id: "w2".to_owned(),
                    error_kind: "transient".to_owned(),
                    error_detail: "timeout 2".to_owned(),
                    retryable: false,
                },
            )
            .await
            .expect("fail p0 again");

        let pv2 = store
            .create_policy_version(
                &op,
                policy_id,
                CreatePolicyVersionRequest {
                    definition: mk_single_col_policy_def(
                        "dbo",
                        "Patients",
                        "patient_id",
                        Some(ClassificationLabel::Public),
                        ColumnAction::Keep,
                    ),
                },
            )
            .await
            .expect("create pv2");
        store
            .submit_policy_version(&op, policy_id, pv2.version)
            .await
            .expect("submit pv2");
        store
            .approve_policy_version(
                &approver,
                policy_id,
                pv2.version,
                ApprovalDecisionRequest {
                    comment: "supersede v1".to_owned(),
                },
            )
            .await
            .expect("approve pv2");

        let err = store
            .retry_failed_partitions(&op, run.id, RetryFailedPartitionsRequest::default())
            .await
            .expect_err("retired policy version rejected");
        assert!(matches!(err, ServerError::Conflict(_)));

        // Aborted run -> 409 Conflict.
        store
            .abort_run(
                &op,
                run.id,
                AbortRunRequest {
                    reason: "cancelled".to_owned(),
                },
            )
            .await
            .expect("abort run");
        let err = store
            .retry_failed_partitions(&op, run.id, RetryFailedPartitionsRequest::default())
            .await
            .expect_err("aborted run cannot retry");
        assert!(matches!(err, ServerError::Conflict(_)));
    }

    #[tokio::test]
    async fn complete_partition_reconciles_run_back_to_failed_when_other_partitions_remain_failed()
    {
        let store = InMemoryStore::new();
        let op = mk_fast_user(&store, "op-seq", vec![Role::DataSteward, Role::Operator]).await;
        let approver = mk_fast_user(&store, "app-seq", vec![Role::Approver]).await;
        let (pipe_id, _, _) = setup_retry_test_pipeline(&store, &op, &approver, "seq").await;
        let t0 = Timestamp::now();

        let run = store
            .start_run(
                &op,
                pipe_id,
                StartRunRequest {
                    snapshot_id: None,
                    partition_count: Some(2),
                },
            )
            .await
            .expect("start run");

        // Lease both partitions and fail both terminally.
        let p0 = store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: "w1".to_owned(),
                    run_id: Some(run.id),
                    lease_ttl_secs: Some(60),
                },
                t0,
            )
            .await
            .expect("lease p0")
            .expect("p0");
        let p1 = store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: "w2".to_owned(),
                    run_id: Some(run.id),
                    lease_ttl_secs: Some(60),
                },
                t0,
            )
            .await
            .expect("lease p1")
            .expect("p1");

        for (part, worker) in [(&p0, "w1"), (&p1, "w2")] {
            store
                .fail_partition(
                    part.id,
                    FailPartitionRequest {
                        worker_id: worker.to_owned(),
                        error_kind: "transient".to_owned(),
                        error_detail: "write timeout".to_owned(),
                        retryable: false,
                    },
                )
                .await
                .expect("fail partition");
        }

        // Retry only p0 -> run moves to Running while p1 remains Failed.
        let after_first_retry = store
            .retry_failed_partitions(
                &op,
                run.id,
                RetryFailedPartitionsRequest {
                    partition_ids: Some(vec![p0.partition_id.clone()]),
                    additional_attempts: None,
                },
            )
            .await
            .expect("retry p0");
        assert_eq!(after_first_retry.status, RunStatus::Running);
        assert!(after_first_retry.finished_at.is_none());

        // Lease and complete p0 -> zero Pending/Leased remain while p1 is still Failed.
        let p0_retried = store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: "w3".to_owned(),
                    run_id: Some(run.id),
                    lease_ttl_secs: Some(60),
                },
                t0,
            )
            .await
            .expect("lease retried p0")
            .expect("p0_retried");
        assert_eq!(p0_retried.id, p0.id);

        store
            .complete_partition(
                p0_retried.id,
                CompletePartitionRequest {
                    worker_id: "w3".to_owned(),
                    write_manifest: crate::models::PartitionWriteManifest {
                        partition_id: p0.partition_id.clone(),
                        rows_in: 120,
                        rows_out: 120,
                        bytes_written: 1024,
                        artifact_ids: vec!["blk-p0".to_owned()],
                    },
                    lineage_edges: vec![],
                },
            )
            .await
            .expect("complete p0");

        // Run must reconcile back to Failed with finished_at set and indexes deactivated.
        let reconciled = store.get_run(run.id).await.expect("get reconciled run");
        assert_eq!(reconciled.status, RunStatus::Failed);
        assert!(reconciled.finished_at.is_some());
        {
            let guard = store.read().expect("read lock");
            assert!(!guard.pending_by_run.contains_key(&run.id));
        }

        // Commit is still blocked while p1 is Failed.
        let commit_err = store
            .commit_run(
                &op,
                run.id,
                CommitRunRequest {
                    commit_id: "commit-premature".to_owned(),
                    leak_scan_passed: true,
                    fuzzy_pages_measured: 0,
                },
            )
            .await
            .expect_err("cannot commit with failed partition");
        assert!(matches!(commit_err, ServerError::Conflict(_)));

        // Retry remaining failed partition p1, complete it, and commit successfully.
        let after_second_retry = store
            .retry_failed_partitions(&op, run.id, RetryFailedPartitionsRequest::default())
            .await
            .expect("retry p1");
        assert_eq!(after_second_retry.status, RunStatus::Running);
        assert!(after_second_retry.finished_at.is_none());

        let p1_retried = store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: "w4".to_owned(),
                    run_id: Some(run.id),
                    lease_ttl_secs: Some(60),
                },
                t0,
            )
            .await
            .expect("lease retried p1")
            .expect("p1_retried");
        assert_eq!(p1_retried.id, p1.id);

        store
            .complete_partition(
                p1_retried.id,
                CompletePartitionRequest {
                    worker_id: "w4".to_owned(),
                    write_manifest: crate::models::PartitionWriteManifest {
                        partition_id: p1.partition_id.clone(),
                        rows_in: 80,
                        rows_out: 80,
                        bytes_written: 512,
                        artifact_ids: vec!["blk-p1".to_owned()],
                    },
                    lineage_edges: vec![],
                },
            )
            .await
            .expect("complete p1");

        let committed = store
            .commit_run(
                &op,
                run.id,
                CommitRunRequest {
                    commit_id: "commit-seq-1".to_owned(),
                    leak_scan_passed: true,
                    fuzzy_pages_measured: 0,
                },
            )
            .await
            .expect("commit after sequential recovery");
        assert_eq!(committed.status, RunStatus::Committed);
        assert_eq!(committed.rows_in, 200);
        assert_eq!(committed.rows_out, 200);
        assert_eq!(committed.bytes_written, 1536);
    }

    #[tokio::test]
    async fn retry_failed_partitions_allows_retrying_remaining_failed_while_running() {
        let store = InMemoryStore::new();
        let op = mk_fast_user(&store, "op-conc", vec![Role::DataSteward, Role::Operator]).await;
        let approver = mk_fast_user(&store, "app-conc", vec![Role::Approver]).await;
        let (pipe_id, _, _) = setup_retry_test_pipeline(&store, &op, &approver, "conc").await;
        let t0 = Timestamp::now();

        let run = store
            .start_run(
                &op,
                pipe_id,
                StartRunRequest {
                    snapshot_id: None,
                    partition_count: Some(2),
                },
            )
            .await
            .expect("start run");

        let p0 = store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: "w1".to_owned(),
                    run_id: Some(run.id),
                    lease_ttl_secs: Some(60),
                },
                t0,
            )
            .await
            .expect("lease p0")
            .expect("p0");
        let p1 = store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: "w2".to_owned(),
                    run_id: Some(run.id),
                    lease_ttl_secs: Some(60),
                },
                t0,
            )
            .await
            .expect("lease p1")
            .expect("p1");

        for (part, worker) in [(&p0, "w1"), (&p1, "w2")] {
            store
                .fail_partition(
                    part.id,
                    FailPartitionRequest {
                        worker_id: worker.to_owned(),
                        error_kind: "transient".to_owned(),
                        error_detail: "io timeout".to_owned(),
                        retryable: false,
                    },
                )
                .await
                .expect("fail partition");
        }

        // Retry p0 and lease it so the run is Running with p0 Leased and p1 Failed.
        store
            .retry_failed_partitions(
                &op,
                run.id,
                RetryFailedPartitionsRequest {
                    partition_ids: Some(vec![p0.partition_id.clone()]),
                    additional_attempts: None,
                },
            )
            .await
            .expect("retry p0");
        let p0_leased = store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: "w3".to_owned(),
                    run_id: Some(run.id),
                    lease_ttl_secs: Some(60),
                },
                t0,
            )
            .await
            .expect("lease p0")
            .expect("p0_leased");
        assert_eq!(p0_leased.id, p0.id);

        // Targeting the already-leased partition still fails with 409 Conflict.
        let err = store
            .retry_failed_partitions(
                &op,
                run.id,
                RetryFailedPartitionsRequest {
                    partition_ids: Some(vec![p0.partition_id.clone()]),
                    additional_attempts: None,
                },
            )
            .await
            .expect_err("cannot retry leased partition");
        assert!(matches!(err, ServerError::Conflict(_)));

        // Retry p1 while the run is Running and p0 is still Leased.
        let after_concurrent_retry = store
            .retry_failed_partitions(
                &op,
                run.id,
                RetryFailedPartitionsRequest {
                    partition_ids: Some(vec![p1.partition_id.clone()]),
                    additional_attempts: Some(2),
                },
            )
            .await
            .expect("retry p1 while running");
        assert_eq!(after_concurrent_retry.status, RunStatus::Running);
        assert!(after_concurrent_retry.finished_at.is_none());
        let p0_state = after_concurrent_retry
            .partitions
            .iter()
            .find(|p| p.id == p0.id)
            .expect("p0 present");
        let p1_state = after_concurrent_retry
            .partitions
            .iter()
            .find(|p| p.id == p1.id)
            .expect("p1 present");
        assert_eq!(p0_state.status, PartitionStatus::Leased);
        assert_eq!(p1_state.status, PartitionStatus::Pending);
        assert_eq!(p1_state.max_attempts, DEFAULT_MAX_ATTEMPTS + 2);

        // Lease p1, complete both p0 and p1, and commit the run.
        let p1_leased = store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: "w4".to_owned(),
                    run_id: Some(run.id),
                    lease_ttl_secs: Some(60),
                },
                t0,
            )
            .await
            .expect("lease p1")
            .expect("p1_leased");
        assert_eq!(p1_leased.id, p1.id);

        for (part, worker) in [(&p0_leased, "w3"), (&p1_leased, "w4")] {
            store
                .complete_partition(
                    part.id,
                    CompletePartitionRequest {
                        worker_id: worker.to_owned(),
                        write_manifest: crate::models::PartitionWriteManifest {
                            partition_id: part.partition_id.clone(),
                            rows_in: 50,
                            rows_out: 50,
                            bytes_written: 512,
                            artifact_ids: vec![format!("blk-{}", part.partition_id)],
                        },
                        lineage_edges: vec![],
                    },
                )
                .await
                .expect("complete partition");
        }

        let committed = store
            .commit_run(
                &op,
                run.id,
                CommitRunRequest {
                    commit_id: "commit-conc-1".to_owned(),
                    leak_scan_passed: true,
                    fuzzy_pages_measured: 0,
                },
            )
            .await
            .expect("commit after concurrent recovery");
        assert_eq!(committed.status, RunStatus::Committed);
        assert_eq!(committed.rows_in, 100);
        assert_eq!(committed.rows_out, 100);
        assert_eq!(committed.bytes_written, 1024);
    }

    #[tokio::test]
    async fn list_policies_populates_latest_approved_version_across_lifecycle() {
        let store = InMemoryStore::new();
        let author = mk_fast_user(&store, "steward", vec![Role::DataSteward]).await;
        let approver = mk_fast_user(&store, "approver", vec![Role::Approver]).await;
        let conn = store
            .create_connection(
                &author,
                CreateConnectionRequest {
                    name: "policy-ver-src".to_owned(),
                    kind: "mssql-bak".to_owned(),
                    config: json!({"bucket": "synthetic-bucket"}),
                    secret_id: None,
                },
            )
            .await
            .expect("create connection");
        let sink = store
            .create_sink(
                &author,
                CreateSinkRequest {
                    name: "policy-ver-sink".to_owned(),
                    kind: "iceberg".to_owned(),
                    object_store_url: Some("s3://synthetic-lake/warehouse".to_owned()),
                    config: json!({}),
                    secret_id: None,
                },
            )
            .await
            .expect("create sink");
        let policy = store
            .create_policy(
                &author,
                CreatePolicyRequest {
                    name: "latest-approved-test".to_owned(),
                    description: String::new(),
                    connection_id: conn.id,
                    sink_id: sink.id,
                    environment: PolicyEnvironment::ProdAnalytics,
                    target_mode: TargetMode::Lake,
                },
            )
            .await
            .expect("create policy");
        assert_eq!(policy.latest_approved_version, None);

        let def = mk_single_col_policy_def(
            "dbo",
            "patients",
            "city",
            Some(ClassificationLabel::Public),
            ColumnAction::Keep,
        );

        // v1 draft + submit: still None until approved.
        let v1 = store
            .create_policy_version(
                &author,
                policy.id,
                CreatePolicyVersionRequest {
                    definition: def.clone(),
                },
            )
            .await
            .expect("create v1");
        store
            .submit_policy_version(&author, policy.id, v1.version)
            .await
            .expect("submit v1");
        let listed = store
            .list_policies(false)
            .await
            .expect("list after v1 submit");
        let listed_policy = listed.iter().find(|p| p.id == policy.id).expect("policy");
        assert_eq!(listed_policy.latest_approved_version, None);

        // Approve v1 -> latest_approved_version == Some(1).
        store
            .approve_policy_version(
                &approver,
                policy.id,
                v1.version,
                ApprovalDecisionRequest {
                    comment: "v1 ok".to_owned(),
                },
            )
            .await
            .expect("approve v1");
        let listed = store
            .list_policies(false)
            .await
            .expect("list after v1 approve");
        let listed_policy = listed.iter().find(|p| p.id == policy.id).expect("policy");
        assert_eq!(listed_policy.latest_approved_version, Some(1));

        // v2 rejected -> latest_approved_version remains Some(1).
        let v2 = store
            .create_policy_version(
                &author,
                policy.id,
                CreatePolicyVersionRequest {
                    definition: def.clone(),
                },
            )
            .await
            .expect("create v2");
        store
            .submit_policy_version(&author, policy.id, v2.version)
            .await
            .expect("submit v2");
        store
            .reject_policy_version(
                &approver,
                policy.id,
                v2.version,
                ApprovalDecisionRequest {
                    comment: "needs adjustment".to_owned(),
                },
            )
            .await
            .expect("reject v2");

        // v3 in_review -> latest_approved_version remains Some(1).
        let v3 = store
            .create_policy_version(
                &author,
                policy.id,
                CreatePolicyVersionRequest { definition: def },
            )
            .await
            .expect("create v3");
        store
            .submit_policy_version(&author, policy.id, v3.version)
            .await
            .expect("submit v3");
        let listed = store
            .list_policies(false)
            .await
            .expect("list after v3 submit");
        let listed_policy = listed.iter().find(|p| p.id == policy.id).expect("policy");
        assert_eq!(listed_policy.latest_version, 3);
        assert_eq!(
            listed_policy.latest_version_state,
            Some(PolicyVersionState::InReview)
        );
        assert_eq!(listed_policy.latest_approved_version, Some(1));

        // Approve v3 -> latest_approved_version advances to Some(3).
        store
            .approve_policy_version(
                &approver,
                policy.id,
                v3.version,
                ApprovalDecisionRequest {
                    comment: "v3 ok".to_owned(),
                },
            )
            .await
            .expect("approve v3");
        let listed = store
            .list_policies(false)
            .await
            .expect("list after v3 approve");
        let listed_policy = listed.iter().find(|p| p.id == policy.id).expect("policy");
        assert_eq!(listed_policy.latest_approved_version, Some(3));
    }

    fn assert_schema_change_indexes_consistent(store: &InMemoryStore) {
        let guard = store.read().expect("read store");
        let mut expected_ordered: BTreeSet<SchemaChangeOrderKey> = BTreeSet::new();
        let mut expected_by_conn: BTreeMap<Uuid, BTreeSet<SchemaChangeOrderKey>> = BTreeMap::new();
        let mut expected_by_snap: BTreeMap<Uuid, BTreeSet<Uuid>> = BTreeMap::new();
        let mut expected_unresolved: BTreeMap<Uuid, BTreeSet<Uuid>> = BTreeMap::new();

        for change in guard.schema_changes.values() {
            let key = schema_change_order_key(change);
            expected_ordered.insert(key.clone());
            expected_by_conn
                .entry(change.connection_id)
                .or_default()
                .insert(key);
            expected_by_snap
                .entry(change.snapshot_id)
                .or_default()
                .insert(change.id);
            if change.status == SchemaChangeStatus::Unresolved {
                expected_unresolved
                    .entry(change.connection_id)
                    .or_default()
                    .insert(change.id);
            }
        }

        assert_eq!(
            guard.schema_changes_ordered, expected_ordered,
            "schema_changes_ordered out of sync"
        );
        assert_eq!(
            guard.schema_changes_by_connection, expected_by_conn,
            "schema_changes_by_connection out of sync"
        );
        assert_eq!(
            guard.schema_changes_by_snapshot, expected_by_snap,
            "schema_changes_by_snapshot out of sync"
        );
        assert_eq!(
            guard.unresolved_schema_changes_by_connection, expected_unresolved,
            "unresolved_schema_changes_by_connection out of sync"
        );
    }

    async fn run_discovery_snapshot(
        store: &InMemoryStore,
        op: &AuthUser,
        connection_id: Uuid,
        worker_id: &str,
        snapshot_key: &str,
        tables: Vec<CatalogTableDto>,
    ) -> CompleteDiscoveryJobResponse {
        let job = store
            .enqueue_discovery_job(op, connection_id)
            .await
            .expect("enqueue discovery");
        let leased = store
            .lease_next_discovery_job(
                LeaseDiscoveryJobRequest {
                    worker_id: worker_id.to_owned(),
                    lease_ttl_secs: Some(60),
                },
                Timestamp::now(),
            )
            .await
            .expect("lease discovery")
            .expect("leased job");
        assert_eq!(leased.job.id, job.id);
        store
            .complete_discovery_job(
                op,
                job.id,
                CompleteDiscoveryJobRequest {
                    worker_id: worker_id.to_owned(),
                    snapshot_key: snapshot_key.to_owned(),
                    database_name: Some("clinical_synth".to_owned()),
                    backup_lsn: None,
                    tables,
                    suggestions: Vec::new(),
                },
            )
            .await
            .expect("complete discovery")
    }

    #[tokio::test]
    async fn schema_change_secondary_indexes_stay_consistent_across_lifecycle() {
        use crate::models::{PolicyColumnRule, PolicyDefinition, PolicyTableRule};

        let store = InMemoryStore::new();
        let op = mk_fast_user(&store, "op", vec![Role::Operator]).await;
        let author = mk_fast_user(&store, "author", vec![Role::DataSteward]).await;
        let approver = mk_fast_user(&store, "approver", vec![Role::Approver]).await;
        let conn_a = mk_discovery_connection(&store, &op, "drift-idx-a").await;
        let conn_b = mk_discovery_connection(&store, &op, "drift-idx-b").await;
        let sink = store
            .create_sink(
                &op,
                CreateSinkRequest {
                    name: "drift-idx-sink".to_owned(),
                    kind: "iceberg".to_owned(),
                    object_store_url: Some("s3://synthetic-lake/warehouse".to_owned()),
                    config: json!({}),
                    secret_id: None,
                },
            )
            .await
            .expect("create sink");

        // Initial snapshot on conn_a and conn_b.
        let base_tables = vec![mk_catalog_table(
            "dbo",
            "patients",
            vec![
                (Uuid::new_v4(), "id", Some("public")),
                (Uuid::new_v4(), "ssn", Some("phi.direct")),
                (Uuid::new_v4(), "email", Some("phi.direct")),
            ],
        )];
        let snap_a1 =
            run_discovery_snapshot(&store, &op, conn_a.id, "w1", "a-1.bak", base_tables.clone())
                .await;
        assert_eq!(snap_a1.schema_changes_detected, 0);
        let _snap_b1 =
            run_discovery_snapshot(&store, &op, conn_b.id, "w1", "b-1.bak", base_tables.clone())
                .await;
        assert_schema_change_indexes_consistent(&store);

        // Approve a policy on conn_a referencing `dbo.patients.ssn` and `dbo.patients.email`.
        let policy = store
            .create_policy(
                &author,
                CreatePolicyRequest {
                    name: "patients-policy".to_owned(),
                    description: String::new(),
                    connection_id: conn_a.id,
                    sink_id: sink.id,
                    environment: PolicyEnvironment::ProdAnalytics,
                    target_mode: TargetMode::Lake,
                },
            )
            .await
            .expect("create policy");
        let v1_def = PolicyDefinition {
            subsetting: None,
            tables: vec![PolicyTableRule {
                mode: crate::models::TableMode::DeIdentify,
                schema_name: "dbo".to_owned(),
                table_name: "patients".to_owned(),
                entity_type: None,
                entity_key_column: None,
                columns: vec![
                    PolicyColumnRule {
                        column: "ssn".to_owned(),
                        classification: Some(ClassificationLabel::PhiDirect),
                        action: ColumnAction::Tokenize,
                        entity_type: Some("patient".to_owned()),
                        key_name: None,
                        transform_params: None,
                        preset_id: None,
                    },
                    PolicyColumnRule {
                        column: "email".to_owned(),
                        classification: Some(ClassificationLabel::PhiDirect),
                        action: ColumnAction::Keep,
                        entity_type: None,
                        key_name: None,
                        transform_params: None,
                        preset_id: None,
                    },
                ],
                rows: Vec::new(),
            }],
        };
        let v1 = store
            .create_policy_version(
                &author,
                policy.id,
                CreatePolicyVersionRequest { definition: v1_def },
            )
            .await
            .expect("create v1");
        store
            .submit_policy_version(&author, policy.id, v1.version)
            .await
            .expect("submit v1");
        store
            .approve_policy_version(
                &approver,
                policy.id,
                v1.version,
                ApprovalDecisionRequest {
                    comment: "approve v1".to_owned(),
                },
            )
            .await
            .expect("approve v1");

        // Second snapshot on conn_a: drop `ssn`, add `phone`, keep `email`.
        let tables_a2 = vec![mk_catalog_table(
            "dbo",
            "patients",
            vec![
                (Uuid::new_v4(), "id", Some("public")),
                (Uuid::new_v4(), "email", Some("phi.direct")),
                (Uuid::new_v4(), "phone", Some("phi.direct")),
            ],
        )];
        let snap_a2 =
            run_discovery_snapshot(&store, &op, conn_a.id, "w1", "a-2.bak", tables_a2.clone())
                .await;
        assert_eq!(snap_a2.schema_changes_detected, 2);
        assert_eq!(snap_a2.breaking_changes_detected, 1);
        assert_schema_change_indexes_consistent(&store);

        // Idempotent retry on the completed job must return identical counts via snapshot index.
        let retry = store
            .complete_discovery_job(
                &op,
                snap_a2.job.id,
                CompleteDiscoveryJobRequest {
                    worker_id: "w1".to_owned(),
                    snapshot_key: "a-2.bak".to_owned(),
                    database_name: Some("clinical_synth".to_owned()),
                    backup_lsn: None,
                    tables: tables_a2,
                    suggestions: Vec::new(),
                },
            )
            .await
            .expect("idempotent retry");
        assert!(retry.idempotent_retry);
        assert_eq!(retry.schema_changes_detected, 2);
        assert_eq!(retry.breaking_changes_detected, 1);
        assert_schema_change_indexes_consistent(&store);

        // Also generate 1 drift record on conn_b so we verify connection deletion isolation.
        let tables_b2 = vec![mk_catalog_table(
            "dbo",
            "patients",
            vec![
                (Uuid::new_v4(), "id", Some("public")),
                (Uuid::new_v4(), "ssn", Some("phi.direct")),
            ],
        )];
        let snap_b2 =
            run_discovery_snapshot(&store, &op, conn_b.id, "w1", "b-2.bak", tables_b2).await;
        assert_eq!(snap_b2.schema_changes_detected, 1);
        assert_schema_change_indexes_consistent(&store);

        // Manually acknowledge `phone` (ColumnAdded) on conn_a.
        let conn_a_changes = store
            .list_schema_changes(SchemaChangeListParams {
                connection_id: Some(conn_a.id),
                ..Default::default()
            })
            .await
            .expect("list conn_a changes");
        let phone_change = conn_a_changes
            .iter()
            .find(|c| c.column_name.as_deref() == Some("phone"))
            .expect("phone change");
        store
            .resolve_schema_change(
                &author,
                phone_change.id,
                ResolveSchemaChangeRequest {
                    status: SchemaChangeStatus::Acknowledged,
                    note: Some("will add later".to_owned()),
                },
            )
            .await
            .expect("ack phone change");
        assert_schema_change_indexes_consistent(&store);

        // Approve policy v2 removing `ssn`: must auto-resolve `ssn` drift and remove it from unresolved index.
        let v2_def = mk_single_col_policy_def("dbo", "patients", "email", None, ColumnAction::Keep);
        let v2 = store
            .create_policy_version(
                &author,
                policy.id,
                CreatePolicyVersionRequest { definition: v2_def },
            )
            .await
            .expect("create v2");
        store
            .submit_policy_version(&author, policy.id, v2.version)
            .await
            .expect("submit v2");
        store
            .approve_policy_version(
                &approver,
                policy.id,
                v2.version,
                ApprovalDecisionRequest {
                    comment: "drop ssn from policy".to_owned(),
                },
            )
            .await
            .expect("approve v2");
        assert_schema_change_indexes_consistent(&store);

        let remaining_unresolved_a = store
            .list_schema_changes(SchemaChangeListParams {
                connection_id: Some(conn_a.id),
                status: Some(SchemaChangeStatus::Unresolved),
                ..Default::default()
            })
            .await
            .expect("list unresolved a");
        assert!(remaining_unresolved_a.is_empty());

        // Clear snapshot refs for conn_b so delete_connection exercises schema_change index cleanup.
        {
            let mut guard = store.write().expect("write");
            guard.snapshots.retain(|_, s| s.connection_id != conn_b.id);
            guard.snapshots_by_connection.remove(&conn_b.id);
            guard
                .snapshot_keys_by_connection
                .retain(|(cid, _), _| *cid != conn_b.id);
        }
        // Delete conn_b: must remove conn_b's drift records from all indexes while preserving conn_a.
        store
            .delete_connection(&op, conn_b.id)
            .await
            .expect("delete conn_b");
        assert_schema_change_indexes_consistent(&store);
        let after_del_b = store
            .list_schema_changes(SchemaChangeListParams {
                connection_id: Some(conn_b.id),
                ..Default::default()
            })
            .await
            .expect("list conn_b after delete");
        assert!(after_del_b.is_empty());
        let after_del_a = store
            .list_schema_changes(SchemaChangeListParams {
                connection_id: Some(conn_a.id),
                ..Default::default()
            })
            .await
            .expect("list conn_a after delete");
        assert_eq!(after_del_a.len(), 2);
    }

    #[tokio::test]
    async fn resolve_schema_change_preserves_notes_and_skips_redundant_acknowledge() {
        let store = InMemoryStore::new();
        let op = mk_fast_user(&store, "op", vec![Role::Operator]).await;
        let steward_a = mk_fast_user(&store, "steward_a", vec![Role::DataSteward]).await;
        let steward_b = mk_fast_user(&store, "steward_b", vec![Role::DataSteward]).await;
        let conn = mk_discovery_connection(&store, &op, "note-preserve-conn").await;

        let tables_v1 = vec![mk_catalog_table(
            "dbo",
            "patients",
            vec![(Uuid::new_v4(), "id", Some("public"))],
        )];
        let _snap1 =
            run_discovery_snapshot(&store, &op, conn.id, "w1", "np-1.bak", tables_v1).await;

        let tables_v2 = vec![mk_catalog_table(
            "dbo",
            "patients",
            vec![
                (Uuid::new_v4(), "id", Some("public")),
                (Uuid::new_v4(), "preferred_name", Some("public")),
            ],
        )];
        let snap2 = run_discovery_snapshot(&store, &op, conn.id, "w1", "np-2.bak", tables_v2).await;
        assert_eq!(snap2.schema_changes_detected, 1);

        let changes = store
            .list_schema_changes(SchemaChangeListParams {
                connection_id: Some(conn.id),
                ..Default::default()
            })
            .await
            .expect("list changes");
        let change_id = changes[0].id;

        let acked = store
            .resolve_schema_change(
                &steward_a,
                change_id,
                ResolveSchemaChangeRequest {
                    status: SchemaChangeStatus::Acknowledged,
                    note: Some("Excluded by deny-by-default".to_owned()),
                },
            )
            .await
            .expect("initial ack");
        assert_eq!(acked.status, SchemaChangeStatus::Acknowledged);
        assert_eq!(acked.resolved_by, Some(steward_a.id()));
        assert_eq!(
            acked.resolution_note.as_deref(),
            Some("Excluded by deny-by-default")
        );
        let audit_after_ack = store
            .list_audit(AuditListParams::default())
            .await
            .expect("list audit after ack")
            .entries
            .len();

        let noop_none = store
            .resolve_schema_change(
                &steward_b,
                change_id,
                ResolveSchemaChangeRequest {
                    status: SchemaChangeStatus::Acknowledged,
                    note: None,
                },
            )
            .await
            .expect("noop ack with None");
        assert_eq!(noop_none.status, SchemaChangeStatus::Acknowledged);
        assert_eq!(noop_none.resolved_by, Some(steward_a.id()));
        assert_eq!(noop_none.resolved_at, acked.resolved_at);
        assert_eq!(
            noop_none.resolution_note.as_deref(),
            Some("Excluded by deny-by-default")
        );

        let noop_blank = store
            .resolve_schema_change(
                &steward_b,
                change_id,
                ResolveSchemaChangeRequest {
                    status: SchemaChangeStatus::Acknowledged,
                    note: Some("   ".to_owned()),
                },
            )
            .await
            .expect("noop ack with blank");
        assert_eq!(noop_blank.resolved_by, Some(steward_a.id()));
        assert_eq!(noop_blank.resolved_at, acked.resolved_at);
        assert_eq!(
            noop_blank.resolution_note.as_deref(),
            Some("Excluded by deny-by-default")
        );
        let audit_after_noops = store
            .list_audit(AuditListParams::default())
            .await
            .expect("list audit after noops")
            .entries
            .len();
        assert_eq!(audit_after_noops, audit_after_ack);

        let resolved = store
            .resolve_schema_change(
                &steward_b,
                change_id,
                ResolveSchemaChangeRequest {
                    status: SchemaChangeStatus::Resolved,
                    note: None,
                },
            )
            .await
            .expect("resolve without note");
        assert_eq!(resolved.status, SchemaChangeStatus::Resolved);
        assert_eq!(resolved.resolved_by, Some(steward_b.id()));
        assert_eq!(
            resolved.resolution_note.as_deref(),
            Some("Excluded by deny-by-default")
        );
        let audit_after_resolve = store
            .list_audit(AuditListParams::default())
            .await
            .expect("list audit after resolve")
            .entries
            .len();
        assert_eq!(audit_after_resolve, audit_after_ack + 1);
    }

    #[tokio::test]
    async fn complete_discovery_job_revalidates_on_concurrent_policy_approval() {
        let store = InMemoryStore::new();
        let op = mk_fast_user(&store, "op", vec![Role::Operator]).await;
        let author = mk_fast_user(&store, "author", vec![Role::DataSteward]).await;
        let approver = mk_fast_user(&store, "approver", vec![Role::Approver]).await;
        let conn = mk_discovery_connection(&store, &op, "reval-conn").await;
        let sink = store
            .create_sink(
                &op,
                CreateSinkRequest {
                    name: "reval-sink".to_owned(),
                    kind: "iceberg".to_owned(),
                    object_store_url: Some("s3://synthetic-lake/warehouse".to_owned()),
                    config: json!({}),
                    secret_id: None,
                },
            )
            .await
            .expect("create sink");

        // Snapshot 1 with `id` and `ssn`.
        let tables_v1 = vec![mk_catalog_table(
            "dbo",
            "patients",
            vec![
                (Uuid::new_v4(), "id", Some("public")),
                (Uuid::new_v4(), "ssn", Some("phi.direct")),
            ],
        )];
        run_discovery_snapshot(&store, &op, conn.id, "w1", "snap-1.bak", tables_v1).await;

        // Create and submit policy referencing `ssn`, but do NOT approve yet.
        let policy = store
            .create_policy(
                &author,
                CreatePolicyRequest {
                    name: "reval-policy".to_owned(),
                    description: String::new(),
                    connection_id: conn.id,
                    sink_id: sink.id,
                    environment: PolicyEnvironment::ProdAnalytics,
                    target_mode: TargetMode::Lake,
                },
            )
            .await
            .expect("create policy");
        let pv = store
            .create_policy_version(
                &author,
                policy.id,
                CreatePolicyVersionRequest {
                    definition: mk_single_col_policy_def(
                        "dbo",
                        "patients",
                        "ssn",
                        Some(ClassificationLabel::PhiDirect),
                        ColumnAction::Tokenize,
                    ),
                },
            )
            .await
            .expect("create pv");
        store
            .submit_policy_version(&author, policy.id, pv.version)
            .await
            .expect("submit pv");

        // Enqueue and lease snapshot 2 where `ssn` is dropped.
        let job = store
            .enqueue_discovery_job(&op, conn.id)
            .await
            .expect("enqueue");
        let leased = store
            .lease_next_discovery_job(
                LeaseDiscoveryJobRequest {
                    worker_id: "w1".to_owned(),
                    lease_ttl_secs: Some(60),
                },
                Timestamp::now(),
            )
            .await
            .expect("lease")
            .expect("leased");
        assert_eq!(leased.job.id, job.id);

        let tables_v2 = vec![mk_catalog_table(
            "dbo",
            "patients",
            vec![(Uuid::new_v4(), "id", Some("public"))],
        )];

        // Approve the policy during the unlocked window between Phase 1 and Phase 2!
        let completed = store
            .complete_discovery_job_inner(
                &op,
                job.id,
                CompleteDiscoveryJobRequest {
                    worker_id: "w1".to_owned(),
                    snapshot_key: "snap-2.bak".to_owned(),
                    database_name: Some("clinical_synth".to_owned()),
                    backup_lsn: None,
                    tables: tables_v2,
                    suggestions: Vec::new(),
                },
                || async {
                    store
                        .approve_policy_version(
                            &approver,
                            policy.id,
                            pv.version,
                            ApprovalDecisionRequest {
                                comment: "concurrent approval during discovery".to_owned(),
                            },
                        )
                        .await
                        .expect("approve during unlocked window");
                },
            )
            .await
            .expect("complete discovery with revalidation");

        assert_eq!(completed.schema_changes_detected, 1);
        assert_eq!(completed.breaking_changes_detected, 1);

        let changes = store
            .list_schema_changes(SchemaChangeListParams {
                snapshot_id: Some(completed.snapshot.id),
                ..Default::default()
            })
            .await
            .expect("list changes");
        assert_eq!(changes.len(), 1);
        assert_eq!(changes[0].column_name.as_deref(), Some("ssn"));
        assert_eq!(
            changes[0].affected_policy_ids,
            vec![policy.id],
            "Phase 2 revalidation must recompute drift so concurrently approved policy is linked"
        );
        assert_eq!(changes[0].affected_policies.len(), 1);
        assert_eq!(changes[0].affected_policies[0].policy_id, policy.id);
        assert_eq!(changes[0].affected_policies[0].policy_version, pv.version);
        assert_schema_change_indexes_consistent(&store);
    }

    #[tokio::test]
    async fn list_schema_changes_pagination_clamping_and_canonical_ordering() {
        let store = InMemoryStore::new();
        let conn_a = Uuid::new_v4();
        let conn_b = Uuid::new_v4();
        let snap_1 = Uuid::new_v4();
        let snap_2 = Uuid::new_v4();
        let t_old = Timestamp::from_second(1_700_000_100).expect("ts");
        let t_new = Timestamp::from_second(1_700_000_200).expect("ts");

        let mk_change = |id_num: u128,
                         connection_id: Uuid,
                         snapshot_id: Uuid,
                         detected_at: Timestamp,
                         severity: SchemaChangeSeverity,
                         status: SchemaChangeStatus,
                         schema_name: &str,
                         table_name: &str,
                         column_name: Option<&str>| SchemaChange {
            id: Uuid::from_u128(id_num),
            connection_id,
            previous_snapshot_id: Uuid::from_u128(1),
            snapshot_id,
            schema_name: schema_name.to_owned(),
            table_name: table_name.to_owned(),
            column_name: column_name.map(str::to_owned),
            change_kind: SchemaChangeKind::ColumnRemoved,
            severity,
            status,
            previous_native_type: None,
            new_native_type: None,
            previous_logical_type: None,
            new_logical_type: None,
            previous_nullable: None,
            new_nullable: None,
            previous_is_primary_key: None,
            new_is_primary_key: None,
            details: "test".to_owned(),
            affected_policy_ids: Vec::new(),
            affected_policies: Vec::new(),
            detected_at,
            resolved_by: None,
            resolved_at: None,
            resolution_note: None,
        };

        {
            let mut guard = store.write().expect("write");
            // Insert out of canonical order to verify BTreeSet index ordering.
            guard.insert_schema_change(mk_change(
                20,
                conn_a,
                snap_1,
                t_old,
                SchemaChangeSeverity::Breaking,
                SchemaChangeStatus::Unresolved,
                "dbo",
                "a_tbl",
                Some("col_a"),
            ));
            guard.insert_schema_change(mk_change(
                12,
                conn_a,
                snap_2,
                t_new,
                SchemaChangeSeverity::NonBreaking,
                SchemaChangeStatus::Unresolved,
                "dbo",
                "a_tbl",
                Some("col_a"),
            ));
            guard.insert_schema_change(mk_change(
                11,
                conn_a,
                snap_2,
                t_new,
                SchemaChangeSeverity::Breaking,
                SchemaChangeStatus::Resolved,
                "dbo",
                "a_tbl",
                Some("col_b"),
            ));
            guard.insert_schema_change(mk_change(
                10,
                conn_a,
                snap_2,
                t_new,
                SchemaChangeSeverity::Breaking,
                SchemaChangeStatus::Unresolved,
                "dbo",
                "a_tbl",
                None,
            ));
            guard.insert_schema_change(mk_change(
                15,
                conn_b,
                snap_2,
                t_new,
                SchemaChangeSeverity::Breaking,
                SchemaChangeStatus::Unresolved,
                "dbo",
                "b_tbl",
                Some("col_a"),
            ));
        }
        assert_schema_change_indexes_consistent(&store);

        // Expected canonical order across all 5 records:
        // 1. id=10 (t_new, Breaking, dbo, a_tbl, None)
        // 2. id=11 (t_new, Breaking, dbo, a_tbl, Some("col_b"))
        // 3. id=15 (t_new, Breaking, dbo, b_tbl, Some("col_a"))
        // 4. id=12 (t_new, NonBreaking, dbo, a_tbl, Some("col_a"))
        // 5. id=20 (t_old, Breaking, dbo, a_tbl, Some("col_a"))
        let expected_ids: Vec<Uuid> = [10u128, 11, 15, 12, 20]
            .into_iter()
            .map(Uuid::from_u128)
            .collect();
        let all = store
            .list_schema_changes(SchemaChangeListParams::default())
            .await
            .expect("list all");
        assert_eq!(all.iter().map(|c| c.id).collect::<Vec<_>>(), expected_ids);

        // Pagination slices.
        let page1 = store
            .list_schema_changes(SchemaChangeListParams {
                limit: Some(2),
                offset: Some(0),
                ..Default::default()
            })
            .await
            .expect("page1");
        assert_eq!(
            page1.iter().map(|c| c.id).collect::<Vec<_>>(),
            expected_ids[0..2]
        );
        let page2 = store
            .list_schema_changes(SchemaChangeListParams {
                limit: Some(2),
                offset: Some(2),
                ..Default::default()
            })
            .await
            .expect("page2");
        assert_eq!(
            page2.iter().map(|c| c.id).collect::<Vec<_>>(),
            expected_ids[2..4]
        );
        let page3 = store
            .list_schema_changes(SchemaChangeListParams {
                limit: Some(2),
                offset: Some(4),
                ..Default::default()
            })
            .await
            .expect("page3");
        assert_eq!(
            page3.iter().map(|c| c.id).collect::<Vec<_>>(),
            expected_ids[4..5]
        );

        // Snapshot-filtered pagination must preserve the same canonical ordering.
        let snap2_page = store
            .list_schema_changes(SchemaChangeListParams {
                snapshot_id: Some(snap_2),
                limit: Some(2),
                offset: Some(1),
                ..Default::default()
            })
            .await
            .expect("snap2 page");
        assert_eq!(
            snap2_page.iter().map(|c| c.id).collect::<Vec<_>>(),
            vec![Uuid::from_u128(11), Uuid::from_u128(15)]
        );

        // Clamping: limit=0 clamps to 1.
        let zero_limit = store
            .list_schema_changes(SchemaChangeListParams {
                limit: Some(0),
                ..Default::default()
            })
            .await
            .expect("zero limit");
        assert_eq!(zero_limit.len(), 1);
        assert_eq!(zero_limit[0].id, Uuid::from_u128(10));

        // Seed > MAX_SCHEMA_CHANGES_PAGE_LIMIT records to verify default and max clamping.
        {
            let mut guard = store.write().expect("write bulk");
            for i in 0..600u128 {
                guard.insert_schema_change(mk_change(
                    10_000 + i,
                    conn_a,
                    snap_1,
                    t_old,
                    SchemaChangeSeverity::NonBreaking,
                    SchemaChangeStatus::Resolved,
                    "dbo",
                    "bulk",
                    Some("c"),
                ));
            }
        }
        let default_page = store
            .list_schema_changes(SchemaChangeListParams::default())
            .await
            .expect("default page");
        assert_eq!(default_page.len(), DEFAULT_SCHEMA_CHANGES_PAGE_LIMIT);

        let max_clamped = store
            .list_schema_changes(SchemaChangeListParams {
                limit: Some(10_000),
                ..Default::default()
            })
            .await
            .expect("max clamped");
        assert_eq!(max_clamped.len(), MAX_SCHEMA_CHANGES_PAGE_LIMIT);
    }

    #[tokio::test]
    async fn schema_drift_benchmark_10k_history_and_500_col_catalog() {
        let store = Arc::new(InMemoryStore::new());
        let op = mk_fast_user(&store, "op", vec![Role::Operator]).await;
        let author = mk_fast_user(&store, "author", vec![Role::DataSteward]).await;
        let approver = mk_fast_user(&store, "approver", vec![Role::Approver]).await;
        let conn = mk_discovery_connection(&store, &op, "bench-drift-conn").await;
        let sink = store
            .create_sink(
                &op,
                CreateSinkRequest {
                    name: "bench-drift-sink".to_owned(),
                    kind: "iceberg".to_owned(),
                    object_store_url: Some("s3://synthetic-lake/warehouse".to_owned()),
                    config: json!({}),
                    secret_id: None,
                },
            )
            .await
            .expect("create sink");

        // Build a 500-column catalog (10 tables x 50 columns).
        let build_500_col_catalog = |drop_last_col: bool| -> Vec<CatalogTableDto> {
            (0..10usize)
                .map(|t_idx| {
                    let col_count = if drop_last_col && t_idx == 9 { 49 } else { 50 };
                    let cols: Vec<(Uuid, String, Option<&str>)> = (0..col_count)
                        .map(|c_idx| {
                            (
                                Uuid::new_v4(),
                                format!("col_{c_idx:02}"),
                                if c_idx == 0 {
                                    Some("phi.direct")
                                } else {
                                    Some("public")
                                },
                            )
                        })
                        .collect();
                    mk_catalog_table(
                        "dbo",
                        &format!("table_{t_idx:02}"),
                        cols.iter()
                            .map(|(id, name, lbl)| (*id, name.as_str(), *lbl))
                            .collect(),
                    )
                })
                .collect()
        };

        let snap1 = run_discovery_snapshot(
            &store,
            &op,
            conn.id,
            "bench-w1",
            "bench-snap-1.bak",
            build_500_col_catalog(false),
        )
        .await;

        // Seed 10,000 historical resolved drift records + 1 unresolved drift record.
        let base_ts = 1_700_000_000i64;
        {
            let mut guard = store.write().expect("write 10k drift");
            for i in 0..10_000u64 {
                let change = SchemaChange {
                    id: Uuid::from_u128(1_000_000 + u128::from(i)),
                    connection_id: conn.id,
                    previous_snapshot_id: snap1.snapshot.id,
                    snapshot_id: snap1.snapshot.id,
                    schema_name: "dbo".to_owned(),
                    table_name: format!("hist_tbl_{:02}", i % 50),
                    column_name: Some(format!("col_{:04}", i)),
                    change_kind: SchemaChangeKind::ColumnAdded,
                    severity: SchemaChangeSeverity::NonBreaking,
                    status: SchemaChangeStatus::Resolved,
                    previous_native_type: None,
                    new_native_type: Some("int".to_owned()),
                    previous_logical_type: None,
                    new_logical_type: Some("int64".to_owned()),
                    previous_nullable: None,
                    new_nullable: Some(true),
                    previous_is_primary_key: None,
                    new_is_primary_key: Some(false),
                    details: "historical resolved drift".to_owned(),
                    affected_policy_ids: Vec::new(),
                    affected_policies: Vec::new(),
                    detected_at: Timestamp::from_second(base_ts + i64::try_from(i).unwrap_or(0))
                        .expect("ts"),
                    resolved_by: Some(approver.id()),
                    resolved_at: Some(Timestamp::now()),
                    resolution_note: Some("resolved".to_owned()),
                };
                guard.insert_schema_change(change);
            }
        }

        // Create approved policy & BlockBreaking pipeline.
        let policy = store
            .create_policy(
                &author,
                CreatePolicyRequest {
                    name: "bench-policy".to_owned(),
                    description: String::new(),
                    connection_id: conn.id,
                    sink_id: sink.id,
                    environment: PolicyEnvironment::ProdAnalytics,
                    target_mode: TargetMode::Lake,
                },
            )
            .await
            .expect("create policy");
        let pv1 = store
            .create_policy_version(
                &author,
                policy.id,
                CreatePolicyVersionRequest {
                    definition: mk_single_col_policy_def(
                        "dbo",
                        "table_09",
                        "col_49",
                        None,
                        ColumnAction::Keep,
                    ),
                },
            )
            .await
            .expect("create pv1");
        store
            .submit_policy_version(&author, policy.id, pv1.version)
            .await
            .expect("submit pv1");
        store
            .approve_policy_version(
                &approver,
                policy.id,
                pv1.version,
                ApprovalDecisionRequest {
                    comment: "approve v1".to_owned(),
                },
            )
            .await
            .expect("approve v1");

        let pipeline = store
            .create_pipeline(
                &op,
                CreatePipelineRequest {
                    name: "bench-pipeline".to_owned(),
                    connection_id: conn.id,
                    sink_id: sink.id,
                    policy_id: policy.id,
                    policy_version: pv1.version,
                    target_mode: TargetMode::Lake,
                    schedule_cron: None,
                    schedule_timezone: None,
                    drift_policy: Some(DriftPolicy::BlockBreaking),
                },
            )
            .await
            .expect("create pipeline");

        // Run discovery job for 500-column catalog diff (drops `dbo.table_09.col_49`).
        let t_disc = std::time::Instant::now();
        let snap2 = run_discovery_snapshot(
            &store,
            &op,
            conn.id,
            "bench-w1",
            "bench-snap-2.bak",
            build_500_col_catalog(true),
        )
        .await;
        let disc_elapsed = t_disc.elapsed();
        assert_eq!(snap2.schema_changes_detected, 1);
        assert_eq!(snap2.breaking_changes_detected, 1);

        // Benchmark blocking_schema_change_ids across 50 iterations with 10,001 records.
        let mut block_samples = Vec::with_capacity(50);
        {
            let guard = store.read().expect("read");
            let stored_pv = guard
                .policy_versions
                .get(&(policy.id, pv1.version))
                .expect("pv1");
            for _ in 0..50 {
                let start = std::time::Instant::now();
                let blocking = guard.blocking_schema_change_ids(&pipeline, stored_pv);
                block_samples.push(start.elapsed());
                assert_eq!(blocking.len(), 1);
            }
        }
        block_samples.sort();
        let block_p95 = block_samples[47];

        // Benchmark paginated list_schema_changes across 50 iterations with 10,001 records.
        let mut list_samples = Vec::with_capacity(50);
        for _ in 0..50 {
            let start = std::time::Instant::now();
            let page = store
                .list_schema_changes(SchemaChangeListParams {
                    connection_id: Some(conn.id),
                    limit: Some(50),
                    offset: Some(0),
                    ..Default::default()
                })
                .await
                .expect("list page");
            list_samples.push(start.elapsed());
            assert_eq!(page.len(), 50);
        }
        list_samples.sort();
        let list_p95 = list_samples[47];

        // Benchmark approve_policy_version auto-resolution with 10,001 records.
        let pv2 = store
            .create_policy_version(
                &author,
                policy.id,
                CreatePolicyVersionRequest {
                    definition: mk_single_col_policy_def(
                        "dbo",
                        "table_00",
                        "col_01",
                        None,
                        ColumnAction::Keep,
                    ),
                },
            )
            .await
            .expect("create pv2");
        store
            .submit_policy_version(&author, policy.id, pv2.version)
            .await
            .expect("submit pv2");
        let t_approve = std::time::Instant::now();
        store
            .approve_policy_version(
                &approver,
                policy.id,
                pv2.version,
                ApprovalDecisionRequest {
                    comment: "auto-resolve bench".to_owned(),
                },
            )
            .await
            .expect("approve pv2");
        let approve_elapsed = t_approve.elapsed();

        eprintln!(
            "[schema_drift_benchmark] 10k_history + 500_cols: blocking_p95={block_p95:?}, list_page_p95={list_p95:?}, approve={approve_elapsed:?}, complete_discovery={disc_elapsed:?}"
        );

        assert_schema_change_indexes_consistent(&store);
        let _ = (block_p95, list_p95, approve_elapsed, disc_elapsed);
    }

    #[test]
    fn sanitize_probe_steps_scrubs_credentials_and_preserves_normal_messages() {
        let steps = vec![
            ProbeStepResult {
                name: "TLS & Credentials\n".to_owned(),
                status: ProbeStepStatus::Fatal,
                message: "Azure Blob LIST request failed: error sending request for url (https://acct.blob.core.windows.net/c?restype=container&comp=list&sv=2024-01-01&sig=SUPERSECRETSASTOKENVALUE)"
                    .to_owned(),
                hint: Some(
                    "Check auth header Bearer synth_secret_tok_99 and postgres://u:pw@db.example.invalid:5432/app"
                        .to_owned(),
                ),
                latency_ms: Some(12),
            },
            ProbeStepResult {
                name: "Read Access".to_owned(),
                status: ProbeStepStatus::Pass,
                message: "Authenticated to ClickHouse `127.0.0.1:8123` and verified `SELECT 1`"
                    .to_owned(),
                hint: Some(
                    "Verify the Iceberg catalog authentication token and endpoint URL.".to_owned(),
                ),
                latency_ms: Some(4),
            },
        ];

        let sanitized = sanitize_probe_steps(steps);
        assert_eq!(sanitized.len(), 2);
        assert_eq!(sanitized[0].name, "TLS & Credentials");
        for forbidden in [
            "SUPERSECRETSASTOKENVALUE",
            "sv=2024-01-01",
            "synth_secret_tok_99",
            "u:pw@",
        ] {
            assert!(
                !sanitized[0].message.contains(forbidden),
                "message must not leak `{forbidden}`: {}",
                sanitized[0].message
            );
            assert!(
                !sanitized[0]
                    .hint
                    .as_deref()
                    .unwrap_or_default()
                    .contains(forbidden),
                "hint must not leak `{forbidden}`: {:?}",
                sanitized[0].hint
            );
        }
        assert!(
            sanitized[0]
                .message
                .contains("https://acct.blob.core.windows.net/c?<redacted>)")
        );
        assert_eq!(
            sanitized[1].message,
            "Authenticated to ClickHouse `127.0.0.1:8123` and verified `SELECT 1`"
        );
        assert_eq!(
            sanitized[1].hint.as_deref(),
            Some("Verify the Iceberg catalog authentication token and endpoint URL.")
        );
    }

    #[tokio::test]
    async fn update_secret_reencrypts_under_fresh_dek_and_redacts_debug() {
        let store = InMemoryStore::new();
        let admin = mk_fast_user(&store, "sec-admin", vec![Role::Admin]).await;

        let pqc_keys = store.pqc_public_keys().await.expect("pqc keys");
        let kem_pk = base64::engine::general_purpose::STANDARD
            .decode(&pqc_keys.credential_kem.public_key_b64)
            .expect("decode kem pk");

        let ch1 = store.issue_pqc_challenge().await.expect("challenge 1");
        let mut env1 = unbak_keys::encapsulate_seal(
            &kem_pk,
            &pqc_keys.credential_kem.key_id,
            format!(
                "keys.create:pg-cred:connection_credential:{}",
                ch1.challenge
            )
            .as_bytes(),
            b"initial-synthetic-pass-001",
        )
        .expect("seal 1");
        env1.challenge = Some(ch1.challenge);

        let created = store
            .create_secret(
                &admin,
                CreateSecretRequest {
                    name: "pg-cred".to_owned(),
                    purpose: "connection_credential".to_owned(),
                    kek_id: Some("default".to_owned()),
                    ciphertext_hex: None,
                    wrapped_dek_hex: None,
                    pqc_encrypted_secret: Some(env1),
                },
            )
            .await
            .expect("create_secret");
        assert_eq!(
            store
                .unwrap_secret_for_test(created.id)
                .await
                .expect("unwrap 1")
                .expose_secret(),
            b"initial-synthetic-pass-001"
        );

        let ch2 = store.issue_pqc_challenge().await.expect("challenge 2");
        let mut env2 = unbak_keys::encapsulate_seal(
            &kem_pk,
            &pqc_keys.credential_kem.key_id,
            format!(
                "keys.update:{}:connection_credential:{}",
                created.id, ch2.challenge
            )
            .as_bytes(),
            b"rotated-synthetic-pass-002",
        )
        .expect("seal 2");
        env2.challenge = Some(ch2.challenge);

        let req = UpdateSecretRequest {
            name: Some("pg-cred-v2".to_owned()),
            kek_id: None,
            pqc_encrypted_secret: Some(env2.clone()),
            reason: "Quarterly rotation".to_owned(),
        };
        let debug_str = format!("{req:?}");
        assert!(debug_str.contains("UpdateSecretRequest"));
        assert!(!debug_str.contains(&env2.ciphertext_b64));
        assert!(!debug_str.contains(&env2.kem_ciphertext_b64));

        let updated = store
            .update_secret(&admin, created.id, req)
            .await
            .expect("update_secret");
        assert_eq!(updated.name, "pg-cred-v2");
        assert_eq!(updated.version, 2);
        assert!(updated.rotated_at.is_some());
        assert_eq!(
            store
                .unwrap_secret_for_test(created.id)
                .await
                .expect("unwrap 2")
                .expose_secret(),
            b"rotated-synthetic-pass-002"
        );
    }

    #[tokio::test]
    async fn delete_secret_and_rename_block_all_dependent_references() {
        let store = InMemoryStore::new();
        let admin = mk_fast_user(&store, "del-admin", vec![Role::Admin]).await;

        let created = store
            .create_secret(
                &admin,
                CreateSecretRequest {
                    name: "sample-mask-key".to_owned(),
                    purpose: "tokenization".to_owned(),
                    kek_id: Some("default".to_owned()),
                    ciphertext_hex: None,
                    wrapped_dek_hex: None,
                    pqc_encrypted_secret: None,
                },
            )
            .await
            .expect("create_secret");

        // 1. classification_sample_secret_ids blocks delete.
        let fake_suggestion_id = Uuid::new_v4();
        {
            let mut guard = store.write().expect("write lock");
            guard
                .classification_sample_secret_ids
                .insert(fake_suggestion_id, created.id);
        }
        let err = store.delete_secret(&admin, created.id).await.unwrap_err();
        assert!(
            matches!(err, ServerError::Conflict(ref msg) if msg.contains("classification_suggestion"))
        );
        {
            let mut guard = store.write().expect("write lock");
            guard
                .classification_sample_secret_ids
                .remove(&fake_suggestion_id);
        }

        // 2. notification_channels blocks delete and appears in used_by.
        let channel = store
            .create_notification_channel(
                &admin,
                CreateNotificationChannelRequest {
                    name: "Signed Webhook".to_owned(),
                    kind: crate::models::NotificationChannelKind::GenericWebhook,
                    url: "https://hooks.example.com/signed".to_owned(),
                    events: vec![crate::events::RealtimeEventKind::RunFailed],
                    pipeline_ids: Vec::new(),
                    environments: Vec::new(),
                    enabled: true,
                    secret_id: None,
                },
            )
            .await
            .expect("create channel");
        {
            let mut guard = store.write().expect("write lock");
            guard
                .notification_channels
                .get_mut(&channel.id)
                .unwrap()
                .secret_id = Some(created.id);
        }
        let err = store.delete_secret(&admin, created.id).await.unwrap_err();
        assert!(
            matches!(err, ServerError::Conflict(ref msg) if msg.contains("notification_channel"))
        );
        {
            let mut guard = store.write().expect("write lock");
            guard
                .notification_channels
                .get_mut(&channel.id)
                .unwrap()
                .secret_id = None;
        }

        // 3. Active probe_job blocks delete.
        let job = store
            .enqueue_probe_job(
                &admin,
                ProbeJobTargetSpec {
                    target_kind: ProbeJobTargetKind::Connection,
                    target_id: None,
                    connector_kind: "postgres".to_owned(),
                    config: json!({"host": "pg.example.com", "port": 5432, "database": "claims"}),
                    object_store_url: None,
                    secret_id: Some(created.id),
                },
                vec![],
            )
            .await
            .expect("enqueue probe job");
        let err = store.delete_secret(&admin, created.id).await.unwrap_err();
        assert!(matches!(err, ServerError::Conflict(ref msg) if msg.contains("probe_job")));
        store
            .fail_probe_job(
                &admin,
                job.id,
                FailProbeJobRequest {
                    worker_id: "w-1".to_owned(),
                    error_detail: "done".to_owned(),
                    steps: vec![],
                    total_latency_ms: 0,
                },
            )
            .await
            .ok();
        {
            let mut guard = store.write().expect("write lock");
            guard.probe_jobs.get_mut(&job.id).unwrap().job.status = ProbeJobStatus::Failed;
        }

        // 4. Policy version referencing key_name blocks BOTH delete AND rename.
        let policy_id = Uuid::new_v4();
        let pv = PolicyVersion {
            id: Uuid::new_v4(),
            policy_id,
            version: 1,
            state: PolicyVersionState::Approved,
            author_id: admin.id(),
            author_display_name: None,
            author_username: None,
            definition: PolicyDefinition {
                tables: vec![PolicyTableRule {
                    schema_name: "dbo".to_owned(),
                    table_name: "patients".to_owned(),
                    mode: crate::models::TableMode::DeIdentify,
                    entity_type: None,
                    entity_key_column: None,
                    columns: vec![PolicyColumnRule {
                        column: "mrn".to_owned(),
                        classification: Some(ClassificationLabel::PhiDirect),
                        action: ColumnAction::Tokenize,
                        entity_type: None,
                        key_name: Some("sample-mask-key".to_owned()),
                        transform_params: None,
                        preset_id: None,
                    }],
                    rows: vec![],
                }],
                subsetting: None,
            },
            definition_hash: "hash".to_owned(),
            created_at: Timestamp::now(),
            submitted_at: None,
            finalized_at: None,
        };
        {
            let mut guard = store.write().expect("write lock");
            guard.policies.insert(
                policy_id,
                Policy {
                    id: policy_id,
                    name: "Patient Policy".to_owned(),
                    description: String::new(),
                    connection_id: Uuid::new_v4(),
                    sink_id: Uuid::new_v4(),
                    environment: PolicyEnvironment::LowerEnv,
                    target_mode: TargetMode::Lake,
                    created_by: admin.id(),
                    created_at: Timestamp::now(),
                    latest_version: 1,
                    latest_version_state: Some(PolicyVersionState::Approved),
                    latest_approved_version: Some(1),
                    archived_at: None,
                    archived_by: None,
                },
            );
            guard.policy_versions.insert((policy_id, 1), pv);
        }
        let rename_err = store
            .update_secret(
                &admin,
                created.id,
                UpdateSecretRequest {
                    name: Some("renamed-mask-key".to_owned()),
                    kek_id: None,
                    pqc_encrypted_secret: None,
                    reason: "attempt rename".to_owned(),
                },
            )
            .await
            .unwrap_err();
        assert!(
            matches!(rename_err, ServerError::Conflict(ref msg) if msg.contains("Patient Policy"))
        );
        let del_err = store.delete_secret(&admin, created.id).await.unwrap_err();
        assert!(
            matches!(del_err, ServerError::Conflict(ref msg) if msg.contains("Patient Policy"))
        );

        // 5. Internal PQC purposes reject uploaded secret values.
        for internal_purpose in ["audit_signing", "token_signing", "credential_kem"] {
            assert!(is_server_generated_secret_purpose(internal_purpose));
        }

        // Remove policy reference and verify deletion succeeds.
        {
            let mut guard = store.write().expect("write lock");
            guard.policy_versions.remove(&(policy_id, 1));
        }
        let deleted = store
            .delete_secret(&admin, created.id)
            .await
            .expect("delete_secret after unlinking");
        assert_eq!(deleted.secret_id, created.id);
        assert!(deleted.deleted);
    }

    #[tokio::test]
    async fn start_run_validates_snapshot_ownership() {
        let store = InMemoryStore::new();
        let (op, pipeline) = setup_lineage_test_pipeline(
            &store,
            vec![PolicyTableRule {
                schema_name: "dbo".to_owned(),
                table_name: "patients".to_owned(),
                mode: crate::models::TableMode::DeIdentify,
                entity_type: None,
                entity_key_column: None,
                columns: vec![PolicyColumnRule {
                    column: "patient_id".to_owned(),
                    classification: Some(ClassificationLabel::Public),
                    action: ColumnAction::Keep,
                    entity_type: None,
                    key_name: None,
                    transform_params: None,
                    preset_id: None,
                }],
                rows: vec![],
            }],
        )
        .await;

        let valid_snapshot = store
            .register_snapshot(
                pipeline.connection_id,
                "pipeline_conn_full_20261201.bak".to_owned(),
                Some("ClinicalDW".to_owned()),
                Some("42000000010000001".to_owned()),
                vec![],
            )
            .await
            .expect("register snapshot on pipeline connection");

        let other_conn = store
            .create_connection(
                &op,
                CreateConnectionRequest {
                    name: "other-source".to_owned(),
                    kind: "postgres".to_owned(),
                    config: json!({}),
                    secret_id: None,
                },
            )
            .await
            .expect("create second connection");
        let other_snapshot = store
            .register_snapshot(
                other_conn.id,
                "other_conn_20261201".to_owned(),
                Some("claims".to_owned()),
                None,
                vec![],
            )
            .await
            .expect("register snapshot on other connection");

        // Valid snapshot belonging to the pipeline's connection is accepted.
        let run = store
            .start_run(
                &op,
                pipeline.id,
                StartRunRequest {
                    snapshot_id: Some(valid_snapshot.id),
                    partition_count: Some(2),
                },
            )
            .await
            .expect("start_run with valid snapshot");
        assert_eq!(run.snapshot_id, Some(valid_snapshot.id));
        assert_eq!(run.partitions_total, 2);

        // Unknown snapshot ID is rejected with NotFound before planning partitions.
        let unknown_id = Uuid::new_v4();
        let err = store
            .start_run(
                &op,
                pipeline.id,
                StartRunRequest {
                    snapshot_id: Some(unknown_id),
                    partition_count: Some(2),
                },
            )
            .await
            .expect_err("unknown snapshot must fail");
        assert!(
            matches!(err, ServerError::NotFound { resource: "snapshot", ref id } if id == &unknown_id.to_string()),
            "expected NotFound for unknown snapshot, got {err:?}"
        );

        // Snapshot belonging to a different connection is rejected with Validation.
        let err = store
            .start_run(
                &op,
                pipeline.id,
                StartRunRequest {
                    snapshot_id: Some(other_snapshot.id),
                    partition_count: Some(2),
                },
            )
            .await
            .expect_err("cross-connection snapshot must fail");
        assert!(
            matches!(err, ServerError::Validation(ref msg) if msg.contains(&other_snapshot.id.to_string()) && msg.contains(&pipeline.connection_id.to_string())),
            "expected Validation for cross-connection snapshot, got {err:?}"
        );

        // Ensure neither rejected call created an extra run or orphaned partitions.
        let runs = store
            .list_runs(RunListParams {
                pipeline_id: Some(pipeline.id),
                ..Default::default()
            })
            .await
            .expect("list runs");
        assert_eq!(runs.runs.len(), 1);
    }

    #[tokio::test]
    async fn list_secrets_and_credential_secrets_match_single_secret_usage_and_edge_cases() {
        use crate::models::{PolicyColumnRule, PolicyDefinition, PolicyTableRule, TableMode};

        let store = InMemoryStore::new();
        let admin = mk_fast_user(&store, "usage-admin", vec![Role::Admin]).await;

        let tok_secret = store
            .create_secret(
                &admin,
                CreateSecretRequest {
                    name: "tok-key-alpha".to_owned(),
                    purpose: "tokenization".to_owned(),
                    kek_id: Some("default".to_owned()),
                    ciphertext_hex: None,
                    wrapped_dek_hex: None,
                    pqc_encrypted_secret: None,
                },
            )
            .await
            .expect("create tokenization secret");
        let conn_secret = store
            .create_secret(
                &admin,
                CreateSecretRequest {
                    name: "pg-cred-key".to_owned(),
                    purpose: "connection_auth".to_owned(),
                    kek_id: Some("default".to_owned()),
                    ciphertext_hex: Some("deadbeef".to_owned()),
                    wrapped_dek_hex: Some("cafebabe".to_owned()),
                    pqc_encrypted_secret: None,
                },
            )
            .await
            .expect("create connection_auth secret");
        let sink_secret = store
            .create_secret(
                &admin,
                CreateSecretRequest {
                    name: "ch-sink-key".to_owned(),
                    purpose: "sink_credential".to_owned(),
                    kek_id: Some("default".to_owned()),
                    ciphertext_hex: Some("deadbeef".to_owned()),
                    wrapped_dek_hex: Some("cafebabe".to_owned()),
                    pqc_encrypted_secret: None,
                },
            )
            .await
            .expect("create sink_credential secret");
        let webhook_secret = store
            .create_secret(
                &admin,
                CreateSecretRequest {
                    name: "webhook-sign-key".to_owned(),
                    purpose: "webhook_signing".to_owned(),
                    kek_id: Some("default".to_owned()),
                    ciphertext_hex: None,
                    wrapped_dek_hex: None,
                    pqc_encrypted_secret: None,
                },
            )
            .await
            .expect("create webhook_signing secret");
        let unused_cred_secret = store
            .create_secret(
                &admin,
                CreateSecretRequest {
                    name: "unused-conn-cred".to_owned(),
                    purpose: "connection_credential".to_owned(),
                    kek_id: Some("default".to_owned()),
                    ciphertext_hex: Some("deadbeef".to_owned()),
                    wrapped_dek_hex: Some("cafebabe".to_owned()),
                    pqc_encrypted_secret: None,
                },
            )
            .await
            .expect("create connection_credential secret");

        // Connection referencing conn_secret.
        let conn = store
            .create_connection(
                &admin,
                CreateConnectionRequest {
                    name: "pg-primary".to_owned(),
                    kind: "postgres".to_owned(),
                    config: json!({"host": "pg.example.com", "port": 5432, "database": "claims"}),
                    secret_id: Some(conn_secret.id),
                },
            )
            .await
            .expect("create connection");

        // Sink referencing sink_secret.
        let sink = store
            .create_sink(
                &admin,
                CreateSinkRequest {
                    name: "ch-analytics".to_owned(),
                    kind: "clickhouse".to_owned(),
                    config: json!({"url": "https://ch.example.com:8443", "database": "lake"}),
                    object_store_url: None,
                    secret_id: Some(sink_secret.id),
                },
            )
            .await
            .expect("create sink");

        // Notification channel referencing webhook_secret.
        let channel = store
            .create_notification_channel(
                &admin,
                CreateNotificationChannelRequest {
                    name: "ops-webhook".to_owned(),
                    kind: NotificationChannelKind::GenericWebhook,
                    url: "https://hooks.example.com/ops".to_owned(),
                    events: vec![crate::events::RealtimeEventKind::RunFailed],
                    pipeline_ids: Vec::new(),
                    environments: Vec::new(),
                    enabled: true,
                    secret_id: Some(webhook_secret.id),
                },
            )
            .await
            .expect("create channel");

        // Probe jobs referencing conn_secret: one Pending, one Leased, one Failed (must be excluded).
        let pending_job = store
            .enqueue_probe_job(
                &admin,
                ProbeJobTargetSpec {
                    target_kind: ProbeJobTargetKind::Connection,
                    target_id: Some(conn.id),
                    connector_kind: "postgres".to_owned(),
                    config: json!({"host": "pg.example.com", "port": 5432, "database": "claims"}),
                    object_store_url: None,
                    secret_id: Some(conn_secret.id),
                },
                vec![],
            )
            .await
            .expect("enqueue pending probe job");

        let leased_job = store
            .enqueue_probe_job(
                &admin,
                ProbeJobTargetSpec {
                    target_kind: ProbeJobTargetKind::Connection,
                    target_id: Some(conn.id),
                    connector_kind: "postgres".to_owned(),
                    config: json!({"host": "pg.example.com", "port": 5432, "database": "claims"}),
                    object_store_url: None,
                    secret_id: Some(conn_secret.id),
                },
                vec![],
            )
            .await
            .expect("enqueue leased probe job");

        let failed_job = store
            .enqueue_probe_job(
                &admin,
                ProbeJobTargetSpec {
                    target_kind: ProbeJobTargetKind::Connection,
                    target_id: Some(conn.id),
                    connector_kind: "postgres".to_owned(),
                    config: json!({"host": "pg.example.com", "port": 5432, "database": "claims"}),
                    object_store_url: None,
                    secret_id: Some(conn_secret.id),
                },
                vec![],
            )
            .await
            .expect("enqueue failed probe job");

        {
            let mut guard = store.write().expect("write lock");
            guard
                .probe_jobs
                .get_mut(&leased_job.id)
                .expect("leased job")
                .job
                .status = ProbeJobStatus::Leased;
            guard
                .probe_jobs
                .get_mut(&failed_job.id)
                .expect("failed job")
                .job
                .status = ProbeJobStatus::Failed;
        }

        // Policy A: two versions and two columns referencing tok_secret (must emit only one policy entry).
        let policy_a = store
            .create_policy(
                &admin,
                CreatePolicyRequest {
                    name: "Policy Alpha".to_owned(),
                    description: String::new(),
                    connection_id: conn.id,
                    sink_id: sink.id,
                    environment: PolicyEnvironment::ProdAnalytics,
                    target_mode: TargetMode::Lake,
                },
            )
            .await
            .expect("create policy A");
        let make_def = |key_opt: Option<&str>| PolicyDefinition {
            subsetting: None,
            tables: vec![PolicyTableRule {
                mode: TableMode::DeIdentify,
                schema_name: "dbo".to_owned(),
                table_name: "patients".to_owned(),
                entity_type: None,
                entity_key_column: None,
                columns: vec![
                    PolicyColumnRule {
                        column: "ssn".to_owned(),
                        classification: Some(ClassificationLabel::PhiDirect),
                        action: ColumnAction::Tokenize,
                        entity_type: Some("patient".to_owned()),
                        key_name: key_opt.map(str::to_owned),
                        transform_params: None,
                        preset_id: None,
                    },
                    PolicyColumnRule {
                        column: "mrn".to_owned(),
                        classification: Some(ClassificationLabel::PhiDirect),
                        action: ColumnAction::Tokenize,
                        entity_type: Some("patient".to_owned()),
                        key_name: key_opt.map(str::to_owned),
                        transform_params: None,
                        preset_id: None,
                    },
                ],
                rows: Vec::new(),
            }],
        };
        store
            .create_policy_version(
                &admin,
                policy_a.id,
                CreatePolicyVersionRequest {
                    definition: make_def(Some(&tok_secret.name)),
                },
            )
            .await
            .expect("policy A v1");
        store
            .create_policy_version(
                &admin,
                policy_a.id,
                CreatePolicyVersionRequest {
                    definition: make_def(Some(&tok_secret.name)),
                },
            )
            .await
            .expect("policy A v2");

        // Policy B: v1 does NOT reference tok_secret, v2 DOES (tests early-skip doesn't skip unmatched policies).
        let policy_b = store
            .create_policy(
                &admin,
                CreatePolicyRequest {
                    name: "Policy Beta".to_owned(),
                    description: String::new(),
                    connection_id: conn.id,
                    sink_id: sink.id,
                    environment: PolicyEnvironment::ProdAnalytics,
                    target_mode: TargetMode::Lake,
                },
            )
            .await
            .expect("create policy B");
        store
            .create_policy_version(
                &admin,
                policy_b.id,
                CreatePolicyVersionRequest {
                    definition: make_def(None),
                },
            )
            .await
            .expect("policy B v1");
        store
            .create_policy_version(
                &admin,
                policy_b.id,
                CreatePolicyVersionRequest {
                    definition: make_def(Some(&tok_secret.name)),
                },
            )
            .await
            .expect("policy B v2");

        // Orphan policy version whose policy record is missing from guard.policies -> falls back to policy_id.to_string().
        let orphan_policy_id = Uuid::new_v4();
        {
            let mut guard = store.write().expect("write lock");
            guard.policy_versions.insert(
                (orphan_policy_id, 1),
                PolicyVersion {
                    id: Uuid::new_v4(),
                    policy_id: orphan_policy_id,
                    version: 1,
                    state: PolicyVersionState::Draft,
                    author_id: admin.id(),
                    author_display_name: None,
                    author_username: None,
                    definition: make_def(Some(&tok_secret.name)),
                    definition_hash: "orphan-hash".to_owned(),
                    created_at: Timestamp::now(),
                    submitted_at: None,
                    finalized_at: None,
                },
            );
        }

        // Verify list_secrets matches compute_secret_used_by for every secret.
        let all_secrets = store.list_secrets().await.expect("list_secrets");
        {
            let guard = store.read().expect("read lock");
            for secret in &all_secrets {
                assert_eq!(
                    secret.used_by,
                    compute_secret_used_by(&guard, secret.id),
                    "single-pass used_by must match compute_secret_used_by for {}",
                    secret.name
                );
            }
            // Also check policy_versions_referencing_key_name directly.
            let direct_policy_refs = policy_versions_referencing_key_name(&guard, &tok_secret.name);
            assert_eq!(direct_policy_refs.len(), 3);
            assert!(
                direct_policy_refs
                    .iter()
                    .any(|r| r.resource_id == orphan_policy_id
                        && r.resource_name == orphan_policy_id.to_string())
            );
        }

        let by_id: HashMap<Uuid, &SecretRef> = all_secrets.iter().map(|s| (s.id, s)).collect();

        // Tokenization secret has exactly 3 policy refs (Policy Alpha, Policy Beta, orphan UUID fallback).
        let tok_refs = &by_id[&tok_secret.id].used_by;
        assert_eq!(tok_refs.len(), 3);
        assert!(tok_refs.iter().all(|r| r.resource_kind == "policy"));
        assert!(
            tok_refs
                .iter()
                .any(|r| r.resource_id == policy_a.id && r.resource_name == "Policy Alpha")
        );
        assert!(
            tok_refs
                .iter()
                .any(|r| r.resource_id == policy_b.id && r.resource_name == "Policy Beta")
        );
        assert!(tok_refs.iter().any(|r| r.resource_id == orphan_policy_id
            && r.resource_name == orphan_policy_id.to_string()));

        // Connection secret has connection + Pending probe job + Leased probe job (and NOT Failed).
        let conn_refs = &by_id[&conn_secret.id].used_by;
        assert_eq!(conn_refs.len(), 3);
        assert!(
            conn_refs
                .iter()
                .any(|r| r.resource_kind == "connection" && r.resource_id == conn.id)
        );
        assert!(
            conn_refs
                .iter()
                .any(|r| r.resource_kind == "probe_job" && r.resource_id == pending_job.id)
        );
        assert!(
            conn_refs
                .iter()
                .any(|r| r.resource_kind == "probe_job" && r.resource_id == leased_job.id)
        );
        assert!(!conn_refs.iter().any(|r| r.resource_id == failed_job.id));

        // Sink and notification channel refs.
        assert_eq!(by_id[&sink_secret.id].used_by.len(), 1);
        assert_eq!(by_id[&sink_secret.id].used_by[0].resource_kind, "sink");
        assert_eq!(by_id[&sink_secret.id].used_by[0].resource_id, sink.id);

        assert_eq!(by_id[&webhook_secret.id].used_by.len(), 1);
        assert_eq!(
            by_id[&webhook_secret.id].used_by[0].resource_kind,
            "notification_channel"
        );
        assert_eq!(by_id[&webhook_secret.id].used_by[0].resource_id, channel.id);

        // Unused credential secret has empty used_by.
        assert!(by_id[&unused_cred_secret.id].used_by.is_empty());

        // list_credential_secrets matches list_secrets filtered by is_allowed_credential_secret_purpose.
        let cred_secrets = store
            .list_credential_secrets()
            .await
            .expect("list_credential_secrets");
        let expected_cred_secrets: Vec<SecretRef> = all_secrets
            .iter()
            .filter(|s| is_allowed_credential_secret_purpose(&s.purpose))
            .cloned()
            .collect();
        assert_eq!(cred_secrets, expected_cred_secrets);
        assert_eq!(cred_secrets.len(), 3);

        // get_secret_metadata returns metadata without computing used_by, and None for unknown ID.
        let meta = store
            .get_secret_metadata(conn_secret.id)
            .await
            .expect("get_secret_metadata")
            .expect("existing secret");
        assert_eq!(meta.id, conn_secret.id);
        assert_eq!(meta.name, conn_secret.name);
        assert_eq!(meta.purpose, conn_secret.purpose);
        assert_eq!(meta.version, conn_secret.version);
        assert!(
            meta.used_by.is_empty(),
            "get_secret_metadata must not compute used_by"
        );
        assert!(
            store
                .get_secret_metadata(Uuid::new_v4())
                .await
                .expect("unknown secret lookup")
                .is_none()
        );
    }

    #[tokio::test]
    async fn list_secrets_single_pass_scales_linearly_with_50_secrets_and_200_policy_versions() {
        use crate::models::{PolicyColumnRule, PolicyDefinition, PolicyTableRule, TableMode};
        use std::time::Instant;

        let store = InMemoryStore::new();
        let admin = mk_fast_user(&store, "perf-admin", vec![Role::Admin]).await;

        let mut secret_names = Vec::with_capacity(50);
        for i in 0..50 {
            let purpose = if i % 5 == 0 {
                "connection_auth"
            } else {
                "tokenization"
            };
            let (ct, dek) = if purpose == "connection_auth" {
                (Some("deadbeef".to_owned()), Some("cafebabe".to_owned()))
            } else {
                (None, None)
            };
            let s = store
                .create_secret(
                    &admin,
                    CreateSecretRequest {
                        name: format!("scale-secret-{i:02}"),
                        purpose: purpose.to_owned(),
                        kek_id: Some("default".to_owned()),
                        ciphertext_hex: ct,
                        wrapped_dek_hex: dek,
                        pqc_encrypted_secret: None,
                    },
                )
                .await
                .expect("create secret");
            secret_names.push(s.name);
        }

        // Seed 200 historical policy versions (20 policies x 10 versions, 5 tables x 8 columns each).
        {
            let mut guard = store.write().expect("write lock");
            for p_idx in 0..20usize {
                let policy_id = Uuid::new_v4();
                guard.policies.insert(
                    policy_id,
                    Policy {
                        id: policy_id,
                        name: format!("Scale Policy {p_idx:02}"),
                        description: String::new(),
                        connection_id: Uuid::new_v4(),
                        sink_id: Uuid::new_v4(),
                        environment: PolicyEnvironment::ProdAnalytics,
                        target_mode: TargetMode::Lake,
                        created_by: admin.id(),
                        created_at: Timestamp::now(),
                        latest_version: 10,
                        latest_version_state: Some(PolicyVersionState::Approved),
                        latest_approved_version: Some(10),
                        archived_at: None,
                        archived_by: None,
                    },
                );
                for version in 1..=10u32 {
                    let tables = (0..5usize)
                        .map(|t_idx| {
                            let columns = (0..8usize)
                                .map(|c_idx| {
                                    let key_idx = (p_idx + t_idx + c_idx) % secret_names.len();
                                    PolicyColumnRule {
                                        column: format!("col_{c_idx}"),
                                        classification: Some(ClassificationLabel::PhiDirect),
                                        action: ColumnAction::Tokenize,
                                        entity_type: Some("patient".to_owned()),
                                        key_name: Some(secret_names[key_idx].clone()),
                                        transform_params: None,
                                        preset_id: None,
                                    }
                                })
                                .collect();
                            PolicyTableRule {
                                mode: TableMode::DeIdentify,
                                schema_name: "dbo".to_owned(),
                                table_name: format!("table_{t_idx}"),
                                entity_type: None,
                                entity_key_column: None,
                                columns,
                                rows: Vec::new(),
                            }
                        })
                        .collect();
                    guard.policy_versions.insert(
                        (policy_id, version),
                        PolicyVersion {
                            id: Uuid::new_v4(),
                            policy_id,
                            version,
                            state: PolicyVersionState::Approved,
                            author_id: admin.id(),
                            author_display_name: None,
                            author_username: None,
                            definition: PolicyDefinition {
                                subsetting: None,
                                tables,
                            },
                            definition_hash: format!("hash-{p_idx}-{version}"),
                            created_at: Timestamp::now(),
                            submitted_at: Some(Timestamp::now()),
                            finalized_at: Some(Timestamp::now()),
                        },
                    );
                }
            }
        }

        // Verify exact parity between single-pass list_secrets and legacy per-secret loop.
        let single_pass_result = store.list_secrets().await.expect("list_secrets");
        let legacy_result: Vec<SecretRef> = {
            let guard = store.read().expect("read lock");
            guard
                .secrets
                .values()
                .map(|s| {
                    let mut meta = s.meta.clone();
                    meta.used_by = compute_secret_used_by(&guard, meta.id);
                    meta
                })
                .collect()
        };
        assert_eq!(single_pass_result, legacy_result);

        // Measure before-and-after read-lock hold time across 10 iterations.
        const ITERS: u32 = 10;
        let legacy_start = Instant::now();
        for _ in 0..ITERS {
            let guard = store.read().expect("read lock");
            let _: Vec<SecretRef> = guard
                .secrets
                .values()
                .map(|s| {
                    let mut meta = s.meta.clone();
                    meta.used_by = compute_secret_used_by(&guard, meta.id);
                    meta
                })
                .collect();
        }
        let legacy_elapsed = legacy_start.elapsed();

        let single_pass_start = Instant::now();
        for _ in 0..ITERS {
            let _ = store.list_secrets().await.expect("list_secrets");
        }
        let single_pass_elapsed = single_pass_start.elapsed();

        let target_id = single_pass_result[0].id;
        let lookup_start = Instant::now();
        for _ in 0..ITERS {
            let found = store
                .get_secret_metadata(target_id)
                .await
                .expect("get_secret_metadata");
            assert!(found.is_some());
        }
        let lookup_elapsed = lookup_start.elapsed();

        eprintln!(
            "50 secrets x 200 policy versions ({ITERS} iters): legacy={legacy_elapsed:?}, single_pass={single_pass_elapsed:?}, get_secret_metadata={lookup_elapsed:?}"
        );
        assert!(
            single_pass_elapsed < legacy_elapsed,
            "expected single-pass list_secrets ({single_pass_elapsed:?}) to be faster than per-secret scan ({legacy_elapsed:?})"
        );
        assert!(
            lookup_elapsed < single_pass_elapsed,
            "expected O(1) get_secret_metadata ({lookup_elapsed:?}) to be faster than list_secrets ({single_pass_elapsed:?})"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn push_partition_logs_does_not_block_store_inner_during_sanitization_or_run_logs_write()
    {
        let store = InMemoryStore::new();
        let (op, pipeline) = setup_lineage_test_pipeline(
            &store,
            vec![PolicyTableRule {
                schema_name: "dbo".to_owned(),
                table_name: "patients".to_owned(),
                mode: crate::models::TableMode::DeIdentify,
                entity_type: None,
                entity_key_column: None,
                columns: vec![PolicyColumnRule {
                    column: "id".to_owned(),
                    classification: Some(ClassificationLabel::Public),
                    action: ColumnAction::Keep,
                    entity_type: None,
                    key_name: None,
                    transform_params: None,
                    preset_id: None,
                }],
                rows: vec![],
            }],
        )
        .await;
        let run = store
            .start_run(
                &op,
                pipeline.id,
                StartRunRequest {
                    snapshot_id: None,
                    partition_count: Some(2),
                },
            )
            .await
            .expect("start_run");

        let now = Timestamp::now();
        let leased_a = store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: "worker-logs".to_owned(),
                    run_id: Some(run.id),
                    lease_ttl_secs: Some(60),
                },
                now,
            )
            .await
            .expect("lease partition A")
            .expect("partition A");

        // 1. Pause `push_partition_logs` in the lock-free sanitization phase and verify
        //    neither `StoreInner` nor `run_logs` locks are held.
        let entered = Arc::new(std::sync::Barrier::new(2));
        let release = Arc::new(std::sync::Barrier::new(2));
        store.set_run_logs_sanitize_blocking_gate_for_test(Some((
            Arc::clone(&entered),
            Arc::clone(&release),
        )));

        let store_push = store.clone();
        let push_handle = tokio::spawn(async move {
            store_push
                .push_partition_logs(
                    leased_a.id,
                    PushPartitionLogsRequest {
                        worker_id: "worker-logs".to_owned(),
                        entries: vec![crate::models::PushPartitionLogItem {
                            timestamp: Some(now),
                            level: crate::models::RunLogLevel::Info,
                            stage: "decode\nstage".to_owned(),
                            message: "connected with postgres://user:secret@host/db".to_owned(),
                        }],
                    },
                    now,
                )
                .await
        });

        tokio::task::spawn_blocking(move || entered.wait())
            .await
            .expect("wait for sanitization entry");

        // Both StoreInner reads (`get_run`), StoreInner writes (`lease_next_partition`),
        // and run_logs writes (`run_logs_write`) must succeed without blocking.
        let fetched = store.get_run(run.id).await.expect("concurrent get_run");
        assert_eq!(fetched.id, run.id);

        let leased_b = store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: "worker-other".to_owned(),
                    run_id: Some(run.id),
                    lease_ttl_secs: Some(60),
                },
                now,
            )
            .await
            .expect("concurrent lease_next_partition")
            .expect("partition B");
        assert_ne!(leased_b.id, leased_a.id);

        assert!(
            store.inner.try_write().is_ok(),
            "StoreInner lock must not be held during push_partition_logs sanitization"
        );
        assert!(
            store.run_logs.try_write().is_ok(),
            "run_logs lock must not be held during push_partition_logs sanitization"
        );

        store.set_run_logs_sanitize_blocking_gate_for_test(None);
        tokio::task::spawn_blocking(move || release.wait())
            .await
            .expect("release sanitization gate");

        let (logged_run_id, resp) = push_handle
            .await
            .expect("join push task")
            .expect("push_partition_logs succeeded");
        assert_eq!(logged_run_id, run.id);
        assert_eq!(resp.accepted, 1);
        assert_eq!(resp.total_retained, 1);

        // 2. Holding the dedicated `run_logs` write lock on another thread must not block
        //    `StoreInner` reads or writes.
        let lock_acquired = Arc::new(std::sync::Barrier::new(2));
        let lock_release = Arc::new(std::sync::Barrier::new(2));
        let holder_store = store.clone();
        let holder_acquired = Arc::clone(&lock_acquired);
        let holder_release = Arc::clone(&lock_release);
        let holder = tokio::task::spawn_blocking(move || {
            let _run_logs_guard = holder_store
                .run_logs_write()
                .expect("acquire run_logs write lock");
            holder_acquired.wait();
            holder_release.wait();
        });
        tokio::task::spawn_blocking(move || lock_acquired.wait())
            .await
            .expect("wait for run_logs write lock");

        assert!(
            store.inner.try_write().is_ok(),
            "StoreInner write lock must remain unblocked while run_logs write lock is held"
        );
        let fetched = store
            .get_run(run.id)
            .await
            .expect("get_run while run_logs write lock held");
        assert_eq!(fetched.id, run.id);

        tokio::task::spawn_blocking(move || lock_release.wait())
            .await
            .expect("release run_logs write lock");
        holder.await.expect("join run_logs lock holder");

        // Verify the sanitized entry is visible via both `list_run_logs` and
        // `list_run_logs_for_download`.
        let listed = store
            .list_run_logs(run.id, RunLogListParams::default())
            .await
            .expect("list_run_logs");
        assert_eq!(listed.entries.len(), 1);
        assert_eq!(listed.entries[0].seq, 1);
        assert!(!listed.entries[0].message.contains("secret"));

        let (downloaded, truncated) = store
            .list_run_logs_for_download(run.id)
            .await
            .expect("list_run_logs_for_download");
        assert_eq!(downloaded.len(), 1);
        assert!(!truncated);
    }

    async fn setup_run_logs_test_run(
        store: &InMemoryStore,
        partition_count: u32,
    ) -> crate::models::Run {
        let (op, pipeline) = setup_lineage_test_pipeline(
            store,
            vec![PolicyTableRule {
                schema_name: "dbo".to_owned(),
                table_name: "records".to_owned(),
                mode: crate::models::TableMode::DeIdentify,
                entity_type: None,
                entity_key_column: None,
                columns: vec![PolicyColumnRule {
                    column: "id".to_owned(),
                    classification: Some(ClassificationLabel::Public),
                    action: ColumnAction::Keep,
                    entity_type: None,
                    key_name: None,
                    transform_params: None,
                    preset_id: None,
                }],
                rows: vec![],
            }],
        )
        .await;
        store
            .start_run(
                &op,
                pipeline.id,
                StartRunRequest {
                    snapshot_id: None,
                    partition_count: Some(partition_count),
                },
            )
            .await
            .expect("start_run")
    }

    #[test]
    fn contains_ascii_case_insensitive_matches_std_lowercase_contains() {
        let haystacks = [
            "",
            "a",
            "A",
            "Hello, World! 123",
            "decode-stage-2",
            "PROCESSED BATCH 19",
            "aaaaab",
            "café ÉCLAIR résumé",
            "日本語テスト ABC_xyz 🚀",
            "Привет Мир FooBar",
        ];
        let needles = [
            "",
            "a",
            "A",
            "world",
            "WORLD",
            "Hello, World! 123",
            "Hello, World! 1234",
            "batch 19",
            "BATCH 19",
            "aaab",
            "aab",
            "café",
            "CAFÉ",
            "éclair",
            "ÉCLAIR",
            "abc_xyz",
            "🚀",
            "мир foobar",
            "Мир FOOBAR",
            "not-present",
        ];

        for haystack in haystacks {
            let haystack_lower = haystack.to_ascii_lowercase();
            for needle in needles {
                let needle_lower = needle.to_ascii_lowercase();
                let expected = haystack_lower.contains(&needle_lower);
                let actual = contains_ascii_case_insensitive(haystack, needle_lower.as_bytes());
                assert_eq!(
                    actual, expected,
                    "mismatch for haystack={haystack:?}, needle={needle:?}"
                );
            }
        }
    }

    #[test]
    fn run_log_buffer_facets_stay_exact_across_count_and_byte_eviction() {
        let now = Timestamp::now();
        let run_id = Uuid::new_v4();
        let make_entry = |partition_id: &str, attempt: u32, message: String| RunLogEntry {
            seq: 0,
            timestamp: now,
            run_id,
            partition_id: partition_id.to_owned(),
            attempt,
            worker_id: "worker-1".to_owned(),
            level: crate::models::RunLogLevel::Info,
            stage: "decode".to_owned(),
            message,
        };

        // 1. Eviction past MAX_RUN_LOGS_PER_RUN drops stale partitions and attempts.
        let mut count_buf = RunLogBuffer::default();
        count_buf.push_and_evict(make_entry("p-old", 1, "m0".to_owned()));
        count_buf.push_and_evict(make_entry("p-old", 1, "m1".to_owned()));
        count_buf.push_and_evict(make_entry("p-mid", 2, "m2".to_owned()));
        assert_eq!(
            count_buf
                .partition_counts
                .keys()
                .cloned()
                .collect::<Vec<_>>(),
            vec!["p-mid".to_owned(), "p-old".to_owned()]
        );
        assert_eq!(
            count_buf.attempt_counts.keys().copied().collect::<Vec<_>>(),
            vec![1, 2]
        );

        for i in 0..MAX_RUN_LOGS_PER_RUN {
            count_buf.push_and_evict(make_entry("p-new", 3, format!("m-{i}")));
        }
        assert!(count_buf.truncated);
        assert_eq!(count_buf.entries.len(), MAX_RUN_LOGS_PER_RUN);
        assert_eq!(count_buf.dropped_count, 3);
        assert_eq!(
            count_buf
                .partition_counts
                .keys()
                .cloned()
                .collect::<Vec<_>>(),
            vec!["p-new".to_owned()]
        );
        assert_eq!(
            count_buf.partition_counts.get("p-new"),
            Some(&MAX_RUN_LOGS_PER_RUN)
        );
        assert_eq!(
            count_buf.attempt_counts.keys().copied().collect::<Vec<_>>(),
            vec![3]
        );
        assert_eq!(
            count_buf.attempt_counts.get(&3),
            Some(&MAX_RUN_LOGS_PER_RUN)
        );

        // 2. Eviction past MAX_RUN_LOG_BYTES_PER_RUN removes evicted facets.
        let mut byte_buf = RunLogBuffer::default();
        let big_msg = "x".repeat(2_048);
        byte_buf.push_and_evict(make_entry("p-alpha", 1, big_msg.clone()));
        byte_buf.push_and_evict(make_entry("p-beta", 2, big_msg.clone()));
        for _ in 0..600 {
            byte_buf.push_and_evict(make_entry("p-gamma", 4, big_msg.clone()));
        }
        assert!(byte_buf.truncated);
        assert!(byte_buf.entries.len() < 602);
        assert!(byte_buf.approx_bytes <= MAX_RUN_LOG_BYTES_PER_RUN);
        assert_eq!(
            byte_buf
                .partition_counts
                .keys()
                .cloned()
                .collect::<Vec<_>>(),
            vec!["p-gamma".to_owned()]
        );
        assert_eq!(
            byte_buf.partition_counts.get("p-gamma"),
            Some(&byte_buf.entries.len())
        );
        assert_eq!(
            byte_buf.attempt_counts.keys().copied().collect::<Vec<_>>(),
            vec![4]
        );
        assert_eq!(
            byte_buf.attempt_counts.get(&4),
            Some(&byte_buf.entries.len())
        );
    }

    #[tokio::test]
    async fn list_run_logs_cursor_pagination_and_filters_preserve_exact_semantics() {
        let store = InMemoryStore::new();
        let run = setup_run_logs_test_run(&store, 2).await;
        let now = Timestamp::now();

        let part_a = store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: "worker-a".to_owned(),
                    run_id: Some(run.id),
                    lease_ttl_secs: Some(60),
                },
                now,
            )
            .await
            .expect("lease A")
            .expect("part A");
        let part_b = store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: "worker-b".to_owned(),
                    run_id: Some(run.id),
                    lease_ttl_secs: Some(60),
                },
                now,
            )
            .await
            .expect("lease B")
            .expect("part B");

        let make_item = |level, stage: &str, message: &str| crate::models::PushPartitionLogItem {
            timestamp: Some(now),
            level,
            stage: stage.to_owned(),
            message: message.to_owned(),
        };

        store
            .push_partition_logs(
                part_a.id,
                PushPartitionLogsRequest {
                    worker_id: "worker-a".to_owned(),
                    entries: vec![
                        make_item(crate::models::RunLogLevel::Info, "Extract", "Alpha one"),
                        make_item(crate::models::RunLogLevel::Warn, "Decode", "Beta two"),
                        make_item(crate::models::RunLogLevel::Info, "Load", "Alpha three"),
                    ],
                },
                now,
            )
            .await
            .expect("push A");
        store
            .push_partition_logs(
                part_b.id,
                PushPartitionLogsRequest {
                    worker_id: "worker-b".to_owned(),
                    entries: vec![
                        make_item(crate::models::RunLogLevel::Error, "Decode", "ALPHA four"),
                        make_item(crate::models::RunLogLevel::Info, "Commit", "Gamma five"),
                        make_item(crate::models::RunLogLevel::Warn, "Commit", "alpha six"),
                    ],
                },
                now,
            )
            .await
            .expect("push B");

        let mut expected_partitions =
            vec![part_a.partition_id.clone(), part_b.partition_id.clone()];
        expected_partitions.sort();

        // Unfiltered cursor pagination: before first, mid-buffer, at last, after last.
        let p0 = store
            .list_run_logs(
                run.id,
                RunLogListParams {
                    cursor: Some(0),
                    limit: Some(2),
                    ..Default::default()
                },
            )
            .await
            .expect("unfiltered cursor 0");
        assert_eq!(p0.total_retained, 6);
        assert_eq!(p0.total_matching, 6);
        assert_eq!(
            p0.entries.iter().map(|e| e.seq).collect::<Vec<_>>(),
            vec![1, 2]
        );
        assert_eq!(p0.next_cursor, Some(2));
        assert_eq!(p0.available_partitions, expected_partitions);
        assert_eq!(p0.available_attempts, vec![1]);

        let p1 = store
            .list_run_logs(
                run.id,
                RunLogListParams {
                    cursor: p0.next_cursor,
                    limit: Some(2),
                    ..Default::default()
                },
            )
            .await
            .expect("unfiltered cursor 2");
        assert_eq!(p1.total_matching, 6);
        assert_eq!(
            p1.entries.iter().map(|e| e.seq).collect::<Vec<_>>(),
            vec![3, 4]
        );
        assert_eq!(p1.next_cursor, Some(4));

        let p2 = store
            .list_run_logs(
                run.id,
                RunLogListParams {
                    cursor: p1.next_cursor,
                    limit: Some(2),
                    ..Default::default()
                },
            )
            .await
            .expect("unfiltered cursor 4");
        assert_eq!(p2.total_matching, 6);
        assert_eq!(
            p2.entries.iter().map(|e| e.seq).collect::<Vec<_>>(),
            vec![5, 6]
        );
        assert_eq!(p2.next_cursor, None);

        for tail_cursor in [6, 999] {
            let tail = store
                .list_run_logs(
                    run.id,
                    RunLogListParams {
                        cursor: Some(tail_cursor),
                        limit: Some(2),
                        ..Default::default()
                    },
                )
                .await
                .expect("unfiltered tail cursor");
            assert!(tail.entries.is_empty());
            assert_eq!(tail.total_matching, 6);
            assert_eq!(tail.next_cursor, None);
        }

        // Filtered text search + cursor pagination (matches seqs 1, 3, 4, 6).
        let f0 = store
            .list_run_logs(
                run.id,
                RunLogListParams {
                    q: Some("aLpHa".to_owned()),
                    cursor: Some(0),
                    limit: Some(2),
                    ..Default::default()
                },
            )
            .await
            .expect("filtered cursor 0");
        assert_eq!(f0.total_retained, 6);
        assert_eq!(f0.total_matching, 4);
        assert_eq!(
            f0.entries.iter().map(|e| e.seq).collect::<Vec<_>>(),
            vec![1, 3]
        );
        assert_eq!(f0.next_cursor, Some(3));
        assert_eq!(f0.available_partitions, expected_partitions);

        let f1 = store
            .list_run_logs(
                run.id,
                RunLogListParams {
                    q: Some("aLpHa".to_owned()),
                    cursor: f0.next_cursor,
                    limit: Some(2),
                    ..Default::default()
                },
            )
            .await
            .expect("filtered cursor 3");
        assert_eq!(f1.total_matching, 4);
        assert_eq!(
            f1.entries.iter().map(|e| e.seq).collect::<Vec<_>>(),
            vec![4, 6]
        );
        assert_eq!(f1.next_cursor, None);

        let f_tail = store
            .list_run_logs(
                run.id,
                RunLogListParams {
                    q: Some("aLpHa".to_owned()),
                    cursor: Some(6),
                    limit: Some(2),
                    ..Default::default()
                },
            )
            .await
            .expect("filtered tail cursor");
        assert!(f_tail.entries.is_empty());
        assert_eq!(f_tail.total_matching, 4);
        assert_eq!(f_tail.next_cursor, None);

        // Non-existent partition short-circuit preserves facets and total_retained.
        let missing = store
            .list_run_logs(
                run.id,
                RunLogListParams {
                    partition_id: Some("does-not-exist".to_owned()),
                    ..Default::default()
                },
            )
            .await
            .expect("missing partition");
        assert!(missing.entries.is_empty());
        assert_eq!(missing.total_retained, 6);
        assert_eq!(missing.total_matching, 0);
        assert_eq!(missing.next_cursor, None);
        assert_eq!(missing.available_partitions, expected_partitions);
        assert_eq!(missing.available_attempts, vec![1]);
    }

    fn test_probe_target_spec() -> ProbeJobTargetSpec {
        ProbeJobTargetSpec {
            target_kind: ProbeJobTargetKind::Connection,
            target_id: None,
            connector_kind: "postgres".to_owned(),
            config: json!({"host": "pg.example.com", "port": 5432, "database": "claims"}),
            object_store_url: None,
            secret_id: None,
        }
    }

    #[tokio::test]
    async fn probe_job_completion_and_idempotent_replay() {
        let store = InMemoryStore::new();
        let admin = mk_fast_user(&store, "probe-complete-admin", vec![Role::Admin]).await;
        let now = Timestamp::now();

        let job = store
            .enqueue_probe_job(&admin, test_probe_target_spec(), vec![])
            .await
            .expect("enqueue_probe_job");
        let leased = store
            .lease_next_probe_job(
                LeaseProbeJobRequest {
                    worker_id: "  worker-a  ".to_owned(),
                    lease_ttl_secs: Some(30),
                },
                now,
            )
            .await
            .expect("lease_next_probe_job")
            .expect("leased job");
        assert_eq!(leased.job.id, job.id);
        assert_eq!(leased.job.lease_owner.as_deref(), Some("worker-a"));

        let progressed = store
            .report_probe_progress(
                job.id,
                ReportProbeProgressRequest {
                    worker_id: " worker-a ".to_owned(),
                    steps: vec![ProbeStepResult {
                        name: "Connect".to_owned(),
                        status: ProbeStepStatus::Pass,
                        message: "connected".to_owned(),
                        hint: None,
                        latency_ms: Some(12),
                    }],
                },
                now + SignedDuration::from_secs(5),
            )
            .await
            .expect("report_probe_progress");
        assert_eq!(progressed.steps.len(), 1);

        let completed = store
            .complete_probe_job(
                &admin,
                job.id,
                CompleteProbeJobRequest {
                    worker_id: "  worker-a  ".to_owned(),
                    steps: vec![ProbeStepResult {
                        name: "Verify".to_owned(),
                        status: ProbeStepStatus::Pass,
                        message: "ok".to_owned(),
                        hint: None,
                        latency_ms: Some(25),
                    }],
                    total_latency_ms: 42,
                },
            )
            .await
            .expect("complete_probe_job");
        assert_eq!(completed.status, ProbeJobStatus::Completed);
        assert!(completed.lease_expires_at.is_none());
        assert!(completed.finished_at.is_some());
        assert_eq!(
            completed.result.as_ref().map(|r| r.status),
            Some(ProbeStepStatus::Pass)
        );
        {
            let guard = store.read().expect("read lock");
            assert!(
                !guard
                    .pending_probe_jobs
                    .contains(&(completed.created_at, job.id))
            );
            assert!(
                !guard
                    .probe_lease_expiries
                    .iter()
                    .any(|(_, id)| *id == job.id)
            );
            assert!(
                guard
                    .terminal_probe_jobs
                    .contains(&(completed.created_at, job.id))
            );
        }

        let audit_after_complete = store
            .list_audit(AuditListParams {
                action: Some("probe.complete".to_owned()),
                ..AuditListParams::default()
            })
            .await
            .expect("list_audit");
        assert_eq!(audit_after_complete.entries.len(), 1);
        assert_eq!(
            audit_after_complete.entries[0].metadata["worker_id"],
            "worker-a"
        );
        assert_eq!(audit_after_complete.entries[0].metadata["status"], "pass");

        // Idempotent replay by same worker returns the original job without emitting a second audit event.
        let replayed = store
            .complete_probe_job(
                &admin,
                job.id,
                CompleteProbeJobRequest {
                    worker_id: "worker-a".to_owned(),
                    steps: vec![],
                    total_latency_ms: 999,
                },
            )
            .await
            .expect("idempotent complete_probe_job replay");
        assert_eq!(replayed.status, ProbeJobStatus::Completed);
        assert_eq!(replayed.steps.len(), 1);
        let audit_after_replay = store
            .list_audit(AuditListParams {
                action: Some("probe.complete".to_owned()),
                ..AuditListParams::default()
            })
            .await
            .expect("list_audit after replay");
        assert_eq!(audit_after_replay.entries.len(), 1);

        // Cross-terminal transition on a completed job is rejected as Conflict.
        let cross_err = store
            .fail_probe_job(
                &admin,
                job.id,
                FailProbeJobRequest {
                    worker_id: "worker-a".to_owned(),
                    error_detail: "late failure".to_owned(),
                    steps: vec![],
                    total_latency_ms: 10,
                },
            )
            .await
            .unwrap_err();
        assert!(matches!(cross_err, ServerError::Conflict(_)));
    }

    #[tokio::test]
    async fn probe_job_failure_fallback_fatal_step_and_idempotent_replay() {
        let store = InMemoryStore::new();
        let admin = mk_fast_user(&store, "probe-fail-admin", vec![Role::Admin]).await;
        let now = Timestamp::now();

        // 1. Failure without a Fatal step synthesizes a fallback "Worker verification" fatal step.
        let job_fallback = store
            .enqueue_probe_job(&admin, test_probe_target_spec(), vec![])
            .await
            .expect("enqueue fallback job");
        let leased = store
            .lease_next_probe_job(
                LeaseProbeJobRequest {
                    worker_id: "worker-a".to_owned(),
                    lease_ttl_secs: Some(30),
                },
                now,
            )
            .await
            .expect("lease fallback job")
            .expect("leased fallback job");
        assert_eq!(leased.job.id, job_fallback.id);

        let failed = store
            .fail_probe_job(
                &admin,
                job_fallback.id,
                FailProbeJobRequest {
                    worker_id: "worker-a".to_owned(),
                    error_detail: "tls handshake timed out".to_owned(),
                    steps: vec![ProbeStepResult {
                        name: "DNS".to_owned(),
                        status: ProbeStepStatus::Pass,
                        message: "resolved".to_owned(),
                        hint: None,
                        latency_ms: Some(5),
                    }],
                    total_latency_ms: 77,
                },
            )
            .await
            .expect("fail_probe_job");
        assert_eq!(failed.status, ProbeJobStatus::Failed);
        assert_eq!(
            failed.error_detail.as_deref(),
            Some("tls handshake timed out")
        );
        assert_eq!(failed.steps.len(), 2);
        assert_eq!(failed.steps[1].name, "Worker verification");
        assert_eq!(failed.steps[1].status, ProbeStepStatus::Fatal);
        assert_eq!(failed.steps[1].message, "tls handshake timed out");
        assert_eq!(failed.steps[1].latency_ms, Some(77));
        assert_eq!(
            failed.result.as_ref().map(|r| r.status),
            Some(ProbeStepStatus::Fatal)
        );

        let audit_after_fail = store
            .list_audit(AuditListParams {
                action: Some("probe.fail".to_owned()),
                ..AuditListParams::default()
            })
            .await
            .expect("list_audit");
        assert_eq!(audit_after_fail.entries.len(), 1);
        assert_eq!(
            audit_after_fail.entries[0].metadata["error_detail"],
            "tls handshake timed out"
        );

        // Idempotent replay does not emit a second audit event.
        let replayed = store
            .fail_probe_job(
                &admin,
                job_fallback.id,
                FailProbeJobRequest {
                    worker_id: "worker-a".to_owned(),
                    error_detail: "different error".to_owned(),
                    steps: vec![],
                    total_latency_ms: 999,
                },
            )
            .await
            .expect("idempotent fail_probe_job replay");
        assert_eq!(
            replayed.error_detail.as_deref(),
            Some("tls handshake timed out")
        );
        let audit_after_replay = store
            .list_audit(AuditListParams {
                action: Some("probe.fail".to_owned()),
                ..AuditListParams::default()
            })
            .await
            .expect("list_audit after replay");
        assert_eq!(audit_after_replay.entries.len(), 1);

        // Cross-terminal transition on a failed job is rejected as Conflict.
        let cross_err = store
            .complete_probe_job(
                &admin,
                job_fallback.id,
                CompleteProbeJobRequest {
                    worker_id: "worker-a".to_owned(),
                    steps: vec![],
                    total_latency_ms: 10,
                },
            )
            .await
            .unwrap_err();
        assert!(matches!(cross_err, ServerError::Conflict(_)));

        // 2. Failure that already includes a Fatal step does not append a fallback step.
        let job_explicit = store
            .enqueue_probe_job(&admin, test_probe_target_spec(), vec![])
            .await
            .expect("enqueue explicit fatal job");
        let leased_explicit = store
            .lease_next_probe_job(
                LeaseProbeJobRequest {
                    worker_id: "worker-a".to_owned(),
                    lease_ttl_secs: Some(30),
                },
                now + SignedDuration::from_secs(1),
            )
            .await
            .expect("lease explicit fatal job")
            .expect("leased explicit fatal job");
        assert_eq!(leased_explicit.job.id, job_explicit.id);

        let explicit_failed = store
            .fail_probe_job(
                &admin,
                job_explicit.id,
                FailProbeJobRequest {
                    worker_id: "worker-a".to_owned(),
                    error_detail: "auth rejected".to_owned(),
                    steps: vec![ProbeStepResult {
                        name: "Auth".to_owned(),
                        status: ProbeStepStatus::Fatal,
                        message: "invalid credentials".to_owned(),
                        hint: None,
                        latency_ms: Some(15),
                    }],
                    total_latency_ms: 15,
                },
            )
            .await
            .expect("fail_probe_job with explicit fatal step");
        assert_eq!(explicit_failed.steps.len(), 1);
        assert_eq!(explicit_failed.steps[0].name, "Auth");
    }

    #[tokio::test]
    async fn probe_job_validation_and_lease_conflicts() {
        let store = InMemoryStore::new();
        let admin = mk_fast_user(&store, "probe-conflict-admin", vec![Role::Admin]).await;
        let now = Timestamp::now();
        let missing_id = Uuid::new_v4();

        // Empty / whitespace worker_id is rejected with Validation.
        assert!(matches!(
            store
                .lease_next_probe_job(
                    LeaseProbeJobRequest {
                        worker_id: "   ".to_owned(),
                        lease_ttl_secs: None,
                    },
                    now,
                )
                .await
                .unwrap_err(),
            ServerError::Validation(_)
        ));
        assert!(matches!(
            store
                .report_probe_progress(
                    missing_id,
                    ReportProbeProgressRequest {
                        worker_id: "   ".to_owned(),
                        steps: vec![],
                    },
                    now,
                )
                .await
                .unwrap_err(),
            ServerError::Validation(_)
        ));
        assert!(matches!(
            store
                .complete_probe_job(
                    &admin,
                    missing_id,
                    CompleteProbeJobRequest {
                        worker_id: String::new(),
                        steps: vec![],
                        total_latency_ms: 0,
                    },
                )
                .await
                .unwrap_err(),
            ServerError::Validation(_)
        ));
        assert!(matches!(
            store
                .fail_probe_job(
                    &admin,
                    missing_id,
                    FailProbeJobRequest {
                        worker_id: "\t\n".to_owned(),
                        error_detail: "err".to_owned(),
                        steps: vec![],
                        total_latency_ms: 0,
                    },
                )
                .await
                .unwrap_err(),
            ServerError::Validation(_)
        ));

        // Unknown job_id returns NotFound.
        assert!(matches!(
            store
                .report_probe_progress(
                    missing_id,
                    ReportProbeProgressRequest {
                        worker_id: "worker-a".to_owned(),
                        steps: vec![],
                    },
                    now,
                )
                .await
                .unwrap_err(),
            ServerError::NotFound {
                resource: "probe_job",
                ..
            }
        ));
        assert!(matches!(
            store
                .complete_probe_job(
                    &admin,
                    missing_id,
                    CompleteProbeJobRequest {
                        worker_id: "worker-a".to_owned(),
                        steps: vec![],
                        total_latency_ms: 0,
                    },
                )
                .await
                .unwrap_err(),
            ServerError::NotFound {
                resource: "probe_job",
                ..
            }
        ));
        assert!(matches!(
            store
                .fail_probe_job(
                    &admin,
                    missing_id,
                    FailProbeJobRequest {
                        worker_id: "worker-a".to_owned(),
                        error_detail: "err".to_owned(),
                        steps: vec![],
                        total_latency_ms: 0,
                    },
                )
                .await
                .unwrap_err(),
            ServerError::NotFound {
                resource: "probe_job",
                ..
            }
        ));

        // Pending job rejects progress/complete/fail with Conflict.
        let job = store
            .enqueue_probe_job(&admin, test_probe_target_spec(), vec![])
            .await
            .expect("enqueue_probe_job");
        assert!(matches!(
            store
                .report_probe_progress(
                    job.id,
                    ReportProbeProgressRequest {
                        worker_id: "worker-a".to_owned(),
                        steps: vec![],
                    },
                    now,
                )
                .await
                .unwrap_err(),
            ServerError::Conflict(_)
        ));
        assert!(matches!(
            store
                .complete_probe_job(
                    &admin,
                    job.id,
                    CompleteProbeJobRequest {
                        worker_id: "worker-a".to_owned(),
                        steps: vec![],
                        total_latency_ms: 0,
                    },
                )
                .await
                .unwrap_err(),
            ServerError::Conflict(_)
        ));
        assert!(matches!(
            store
                .fail_probe_job(
                    &admin,
                    job.id,
                    FailProbeJobRequest {
                        worker_id: "worker-a".to_owned(),
                        error_detail: "err".to_owned(),
                        steps: vec![],
                        total_latency_ms: 0,
                    },
                )
                .await
                .unwrap_err(),
            ServerError::Conflict(_)
        ));

        // Leased job rejects progress/complete/fail from a different worker with Conflict.
        let leased = store
            .lease_next_probe_job(
                LeaseProbeJobRequest {
                    worker_id: "worker-a".to_owned(),
                    lease_ttl_secs: Some(30),
                },
                now,
            )
            .await
            .expect("lease_next_probe_job")
            .expect("leased job");
        assert_eq!(leased.job.id, job.id);

        assert!(matches!(
            store
                .report_probe_progress(
                    job.id,
                    ReportProbeProgressRequest {
                        worker_id: "worker-b".to_owned(),
                        steps: vec![],
                    },
                    now,
                )
                .await
                .unwrap_err(),
            ServerError::Conflict(_)
        ));
        assert!(matches!(
            store
                .complete_probe_job(
                    &admin,
                    job.id,
                    CompleteProbeJobRequest {
                        worker_id: "worker-b".to_owned(),
                        steps: vec![],
                        total_latency_ms: 0,
                    },
                )
                .await
                .unwrap_err(),
            ServerError::Conflict(_)
        ));
        assert!(matches!(
            store
                .fail_probe_job(
                    &admin,
                    job.id,
                    FailProbeJobRequest {
                        worker_id: "worker-b".to_owned(),
                        error_detail: "err".to_owned(),
                        steps: vec![],
                        total_latency_ms: 0,
                    },
                )
                .await
                .unwrap_err(),
            ServerError::Conflict(_)
        ));
    }

    #[tokio::test]
    async fn probe_job_max_capacity_eviction_across_all_callers() {
        let store = InMemoryStore::new();
        let admin = mk_fast_user(&store, "probe-evict-admin", vec![Role::Admin]).await;
        let base = Timestamp::now() - SignedDuration::from_secs(10_000);
        let mut seeded_ids = Vec::with_capacity(MAX_PROBE_JOBS);

        {
            let mut guard = store.write().expect("write lock");
            for i in 0..MAX_PROBE_JOBS {
                let id = Uuid::new_v4();
                let created_at = base + SignedDuration::from_secs(i as i64);
                guard.probe_jobs.insert(
                    id,
                    StoredProbeJob {
                        job: ProbeJob {
                            id,
                            target_kind: ProbeJobTargetKind::Connection,
                            target_id: None,
                            connector_kind: "postgres".to_owned(),
                            status: ProbeJobStatus::Completed,
                            requested_by: Some(admin.id()),
                            lease_owner: Some("worker-seed".to_owned()),
                            lease_expires_at: None,
                            steps: vec![],
                            result: None,
                            error_detail: None,
                            created_at,
                            started_at: Some(created_at),
                            finished_at: Some(created_at),
                        },
                        target: test_probe_target_spec(),
                    },
                );
                guard.terminal_probe_jobs.insert((created_at, id));
                seeded_ids.push(id);
            }
        }

        // 1. Eviction via `complete_probe_job`.
        let complete_job = store
            .enqueue_probe_job(&admin, test_probe_target_spec(), vec![])
            .await
            .expect("enqueue for complete eviction");
        let now = Timestamp::now();
        let leased = store
            .lease_next_probe_job(
                LeaseProbeJobRequest {
                    worker_id: "worker-evict".to_owned(),
                    lease_ttl_secs: Some(30),
                },
                now,
            )
            .await
            .expect("lease for complete eviction")
            .expect("leased job");
        assert_eq!(leased.job.id, complete_job.id);
        store
            .complete_probe_job(
                &admin,
                complete_job.id,
                CompleteProbeJobRequest {
                    worker_id: "worker-evict".to_owned(),
                    steps: vec![],
                    total_latency_ms: 10,
                },
            )
            .await
            .expect("complete_probe_job triggers eviction");
        {
            let guard = store.read().expect("read lock");
            assert_eq!(guard.probe_jobs.len(), MAX_PROBE_JOBS);
            assert!(!guard.probe_jobs.contains_key(&seeded_ids[0]));
            assert!(guard.probe_jobs.contains_key(&complete_job.id));
        }

        // 2. Eviction via `fail_probe_job`.
        let fail_job = store
            .enqueue_probe_job(&admin, test_probe_target_spec(), vec![])
            .await
            .expect("enqueue for fail eviction");
        let leased = store
            .lease_next_probe_job(
                LeaseProbeJobRequest {
                    worker_id: "worker-evict".to_owned(),
                    lease_ttl_secs: Some(30),
                },
                now + SignedDuration::from_secs(1),
            )
            .await
            .expect("lease for fail eviction")
            .expect("leased job");
        assert_eq!(leased.job.id, fail_job.id);
        store
            .fail_probe_job(
                &admin,
                fail_job.id,
                FailProbeJobRequest {
                    worker_id: "worker-evict".to_owned(),
                    error_detail: "boom".to_owned(),
                    steps: vec![],
                    total_latency_ms: 10,
                },
            )
            .await
            .expect("fail_probe_job triggers eviction");
        {
            let guard = store.read().expect("read lock");
            assert_eq!(guard.probe_jobs.len(), MAX_PROBE_JOBS);
            assert!(!guard.probe_jobs.contains_key(&seeded_ids[1]));
            assert!(guard.probe_jobs.contains_key(&fail_job.id));
        }

        // 3. Eviction via `reap_expired_pending_probe_jobs`.
        let expired_id = Uuid::new_v4();
        let expired_created_at = now - SignedDuration::from_secs(PROBE_JOB_PENDING_TTL_SECS + 10);
        {
            let mut guard = store.write().expect("write lock");
            guard.probe_jobs.insert(
                expired_id,
                StoredProbeJob {
                    job: ProbeJob {
                        id: expired_id,
                        target_kind: ProbeJobTargetKind::Connection,
                        target_id: None,
                        connector_kind: "postgres".to_owned(),
                        status: ProbeJobStatus::Pending,
                        requested_by: Some(admin.id()),
                        lease_owner: None,
                        lease_expires_at: None,
                        steps: vec![],
                        result: None,
                        error_detail: None,
                        created_at: expired_created_at,
                        started_at: None,
                        finished_at: None,
                    },
                    target: test_probe_target_spec(),
                },
            );
            guard
                .pending_probe_jobs
                .insert((expired_created_at, expired_id));
            guard.reap_expired_pending_probe_jobs(now);
            assert_eq!(guard.probe_jobs.len(), MAX_PROBE_JOBS);
            assert!(!guard.probe_jobs.contains_key(&seeded_ids[2]));
            let reaped = guard
                .probe_jobs
                .get(&expired_id)
                .expect("reaped job retained");
            assert_eq!(reaped.job.status, ProbeJobStatus::Failed);
            assert!(reaped.job.finished_at.is_some());
        }
    }

    #[tokio::test]
    async fn credential_secret_binding_blocks_scheme_port_and_sslmode_downgrade_without_keys_manage()
     {
        let store = InMemoryStore::new();
        let admin = mk_user(&store, "admin-bind", vec![Role::Admin]).await;
        let op = mk_user(&store, "op-bind", vec![Role::Operator]).await;

        let ch_secret = store
            .create_secret(
                &admin,
                CreateSecretRequest {
                    name: "ch-tls-cred".to_owned(),
                    purpose: "sink_credential".to_owned(),
                    kek_id: Some("kek-synthetic-01".to_owned()),
                    ciphertext_hex: None,
                    wrapped_dek_hex: None,
                    pqc_encrypted_secret: None,
                },
            )
            .await
            .expect("create ch secret");
        let pg_secret = store
            .create_secret(
                &admin,
                CreateSecretRequest {
                    name: "pg-tls-cred".to_owned(),
                    purpose: "connection_credential".to_owned(),
                    kek_id: Some("kek-synthetic-01".to_owned()),
                    ciphertext_hex: None,
                    wrapped_dek_hex: None,
                    pqc_encrypted_secret: None,
                },
            )
            .await
            .expect("create pg secret");

        let ch_sink = store
            .create_sink(
                &admin,
                CreateSinkRequest {
                    name: "ch-tls-sink".to_owned(),
                    kind: "clickhouse".to_owned(),
                    object_store_url: None,
                    config: json!({"url": "https://127.0.0.1:8443", "database": "default"}),
                    secret_id: Some(ch_secret.id),
                },
            )
            .await
            .expect("create ch sink");
        let pg_conn = store
            .create_connection(
                &admin,
                CreateConnectionRequest {
                    name: "pg-tls-conn".to_owned(),
                    kind: "postgres".to_owned(),
                    config: json!({
                        "host": "127.0.0.1",
                        "port": 5432,
                        "database": "app",
                        "sslmode": "verify-full"
                    }),
                    secret_id: Some(pg_secret.id),
                },
            )
            .await
            .expect("create pg conn");

        // Operator without keys:manage cannot create a downgraded ClickHouse sink reusing ch_secret.
        let err = store
            .create_sink(
                &op,
                CreateSinkRequest {
                    name: "ch-downgraded".to_owned(),
                    kind: "clickhouse".to_owned(),
                    object_store_url: None,
                    config: json!({"url": "http://127.0.0.1:9999", "database": "default"}),
                    secret_id: Some(ch_secret.id),
                },
            )
            .await
            .expect_err("operator must not downgrade clickhouse scheme/port");
        assert!(matches!(err, ServerError::Forbidden(_)), "{err:?}");

        // Operator cannot update ClickHouse sink to another port or cleartext HTTP while retaining secret_id.
        let err = store
            .update_sink(
                &op,
                ch_sink.id,
                UpdateSinkRequest {
                    name: None,
                    kind: None,
                    object_store_url: None,
                    config: Some(json!({"url": "http://127.0.0.1:8443", "database": "default"})),
                    secret_id: None,
                },
            )
            .await
            .expect_err("operator must not downgrade saved clickhouse sink");
        assert!(matches!(err, ServerError::Forbidden(_)), "{err:?}");

        // Operator cannot mutate PostgreSQL port or sslmode while retaining secret_id.
        for bad_cfg in [
            json!({"host": "127.0.0.1", "port": 9999, "database": "app", "sslmode": "verify-full"}),
            json!({"host": "127.0.0.1", "port": "9999", "database": "app", "sslmode": "verify-full"}),
            json!({"host": "127.0.0.1", "port": 5432, "database": "app", "sslmode": "disable"}),
            json!({"host": "127.0.0.1", "port": 5432, "database": "app", "sslmode": "prefer"}),
        ] {
            let err = store
                .update_connection(
                    &op,
                    pg_conn.id,
                    UpdateConnectionRequest {
                        name: None,
                        kind: None,
                        config: Some(bad_cfg.clone()),
                        secret_id: None,
                    },
                )
                .await
                .expect_err("operator must not weaken postgres port or sslmode");
            assert!(
                matches!(err, ServerError::Forbidden(_)),
                "expected Forbidden for {bad_cfg}: {err:?}"
            );
        }

        // Operator CAN update non-security metadata while preserving host, port, and sslmode.
        let updated = store
            .update_connection(
                &op,
                pg_conn.id,
                UpdateConnectionRequest {
                    name: Some("pg-tls-conn-renamed".to_owned()),
                    kind: None,
                    config: Some(json!({
                        "host": "127.0.0.1",
                        "port": "5432",
                        "database": "app_v2",
                        "sslmode": "VERIFY-FULL"
                    })),
                    secret_id: None,
                },
            )
            .await
            .expect("operator metadata update should succeed");
        assert_eq!(updated.name, "pg-tls-conn-renamed");
        assert_eq!(updated.secret_id, Some(pg_secret.id));

        // Admin with keys:manage CAN migrate port/sslmode and refresh bound_target.
        let migrated = store
            .update_connection(
                &admin,
                pg_conn.id,
                UpdateConnectionRequest {
                    name: None,
                    kind: None,
                    config: Some(json!({
                        "host": "127.0.0.1",
                        "port": 6432,
                        "database": "app_v2",
                        "sslmode": "require"
                    })),
                    secret_id: None,
                },
            )
            .await
            .expect("admin migration should succeed");
        assert_eq!(migrated.secret_id, Some(pg_secret.id));
        {
            let guard = store.read().expect("read lock");
            let stored = guard.secrets.get(&pg_secret.id).expect("pg secret");
            assert_eq!(
                stored
                    .bound_target
                    .as_ref()
                    .map(|b| b.primary_target.as_str()),
                Some("127.0.0.1:6432|sslmode=require")
            );
        }
    }

    #[tokio::test]
    async fn governance_readiness_is_o1_and_fixed_size_with_large_history() {
        let store = InMemoryStore::new();
        let now = Timestamp::now();

        let empty_readiness = store
            .governance_readiness()
            .await
            .expect("empty governance_readiness");
        assert_eq!(
            empty_readiness,
            GovernanceReadiness {
                has_connections: false,
                has_snapshots: false,
            }
        );

        // Populate 50 connections, 1,000 snapshots (20 per connection), and 1,000 discovery jobs (20 per connection).
        {
            let mut guard = store.write().expect("write lock");
            let mut conn_ids = Vec::with_capacity(50);
            for i in 0..50usize {
                let id = Uuid::new_v4();
                conn_ids.push(id);
                guard.connections.insert(
                    id,
                    Connection {
                        id,
                        name: format!("synthetic-conn-{i:02}"),
                        kind: "mssql-bak".to_owned(),
                        config: json!({ "uri": format!("s3://synthetic-bucket/conn-{i:02}/") }),
                        secret_id: None,
                        created_by: None,
                        created_at: now,
                        latest_snapshot_id: None,
                    },
                );
            }

            for i in 0..1_000usize {
                let conn_id = conn_ids[i % conn_ids.len()];
                let snap_id = Uuid::new_v4();
                guard.insert_snapshot(SourceSnapshot {
                    id: snap_id,
                    connection_id: conn_id,
                    snapshot_key: format!("synthetic_backup_{i:04}.bak"),
                    database_name: Some("SyntheticDB".to_owned()),
                    backup_lsn: Some(format!("000001:{i:06}:0001")),
                    content_hash: Some(format!("sha256:synthetic-{i:04}")),
                    discovered_at: now + jiff::SignedDuration::from_secs(i as i64),
                });

                let job_id = Uuid::new_v4();
                let created_at = now + jiff::SignedDuration::from_secs(i as i64);
                guard.discovery_jobs.insert(
                    job_id,
                    DiscoveryJob {
                        id: job_id,
                        connection_id: conn_id,
                        status: DiscoveryJobStatus::Completed,
                        requested_by: None,
                        lease_owner: Some("worker-bench-01".to_owned()),
                        lease_expires_at: None,
                        snapshot_id: Some(snap_id),
                        tables_discovered: 12,
                        suggestions_registered: 48,
                        error_detail: None,
                        created_at,
                        started_at: Some(created_at),
                        finished_at: Some(created_at),
                    },
                );
                guard
                    .discovery_jobs_by_connection
                    .entry(conn_id)
                    .or_default()
                    .insert((created_at, job_id));
            }
        }

        let overview_start = std::time::Instant::now();
        let overview = store
            .list_connections_overview()
            .await
            .expect("list_connections_overview");
        let _overview_elapsed = overview_start.elapsed();
        let overview_bytes = serde_json::to_vec(&overview)
            .expect("serialize overview")
            .len();
        assert_eq!(overview.len(), 50);
        assert_eq!(
            overview.iter().map(|o| o.snapshots.len()).sum::<usize>(),
            1_000
        );
        assert_eq!(
            overview
                .iter()
                .map(|o| o.discovery_jobs.len())
                .sum::<usize>(),
            1_000
        );

        let readiness_start = std::time::Instant::now();
        let readiness = store
            .governance_readiness()
            .await
            .expect("governance_readiness");
        let readiness_elapsed = readiness_start.elapsed();
        let readiness_bytes = serde_json::to_vec(&readiness)
            .expect("serialize readiness")
            .len();

        assert_eq!(
            readiness,
            GovernanceReadiness {
                has_connections: true,
                has_snapshots: true,
            }
        );
        assert!(
            readiness_bytes < 128,
            "expected readiness payload < 128 bytes, got {readiness_bytes}"
        );
        assert!(
            overview_bytes > readiness_bytes * 1_000,
            "expected overview payload ({overview_bytes} bytes) to be >1000x larger than readiness ({readiness_bytes} bytes)"
        );
        assert!(
            readiness_elapsed < std::time::Duration::from_millis(1),
            "expected sub-millisecond O(1) readiness read, got {readiness_elapsed:?}"
        );
    }
}
