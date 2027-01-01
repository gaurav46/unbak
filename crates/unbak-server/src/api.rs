//! Axum HTTP router and granular permission-enforced RBAC + Post-Quantum Cryptography handlers
//! for `unbak-server`.

use std::collections::HashMap;
use std::fmt::Write as _;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use axum::body::Bytes;
use axum::extract::rejection::JsonRejection;
use axum::extract::{
    ConnectInfo, DefaultBodyLimit, FromRequest, FromRequestParts, MatchedPath, Request, State,
};
use axum::http::request::Parts;
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, patch, post, put};
use axum::{Json, Router};
use jiff::{SignedDuration, Timestamp};
use serde::Deserialize;
use serde_json::json;
use tokio::sync::{Semaphore, broadcast};
use tower_http::cors::{AllowOrigin, CorsLayer};
use tower_http::limit::RequestBodyLimitLayer;
use tower_http::timeout::TimeoutLayer;
use tower_http::trace::TraceLayer;
use unbak_keys::{PQC_CREDENTIAL_ENVELOPE_ALGORITHM, PQC_SIG_ALGORITHM};
use uuid::Uuid;

use crate::api_docs::{get_api_docs, get_api_docs_css, get_api_docs_js};
use crate::audit::AuditEvent;
use crate::auth::{
    Argon2Limiter, AuthUser, AuthenticatedSessionUser, ZeroizingSecret,
    default_login_concurrency_limit, hash_bearer_token, secret_string,
};
use crate::error::{ApiJson, ApiPath, ApiQuery, OptionalApiJson, Result, ServerError};
use crate::events::{
    EventHub, EventSeverity, RealtimeEventDraft, RealtimeEventKind, ws_events_handler,
};
use crate::metrics::{ServerMetrics, UNMATCHED_PATH_LABEL};
use crate::models::{
    AbortRunRequest, AcceptInvitationRequest, ActiveSessionSummary, ApiTokenSummary,
    ApplySchemaChangesToDraftRequest, ApplySchemaChangesToDraftResponse, ApprovalDecisionRequest,
    ApprovalQueueEntry, AuditEntry, AuditListResponse, AuditVerifyResponse,
    BulkPipelineScheduleRequest, BulkPipelineScheduleResponse, CatalogResponse,
    ChangePasswordRequest, ChangePasswordResponse, ClassificationLabel, ClassificationListResponse,
    ClassificationRecord, ClassificationRulePackRecord, ClearPipelineRequest, ClonePipelineRequest,
    ClonePolicyRequest, CommitRunRequest, CompleteDiscoveryJobRequest,
    CompleteDiscoveryJobResponse, CompletePartitionRequest, CompleteProbeJobRequest,
    ComplianceReport, ConfirmPasswordResetRequest, ConfirmPasswordResetResponse, Connection,
    ConnectionOverview, ConnectionTestResponse, CreateApiTokenRequest, CreateApiTokenResponse,
    CreateClassificationRulePackRequest, CreateConnectionRequest, CreateGroupRequest,
    CreateNotificationChannelRequest, CreateOAuthApplicationRequest,
    CreateOAuthApplicationResponse, CreatePipelineRequest, CreatePipelineTagRequest,
    CreatePolicyRequest, CreatePolicyVersionRequest, CreateRoleRequest, CreateScimTokenRequest,
    CreateScimTokenResponse, CreateSecretRequest, CreateSinkRequest, CreateTransformPresetRequest,
    CreateUserInvitationRequest, CreateUserInvitationResponse, CreateUserRequest,
    CreateWorkspaceRequest, DEFAULT_INVITATION_EXPIRY_HOURS,
    DEFAULT_SESSION_INACTIVITY_TIMEOUT_SECS, DEFAULT_SESSION_MAX_LENGTH_HOURS,
    DEFAULT_WORKSPACE_ID, DeleteClassificationRulePackResponse, DeleteConnectionResponse,
    DeleteGroupResponse, DeleteNotificationChannelResponse, DeletePipelineResponse,
    DeletePipelineTagResponse, DeleteRoleResponse, DeleteSampleDatasetResponse,
    DeleteSecretResponse, DeleteSinkResponse, DeleteTransformPresetResponse, DeleteUserResponse,
    DiscoveryJob, DocEntry, DryRunResponse, FailDiscoveryJobRequest, FailPartitionRequest,
    FailProbeJobRequest, GovernanceReadiness, HealthResponse, HeartbeatDiscoveryJobRequest,
    HeartbeatRequest, ImportPipelineRequest, ImportTransformPresetsRequest,
    ImportTransformPresetsResponse, InvitationDeliveryStatus, KeyMetadataResponse,
    LeaseDiscoveryJobRequest, LeaseDiscoveryJobResponse, LeasePartitionRequest,
    LeasePartitionResponse, LeaseProbeJobRequest, LeaseProbeJobResponse, LeaseWorkRequest,
    LeasedWork, LineageEdge, ListUserInvitationsResponse, LoginRequest, LoginResponse,
    LogoutOtherSessionsResponse, LogoutResponse, MAX_SESSION_INACTIVITY_TIMEOUT_SECS,
    MAX_SESSION_MAX_LENGTH_HOURS, NotificationChannel, NotificationDelivery,
    OAuthApplicationSummary, OAuthTokenRequest, OidcAdminConfigResponse, OidcExchangeRequest,
    OidcStatusResponse, PIPELINE_EXPORT_VERSION, PartitionStatus, PasswordResetStatusResponse,
    Permission, PermissionInfo, Pipeline, PipelineExport, PipelineFailureAlert,
    PipelineHealthStatus, PipelineImportMode, PipelineScheduleStatus, PipelineSyncSummaryResponse,
    PipelineTag, PipelineTimelineCategory, PipelineTimelineResponse, Policy,
    PolicyDecisionResponse, PolicyExport, PolicyInheritanceStatusResponse, PolicyVersion,
    PolicyVersionState, PolicyVersionSummary, PqcChallengeResponse, PqcEncryptedEnvelope,
    PqcPublicKeysResponse, PreviewSchemaChangesForDraftRequest,
    PreviewSchemaChangesForDraftResponse, ProbeJob, ProbeJobStatus, ProbeJobTargetKind,
    ProbeJobTargetSpec, ProbeStepResult, ProbeStepStatus, PropagatePolicyDraftOutcome,
    PropagateTransformPresetRequest, PropagateTransformPresetResponse, PushPartitionLogsRequest,
    PushPartitionLogsResponse, RecordPostJobResultRequest, RemoveWorkspaceBindingResponse,
    ReportProbeProgressRequest, RequestPasswordResetRequest, RequestPasswordResetResponse,
    ResetPasswordRequest, ResetTableWatermarkResponse, ResolveSchemaChangeRequest,
    RetryFailedPartitionsRequest, ReviewClassificationRequest, RevokeApiTokenResponse,
    RevokeOAuthApplicationResponse, RevokeSessionResponse, RevokeSessionsResponse,
    RevokeUserInvitationResponse, RoleRecord, RotateOAuthApplicationSecretRequest,
    RotateOAuthApplicationSecretResponse, RotatePqcKeysRequest, RotateSecretRequest, Run,
    RunListResponse, RunLogEntry, RunLogLevel, RunLogMode, RunPartition, RunPrivacyReport,
    RunStatus, RuntimeEnvironmentSettingCategory, RuntimeEnvironmentSettingEntry,
    RuntimeEnvironmentSettingOverride, RuntimeEnvironmentSettingReloadMode,
    RuntimeEnvironmentSettingSource, RuntimeEnvironmentSettingValueType,
    RuntimeEnvironmentSettings, RuntimeEnvironmentSettingsResponse,
    RuntimeEnvironmentStartupConfig, SchemaChange, SchemaChangeSeverity, SchemaChangeStatus,
    SchemaChangesSummary, ScimActivityEntry, ScimGroupSummary, ScimTokenSummary, SecretRef,
    SeedSampleDatasetResponse, SetGroupRolesRequest, SetTableWatermarkRequest,
    SetWorkspaceGroupRolesRequest, SetWorkspaceMemberRolesRequest, SignupRequest,
    SignupStatusResponse, SinkPolicyTablesEntry, SinkRecord, SourceSnapshot, StartPostJobRequest,
    StartRunRequest, SuggestionStatus, SyncPolicyWithParentRequest, SyncPolicyWithParentResponse,
    SystemStatusResponse, TableWatermark, TableWatermarkListResponse, TestConnectionRequest,
    TestNotificationChannelDraftRequest, TestNotificationChannelDraftResponse, TestSinkRequest,
    TestWorkspaceSmtpSettingsRequest, TestWorkspaceSmtpSettingsResponse,
    TransformPresetExportBundle, TransformPresetRecord, TransformPresetUsage, UnmaskSampleRequest,
    UnmaskSampleResponse, UpdateClassificationRulePackRequest, UpdateConnectionRequest,
    UpdateGroupRequest, UpdateNotificationChannelRequest, UpdateOAuthApplicationRequest,
    UpdatePipelineRequest, UpdatePipelineScheduleRequest, UpdatePipelineTagRequest,
    UpdatePolicyRequest, UpdateRoleRequest, UpdateRuntimeEnvironmentSettingRequest,
    UpdateScimGroupMappingRequest, UpdateSecretRequest, UpdateSinkRequest,
    UpdateTransformPresetRequest, UpdateUserRequest, UpdateWorkspaceRequest,
    UpdateWorkspaceSignupSettingsRequest, UpdateWorkspaceSmtpSettingsRequest, UpsertDocRequest,
    UsageExportRow, UsageSummaryResponse, UserGroupRecord, UserProfile, ValidateInvitationResponse,
    ValidatePasswordResetResponse, WorkerActivityKind, WorkerMemoryTelemetry, WorkerStatus,
    Workspace, WorkspaceDetail, WorkspacePipelineHealthSummaryResponse, WorkspaceSignupSettings,
    WorkspaceSmtpSettings, WorkspaceSummary, normalize_optional_worker_zone,
};
use crate::notifications::{
    NotificationDispatcherConfig, TransactionalEmailOutcome, build_invitation_email_content,
    build_password_reset_email_content, publish_delivery_recorded_event,
    replay_notification_delivery, send_test_notification, send_transactional_email,
    test_notification_channel_draft, test_workspace_smtp_settings,
};
use crate::oidc::{
    OIDC_TX_COOKIE_NAME, OidcErrorCode, OidcRuntime, clear_tx_cookie_header_for_secure,
    extract_cookie_value, sanitize_return_to,
};
use crate::openapi::openapi_json_bytes;
use crate::probes::{
    ProbePolicy, finalize_response_with_meta, partial_leased_timeout_response_for_target,
    partial_timeout_response_for_target, preflight_connection_probe_for_user,
    preflight_sink_probe_for_user,
};
use crate::sample_dataset::{sample_connection_id, sample_sink_id};
use crate::scheduler::publish_worker_fleet_transition;
use crate::store::{
    AuditListParams, AuditSortOrder, ClassificationListParams, ConnectionsOverviewParams,
    MAX_AUDIT_EXPORT_BYTES, MAX_AUDIT_EXPORT_LIMIT, MAX_DISPLAY_NAME_LEN,
    MAX_RUN_LOG_BYTES_PER_RUN, MAX_USAGE_EXPORT_BYTES, MAX_USAGE_EXPORT_LIMIT, MetadataStore,
    PipelineListParams, PipelineTimelineParams, RunListParams, RunLogListParams,
    SchemaChangeListParams, SchemaChangesSummaryParams, SessionClientMetadata, UsageQueryParams,
    email_domain, extract_secret_target_binding, extract_tls_client_secret_id,
    parse_ssh_tunnel_config, validate_email_address, validate_password_strength, validate_username,
};

const PLAINTEXT_TRANSPORT_LABEL: &str = "plaintext-over-tls";
const DEFAULT_OAUTH_TOKEN_RATE_LIMIT_MAX_REQUESTS: u32 = 30;
const DEFAULT_OAUTH_TOKEN_RATE_LIMIT_WINDOW: Duration = Duration::from_secs(60);
const MAX_TRACKED_OAUTH_RATE_LIMIT_BUCKETS: usize = 4096;
const OAUTH_UNAUTH_AUDIT_WINDOW: Duration = Duration::from_secs(60);
const OAUTH_UNAUTH_AUDIT_MAX_PER_KEY: u32 = 3;
const OAUTH_UNAUTH_AUDIT_MAX_GLOBAL: u32 = 20;
const MAX_TRACKED_OAUTH_AUDIT_KEYS: usize = 1024;

#[derive(Debug, Default)]
struct OAuthRateLimitBuckets {
    peer_buckets: HashMap<String, (Instant, u32)>,
    client_peer_buckets: HashMap<(String, String), (Instant, u32)>,
}

fn evict_expired_or_oldest<K: Eq + std::hash::Hash + Clone>(
    map: &mut HashMap<K, (Instant, u32)>,
    key: &K,
    now: Instant,
    window: Duration,
    max_entries: usize,
) {
    if map.len() >= max_entries && !map.contains_key(key) {
        map.retain(|_, (started, _)| now.duration_since(*started) < window);
        if map.len() >= max_entries
            && let Some(oldest_key) = map
                .iter()
                .min_by_key(|(_, (started, _))| *started)
                .map(|(k, _)| k.clone())
        {
            map.remove(&oldest_key);
        }
    }
}

fn bucket_would_allow<K: Eq + std::hash::Hash>(
    map: &HashMap<K, (Instant, u32)>,
    key: &K,
    now: Instant,
    window: Duration,
    max_requests: u32,
) -> bool {
    match map.get(key) {
        None => true,
        Some((started, count)) => now.duration_since(*started) >= window || *count < max_requests,
    }
}

fn record_bucket<K: Eq + std::hash::Hash + Clone>(
    map: &mut HashMap<K, (Instant, u32)>,
    key: K,
    now: Instant,
    window: Duration,
    max_entries: usize,
) {
    evict_expired_or_oldest(map, &key, now, window, max_entries);
    let entry = map.entry(key).or_insert((now, 0));
    if now.duration_since(entry.0) >= window {
        *entry = (now, 1);
    } else {
        entry.1 = entry.1.saturating_add(1);
    }
}

#[derive(Clone, Debug)]
struct OAuthClientRateLimiter {
    max_requests_per_client_peer: u32,
    max_requests_per_peer: u32,
    window: Duration,
    max_entries: usize,
    buckets: Arc<StdMutex<OAuthRateLimitBuckets>>,
}

impl OAuthClientRateLimiter {
    fn new(max_requests: u32, window: Duration) -> Self {
        let per_client_peer = max_requests.max(1);
        let per_peer = per_client_peer.saturating_mul(2);
        Self {
            max_requests_per_client_peer: per_client_peer,
            max_requests_per_peer: per_peer,
            window: if window.is_zero() {
                Duration::from_secs(1)
            } else {
                window
            },
            max_entries: MAX_TRACKED_OAUTH_RATE_LIMIT_BUCKETS,
            buckets: Arc::new(StdMutex::new(OAuthRateLimitBuckets::default())),
        }
    }

    fn check_and_record(&self, peer_key: &str, client_key: &str) -> bool {
        let now = Instant::now();
        // Fail closed if the mutex was ever poisoned rather than disabling rate limiting.
        let Ok(mut guard) = self.buckets.lock() else {
            return false;
        };
        let peer_owned = peer_key.to_owned();
        let composite_key = (peer_owned.clone(), client_key.to_owned());

        if !bucket_would_allow(
            &guard.peer_buckets,
            &peer_owned,
            now,
            self.window,
            self.max_requests_per_peer,
        ) || !bucket_would_allow(
            &guard.client_peer_buckets,
            &composite_key,
            now,
            self.window,
            self.max_requests_per_client_peer,
        ) {
            return false;
        }

        record_bucket(
            &mut guard.peer_buckets,
            peer_owned,
            now,
            self.window,
            self.max_entries,
        );
        record_bucket(
            &mut guard.client_peer_buckets,
            composite_key,
            now,
            self.window,
            self.max_entries,
        );
        true
    }
}

#[derive(Debug)]
struct OAuthAuditCapState {
    global_window_start: Instant,
    global_emitted: u32,
    global_suppressed: u64,
    per_key: HashMap<(String, &'static str), (Instant, u32, u64)>,
}

impl Default for OAuthAuditCapState {
    fn default() -> Self {
        Self {
            global_window_start: Instant::now(),
            global_emitted: 0,
            global_suppressed: 0,
            per_key: HashMap::new(),
        }
    }
}

#[derive(Clone, Debug)]
struct OAuthUnauthAuditCap {
    window: Duration,
    max_per_key: u32,
    max_global: u32,
    state: Arc<StdMutex<OAuthAuditCapState>>,
}

impl OAuthUnauthAuditCap {
    fn new() -> Self {
        Self {
            window: OAUTH_UNAUTH_AUDIT_WINDOW,
            max_per_key: OAUTH_UNAUTH_AUDIT_MAX_PER_KEY,
            max_global: OAUTH_UNAUTH_AUDIT_MAX_GLOBAL,
            state: Arc::new(StdMutex::new(OAuthAuditCapState::default())),
        }
    }

    /// Returns `Some(suppressed_prior)` when a signed audit event should be emitted, or `None`
    /// when the unauthenticated error audit budget is exhausted and the event should be aggregated.
    fn try_claim_audit_slot(&self, peer_key: &str, reason: &'static str) -> Option<u64> {
        let now = Instant::now();
        let Ok(mut guard) = self.state.lock() else {
            return None;
        };
        if now.duration_since(guard.global_window_start) >= self.window {
            guard.global_window_start = now;
            guard.global_emitted = 0;
        }
        let map_key = (peer_key.to_owned(), reason);
        if guard.per_key.len() >= MAX_TRACKED_OAUTH_AUDIT_KEYS
            && !guard.per_key.contains_key(&map_key)
        {
            let mut folded_suppressed = 0u64;
            guard.per_key.retain(|_, (started, _, suppressed)| {
                if now.duration_since(*started) < self.window {
                    true
                } else {
                    folded_suppressed = folded_suppressed.saturating_add(*suppressed);
                    false
                }
            });
            guard.global_suppressed = guard.global_suppressed.saturating_add(folded_suppressed);
            if guard.per_key.len() >= MAX_TRACKED_OAUTH_AUDIT_KEYS
                && let Some(oldest) = guard
                    .per_key
                    .iter()
                    .min_by_key(|(_, (started, _, _))| *started)
                    .map(|(k, _)| k.clone())
                && let Some((_, _, suppressed)) = guard.per_key.remove(&oldest)
            {
                guard.global_suppressed = guard.global_suppressed.saturating_add(suppressed);
            }
        }
        let global_available = guard.global_emitted < self.max_global;
        let (emitted, suppressed_prior, suppressed_by_global) = {
            let entry = guard.per_key.entry(map_key).or_insert((now, 0, 0));
            if now.duration_since(entry.0) >= self.window {
                entry.0 = now;
                entry.1 = 0;
            }
            if entry.1 < self.max_per_key && global_available {
                entry.1 = entry.1.saturating_add(1);
                let prior = std::mem::take(&mut entry.2);
                (true, prior, false)
            } else if entry.1 >= self.max_per_key {
                entry.2 = entry.2.saturating_add(1);
                (false, 0, false)
            } else {
                (false, 0, true)
            }
        };
        if emitted {
            guard.global_emitted = guard.global_emitted.saturating_add(1);
            let global_prior = std::mem::take(&mut guard.global_suppressed);
            Some(suppressed_prior.saturating_add(global_prior))
        } else {
            if suppressed_by_global {
                guard.global_suppressed = guard.global_suppressed.saturating_add(1);
            }
            None
        }
    }
}

/// Maximum request body size accepted by `POST /api/auth/login` (16 KiB).
///
/// Provides headroom for both plaintext and NIST ML-KEM-768 PQC-encrypted login payloads while
/// bounding unauthenticated request memory.
pub const LOGIN_MAX_BODY_BYTES: usize = 16 * 1024;

/// Maximum JSON request body size accepted by `POST /api/policies/{id}/preview`.
pub const PREVIEW_MAX_BODY_BYTES: usize = 128 * 1024;

/// Maximum JSON request body size accepted by `POST /api/policies/{id}/privacy-summary` (1 MiB).
pub const PRIVACY_SUMMARY_MAX_BODY_BYTES: usize = 1024 * 1024;

/// Maximum JSON request body size accepted by `POST /api/policies/{id}/subset-estimate` (1 MiB).
pub const SUBSET_ESTIMATE_MAX_BODY_BYTES: usize = 1024 * 1024;

/// Maximum JSON request body size accepted by `POST /api/policies/validate-predicate` (128 KiB).
pub const VALIDATE_PREDICATE_MAX_BODY_BYTES: usize = 128 * 1024;

/// Default maximum simultaneous in-flight `POST /api/policies/validate-predicate` requests before
/// load shedding with HTTP 429.
pub const DEFAULT_PREDICATE_VALIDATE_CONCURRENCY_LIMIT: usize = 4;

/// Maximum JSON request body size accepted by `POST /api/pipelines/import` (1 MiB).
pub const PIPELINE_IMPORT_MAX_BODY_BYTES: usize = 1024 * 1024;

/// Maximum JSON request body size accepted by `POST /api/transform-presets/import` (1 MiB).
pub const TRANSFORM_PRESET_IMPORT_MAX_BODY_BYTES: usize = 1024 * 1024;

/// Maximum JSON request body size accepted by `POST /api/worker/discovery/{job_id}/complete` (64 MiB).
///
/// The request lists every table and column of the source. A database with 10,000 tables and 95,000
/// columns takes about 26 MiB, far above Axum's 2 MiB default.
pub const DISCOVERY_COMPLETE_MAX_BODY_BYTES: usize = 64 * 1024 * 1024;

/// Default maximum simultaneous in-flight `POST /api/worker/discovery/{job_id}/complete` requests
/// before load shedding with HTTP 429.
pub const DEFAULT_DISCOVERY_COMPLETE_CONCURRENCY_LIMIT: usize = 2;

/// Maximum JSON nesting depth accepted by `POST /api/transform-presets/import`.
const MAX_TRANSFORM_PRESET_IMPORT_JSON_DEPTH: usize = 32;

/// Maximum request body size accepted by `POST /api/crypto/pqc-challenge` (1 KiB).
///
/// The endpoint takes no request body; this cap prevents unauthenticated callers from sending
/// oversized payloads while leaving headroom for empty/trivial bodies.
pub const PQC_CHALLENGE_MAX_BODY_BYTES: usize = 1024;

/// Default maximum simultaneous in-flight `POST /api/crypto/pqc-challenge` requests before load
/// shedding with HTTP 429.
pub const DEFAULT_PQC_CHALLENGE_CONCURRENCY_LIMIT: usize = 64;

/// Default end-to-end request timeout applied to `POST /api/auth/login`.
pub const DEFAULT_LOGIN_REQUEST_TIMEOUT: Duration = Duration::from_secs(10);

/// Default end-to-end request timeout applied to non-WebSocket HTTP routes.
pub const DEFAULT_HTTP_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

/// Default maximum simultaneous in-flight `GET /api/audit/export` requests per server instance.
pub const DEFAULT_AUDIT_EXPORT_CONCURRENCY_LIMIT: usize = 2;

/// Default maximum number of simultaneous in-flight test probes per server instance.
pub const DEFAULT_PROBE_MAX_CONCURRENCY: usize = 8;

/// Default bounded long-poll window while waiting for an active worker to lease and complete a
/// dispatched probe job before returning a `Partial check` response with the `job_id`.
pub const DEFAULT_PROBE_LONG_POLL_TIMEOUT: Duration = Duration::from_secs(5);

/// Maximum runtime override for audit/usage export payload limits (256 MiB).
pub const MAX_RUNTIME_EXPORT_MAX_BYTES: usize = 256 * 1024 * 1024;

/// Maximum runtime override for probe long-poll timeout (300 seconds / 5 minutes).
pub const MAX_RUNTIME_PROBE_LONG_POLL_TIMEOUT_SECS: u64 = 300;

#[cfg(test)]
type TestBarrierGate =
    Arc<std::sync::Mutex<Option<(Arc<std::sync::Barrier>, Arc<std::sync::Barrier>)>>>;

#[cfg(test)]
type TestNotifyGate =
    Arc<std::sync::Mutex<Option<(Arc<tokio::sync::Notify>, Arc<tokio::sync::Notify>)>>>;

/// Shared application state injected into Axum handlers.
#[derive(Clone)]
pub struct AppState {
    /// Active metadata, governance, queue, and audit store.
    pub store: Arc<dyn MetadataStore>,
    /// Explicit CORS origin allow-list (empty = same-origin only; never wildcard `*`).
    pub allowed_origins: Vec<HeaderValue>,
    /// Explicit normalized canonical public console origin (e.g. `https://console.example.com`,
    /// without path, query, fragment, trailing slash, or userinfo) preferred over request `Origin`
    /// headers when building absolute links in transactional emails.
    pub public_url: Option<String>,
    /// Real-time control-plane broadcast hub backing `GET /api/events/ws`.
    pub events: EventHub,
    /// Maximum simultaneous in-flight `POST /api/auth/login` requests before load shedding.
    pub login_concurrency_limit: usize,
    login_semaphore: Arc<Semaphore>,
    /// Maximum simultaneous in-flight `POST /api/crypto/pqc-challenge` requests before load
    /// shedding.
    pub pqc_challenge_concurrency_limit: usize,
    pqc_challenge_semaphore: Arc<Semaphore>,
    audit_export_semaphore: Arc<Semaphore>,
    /// Maximum serialized payload size (bytes) returned by `GET /api/audit/export`.
    pub audit_export_max_bytes: usize,
    usage_export_semaphore: Arc<Semaphore>,
    /// Maximum serialized payload size (bytes) returned by `GET /api/usage/export`.
    pub usage_export_max_bytes: usize,
    discovery_complete_semaphore: Arc<Semaphore>,
    predicate_validate_semaphore: Arc<Semaphore>,
    /// End-to-end request timeout enforced on `POST /api/auth/login`.
    pub login_request_timeout: Duration,
    /// End-to-end request timeout enforced on non-WebSocket HTTP routes.
    pub request_timeout: Duration,
    /// Per-instance Argon2id concurrency limiter for authenticated password hashing.
    pub argon2_limiter: Argon2Limiter,
    oauth_token_rate_limiter: OAuthClientRateLimiter,
    oauth_unauth_audit_cap: OAuthUnauthAuditCap,
    signup_semaphore: Arc<Semaphore>,
    /// Network SSRF policy enforced by connection/sink test probes.
    pub probe_policy: ProbePolicy,
    /// Outbound notification/SMTP delivery configuration (reuses `probe_policy` by default).
    pub notification_config: NotificationDispatcherConfig,
    probe_semaphore: Arc<Semaphore>,
    /// Bounded long-poll duration waiting for a worker to finish a dispatched probe job.
    pub probe_long_poll_timeout: Duration,
    probe_notify: Arc<broadcast::Sender<Uuid>>,
    /// Runtime storage status exposed by `GET /healthz` and `GET /api/system/status`.
    pub storage_status: SystemStatusResponse,
    /// Optional validated OIDC SSO runtime loaded from `UNBAK_OIDC_*` environment variables.
    pub oidc: Option<Arc<OidcRuntime>>,
    /// Shared live-reloadable operational settings snapshot updated by `/api/system/settings/{key}`.
    pub runtime_settings: Arc<std::sync::RwLock<RuntimeEnvironmentSettings>>,
    /// Immutable startup configuration baseline captured at process launch.
    pub startup_settings: Arc<RuntimeEnvironmentStartupConfig>,
    runtime_settings_write_lock: Arc<tokio::sync::Mutex<()>>,
    /// Prometheus metrics registry updated by HTTP middleware and scraped via `GET /metrics`.
    pub metrics: ServerMetrics,
    #[cfg(test)]
    audit_export_blocking_gate: TestBarrierGate,
    #[cfg(test)]
    audit_export_after_render_gate: TestNotifyGate,
    #[cfg(test)]
    run_log_download_blocking_gate: TestBarrierGate,
}

impl AppState {
    /// Construct a new [`AppState`] wrapping `store` with strict same-origin CORS (no cross-origin
    /// origins allowed by default) and a fresh [`EventHub`].
    pub fn new(store: Arc<dyn MetadataStore>) -> Self {
        let login_concurrency_limit = default_login_concurrency_limit().max(1);
        let notification_filter = store.subscribe_notification_routing().filter();
        Self {
            store,
            allowed_origins: Vec::new(),
            public_url: None,
            events: EventHub::new().with_notification_filter(notification_filter),
            login_concurrency_limit,
            login_semaphore: Arc::new(Semaphore::new(login_concurrency_limit)),
            pqc_challenge_concurrency_limit: DEFAULT_PQC_CHALLENGE_CONCURRENCY_LIMIT,
            pqc_challenge_semaphore: Arc::new(Semaphore::new(
                DEFAULT_PQC_CHALLENGE_CONCURRENCY_LIMIT,
            )),
            audit_export_semaphore: Arc::new(Semaphore::new(
                DEFAULT_AUDIT_EXPORT_CONCURRENCY_LIMIT,
            )),
            audit_export_max_bytes: MAX_AUDIT_EXPORT_BYTES,
            usage_export_semaphore: Arc::new(Semaphore::new(
                DEFAULT_AUDIT_EXPORT_CONCURRENCY_LIMIT,
            )),
            usage_export_max_bytes: MAX_USAGE_EXPORT_BYTES,
            discovery_complete_semaphore: Arc::new(Semaphore::new(
                DEFAULT_DISCOVERY_COMPLETE_CONCURRENCY_LIMIT,
            )),
            predicate_validate_semaphore: Arc::new(Semaphore::new(
                DEFAULT_PREDICATE_VALIDATE_CONCURRENCY_LIMIT,
            )),
            login_request_timeout: DEFAULT_LOGIN_REQUEST_TIMEOUT,
            request_timeout: DEFAULT_HTTP_REQUEST_TIMEOUT,
            argon2_limiter: Argon2Limiter::default(),
            oauth_token_rate_limiter: OAuthClientRateLimiter::new(
                DEFAULT_OAUTH_TOKEN_RATE_LIMIT_MAX_REQUESTS,
                DEFAULT_OAUTH_TOKEN_RATE_LIMIT_WINDOW,
            ),
            oauth_unauth_audit_cap: OAuthUnauthAuditCap::new(),
            signup_semaphore: Arc::new(Semaphore::new(login_concurrency_limit)),
            probe_policy: ProbePolicy::strict(),
            notification_config: NotificationDispatcherConfig::production(ProbePolicy::strict()),
            probe_semaphore: Arc::new(Semaphore::new(DEFAULT_PROBE_MAX_CONCURRENCY)),
            probe_long_poll_timeout: DEFAULT_PROBE_LONG_POLL_TIMEOUT,
            probe_notify: Arc::new(broadcast::channel(256).0),
            storage_status: SystemStatusResponse::in_memory(false),
            oidc: None,
            runtime_settings: Arc::new(std::sync::RwLock::new(RuntimeEnvironmentSettings {
                public_url: None,
                probe_allow_private_networks: false,
                probe_allow_loopback: false,
                audit_export_max_bytes: MAX_AUDIT_EXPORT_BYTES,
                usage_export_max_bytes: MAX_USAGE_EXPORT_BYTES,
                probe_long_poll_timeout: DEFAULT_PROBE_LONG_POLL_TIMEOUT,
                session_inactivity_timeout_secs: DEFAULT_SESSION_INACTIVITY_TIMEOUT_SECS,
                session_max_length_hours: DEFAULT_SESSION_MAX_LENGTH_HOURS,
            })),
            startup_settings: Arc::new(RuntimeEnvironmentStartupConfig {
                public_url: None,
                probe_allow_private_networks: false,
                probe_allow_private_networks_from_startup: false,
                probe_allow_loopback: false,
                probe_allow_loopback_from_startup: false,
                audit_export_max_bytes: MAX_AUDIT_EXPORT_BYTES,
                audit_export_max_bytes_from_startup: false,
                usage_export_max_bytes: MAX_USAGE_EXPORT_BYTES,
                usage_export_max_bytes_from_startup: false,
                probe_long_poll_timeout: DEFAULT_PROBE_LONG_POLL_TIMEOUT,
                probe_long_poll_timeout_from_startup: false,
                session_inactivity_timeout_secs: DEFAULT_SESSION_INACTIVITY_TIMEOUT_SECS,
                session_inactivity_timeout_secs_from_startup: false,
                session_max_length_hours: DEFAULT_SESSION_MAX_LENGTH_HOURS,
                session_max_length_hours_from_startup: false,
                bind: "127.0.0.1:8080".to_owned(),
                bind_from_startup: false,
                cors_origins: Vec::new(),
                allowed_backup_dir: None,
                request_timeout_secs: DEFAULT_HTTP_REQUEST_TIMEOUT.as_secs(),
                login_request_timeout_secs: DEFAULT_LOGIN_REQUEST_TIMEOUT.as_secs(),
            }),
            runtime_settings_write_lock: Arc::new(tokio::sync::Mutex::new(())),
            metrics: ServerMetrics::new(),
            #[cfg(test)]
            audit_export_blocking_gate: Arc::new(std::sync::Mutex::new(None)),
            #[cfg(test)]
            audit_export_after_render_gate: Arc::new(std::sync::Mutex::new(None)),
            #[cfg(test)]
            run_log_download_blocking_gate: Arc::new(std::sync::Mutex::new(None)),
        }
    }

    /// Return a cloned snapshot of the current live runtime environment settings.
    #[must_use]
    pub fn runtime_settings_snapshot(&self) -> RuntimeEnvironmentSettings {
        self.runtime_settings
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    /// Return the effective [`ProbePolicy`] from the live runtime settings snapshot.
    #[must_use]
    pub fn effective_probe_policy(&self) -> ProbePolicy {
        let snapshot = self.runtime_settings_snapshot();
        ProbePolicy {
            allow_private_networks: snapshot.probe_allow_private_networks,
            allow_loopback: snapshot.probe_allow_loopback,
        }
    }

    /// Return the effective [`NotificationDispatcherConfig`] with live `probe_policy` applied.
    #[must_use]
    pub fn effective_notification_config(&self) -> NotificationDispatcherConfig {
        let mut cfg = self.notification_config;
        cfg.probe_policy = self.effective_probe_policy();
        cfg
    }

    /// Record the startup `--bind` socket address for read-only display in `/api/system/settings`.
    #[must_use]
    pub fn with_startup_bind(mut self, bind: impl Into<String>) -> Self {
        let bind_str = bind.into();
        let mut startup = (*self.startup_settings).clone();
        startup.bind = bind_str;
        startup.bind_from_startup = true;
        self.startup_settings = Arc::new(startup);
        self
    }

    /// Record the startup `--allowed-backup-dir` guardrail for read-only display in
    /// `/api/system/settings`.
    #[must_use]
    pub fn with_allowed_backup_dir(mut self, dir: Option<std::path::PathBuf>) -> Self {
        let mut startup = (*self.startup_settings).clone();
        startup.allowed_backup_dir = dir.map(|p| p.display().to_string());
        self.startup_settings = Arc::new(startup);
        self
    }

    /// Override the bounded long-poll timeout used by connection and sink test endpoints when
    /// waiting for an active worker to complete a dispatched probe job.
    #[cfg(any(test, feature = "test-support"))]
    #[must_use]
    pub fn with_probe_long_poll_timeout(mut self, timeout: Duration) -> Self {
        self.probe_long_poll_timeout = timeout;
        {
            let mut live = self
                .runtime_settings
                .write()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            live.probe_long_poll_timeout = timeout;
        }
        let mut startup = (*self.startup_settings).clone();
        startup.probe_long_poll_timeout = timeout;
        startup.probe_long_poll_timeout_from_startup = timeout != DEFAULT_PROBE_LONG_POLL_TIMEOUT;
        self.startup_settings = Arc::new(startup);
        self
    }

    /// Override the SSRF network policy applied to control-plane pre-flight checks for
    /// connection and sink test probes.
    #[must_use]
    pub fn with_probe_policy(mut self, policy: ProbePolicy) -> Self {
        self.probe_policy = policy;
        self.notification_config.probe_policy = policy;
        {
            let mut live = self
                .runtime_settings
                .write()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            live.probe_allow_private_networks = policy.allow_private_networks;
            live.probe_allow_loopback = policy.allow_loopback;
        }
        let mut startup = (*self.startup_settings).clone();
        startup.probe_allow_private_networks = policy.allow_private_networks;
        startup.probe_allow_private_networks_from_startup = policy.allow_private_networks;
        startup.probe_allow_loopback = policy.allow_loopback;
        startup.probe_allow_loopback_from_startup = policy.allow_loopback;
        self.startup_settings = Arc::new(startup);
        self
    }

    /// Configure the startup interactive session inactivity timeout in seconds (`0` disables idle logoff).
    #[must_use]
    pub fn with_session_inactivity_timeout_secs(mut self, secs: u64) -> Self {
        let clamped = secs.min(MAX_SESSION_INACTIVITY_TIMEOUT_SECS);
        {
            let mut live = self
                .runtime_settings
                .write()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            live.session_inactivity_timeout_secs = clamped;
        }
        let mut startup = (*self.startup_settings).clone();
        startup.session_inactivity_timeout_secs = clamped;
        startup.session_inactivity_timeout_secs_from_startup = true;
        self.startup_settings = Arc::new(startup);
        self
    }

    /// Configure the startup maximum interactive session lifetime in hours (`1..=168`).
    #[must_use]
    pub fn with_session_max_length_hours(mut self, hours: u64) -> Self {
        let clamped = hours.clamp(1, MAX_SESSION_MAX_LENGTH_HOURS);
        {
            let mut live = self
                .runtime_settings
                .write()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            live.session_max_length_hours = clamped;
        }
        let mut startup = (*self.startup_settings).clone();
        startup.session_max_length_hours = clamped;
        startup.session_max_length_hours_from_startup = true;
        self.startup_settings = Arc::new(startup);
        self
    }

    /// Attach an active OIDC SSO runtime for `/api/auth/oidc/*` endpoints and SSO-only enforcement.
    #[must_use]
    pub fn with_oidc(mut self, oidc: Arc<OidcRuntime>) -> Self {
        self.oidc = Some(oidc);
        self
    }

    /// Override the outbound notification / SMTP delivery configuration (used by integration tests
    /// targeting ephemeral localhost SMTP servers).
    #[cfg(any(test, feature = "test-support"))]
    #[must_use]
    pub fn with_notification_config(mut self, config: NotificationDispatcherConfig) -> Self {
        self.notification_config = config;
        {
            let mut live = self
                .runtime_settings
                .write()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            live.probe_allow_private_networks = config.probe_policy.allow_private_networks;
            live.probe_allow_loopback = config.probe_policy.allow_loopback;
        }
        let mut startup = (*self.startup_settings).clone();
        startup.probe_allow_private_networks = config.probe_policy.allow_private_networks;
        startup.probe_allow_private_networks_from_startup =
            config.probe_policy.allow_private_networks;
        startup.probe_allow_loopback = config.probe_policy.allow_loopback;
        startup.probe_allow_loopback_from_startup = config.probe_policy.allow_loopback;
        self.startup_settings = Arc::new(startup);
        self
    }

    /// Override the runtime storage status reported by `GET /healthz` and
    /// `GET /api/system/status`.
    #[must_use]
    pub fn with_storage_status(mut self, storage_status: SystemStatusResponse) -> Self {
        self.storage_status = storage_status;
        self
    }

    /// Attach an existing [`ServerMetrics`] registry so the control-plane API router and the
    /// dedicated `/metrics` scrape listener share the same counters and histograms.
    #[must_use]
    pub fn with_metrics(mut self, metrics: ServerMetrics) -> Self {
        self.metrics = metrics;
        self
    }

    /// Override the maximum number of simultaneous in-flight worker-dispatched test probe requests
    /// allowed before excess requests are rejected with HTTP 429 (`too_many_requests`).
    #[cfg(any(test, feature = "test-support"))]
    #[must_use]
    pub fn with_probe_concurrency_limit(mut self, limit: usize) -> Self {
        let cap = limit.max(1);
        self.probe_semaphore = Arc::new(Semaphore::new(cap));
        self
    }

    /// Access the test probe concurrency semaphore (for diagnostics and tests).
    #[cfg(any(test, feature = "test-support"))]
    #[must_use]
    pub fn probe_semaphore(&self) -> Arc<Semaphore> {
        Arc::clone(&self.probe_semaphore)
    }

    /// Access the discovery completion concurrency semaphore (for diagnostics and tests).
    #[cfg(any(test, feature = "test-support"))]
    #[must_use]
    pub fn discovery_complete_semaphore(&self) -> Arc<Semaphore> {
        Arc::clone(&self.discovery_complete_semaphore)
    }

    /// Access the predicate validation concurrency semaphore (for diagnostics and tests).
    #[cfg(any(test, feature = "test-support"))]
    #[must_use]
    pub fn predicate_validate_semaphore(&self) -> Arc<Semaphore> {
        Arc::clone(&self.predicate_validate_semaphore)
    }

    /// Override the maximum number of simultaneous in-flight `POST /api/auth/login` requests
    /// allowed before excess requests are shed with HTTP 429 (`too_many_requests`).
    #[cfg(any(test, feature = "test-support"))]
    #[must_use]
    pub fn with_login_concurrency_limit(mut self, limit: usize) -> Self {
        let cap = limit.max(1);
        self.login_concurrency_limit = cap;
        self.login_semaphore = Arc::new(Semaphore::new(cap));
        self
    }

    /// Override the maximum number of simultaneous in-flight `GET /api/audit/export` requests
    /// allowed before excess requests are shed with HTTP 429 (`too_many_requests`).
    #[cfg(any(test, feature = "test-support"))]
    #[must_use]
    pub fn with_audit_export_concurrency_limit(mut self, limit: usize) -> Self {
        let cap = limit.max(1);
        self.audit_export_semaphore = Arc::new(Semaphore::new(cap));
        self
    }

    /// Override the maximum serialized response byte budget enforced by `GET /api/audit/export`.
    #[cfg(any(test, feature = "test-support"))]
    #[must_use]
    pub fn with_audit_export_max_bytes(mut self, max_bytes: usize) -> Self {
        let clamped = max_bytes.max(1);
        self.audit_export_max_bytes = clamped;
        {
            let mut live = self
                .runtime_settings
                .write()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            live.audit_export_max_bytes = clamped;
        }
        let mut startup = (*self.startup_settings).clone();
        startup.audit_export_max_bytes = clamped;
        startup.audit_export_max_bytes_from_startup = clamped != MAX_AUDIT_EXPORT_BYTES;
        self.startup_settings = Arc::new(startup);
        self
    }

    /// Override the end-to-end request timeout enforced on `POST /api/auth/login`.
    #[cfg(any(test, feature = "test-support"))]
    #[must_use]
    pub fn with_login_request_timeout(mut self, timeout: Duration) -> Self {
        self.login_request_timeout = timeout;
        let mut startup = (*self.startup_settings).clone();
        startup.login_request_timeout_secs = timeout.as_secs();
        self.startup_settings = Arc::new(startup);
        self
    }

    /// Override the end-to-end request timeout enforced on non-WebSocket HTTP routes.
    #[cfg(any(test, feature = "test-support"))]
    #[must_use]
    pub fn with_request_timeout(mut self, timeout: Duration) -> Self {
        self.request_timeout = timeout;
        let mut startup = (*self.startup_settings).clone();
        startup.request_timeout_secs = timeout.as_secs();
        self.startup_settings = Arc::new(startup);
        self
    }

    /// Share an explicit [`Argon2Limiter`] with this [`AppState`] (for example,
    /// [`crate::InMemoryStore::argon2_limiter`]) so authenticated password hashing and login
    /// verification share the same per-server Argon2id concurrency budget.
    #[must_use]
    pub fn with_argon2_limiter(mut self, limiter: Argon2Limiter) -> Self {
        self.argon2_limiter = limiter;
        self
    }

    /// Override the per-client rate limit enforced on `POST /api/auth/oauth/token`.
    #[cfg(any(test, feature = "test-support"))]
    #[must_use]
    pub fn with_oauth_token_rate_limit(mut self, max_requests: u32, window: Duration) -> Self {
        self.oauth_token_rate_limiter = OAuthClientRateLimiter::new(max_requests, window);
        self
    }

    /// Replace the default [`EventHub`] with a custom-configured hub (for example to attach a
    /// graceful-shutdown [`tokio_util::sync::CancellationToken`] or custom connection limits).
    #[must_use]
    pub fn with_events(mut self, events: EventHub) -> Self {
        self.events = events;
        self
    }

    /// Configure an explicit CORS origin allow-list (for example local UI dev origins).
    ///
    /// Invalid header values or wildcard `"*"` entries are ignored so the server can never
    /// accidentally expose a wildcard CORS policy.
    #[must_use]
    pub fn with_allowed_origins(mut self, origins: impl IntoIterator<Item = String>) -> Self {
        let valid_strings: Vec<String> = origins
            .into_iter()
            .filter_map(|o| {
                let trimmed = o.trim();
                if !trimmed.is_empty()
                    && trimmed != "*"
                    && (trimmed.starts_with("http://") || trimmed.starts_with("https://"))
                    && HeaderValue::from_str(trimmed).is_ok()
                {
                    Some(trimmed.to_owned())
                } else {
                    None
                }
            })
            .collect();
        self.allowed_origins = valid_strings
            .iter()
            .filter_map(|o| HeaderValue::from_str(o).ok())
            .collect();
        let mut startup = (*self.startup_settings).clone();
        startup.cors_origins = valid_strings;
        self.startup_settings = Arc::new(startup);
        self
    }

    /// Configure an explicit canonical public console origin (for example
    /// `https://console.example.com`) used when building emailed password-reset and
    /// user-invitation links.
    ///
    /// When set, this origin takes precedence over request `Origin` headers. The origin is
    /// validated via [`normalize_console_origin`]; malformed values leave `public_url` unset (the
    /// `unbak-server` binary validates CLI/env values eagerly at startup and fails closed on
    /// invalid input).
    #[must_use]
    pub fn with_public_url(mut self, public_url: impl Into<String>) -> Self {
        let raw = public_url.into();
        let normalized = normalize_console_origin(&raw);
        self.public_url = normalized.clone();
        {
            let mut live = self
                .runtime_settings
                .write()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            live.public_url = normalized.clone();
        }
        let mut startup = (*self.startup_settings).clone();
        startup.public_url = normalized;
        self.startup_settings = Arc::new(startup);
        self
    }
}

/// Validate and normalize a public console origin (`http://` or `https://` without path, query,
/// fragment, trailing slash, backslash, userinfo, whitespace, control characters, or port `0`).
///
/// Returns the canonical lowercase origin with default ports (`:80` for `http`, `:443` for
/// `https`) omitted, or `None` if the input is malformed or exceeds 256 bytes.
#[must_use]
pub fn normalize_console_origin(raw: &str) -> Option<String> {
    if raw.len() > 256 {
        return None;
    }
    crate::events::parse_origin(raw).map(|origin| origin.to_normalized_string())
}

#[expect(clippy::too_many_arguments)]
fn emit_event(
    state: &AppState,
    actor: &AuthUser,
    kind: RealtimeEventKind,
    resource_kind: &str,
    resource_id: impl Into<String>,
    parent_id: Option<String>,
    summary: String,
    affected_user_ids: Option<Vec<Uuid>>,
    severity: EventSeverity,
) {
    emit_event_with_route_context(
        state,
        actor,
        kind,
        resource_kind,
        resource_id,
        parent_id,
        None,
        summary,
        affected_user_ids,
        severity,
    );
}

#[expect(clippy::too_many_arguments)]
fn emit_event_in_workspace(
    state: &AppState,
    actor: &AuthUser,
    workspace_id: Uuid,
    kind: RealtimeEventKind,
    resource_kind: &str,
    resource_id: impl Into<String>,
    parent_id: Option<String>,
    summary: String,
    affected_user_ids: Option<Vec<Uuid>>,
    severity: EventSeverity,
) {
    emit_event_in_workspace_with_route_context(
        state,
        actor,
        workspace_id,
        kind,
        resource_kind,
        resource_id,
        parent_id,
        None,
        summary,
        affected_user_ids,
        severity,
    );
}

#[expect(clippy::too_many_arguments)]
fn emit_event_with_route_context(
    state: &AppState,
    actor: &AuthUser,
    kind: RealtimeEventKind,
    resource_kind: &str,
    resource_id: impl Into<String>,
    parent_id: Option<String>,
    route_context: Option<crate::events::RealtimeEventRouteContext>,
    summary: String,
    affected_user_ids: Option<Vec<Uuid>>,
    severity: EventSeverity,
) {
    emit_event_in_workspace_with_route_context(
        state,
        actor,
        actor.workspace_id,
        kind,
        resource_kind,
        resource_id,
        parent_id,
        route_context,
        summary,
        affected_user_ids,
        severity,
    );
}

#[expect(clippy::too_many_arguments)]
fn emit_event_in_workspace_with_route_context(
    state: &AppState,
    actor: &AuthUser,
    workspace_id: Uuid,
    kind: RealtimeEventKind,
    resource_kind: &str,
    resource_id: impl Into<String>,
    parent_id: Option<String>,
    route_context: Option<crate::events::RealtimeEventRouteContext>,
    summary: String,
    affected_user_ids: Option<Vec<Uuid>>,
    severity: EventSeverity,
) {
    let event_workspace_id = if kind.is_instance_wide() {
        None
    } else {
        Some(workspace_id)
    };
    state.events.publish_in_workspace(
        event_workspace_id,
        RealtimeEventDraft {
            kind,
            actor_id: Some(actor.id()),
            actor_username: actor.profile.username.clone(),
            actor_role: actor.primary_role_label(),
            resource_kind: resource_kind.to_owned(),
            resource_id: resource_id.into(),
            parent_id,
            route_context,
            summary,
            affected_user_ids,
            severity,
        },
    );
}

async fn resolve_run_workspace_id(state: &AppState, run_id: Uuid, fallback: Uuid) -> Uuid {
    state
        .store
        .get_run(run_id)
        .await
        .map_or(fallback, |run| run.workspace_id)
}

async fn resolve_connection_workspace_id(
    state: &AppState,
    connection_id: Uuid,
    fallback: Uuid,
) -> Uuid {
    state
        .store
        .get_connection(connection_id)
        .await
        .map_or(fallback, |conn| conn.workspace_id)
}

fn build_cors_layer(allowed_origins: &[HeaderValue]) -> CorsLayer {
    let base = CorsLayer::new()
        .allow_methods([
            Method::GET,
            Method::POST,
            Method::PUT,
            Method::PATCH,
            Method::DELETE,
            Method::OPTIONS,
        ])
        .allow_headers([
            header::AUTHORIZATION,
            header::CONTENT_TYPE,
            header::HeaderName::from_static(crate::auth::WORKSPACE_HEADER),
        ])
        .expose_headers([
            header::CONTENT_DISPOSITION,
            header::HeaderName::from_static("x-audit-export-truncated"),
            header::HeaderName::from_static("x-run-logs-truncated"),
        ]);
    if allowed_origins.is_empty() {
        base
    } else {
        base.allow_origin(AllowOrigin::list(allowed_origins.to_vec()))
    }
}

/// Build the complete Axum [`Router`] with all control-plane endpoints, granular permission RBAC
/// enforcement, NIST PQC endpoints, real-time WebSocket stream, explicit-origin CORS middleware,
/// bounded request timeouts, and structured tracing.
pub fn build_router(mut state: AppState) -> Router {
    let cors = build_cors_layer(&state.allowed_origins);
    let login_cap = state.login_concurrency_limit.max(1);
    state.login_concurrency_limit = login_cap;
    state.login_semaphore = Arc::new(Semaphore::new(login_cap));

    let pqc_challenge_cap = state.pqc_challenge_concurrency_limit.max(1);
    state.pqc_challenge_concurrency_limit = pqc_challenge_cap;
    state.pqc_challenge_semaphore = Arc::new(Semaphore::new(pqc_challenge_cap));

    let login_route = Router::new()
        .route("/api/auth/login", post(login))
        .route("/api/auth/signup/status", get(get_signup_status))
        .route("/api/auth/signup", post(signup))
        .route("/api/auth/change-password", post(change_password))
        .route("/api/auth/oidc/status", get(get_oidc_status))
        .route("/api/auth/oidc/authorize", get(oidc_authorize))
        .route("/api/auth/oidc/callback", get(oidc_callback))
        .route("/api/auth/oidc/exchange", post(oidc_exchange))
        .route("/api/auth/oidc/config", get(get_oidc_admin_config))
        .route("/api/invitations/{token}", get(validate_user_invitation))
        .route(
            "/api/invitations/{token}/accept",
            post(accept_user_invitation),
        )
        .route(
            "/api/auth/password-reset/status",
            get(get_password_reset_status),
        )
        .route(
            "/api/auth/password-reset/request",
            post(request_password_reset),
        )
        .route(
            "/api/auth/password-reset/{token}",
            get(validate_password_reset),
        )
        .route(
            "/api/auth/password-reset/{token}/confirm",
            post(confirm_password_reset),
        )
        .route("/api/auth/oauth/token", post(oauth_token_exchange))
        .layer(DefaultBodyLimit::max(LOGIN_MAX_BODY_BYTES))
        .layer(RequestBodyLimitLayer::new(LOGIN_MAX_BODY_BYTES))
        .layer(TimeoutLayer::with_status_code(
            StatusCode::REQUEST_TIMEOUT,
            state.login_request_timeout,
        ));

    let auth_tokens_route = Router::new()
        .route(
            "/api/auth/tokens",
            get(list_api_tokens).post(create_api_token),
        )
        .route("/api/auth/tokens/{id}", delete(revoke_api_token))
        .route(
            "/api/auth/applications",
            get(list_oauth_applications).post(create_oauth_application),
        )
        .route(
            "/api/auth/applications/{id}",
            patch(update_oauth_application).delete(revoke_oauth_application),
        )
        .route(
            "/api/auth/applications/{id}/rotate-secret",
            post(rotate_oauth_application_secret),
        )
        .layer(DefaultBodyLimit::max(LOGIN_MAX_BODY_BYTES))
        .layer(RequestBodyLimitLayer::new(LOGIN_MAX_BODY_BYTES))
        .layer(TimeoutLayer::with_status_code(
            StatusCode::REQUEST_TIMEOUT,
            state.request_timeout,
        ));

    let preview_route = Router::new()
        .route("/api/policies/{id}/preview", post(preview_policy_columns))
        .layer(DefaultBodyLimit::max(PREVIEW_MAX_BODY_BYTES))
        .layer(RequestBodyLimitLayer::new(PREVIEW_MAX_BODY_BYTES))
        .layer(TimeoutLayer::with_status_code(
            StatusCode::REQUEST_TIMEOUT,
            state.request_timeout,
        ));

    let privacy_summary_route = Router::new()
        .route(
            "/api/policies/{id}/privacy-summary",
            post(policy_privacy_summary),
        )
        .layer(DefaultBodyLimit::max(PRIVACY_SUMMARY_MAX_BODY_BYTES))
        .layer(RequestBodyLimitLayer::new(PRIVACY_SUMMARY_MAX_BODY_BYTES))
        .layer(TimeoutLayer::with_status_code(
            StatusCode::REQUEST_TIMEOUT,
            state.request_timeout,
        ));

    let subset_estimate_route = Router::new()
        .route(
            "/api/policies/{id}/subset-estimate",
            post(policy_subset_estimate),
        )
        .layer(DefaultBodyLimit::max(SUBSET_ESTIMATE_MAX_BODY_BYTES))
        .layer(RequestBodyLimitLayer::new(SUBSET_ESTIMATE_MAX_BODY_BYTES))
        .layer(TimeoutLayer::with_status_code(
            StatusCode::REQUEST_TIMEOUT,
            state.request_timeout,
        ));

    let validate_predicate_route = Router::new()
        .route(
            "/api/policies/validate-predicate",
            post(validate_policy_predicate),
        )
        .layer(DefaultBodyLimit::max(VALIDATE_PREDICATE_MAX_BODY_BYTES))
        .layer(RequestBodyLimitLayer::new(
            VALIDATE_PREDICATE_MAX_BODY_BYTES,
        ))
        .layer(TimeoutLayer::with_status_code(
            StatusCode::REQUEST_TIMEOUT,
            state.request_timeout,
        ));

    let pipeline_import_route = Router::new()
        .route("/api/pipelines/import", post(import_pipeline))
        .layer(DefaultBodyLimit::max(PIPELINE_IMPORT_MAX_BODY_BYTES))
        .layer(RequestBodyLimitLayer::new(PIPELINE_IMPORT_MAX_BODY_BYTES))
        .layer(TimeoutLayer::with_status_code(
            StatusCode::REQUEST_TIMEOUT,
            state.request_timeout,
        ));

    let transform_preset_import_route = Router::new()
        .route(
            "/api/transform-presets/import",
            post(import_transform_presets),
        )
        .route_layer(axum::middleware::from_fn(
            validate_transform_preset_import_depth,
        ))
        .layer(DefaultBodyLimit::max(
            TRANSFORM_PRESET_IMPORT_MAX_BODY_BYTES,
        ))
        .layer(RequestBodyLimitLayer::new(
            TRANSFORM_PRESET_IMPORT_MAX_BODY_BYTES,
        ))
        .layer(TimeoutLayer::with_status_code(
            StatusCode::REQUEST_TIMEOUT,
            state.request_timeout,
        ));

    let pqc_challenge_route = Router::new()
        .route("/api/crypto/pqc-challenge", post(issue_pqc_challenge))
        .layer(DefaultBodyLimit::max(PQC_CHALLENGE_MAX_BODY_BYTES))
        .layer(RequestBodyLimitLayer::new(PQC_CHALLENGE_MAX_BODY_BYTES))
        .layer(TimeoutLayer::with_status_code(
            StatusCode::REQUEST_TIMEOUT,
            state.login_request_timeout,
        ));

    let ws_routes = Router::new().route("/api/events/ws", get(ws_events_handler));

    let http_routes = Router::new()
        .route("/healthz", get(healthz))
        .route("/api/openapi.json", get(get_openapi))
        .route("/api/docs", get(get_api_docs))
        .route("/api/docs/explorer.css", get(get_api_docs_css))
        .route("/api/docs/explorer.js", get(get_api_docs_js))
        .route("/api/system/status", get(get_system_status))
        .route("/api/system/workers", get(list_system_workers))
        .route("/api/system/settings", get(list_system_settings))
        .route(
            "/api/system/settings/{key}",
            put(update_system_setting).delete(reset_system_setting),
        )
        .route("/api/crypto/pqc-keys", get(get_pqc_keys))
        .route("/api/crypto/pqc-keys/rotate", post(rotate_pqc_keys))
        .route("/api/auth/me", get(get_me))
        .route("/api/auth/logout", post(logout))
        .route("/api/auth/logout-all", post(logout_other_sessions))
        .route("/api/auth/sessions", get(list_sessions))
        .route("/api/auth/sessions/{id}", delete(revoke_session))
        .route("/api/permissions", get(list_permissions))
        .route("/api/users", get(list_users).post(create_user))
        .route(
            "/api/users/invitations",
            get(list_user_invitations).post(create_user_invitation),
        )
        .route(
            "/api/users/invitations/{id}/resend",
            post(resend_user_invitation),
        )
        .route(
            "/api/users/invitations/{id}/revoke",
            post(revoke_user_invitation),
        )
        .route("/api/users/{id}", patch(update_user).delete(delete_user))
        .route("/api/users/{id}/reset-password", post(reset_user_password))
        .route(
            "/api/users/{id}/revoke-sessions",
            post(revoke_user_sessions),
        )
        .route("/api/roles", get(list_roles).post(create_role))
        .route("/api/roles/{id}", patch(update_role).delete(delete_role))
        .route("/api/groups", get(list_groups).post(create_group))
        .route(
            "/api/groups/{id}",
            get(get_group).patch(update_group).delete(delete_group),
        )
        .route("/api/groups/{id}/members", post(add_group_member))
        .route(
            "/api/groups/{id}/members/{user_id}",
            delete(remove_group_member),
        )
        .route("/api/groups/{id}/roles", put(set_group_roles))
        .route(
            "/api/workspaces",
            get(list_workspaces).post(create_workspace),
        )
        .route(
            "/api/workspaces/{id}",
            get(get_workspace).patch(update_workspace),
        )
        .route(
            "/api/workspaces/{id}/members/{user_id}",
            put(set_workspace_member_roles).delete(remove_workspace_member),
        )
        .route(
            "/api/workspaces/{id}/groups/{group_id}",
            put(set_workspace_group_roles).delete(remove_workspace_group),
        )
        .route(
            "/api/scim/tokens",
            get(list_scim_tokens).post(create_scim_token),
        )
        .route("/api/scim/tokens/{id}", delete(revoke_scim_token))
        .route("/api/scim/groups", get(list_scim_groups))
        .route(
            "/api/scim/groups/{id}/mapping",
            put(update_scim_group_mapping),
        )
        .route("/api/scim/activity", get(list_scim_activity))
        .merge(crate::scim::build_scim_router())
        .route(
            "/api/connections",
            get(list_connections).post(create_connection),
        )
        .route("/api/connections/overview", get(list_connections_overview))
        .route("/api/governance/readiness", get(get_governance_readiness))
        .route(
            "/api/onboarding/sample-dataset",
            post(seed_sample_dataset).delete(delete_sample_dataset),
        )
        .route(
            "/api/connections/credential-keys",
            get(list_connection_credential_keys),
        )
        .route("/api/connections/test", post(test_connection_draft))
        .route(
            "/api/connections/{id}",
            get(get_connection)
                .patch(update_connection)
                .delete(delete_connection),
        )
        .route("/api/connections/{id}/test", post(test_connection_by_id))
        .route("/api/sinks", get(list_sinks).post(create_sink))
        .route("/api/sinks/test", post(test_sink_draft))
        .route(
            "/api/sinks/{id}",
            get(get_sink).patch(update_sink).delete(delete_sink),
        )
        .route(
            "/api/sinks/{id}/policy-tables",
            get(list_sink_policy_tables),
        )
        .route("/api/sinks/{id}/test", post(test_sink_by_id))
        .route("/api/probe-jobs/{job_id}", get(get_probe_job))
        .route("/api/connections/{id}/snapshots", get(list_snapshots))
        .route(
            "/api/connections/{id}/discover",
            post(enqueue_discovery_job),
        )
        .route(
            "/api/connections/{id}/discovery-jobs",
            get(list_discovery_jobs),
        )
        .route(
            "/api/connections/{id}/discovery-jobs/{job_id}/cancel",
            post(cancel_discovery_job),
        )
        .route("/api/snapshots/{id}/catalog", get(get_catalog))
        .route("/api/schema-changes", get(list_schema_changes))
        .route(
            "/api/schema-changes/summary",
            get(get_schema_changes_summary),
        )
        .route(
            "/api/schema-changes/preview-draft",
            post(preview_schema_changes_for_draft),
        )
        .route(
            "/api/schema-changes/apply-to-draft",
            post(apply_schema_changes_to_draft),
        )
        .route(
            "/api/schema-changes/{id}/resolve",
            post(resolve_schema_change),
        )
        .route("/api/catalog/docs", put(upsert_doc))
        .route(
            "/api/snapshots/{id}/classifications",
            get(list_classifications),
        )
        .route(
            "/api/classifications/{id}/review",
            post(review_classification),
        )
        .route(
            "/api/classification-rules",
            get(list_classification_rule_packs).post(create_classification_rule_pack),
        )
        .route(
            "/api/classification-rules/{id}",
            patch(update_classification_rule_pack).delete(delete_classification_rule_pack),
        )
        .route(
            "/api/transform-presets",
            get(list_transform_presets).post(create_transform_preset),
        )
        .route(
            "/api/transform-presets/usage",
            get(list_transform_preset_usage),
        )
        .route(
            "/api/transform-presets/export",
            get(export_transform_presets),
        )
        .route(
            "/api/transform-presets/{id}",
            patch(update_transform_preset).delete(delete_transform_preset),
        )
        .route(
            "/api/transform-presets/{id}/propagate",
            post(propagate_transform_preset),
        )
        .route("/api/samples/{id}/unmask", post(unmask_sample))
        .route("/api/policies", get(list_policies).post(create_policy))
        .route("/api/policies/{id}", get(get_policy).patch(update_policy))
        .route("/api/policies/{id}/clone", post(clone_policy))
        .route(
            "/api/policies/{id}/inheritance",
            get(get_policy_inheritance),
        )
        .route(
            "/api/policies/{id}/sync-parent",
            post(sync_policy_with_parent),
        )
        .route("/api/policies/{id}/detach", post(detach_policy))
        .route("/api/policies/{id}/archive", post(archive_policy))
        .route("/api/policies/{id}/restore", post(restore_policy))
        .route(
            "/api/policies/{id}/versions",
            get(list_policy_versions).post(create_policy_version),
        )
        .route(
            "/api/policies/{id}/versions/{v}/submit",
            post(submit_policy_version),
        )
        .route(
            "/api/policies/{id}/versions/{v}/approve",
            post(approve_policy_version),
        )
        .route(
            "/api/policies/{id}/versions/{v}/reject",
            post(reject_policy_version),
        )
        .route("/api/policies/{id}/export", get(export_policy))
        .route("/api/approvals/queue", get(list_approval_queue))
        .route(
            "/api/pipeline-tags",
            get(list_pipeline_tags).post(create_pipeline_tag),
        )
        .route(
            "/api/pipeline-tags/{id}",
            patch(update_pipeline_tag).delete(delete_pipeline_tag),
        )
        .route("/api/pipelines", get(list_pipelines).post(create_pipeline))
        .route(
            "/api/pipelines/health-summary",
            get(get_workspace_pipeline_health_summary),
        )
        .route(
            "/api/pipelines/bulk-schedule",
            post(bulk_update_pipeline_schedule),
        )
        .route(
            "/api/pipelines/{id}",
            get(get_pipeline)
                .patch(update_pipeline)
                .delete(delete_pipeline),
        )
        .route("/api/pipelines/{id}/export", get(export_pipeline))
        .route("/api/pipelines/{id}/clone", post(clone_pipeline))
        .route(
            "/api/pipelines/{id}/schedule",
            patch(update_pipeline_schedule),
        )
        .route("/api/pipelines/{id}/dry-run", post(dry_run_pipeline))
        .route(
            "/api/pipelines/{id}/sync-summary",
            get(get_pipeline_sync_summary),
        )
        .route("/api/pipelines/{id}/timeline", get(get_pipeline_timeline))
        .route(
            "/api/pipelines/{id}/watermarks",
            get(list_pipeline_watermarks),
        )
        .route(
            "/api/pipelines/{id}/watermarks/{schema}/{table}",
            get(get_pipeline_table_watermark)
                .put(set_pipeline_table_watermark)
                .delete(reset_pipeline_table_watermark),
        )
        .route("/api/pipelines/{id}/runs", post(start_run))
        .route("/api/pipelines/{id}/clear", post(clear_pipeline))
        .route("/api/runs", get(list_runs))
        .route("/api/runs/{id}", get(get_run))
        .route("/api/runs/{id}/commit", post(commit_run))
        .route("/api/runs/{id}/post-job", post(start_run_post_job))
        .route(
            "/api/runs/{id}/post-job/results",
            post(record_run_post_job_result),
        )
        .route("/api/runs/{id}/abort", post(abort_run))
        .route("/api/runs/{id}/retry-failed", post(retry_failed_partitions))
        .route(
            "/api/runs/{id}/partitions/{partition_id}/reset-checkpoint",
            post(reset_partition_checkpoint),
        )
        .route(
            "/api/runs/{id}/compliance-report",
            get(get_compliance_report),
        )
        .route("/api/runs/{id}/privacy-report", get(get_privacy_report))
        .route("/api/runs/{id}/lineage", get(get_run_lineage))
        .route("/api/runs/{id}/logs", get(list_run_logs))
        .route("/api/runs/{id}/logs/download", get(download_run_logs))
        .route("/api/usage/summary", get(get_usage_summary))
        .route("/api/usage/export", get(export_usage))
        .route("/api/worker/work/lease", post(lease_work))
        .route("/api/worker/lease", post(lease_partition))
        .route(
            "/api/worker/partitions/{id}/heartbeat",
            post(heartbeat_partition),
        )
        .route(
            "/api/worker/partitions/{id}/logs",
            post(push_partition_logs),
        )
        .route(
            "/api/worker/partitions/{id}/complete",
            post(complete_partition),
        )
        .route("/api/worker/partitions/{id}/fail", post(fail_partition))
        .route("/api/worker/discovery/lease", post(lease_discovery_job))
        .route(
            "/api/worker/discovery/{job_id}/heartbeat",
            post(heartbeat_discovery_job),
        )
        .route(
            "/api/worker/discovery/{job_id}/complete",
            post(complete_discovery_job)
                .layer(DefaultBodyLimit::max(DISCOVERY_COMPLETE_MAX_BODY_BYTES)),
        )
        .route(
            "/api/worker/discovery/{job_id}/fail",
            post(fail_discovery_job),
        )
        .route("/api/worker/probes/lease", post(lease_probe_job))
        .route(
            "/api/worker/probes/{job_id}/progress",
            post(report_probe_progress),
        )
        .route(
            "/api/worker/probes/{job_id}/complete",
            post(complete_probe_job),
        )
        .route("/api/worker/probes/{job_id}/fail", post(fail_probe_job))
        .route("/api/keys", get(list_keys).post(create_key))
        .route("/api/keys/metadata", get(get_key_metadata))
        .route(
            "/api/keys/validate-external-ref",
            post(validate_external_secret_ref),
        )
        .route(
            "/api/keys/{id}",
            get(get_key).patch(update_key).delete(delete_key),
        )
        .route("/api/keys/{id}/rotate", post(rotate_key))
        .route("/api/lake/{sink}/duckdb.sql", get(get_lake_duckdb_views))
        .route("/api/audit", get(list_audit))
        .route("/api/audit/export", get(export_audit))
        .route("/api/audit/verify", get(verify_audit))
        .route(
            "/api/settings/signup",
            get(get_workspace_signup_settings).put(update_workspace_signup_settings),
        )
        .route(
            "/api/notifications/smtp",
            get(get_workspace_smtp_settings)
                .put(update_workspace_smtp_settings)
                .delete(clear_workspace_smtp_settings),
        )
        .route(
            "/api/notifications/smtp/test",
            post(test_workspace_smtp_settings_handler),
        )
        .route(
            "/api/notifications/channels",
            get(list_notification_channels).post(create_notification_channel),
        )
        .route(
            "/api/notifications/channels/test",
            post(test_notification_channel_draft_handler),
        )
        .route(
            "/api/notifications/channels/{id}",
            get(get_notification_channel)
                .patch(update_notification_channel)
                .delete(delete_notification_channel),
        )
        .route(
            "/api/notifications/channels/{id}/test",
            post(test_notification_channel),
        )
        .route(
            "/api/notifications/deliveries",
            get(list_notification_deliveries),
        )
        .route(
            "/api/notifications/deliveries/{id}/retry",
            post(retry_notification_delivery),
        )
        .layer(TimeoutLayer::with_status_code(
            StatusCode::REQUEST_TIMEOUT,
            state.request_timeout,
        ));

    let metrics = state.metrics.clone();

    Router::new()
        .merge(login_route)
        .merge(auth_tokens_route)
        .merge(preview_route)
        .merge(privacy_summary_route)
        .merge(subset_estimate_route)
        .merge(validate_predicate_route)
        .merge(pipeline_import_route)
        .merge(transform_preset_import_route)
        .merge(pqc_challenge_route)
        .merge(http_routes)
        .merge(ws_routes)
        .layer(middleware::from_fn_with_state(metrics, record_http_metrics))
        .layer(cors)
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}

async fn record_http_metrics(
    State(metrics): State<ServerMetrics>,
    req: Request,
    next: Next,
) -> Response {
    let method = req.method().as_str().to_owned();
    let path = req.extensions().get::<MatchedPath>().map_or_else(
        || UNMATCHED_PATH_LABEL.to_owned(),
        |mp| mp.as_str().to_owned(),
    );
    let start = Instant::now();
    let response = next.run(req).await;
    metrics.record_http_request(&method, &path, response.status().as_u16(), start.elapsed());
    response
}

async fn resolve_credential_password(
    state: &AppState,
    aad_prefix: &str,
    pqc_envelope: Option<&PqcEncryptedEnvelope>,
    plaintext: Option<&str>,
) -> Result<(ZeroizingSecret, &'static str)> {
    if let Some(envelope) = pqc_envelope {
        let challenge = envelope
            .challenge
            .as_deref()
            .map(str::trim)
            .filter(|c| !c.is_empty())
            .ok_or_else(|| {
                ServerError::Validation(
                    "pqc_encrypted_password requires a single-use challenge from POST /api/crypto/pqc-challenge".to_owned(),
                )
            })?;
        let aad = format!("{aad_prefix}:{challenge}");
        let decrypted = state
            .store
            .decrypt_pqc_credential(&aad, challenge, envelope)
            .await?;
        return Ok((decrypted, PQC_CREDENTIAL_ENVELOPE_ALGORITHM));
    }
    if let Some(pw) = plaintext {
        return Ok((secret_string(pw), PLAINTEXT_TRANSPORT_LABEL));
    }
    Err(ServerError::Validation(
        "either pqc_encrypted_password or password must be provided".to_owned(),
    ))
}

async fn healthz(State(state): State<AppState>) -> Json<HealthResponse> {
    Json(HealthResponse {
        status: "ok".to_owned(),
        version: env!("CARGO_PKG_VERSION").to_owned(),
        storage_mode: state.storage_status.storage_mode.clone(),
    })
}

async fn get_system_status(
    _user: AuthUser,
    State(state): State<AppState>,
) -> Result<Json<SystemStatusResponse>> {
    let fleet = state.store.worker_fleet_summary(Timestamp::now()).await?;
    Ok(Json(state.storage_status.with_worker_fleet(fleet)))
}

async fn list_system_workers(
    _user: AuthUser,
    State(state): State<AppState>,
) -> Result<Json<Vec<WorkerStatus>>> {
    let workers = state.store.list_workers(Timestamp::now()).await?;
    Ok(Json(workers))
}

const KNOWN_RUNTIME_SETTING_KEYS: &[&str] = &[
    "public_url",
    "probe_allow_private_networks",
    "probe_allow_loopback",
    "audit_export_max_bytes",
    "usage_export_max_bytes",
    "probe_long_poll_timeout_secs",
    "session_inactivity_timeout_secs",
    "session_max_length_hours",
    "bind",
    "cors_origins",
    "allowed_backup_dir",
    "request_timeout",
    "login_request_timeout",
];

fn build_runtime_settings_entries(
    startup: &RuntimeEnvironmentStartupConfig,
    live: &RuntimeEnvironmentSettings,
    overrides: &std::collections::BTreeMap<String, RuntimeEnvironmentSettingOverride>,
) -> Vec<RuntimeEnvironmentSettingEntry> {
    let ov = |key: &str| overrides.get(key);

    vec![
        {
            let override_entry = ov("public_url");
            let source = if override_entry.is_some() {
                RuntimeEnvironmentSettingSource::Override
            } else if startup.public_url.is_some() {
                RuntimeEnvironmentSettingSource::Startup
            } else {
                RuntimeEnvironmentSettingSource::Default
            };
            RuntimeEnvironmentSettingEntry {
                key: "public_url".to_owned(),
                category: RuntimeEnvironmentSettingCategory::Network,
                description: "Canonical public console origin (http:// or https:// without path, query, fragment, or userinfo) used when building absolute links in invitation and password-reset emails.".to_owned(),
                value_type: RuntimeEnvironmentSettingValueType::String,
                effective_value: serde_json::json!(live.public_url),
                default_value: serde_json::Value::Null,
                startup_value: serde_json::json!(startup.public_url),
                source,
                reload_mode: RuntimeEnvironmentSettingReloadMode::Live,
                dev_only: false,
                unit: None,
                updated_at: override_entry.map(|o| o.updated_at),
                updated_by: override_entry.and_then(|o| o.updated_by),
            }
        },
        {
            let override_entry = ov("probe_allow_private_networks");
            let source = if override_entry.is_some() {
                RuntimeEnvironmentSettingSource::Override
            } else if startup.probe_allow_private_networks_from_startup {
                RuntimeEnvironmentSettingSource::Startup
            } else {
                RuntimeEnvironmentSettingSource::Default
            };
            RuntimeEnvironmentSettingEntry {
                key: "probe_allow_private_networks".to_owned(),
                category: RuntimeEnvironmentSettingCategory::Network,
                description: "Allow control-plane pre-flight hostname checks and outbound notification webhooks to target RFC 1918, CGNAT, and IPv6 ULA private networks.".to_owned(),
                value_type: RuntimeEnvironmentSettingValueType::Boolean,
                effective_value: serde_json::json!(live.probe_allow_private_networks),
                default_value: serde_json::json!(false),
                startup_value: serde_json::json!(startup.probe_allow_private_networks),
                source,
                reload_mode: RuntimeEnvironmentSettingReloadMode::Live,
                dev_only: false,
                unit: None,
                updated_at: override_entry.map(|o| o.updated_at),
                updated_by: override_entry.and_then(|o| o.updated_by),
            }
        },
        {
            let override_entry = ov("probe_allow_loopback");
            let source = if override_entry.is_some() {
                RuntimeEnvironmentSettingSource::Override
            } else if startup.probe_allow_loopback_from_startup {
                RuntimeEnvironmentSettingSource::Startup
            } else {
                RuntimeEnvironmentSettingSource::Default
            };
            RuntimeEnvironmentSettingEntry {
                key: "probe_allow_loopback".to_owned(),
                category: RuntimeEnvironmentSettingCategory::Network,
                description: "DEV-ONLY: allow control-plane pre-flight hostname checks and outbound notification webhooks to target loopback addresses (127.0.0.0/8, ::1, localhost). Never enable in production.".to_owned(),
                value_type: RuntimeEnvironmentSettingValueType::Boolean,
                effective_value: serde_json::json!(live.probe_allow_loopback),
                default_value: serde_json::json!(false),
                startup_value: serde_json::json!(startup.probe_allow_loopback),
                source,
                reload_mode: RuntimeEnvironmentSettingReloadMode::Live,
                dev_only: true,
                unit: None,
                updated_at: override_entry.map(|o| o.updated_at),
                updated_by: override_entry.and_then(|o| o.updated_by),
            }
        },
        {
            let override_entry = ov("audit_export_max_bytes");
            let source = if override_entry.is_some() {
                RuntimeEnvironmentSettingSource::Override
            } else if startup.audit_export_max_bytes_from_startup {
                RuntimeEnvironmentSettingSource::Startup
            } else {
                RuntimeEnvironmentSettingSource::Default
            };
            RuntimeEnvironmentSettingEntry {
                key: "audit_export_max_bytes".to_owned(),
                category: RuntimeEnvironmentSettingCategory::Audit,
                description: "Maximum serialized payload size in bytes returned by GET /api/audit/export.".to_owned(),
                value_type: RuntimeEnvironmentSettingValueType::Integer,
                effective_value: serde_json::json!(live.audit_export_max_bytes),
                default_value: serde_json::json!(MAX_AUDIT_EXPORT_BYTES),
                startup_value: serde_json::json!(startup.audit_export_max_bytes),
                source,
                reload_mode: RuntimeEnvironmentSettingReloadMode::Live,
                dev_only: false,
                unit: Some("bytes".to_owned()),
                updated_at: override_entry.map(|o| o.updated_at),
                updated_by: override_entry.and_then(|o| o.updated_by),
            }
        },
        {
            let override_entry = ov("usage_export_max_bytes");
            let source = if override_entry.is_some() {
                RuntimeEnvironmentSettingSource::Override
            } else if startup.usage_export_max_bytes_from_startup {
                RuntimeEnvironmentSettingSource::Startup
            } else {
                RuntimeEnvironmentSettingSource::Default
            };
            RuntimeEnvironmentSettingEntry {
                key: "usage_export_max_bytes".to_owned(),
                category: RuntimeEnvironmentSettingCategory::Audit,
                description: "Maximum serialized CSV payload size in bytes returned by GET /api/usage/export.".to_owned(),
                value_type: RuntimeEnvironmentSettingValueType::Integer,
                effective_value: serde_json::json!(live.usage_export_max_bytes),
                default_value: serde_json::json!(MAX_USAGE_EXPORT_BYTES),
                startup_value: serde_json::json!(startup.usage_export_max_bytes),
                source,
                reload_mode: RuntimeEnvironmentSettingReloadMode::Live,
                dev_only: false,
                unit: Some("bytes".to_owned()),
                updated_at: override_entry.map(|o| o.updated_at),
                updated_by: override_entry.and_then(|o| o.updated_by),
            }
        },
        {
            let override_entry = ov("probe_long_poll_timeout_secs");
            let source = if override_entry.is_some() {
                RuntimeEnvironmentSettingSource::Override
            } else if startup.probe_long_poll_timeout_from_startup {
                RuntimeEnvironmentSettingSource::Startup
            } else {
                RuntimeEnvironmentSettingSource::Default
            };
            RuntimeEnvironmentSettingEntry {
                key: "probe_long_poll_timeout_secs".to_owned(),
                category: RuntimeEnvironmentSettingCategory::Network,
                description: "Bounded long-poll duration in seconds waiting for an active worker to complete a dispatched probe job.".to_owned(),
                value_type: RuntimeEnvironmentSettingValueType::Integer,
                effective_value: serde_json::json!(live.probe_long_poll_timeout.as_secs()),
                default_value: serde_json::json!(DEFAULT_PROBE_LONG_POLL_TIMEOUT.as_secs()),
                startup_value: serde_json::json!(startup.probe_long_poll_timeout.as_secs()),
                source,
                reload_mode: RuntimeEnvironmentSettingReloadMode::Live,
                dev_only: false,
                unit: Some("seconds".to_owned()),
                updated_at: override_entry.map(|o| o.updated_at),
                updated_by: override_entry.and_then(|o| o.updated_by),
            }
        },
        {
            let override_entry = ov("session_inactivity_timeout_secs");
            let source = if override_entry.is_some() {
                RuntimeEnvironmentSettingSource::Override
            } else if startup.session_inactivity_timeout_secs_from_startup {
                RuntimeEnvironmentSettingSource::Startup
            } else {
                RuntimeEnvironmentSettingSource::Default
            };
            RuntimeEnvironmentSettingEntry {
                key: "session_inactivity_timeout_secs".to_owned(),
                category: RuntimeEnvironmentSettingCategory::Security,
                description: "Idle timeout in seconds before interactive user sessions expire automatically (0 disables idle logoff).".to_owned(),
                value_type: RuntimeEnvironmentSettingValueType::Integer,
                effective_value: serde_json::json!(live.session_inactivity_timeout_secs),
                default_value: serde_json::json!(DEFAULT_SESSION_INACTIVITY_TIMEOUT_SECS),
                startup_value: serde_json::json!(startup.session_inactivity_timeout_secs),
                source,
                reload_mode: RuntimeEnvironmentSettingReloadMode::Live,
                dev_only: false,
                unit: Some("seconds".to_owned()),
                updated_at: override_entry.map(|o| o.updated_at),
                updated_by: override_entry.and_then(|o| o.updated_by),
            }
        },
        {
            let override_entry = ov("session_max_length_hours");
            let source = if override_entry.is_some() {
                RuntimeEnvironmentSettingSource::Override
            } else if startup.session_max_length_hours_from_startup {
                RuntimeEnvironmentSettingSource::Startup
            } else {
                RuntimeEnvironmentSettingSource::Default
            };
            RuntimeEnvironmentSettingEntry {
                key: "session_max_length_hours".to_owned(),
                category: RuntimeEnvironmentSettingCategory::Security,
                description: "Maximum absolute lifetime in hours for newly minted interactive user sessions.".to_owned(),
                value_type: RuntimeEnvironmentSettingValueType::Integer,
                effective_value: serde_json::json!(live.session_max_length_hours),
                default_value: serde_json::json!(DEFAULT_SESSION_MAX_LENGTH_HOURS),
                startup_value: serde_json::json!(startup.session_max_length_hours),
                source,
                reload_mode: RuntimeEnvironmentSettingReloadMode::Live,
                dev_only: false,
                unit: Some("hours".to_owned()),
                updated_at: override_entry.map(|o| o.updated_at),
                updated_by: override_entry.and_then(|o| o.updated_by),
            }
        },
        RuntimeEnvironmentSettingEntry {
            key: "cors_origins".to_owned(),
            category: RuntimeEnvironmentSettingCategory::Security,
            description: "Explicit allowed CORS origins configured at startup via --cors-origin (empty = same-origin only; requires restart to change).".to_owned(),
            value_type: RuntimeEnvironmentSettingValueType::StringList,
            effective_value: serde_json::json!(startup.cors_origins),
            default_value: serde_json::json!([]),
            startup_value: serde_json::json!(startup.cors_origins),
            source: if startup.cors_origins.is_empty() {
                RuntimeEnvironmentSettingSource::Default
            } else {
                RuntimeEnvironmentSettingSource::Startup
            },
            reload_mode: RuntimeEnvironmentSettingReloadMode::RestartOnly,
            dev_only: false,
            unit: None,
            updated_at: None,
            updated_by: None,
        },
        RuntimeEnvironmentSettingEntry {
            key: "bind".to_owned(),
            category: RuntimeEnvironmentSettingCategory::Network,
            description: "Socket address bound by the HTTP API server listener (--bind; requires restart to change).".to_owned(),
            value_type: RuntimeEnvironmentSettingValueType::String,
            effective_value: serde_json::json!(startup.bind),
            default_value: serde_json::json!("127.0.0.1:8080"),
            startup_value: serde_json::json!(startup.bind),
            source: if startup.bind_from_startup || startup.bind != "127.0.0.1:8080" {
                RuntimeEnvironmentSettingSource::Startup
            } else {
                RuntimeEnvironmentSettingSource::Default
            },
            reload_mode: RuntimeEnvironmentSettingReloadMode::RestartOnly,
            dev_only: false,
            unit: None,
            updated_at: None,
            updated_by: None,
        },
        RuntimeEnvironmentSettingEntry {
            key: "allowed_backup_dir".to_owned(),
            category: RuntimeEnvironmentSettingCategory::Security,
            description: "Allowed directory prefix for absolute local mssql-bak connection paths (--allowed-backup-dir; requires restart to change).".to_owned(),
            value_type: RuntimeEnvironmentSettingValueType::String,
            effective_value: serde_json::json!(startup.allowed_backup_dir),
            default_value: serde_json::Value::Null,
            startup_value: serde_json::json!(startup.allowed_backup_dir),
            source: if startup.allowed_backup_dir.is_some() {
                RuntimeEnvironmentSettingSource::Startup
            } else {
                RuntimeEnvironmentSettingSource::Default
            },
            reload_mode: RuntimeEnvironmentSettingReloadMode::RestartOnly,
            dev_only: false,
            unit: None,
            updated_at: None,
            updated_by: None,
        },
        RuntimeEnvironmentSettingEntry {
            key: "request_timeout".to_owned(),
            category: RuntimeEnvironmentSettingCategory::Network,
            description: "End-to-end HTTP request timeout in seconds enforced by router middleware (requires restart to change).".to_owned(),
            value_type: RuntimeEnvironmentSettingValueType::Integer,
            effective_value: serde_json::json!(startup.request_timeout_secs),
            default_value: serde_json::json!(DEFAULT_HTTP_REQUEST_TIMEOUT.as_secs()),
            startup_value: serde_json::json!(startup.request_timeout_secs),
            source: if startup.request_timeout_secs != DEFAULT_HTTP_REQUEST_TIMEOUT.as_secs() {
                RuntimeEnvironmentSettingSource::Startup
            } else {
                RuntimeEnvironmentSettingSource::Default
            },
            reload_mode: RuntimeEnvironmentSettingReloadMode::RestartOnly,
            dev_only: false,
            unit: Some("seconds".to_owned()),
            updated_at: None,
            updated_by: None,
        },
        RuntimeEnvironmentSettingEntry {
            key: "login_request_timeout".to_owned(),
            category: RuntimeEnvironmentSettingCategory::Security,
            description: "End-to-end request timeout in seconds enforced on login and PQC challenge routes (requires restart to change).".to_owned(),
            value_type: RuntimeEnvironmentSettingValueType::Integer,
            effective_value: serde_json::json!(startup.login_request_timeout_secs),
            default_value: serde_json::json!(DEFAULT_LOGIN_REQUEST_TIMEOUT.as_secs()),
            startup_value: serde_json::json!(startup.login_request_timeout_secs),
            source: if startup.login_request_timeout_secs
                != DEFAULT_LOGIN_REQUEST_TIMEOUT.as_secs()
            {
                RuntimeEnvironmentSettingSource::Startup
            } else {
                RuntimeEnvironmentSettingSource::Default
            },
            reload_mode: RuntimeEnvironmentSettingReloadMode::RestartOnly,
            dev_only: false,
            unit: Some("seconds".to_owned()),
            updated_at: None,
            updated_by: None,
        },
    ]
}

enum ValidatedRuntimeSettingValue {
    PublicUrl(String),
    ProbeAllowPrivateNetworks(bool),
    ProbeAllowLoopback(bool),
    AuditExportMaxBytes(usize),
    UsageExportMaxBytes(usize),
    ProbeLongPollTimeoutSecs(u64),
    SessionInactivityTimeoutSecs(u64),
    SessionMaxLengthHours(u64),
}

impl ValidatedRuntimeSettingValue {
    fn to_json(&self) -> serde_json::Value {
        match self {
            Self::PublicUrl(v) => serde_json::json!(v),
            Self::ProbeAllowPrivateNetworks(v) | Self::ProbeAllowLoopback(v) => {
                serde_json::json!(v)
            }
            Self::AuditExportMaxBytes(v) | Self::UsageExportMaxBytes(v) => serde_json::json!(v),
            Self::ProbeLongPollTimeoutSecs(v)
            | Self::SessionInactivityTimeoutSecs(v)
            | Self::SessionMaxLengthHours(v) => serde_json::json!(v),
        }
    }

    fn apply_to(&self, live: &mut RuntimeEnvironmentSettings) {
        match self {
            Self::PublicUrl(v) => live.public_url = Some(v.clone()),
            Self::ProbeAllowPrivateNetworks(v) => live.probe_allow_private_networks = *v,
            Self::ProbeAllowLoopback(v) => live.probe_allow_loopback = *v,
            Self::AuditExportMaxBytes(v) => live.audit_export_max_bytes = *v,
            Self::UsageExportMaxBytes(v) => live.usage_export_max_bytes = *v,
            Self::ProbeLongPollTimeoutSecs(v) => {
                live.probe_long_poll_timeout = Duration::from_secs(*v);
            }
            Self::SessionInactivityTimeoutSecs(v) => live.session_inactivity_timeout_secs = *v,
            Self::SessionMaxLengthHours(v) => live.session_max_length_hours = *v,
        }
    }
}

fn validate_live_runtime_setting_update(
    key: &str,
    value: &serde_json::Value,
) -> Result<ValidatedRuntimeSettingValue> {
    match key {
        "public_url" => {
            let raw = value.as_str().ok_or_else(|| {
                ServerError::BadRequest(
                    "public_url must be a string containing an http:// or https:// origin (use DELETE to clear)".to_owned(),
                )
            })?;
            let normalized = normalize_console_origin(raw).ok_or_else(|| {
                ServerError::BadRequest(
                    "invalid public_url: expected an http:// or https:// origin without path, query, fragment, trailing slash, userinfo, whitespace, or control characters (e.g. https://console.example.com)".to_owned(),
                )
            })?;
            Ok(ValidatedRuntimeSettingValue::PublicUrl(normalized))
        }
        "probe_allow_private_networks" => {
            let enabled = value.as_bool().ok_or_else(|| {
                ServerError::BadRequest(
                    "probe_allow_private_networks must be a JSON boolean (true or false)"
                        .to_owned(),
                )
            })?;
            Ok(ValidatedRuntimeSettingValue::ProbeAllowPrivateNetworks(
                enabled,
            ))
        }
        "probe_allow_loopback" => {
            let enabled = value.as_bool().ok_or_else(|| {
                ServerError::BadRequest(
                    "probe_allow_loopback must be a JSON boolean (true or false)".to_owned(),
                )
            })?;
            Ok(ValidatedRuntimeSettingValue::ProbeAllowLoopback(enabled))
        }
        "audit_export_max_bytes" => {
            let raw = value.as_u64().ok_or_else(|| {
                ServerError::BadRequest(format!(
                    "audit_export_max_bytes must be a positive integer between 1 and {MAX_RUNTIME_EXPORT_MAX_BYTES}"
                ))
            })?;
            let parsed = usize::try_from(raw)
                .ok()
                .filter(|&n| (1..=MAX_RUNTIME_EXPORT_MAX_BYTES).contains(&n))
                .ok_or_else(|| {
                    ServerError::BadRequest(format!(
                        "audit_export_max_bytes must be between 1 and {MAX_RUNTIME_EXPORT_MAX_BYTES} bytes"
                    ))
                })?;
            Ok(ValidatedRuntimeSettingValue::AuditExportMaxBytes(parsed))
        }
        "usage_export_max_bytes" => {
            let raw = value.as_u64().ok_or_else(|| {
                ServerError::BadRequest(format!(
                    "usage_export_max_bytes must be a positive integer between 1 and {MAX_RUNTIME_EXPORT_MAX_BYTES}"
                ))
            })?;
            let parsed = usize::try_from(raw)
                .ok()
                .filter(|&n| (1..=MAX_RUNTIME_EXPORT_MAX_BYTES).contains(&n))
                .ok_or_else(|| {
                    ServerError::BadRequest(format!(
                        "usage_export_max_bytes must be between 1 and {MAX_RUNTIME_EXPORT_MAX_BYTES} bytes"
                    ))
                })?;
            Ok(ValidatedRuntimeSettingValue::UsageExportMaxBytes(parsed))
        }
        "probe_long_poll_timeout_secs" => {
            let secs = value
                .as_u64()
                .filter(|&n| (1..=MAX_RUNTIME_PROBE_LONG_POLL_TIMEOUT_SECS).contains(&n))
                .ok_or_else(|| {
                    ServerError::BadRequest(format!(
                        "probe_long_poll_timeout_secs must be an integer between 1 and {MAX_RUNTIME_PROBE_LONG_POLL_TIMEOUT_SECS} seconds"
                    ))
                })?;
            Ok(ValidatedRuntimeSettingValue::ProbeLongPollTimeoutSecs(secs))
        }
        "session_inactivity_timeout_secs" => {
            let secs = value
                .as_u64()
                .filter(|&n| n <= MAX_SESSION_INACTIVITY_TIMEOUT_SECS)
                .ok_or_else(|| {
                    ServerError::BadRequest(format!(
                        "session_inactivity_timeout_secs must be an integer between 0 and {MAX_SESSION_INACTIVITY_TIMEOUT_SECS} seconds (0 disables idle logoff)"
                    ))
                })?;
            Ok(ValidatedRuntimeSettingValue::SessionInactivityTimeoutSecs(
                secs,
            ))
        }
        "session_max_length_hours" => {
            let hours = value
                .as_u64()
                .filter(|&n| (1..=MAX_SESSION_MAX_LENGTH_HOURS).contains(&n))
                .ok_or_else(|| {
                    ServerError::BadRequest(format!(
                        "session_max_length_hours must be an integer between 1 and {MAX_SESSION_MAX_LENGTH_HOURS} hours"
                    ))
                })?;
            Ok(ValidatedRuntimeSettingValue::SessionMaxLengthHours(hours))
        }
        "bind"
        | "cors_origins"
        | "allowed_backup_dir"
        | "request_timeout"
        | "login_request_timeout" => Err(ServerError::BadRequest(format!(
            "setting `{key}` is restart-only and cannot be modified at runtime"
        ))),
        _ => Err(ServerError::NotFound {
            resource: "runtime_setting",
            id: key.to_owned(),
        }),
    }
}

fn ensure_live_setting_key(key: &str) -> Result<()> {
    match key {
        "public_url"
        | "probe_allow_private_networks"
        | "probe_allow_loopback"
        | "audit_export_max_bytes"
        | "usage_export_max_bytes"
        | "probe_long_poll_timeout_secs"
        | "session_inactivity_timeout_secs"
        | "session_max_length_hours" => Ok(()),
        k if KNOWN_RUNTIME_SETTING_KEYS.contains(&k) => Err(ServerError::BadRequest(format!(
            "setting `{key}` is restart-only and cannot be reset at runtime"
        ))),
        _ => Err(ServerError::NotFound {
            resource: "runtime_setting",
            id: key.to_owned(),
        }),
    }
}

fn restore_live_setting_from_startup(
    key: &str,
    startup: &RuntimeEnvironmentStartupConfig,
    live: &mut RuntimeEnvironmentSettings,
) {
    match key {
        "public_url" => live.public_url = startup.public_url.clone(),
        "probe_allow_private_networks" => {
            live.probe_allow_private_networks = startup.probe_allow_private_networks;
        }
        "probe_allow_loopback" => live.probe_allow_loopback = startup.probe_allow_loopback,
        "audit_export_max_bytes" => live.audit_export_max_bytes = startup.audit_export_max_bytes,
        "usage_export_max_bytes" => live.usage_export_max_bytes = startup.usage_export_max_bytes,
        "probe_long_poll_timeout_secs" => {
            live.probe_long_poll_timeout = startup.probe_long_poll_timeout;
        }
        "session_inactivity_timeout_secs" => {
            live.session_inactivity_timeout_secs = startup.session_inactivity_timeout_secs;
        }
        "session_max_length_hours" => {
            live.session_max_length_hours = startup.session_max_length_hours;
        }
        _ => {}
    }
}

async fn list_system_settings(
    user: AuthUser,
    State(state): State<AppState>,
) -> Result<Json<RuntimeEnvironmentSettingsResponse>> {
    user.require_platform_admin()?;
    user.require_permission(Permission::SystemSettingsManage)?;
    let overrides = state.store.list_runtime_setting_overrides().await?;
    let live = state.runtime_settings_snapshot();
    let settings = build_runtime_settings_entries(&state.startup_settings, &live, &overrides);
    Ok(Json(RuntimeEnvironmentSettingsResponse { settings }))
}

async fn update_system_setting(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(key): ApiPath<String>,
    ApiJson(req): ApiJson<UpdateRuntimeEnvironmentSettingRequest>,
) -> Result<Json<RuntimeEnvironmentSettingEntry>> {
    user.require_platform_admin()?;
    user.require_permission(Permission::SystemSettingsManage)?;
    let validated = validate_live_runtime_setting_update(&key, &req.value)?;
    if matches!(
        validated,
        ValidatedRuntimeSettingValue::ProbeAllowLoopback(true)
    ) && !state.startup_settings.probe_allow_loopback
    {
        return Err(ServerError::Forbidden(
            "probe_allow_loopback is dev-only and cannot be enabled live unless --probe-allow-loopback was set at startup"
                .to_owned(),
        ));
    }
    let canonical_value = validated.to_json();
    let (overrides, live) = {
        let _guard = state.runtime_settings_write_lock.lock().await;
        let _record = state
            .store
            .upsert_runtime_setting_override(&user, &key, canonical_value)
            .await?;
        let snapshot = {
            let mut live = state
                .runtime_settings
                .write()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            validated.apply_to(&mut live);
            live.clone()
        };
        let overrides = state.store.list_runtime_setting_overrides().await?;
        (overrides, snapshot)
    };
    let entry = build_runtime_settings_entries(&state.startup_settings, &live, &overrides)
        .into_iter()
        .find(|e| e.key == key)
        .ok_or_else(|| ServerError::NotFound {
            resource: "runtime_setting",
            id: key.clone(),
        })?;
    Ok(Json(entry))
}

async fn reset_system_setting(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(key): ApiPath<String>,
) -> Result<Json<RuntimeEnvironmentSettingEntry>> {
    user.require_platform_admin()?;
    user.require_permission(Permission::SystemSettingsManage)?;
    ensure_live_setting_key(&key)?;
    let (overrides, live) = {
        let _guard = state.runtime_settings_write_lock.lock().await;
        let _had_override = state
            .store
            .delete_runtime_setting_override(&user, &key)
            .await?;
        let snapshot = {
            let mut live = state
                .runtime_settings
                .write()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            restore_live_setting_from_startup(&key, &state.startup_settings, &mut live);
            live.clone()
        };
        let overrides = state.store.list_runtime_setting_overrides().await?;
        (overrides, snapshot)
    };
    let entry = build_runtime_settings_entries(&state.startup_settings, &live, &overrides)
        .into_iter()
        .find(|e| e.key == key)
        .ok_or_else(|| ServerError::NotFound {
            resource: "runtime_setting",
            id: key.clone(),
        })?;
    Ok(Json(entry))
}

async fn record_worker_heartbeat_and_publish(
    state: &AppState,
    worker_id: &str,
    activity_kind: WorkerActivityKind,
    active_job_id: Option<String>,
    now: Timestamp,
) -> Result<()> {
    record_worker_heartbeat_with_telemetry_and_publish(
        state,
        worker_id,
        activity_kind,
        active_job_id,
        WorkerMemoryTelemetry::default(),
        now,
    )
    .await
}

async fn record_worker_heartbeat_with_telemetry_and_publish(
    state: &AppState,
    worker_id: &str,
    activity_kind: WorkerActivityKind,
    active_job_id: Option<String>,
    memory_telemetry: WorkerMemoryTelemetry,
    now: Timestamp,
) -> Result<()> {
    record_worker_heartbeat_with_telemetry_and_zone_and_publish(
        state,
        worker_id,
        activity_kind,
        active_job_id,
        memory_telemetry,
        None,
        now,
    )
    .await
}

async fn record_worker_heartbeat_with_telemetry_and_zone_and_publish(
    state: &AppState,
    worker_id: &str,
    activity_kind: WorkerActivityKind,
    active_job_id: Option<String>,
    memory_telemetry: WorkerMemoryTelemetry,
    reported_zone: Option<Option<String>>,
    now: Timestamp,
) -> Result<()> {
    if let Some(transition) = state
        .store
        .record_worker_activity_with_telemetry_and_zone(
            worker_id,
            activity_kind,
            active_job_id,
            memory_telemetry,
            reported_zone,
            now,
        )
        .await?
    {
        publish_worker_fleet_transition(&state.events, &transition);
    }
    Ok(())
}

async fn get_openapi() -> Result<impl IntoResponse> {
    let bytes = openapi_json_bytes().map_err(ServerError::Internal)?;
    Ok((
        StatusCode::OK,
        [(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/json"),
        )],
        bytes,
    ))
}

async fn get_pqc_keys(State(state): State<AppState>) -> Result<Json<PqcPublicKeysResponse>> {
    Ok(Json(state.store.pqc_public_keys().await?))
}

async fn issue_pqc_challenge(
    State(state): State<AppState>,
    _body: axum::body::Bytes,
) -> Result<Json<PqcChallengeResponse>> {
    let Ok(_permit) = Arc::clone(&state.pqc_challenge_semaphore).try_acquire_owned() else {
        return Err(ServerError::TooManyRequests(
            "PQC challenge concurrency limit exceeded; retry shortly".to_owned(),
        ));
    };
    Ok(Json(state.store.issue_pqc_challenge().await?))
}

async fn rotate_pqc_keys(
    user: AuthUser,
    State(state): State<AppState>,
    ApiJson(req): ApiJson<RotatePqcKeysRequest>,
) -> Result<Json<PqcPublicKeysResponse>> {
    user.require_platform_admin()?;
    user.require_permission(Permission::KeysManage)?;
    let updated = state.store.rotate_pqc_keys(&user, req).await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::PqcKeysRotated,
        "pqc_key",
        updated.credential_kem.key_id.clone(),
        None,
        format!(
            "{} rotated NIST PQC keys (KEM {}, Audit {})",
            user.profile.username, updated.credential_kem.key_id, updated.audit_signing.key_id
        ),
        None,
        EventSeverity::Warning,
    );
    Ok(Json(updated))
}

struct OptionalConnectInfo(Option<SocketAddr>);

impl<S: Send + Sync> FromRequestParts<S> for OptionalConnectInfo {
    type Rejection = std::convert::Infallible;

    async fn from_request_parts(
        parts: &mut Parts,
        _state: &S,
    ) -> std::result::Result<Self, Self::Rejection> {
        Ok(Self(
            parts
                .extensions
                .get::<ConnectInfo<SocketAddr>>()
                .map(|ci| ci.0),
        ))
    }
}

fn extract_session_client_metadata(
    headers: &HeaderMap,
    connect_info: Option<SocketAddr>,
) -> SessionClientMetadata {
    let user_agent = headers
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    let client_ip = connect_info.map(|addr| addr.ip().to_string()).or_else(|| {
        headers
            .get("x-forwarded-for")
            .or_else(|| headers.get("x-real-ip"))
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned)
    });
    SessionClientMetadata {
        user_agent,
        client_ip,
    }
}

fn extract_bearer_token_hash(headers: &HeaderMap) -> Result<[u8; 32]> {
    let raw_token = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .ok_or_else(|| {
            ServerError::Unauthorized("missing Authorization Bearer header".to_owned())
        })?;
    Ok(hash_bearer_token(&secret_string(raw_token)))
}

async fn login(
    State(state): State<AppState>,
    headers: HeaderMap,
    OptionalConnectInfo(connect_info): OptionalConnectInfo,
    ApiJson(req): ApiJson<LoginRequest>,
) -> Result<Json<LoginResponse>> {
    let Ok(_permit) = Arc::clone(&state.login_semaphore).try_acquire_owned() else {
        return Err(ServerError::TooManyRequests(
            "login concurrency limit exceeded; retry shortly".to_owned(),
        ));
    };
    if state
        .oidc
        .as_ref()
        .is_some_and(|oidc| oidc.config.require_sso_auth)
        && !state
            .store
            .is_service_account_username(&req.username)
            .await?
    {
        return Err(ServerError::Forbidden(
            "local password sign-in is disabled; sign in with corporate SSO".to_owned(),
        ));
    }
    let aad = format!("auth.login:{}", req.username);
    let (password, pqc_transport) = resolve_credential_password(
        &state,
        &aad,
        req.pqc_encrypted_password.as_ref(),
        req.password.as_deref(),
    )
    .await?;

    let authenticated = state
        .store
        .authenticate_password(&req.username, password)
        .await?;
    let ttl_hours = i64::try_from(state.runtime_settings_snapshot().session_max_length_hours)
        .unwrap_or(i64::try_from(DEFAULT_SESSION_MAX_LENGTH_HOURS).unwrap_or(12));
    let expires_at = Timestamp::now() + SignedDuration::from_hours(ttl_hours);
    let session_meta = extract_session_client_metadata(&headers, connect_info);
    let token = state
        .store
        .mint_pqc_session_token_with_metadata(authenticated.id, "session", expires_at, session_meta)
        .await?;

    let user =
        resolve_user_profile_for_workspace(state.store.as_ref(), authenticated.id, None).await?;
    let primary_role = AuthUser::interactive(user.clone()).primary_role_label();
    state
        .store
        .append_audit(AuditEvent {
            actor_id: Some(user.id),
            actor_role: primary_role,
            action: "auth.login".to_owned(),
            resource_kind: "user".to_owned(),
            resource_id: user.id.to_string(),
            metadata: json!({
                "username": user.username,
                "transport_crypto": pqc_transport,
                "token_signature_algorithm": PQC_SIG_ALGORITHM
            }),
            ..Default::default()
        })
        .await?;

    Ok(Json(LoginResponse {
        access_token: token.expose_secret().as_str().to_owned(),
        token_type: "Bearer".to_owned(),
        expires_at,
        pqc_transport: pqc_transport.to_owned(),
        token_signature_algorithm: PQC_SIG_ALGORITHM.to_owned(),
        user,
    }))
}

#[derive(Debug, Deserialize)]
struct OidcAuthorizeQuery {
    #[serde(default)]
    return_to: Option<String>,
}

#[derive(Debug, Deserialize)]
struct OidcCallbackQuery {
    #[serde(default)]
    code: Option<String>,
    #[serde(default)]
    state: Option<String>,
    #[serde(default)]
    error: Option<String>,
    #[serde(default)]
    error_description: Option<String>,
}

async fn get_oidc_status(State(state): State<AppState>) -> Json<OidcStatusResponse> {
    match state.oidc.as_ref() {
        Some(oidc) => Json(oidc.config.status_response()),
        None => Json(OidcStatusResponse::default()),
    }
}

async fn get_oidc_admin_config(
    user: AuthUser,
    State(state): State<AppState>,
) -> Result<Json<OidcAdminConfigResponse>> {
    user.require_platform_admin()?;
    user.require_permission(Permission::UsersManage)?;
    match state.oidc.as_ref() {
        Some(oidc) => Ok(Json(oidc.config.admin_config_response())),
        None => Ok(Json(OidcAdminConfigResponse::default())),
    }
}

fn build_oidc_error_redirect(
    public_url: Option<&str>,
    error_code: OidcErrorCode,
    return_to: Option<&str>,
    clear_cookie: Option<&str>,
) -> Response {
    let base = public_url.unwrap_or("").trim_end_matches('/');
    let mut callback_url = format!("{base}/auth/oidc/callback");
    if let Ok(mut serializer) = reqwest::Url::parse("https://placeholder.invalid") {
        {
            let mut pairs = serializer.query_pairs_mut();
            pairs.append_pair("error_code", error_code.as_str());
            if let Some(safe_return_to) = sanitize_return_to(return_to) {
                pairs.append_pair("return_to", &safe_return_to);
            }
        }
        if let Some(q) = serializer.query() {
            callback_url.push('?');
            callback_url.push_str(q);
        }
    } else {
        callback_url.push_str("?error_code=");
        callback_url.push_str(error_code.as_str());
    }

    let location = HeaderValue::from_str(&callback_url).unwrap_or_else(|_| {
        HeaderValue::from_static("/auth/oidc/callback?error_code=provider_error")
    });

    let mut resp = StatusCode::FOUND.into_response();
    resp.headers_mut().insert(header::LOCATION, location);
    if let Some(cookie_header) = clear_cookie
        && let Ok(val) = HeaderValue::from_str(cookie_header)
    {
        resp.headers_mut().insert(header::SET_COOKIE, val);
    }
    resp.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    resp
}

fn classify_idp_error(idp_error: &str) -> OidcErrorCode {
    if idp_error.trim().eq_ignore_ascii_case("access_denied") {
        OidcErrorCode::ConsentCanceled
    } else {
        OidcErrorCode::ProviderError
    }
}

fn classify_authorize_error(err: &ServerError) -> OidcErrorCode {
    match err {
        ServerError::TooManyRequests(_) => OidcErrorCode::RateLimited,
        _ => OidcErrorCode::ProviderError,
    }
}

fn classify_upsert_error(err: &ServerError) -> OidcErrorCode {
    match err {
        ServerError::Unauthorized(msg) if msg.contains("deactivated") => {
            OidcErrorCode::AccountDisabled
        }
        ServerError::Unauthorized(msg) if msg.contains("no IdP groups matched") => {
            OidcErrorCode::RoleMappingMissing
        }
        ServerError::TooManyRequests(_) => OidcErrorCode::RateLimited,
        _ => OidcErrorCode::ProviderError,
    }
}

async fn oidc_authorize(
    State(state): State<AppState>,
    query: Result<ApiQuery<OidcAuthorizeQuery>>,
) -> Response {
    let live_public_url = state.runtime_settings_snapshot().public_url;
    let effective_public_url = live_public_url.as_deref().or(state.public_url.as_deref());
    let return_to = query
        .ok()
        .and_then(|ApiQuery(q)| sanitize_return_to(q.return_to.as_deref()));
    let Some(oidc) = state.oidc.as_ref() else {
        return build_oidc_error_redirect(
            effective_public_url,
            OidcErrorCode::SsoDisabled,
            return_to.as_deref(),
            None,
        );
    };

    let redirect = match oidc.begin_authorize(return_to.as_deref()).await {
        Ok(r) => r,
        Err(err) => {
            let code = classify_authorize_error(&err);
            append_oidc_rejected_audit(&state, &oidc.config.issuer_url, &err.to_string(), None)
                .await;
            return build_oidc_error_redirect(
                effective_public_url,
                code,
                return_to.as_deref(),
                None,
            );
        }
    };

    let (Ok(location), Ok(set_cookie)) = (
        HeaderValue::from_str(&redirect.authorize_url),
        HeaderValue::from_str(&redirect.set_cookie_header),
    ) else {
        append_oidc_rejected_audit(
            &state,
            &oidc.config.issuer_url,
            "invalid OIDC authorize redirect or cookie header",
            None,
        )
        .await;
        return build_oidc_error_redirect(
            effective_public_url,
            OidcErrorCode::ProviderError,
            return_to.as_deref(),
            None,
        );
    };

    let mut resp = StatusCode::FOUND.into_response();
    resp.headers_mut().insert(header::LOCATION, location);
    resp.headers_mut().insert(header::SET_COOKIE, set_cookie);
    resp.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    resp
}

async fn append_oidc_rejected_audit(
    state: &AppState,
    issuer: &str,
    reason: &str,
    subject: Option<&str>,
) {
    let mut metadata = json!({
        "outcome": "rejected",
        "issuer": issuer,
        "reason": reason,
    });
    if let Some(sub) = subject
        && let Some(obj) = metadata.as_object_mut()
    {
        obj.insert("sub".to_owned(), json!(sub));
    }
    let _ = state
        .store
        .append_audit(AuditEvent {
            actor_id: None,
            actor_role: "anonymous".to_owned(),
            action: "auth.oidc.login".to_owned(),
            resource_kind: "user".to_owned(),
            resource_id: subject.unwrap_or("oidc").to_owned(),
            metadata,
            ..Default::default()
        })
        .await;
}

fn should_use_secure_oidc_cookie(public_url: Option<&str>, headers: &HeaderMap) -> bool {
    if let Some(url) = public_url {
        return !url
            .get(..7)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("http://"));
    }
    if let Some(proto) = headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
        .and_then(|raw| raw.split(',').next())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return !proto.eq_ignore_ascii_case("http");
    }
    true
}

async fn oidc_callback(
    State(state): State<AppState>,
    headers: HeaderMap,
    OptionalConnectInfo(connect_info): OptionalConnectInfo,
    query: Result<ApiQuery<OidcCallbackQuery>>,
) -> Response {
    let live_public_url = state.runtime_settings_snapshot().public_url;
    let effective_public_url = live_public_url.as_deref().or(state.public_url.as_deref());
    let Some(oidc) = state.oidc.as_ref() else {
        let secure = should_use_secure_oidc_cookie(effective_public_url, &headers);
        let clear_cookie = clear_tx_cookie_header_for_secure(secure);
        return build_oidc_error_redirect(
            effective_public_url,
            OidcErrorCode::SsoDisabled,
            None,
            Some(&clear_cookie),
        );
    };
    let clear_cookie = oidc.clear_tx_cookie_header();

    let ApiQuery(query) = match query {
        Ok(q) => q,
        Err(err) => {
            append_oidc_rejected_audit(&state, &oidc.config.issuer_url, &err.to_string(), None)
                .await;
            return build_oidc_error_redirect(
                effective_public_url,
                OidcErrorCode::ProviderError,
                None,
                Some(&clear_cookie),
            );
        }
    };

    let tx_cookie = headers
        .get(header::COOKIE)
        .and_then(|v| v.to_str().ok())
        .and_then(|raw| extract_cookie_value(raw, OIDC_TX_COOKIE_NAME));

    if let Some(idp_error) = query.error.as_deref() {
        let detail = query
            .error_description
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .map_or_else(
                || format!("identity provider rejected sign-in ({idp_error})"),
                |desc| format!("identity provider rejected sign-in ({idp_error}: {desc})"),
            );
        let return_to = oidc.take_return_to_for_error(query.state.as_deref(), tx_cookie);
        append_oidc_rejected_audit(&state, &oidc.config.issuer_url, &detail, None).await;
        return build_oidc_error_redirect(
            effective_public_url,
            classify_idp_error(idp_error),
            return_to.as_deref(),
            Some(&clear_cookie),
        );
    }

    let code = query.code.as_deref().unwrap_or("");
    let state_param = query.state.as_deref().unwrap_or("");

    let verified = match oidc.verify_callback(code, state_param, tx_cookie).await {
        Ok(v) => v,
        Err(failure) => {
            append_oidc_rejected_audit(&state, &oidc.config.issuer_url, &failure.detail, None)
                .await;
            return build_oidc_error_redirect(
                effective_public_url,
                failure.code,
                failure.return_to.as_deref(),
                Some(&clear_cookie),
            );
        }
    };

    let user = match state
        .store
        .upsert_oidc_user(verified.user_upsert.clone())
        .await
    {
        Ok(u) => u,
        Err(err) => {
            let err_code = classify_upsert_error(&err);
            append_oidc_rejected_audit(
                &state,
                &oidc.config.issuer_url,
                &err.to_string(),
                Some(&verified.user_upsert.subject),
            )
            .await;
            return build_oidc_error_redirect(
                effective_public_url,
                err_code,
                verified.return_to.as_deref(),
                Some(&clear_cookie),
            );
        }
    };

    let has_runtime_max_length_override = match state.store.list_runtime_setting_overrides().await {
        Ok(overrides) => overrides.contains_key("session_max_length_hours"),
        Err(err) => {
            append_oidc_rejected_audit(
                &state,
                &oidc.config.issuer_url,
                &err.to_string(),
                Some(&verified.user_upsert.subject),
            )
            .await;
            return build_oidc_error_redirect(
                effective_public_url,
                OidcErrorCode::ProviderError,
                verified.return_to.as_deref(),
                Some(&clear_cookie),
            );
        }
    };
    let effective_ttl_hours = if has_runtime_max_length_override {
        state.runtime_settings_snapshot().session_max_length_hours
    } else {
        oidc.config.session_ttl_hours
    };
    let ttl_hours = i64::try_from(effective_ttl_hours).unwrap_or(8);
    let expires_at = Timestamp::now()
        .checked_add(SignedDuration::from_hours(ttl_hours))
        .unwrap_or(Timestamp::MAX);
    let session_meta = extract_session_client_metadata(&headers, connect_info);
    let token = match state
        .store
        .mint_pqc_session_token_with_metadata(user.id, "oidc_session", expires_at, session_meta)
        .await
    {
        Ok(t) => t,
        Err(err) => {
            append_oidc_rejected_audit(
                &state,
                &oidc.config.issuer_url,
                &err.to_string(),
                Some(&verified.user_upsert.subject),
            )
            .await;
            return build_oidc_error_redirect(
                effective_public_url,
                classify_authorize_error(&err),
                verified.return_to.as_deref(),
                Some(&clear_cookie),
            );
        }
    };
    let token_hash = hash_bearer_token(&token);
    let rollback_actor = AuthUser::interactive(user.clone());

    let refreshed_user =
        match resolve_user_profile_for_workspace(state.store.as_ref(), user.id, None).await {
            Ok(u) => u,
            Err(err) => {
                let _ = state
                    .store
                    .logout_session(&rollback_actor, &token_hash)
                    .await;
                append_oidc_rejected_audit(
                    &state,
                    &oidc.config.issuer_url,
                    &err.to_string(),
                    Some(&verified.user_upsert.subject),
                )
                .await;
                return build_oidc_error_redirect(
                    effective_public_url,
                    OidcErrorCode::ProviderError,
                    verified.return_to.as_deref(),
                    Some(&clear_cookie),
                );
            }
        };
    let primary_role = AuthUser::interactive(refreshed_user.clone()).primary_role_label();
    if let Err(err) = state
        .store
        .append_audit(AuditEvent {
            actor_id: Some(refreshed_user.id),
            actor_role: primary_role,
            action: "auth.oidc.login".to_owned(),
            resource_kind: "user".to_owned(),
            resource_id: refreshed_user.id.to_string(),
            metadata: json!({
                "outcome": "success",
                "issuer": verified.user_upsert.issuer,
                "sub": verified.user_upsert.subject,
                "username": refreshed_user.username,
                "groups": verified.groups,
                "roles": refreshed_user.roles,
                "token_signature_algorithm": PQC_SIG_ALGORITHM,
            }),
            ..Default::default()
        })
        .await
    {
        let _ = state
            .store
            .logout_session(&rollback_actor, &token_hash)
            .await;
        append_oidc_rejected_audit(
            &state,
            &oidc.config.issuer_url,
            &err.to_string(),
            Some(&verified.user_upsert.subject),
        )
        .await;
        return build_oidc_error_redirect(
            effective_public_url,
            OidcErrorCode::ProviderError,
            verified.return_to.as_deref(),
            Some(&clear_cookie),
        );
    }

    let login_response = LoginResponse {
        access_token: token.expose_secret().as_str().to_owned(),
        token_type: "Bearer".to_owned(),
        expires_at,
        pqc_transport: "oidc-pkce-s256".to_owned(),
        token_signature_algorithm: PQC_SIG_ALGORITHM.to_owned(),
        user: refreshed_user,
    };

    let exchange_code = match oidc.store_exchange_code(login_response) {
        Ok(c) => c,
        Err(err) => {
            let _ = state
                .store
                .logout_session(&rollback_actor, &token_hash)
                .await;
            append_oidc_rejected_audit(
                &state,
                &oidc.config.issuer_url,
                &err.to_string(),
                Some(&verified.user_upsert.subject),
            )
            .await;
            return build_oidc_error_redirect(
                effective_public_url,
                classify_authorize_error(&err),
                verified.return_to.as_deref(),
                Some(&clear_cookie),
            );
        }
    };
    let mut callback_url = format!(
        "{}/auth/oidc/callback",
        effective_public_url.unwrap_or("").trim_end_matches('/')
    );
    if let Ok(mut serializer) = reqwest::Url::parse("https://placeholder.invalid") {
        {
            let mut pairs = serializer.query_pairs_mut();
            pairs.append_pair("code", &exchange_code);
            if let Some(ref return_to) = verified.return_to {
                pairs.append_pair("return_to", return_to);
            }
        }
        if let Some(q) = serializer.query() {
            callback_url.push('?');
            callback_url.push_str(q);
        }
    }

    let (Ok(location), Ok(clear_cookie_header)) = (
        HeaderValue::from_str(&callback_url),
        HeaderValue::from_str(&clear_cookie),
    ) else {
        let _ = oidc.consume_exchange_code(&exchange_code);
        let _ = state
            .store
            .logout_session(&rollback_actor, &token_hash)
            .await;
        append_oidc_rejected_audit(
            &state,
            &oidc.config.issuer_url,
            "invalid OIDC callback redirect URL or clear-cookie header",
            Some(&verified.user_upsert.subject),
        )
        .await;
        return build_oidc_error_redirect(
            effective_public_url,
            OidcErrorCode::ProviderError,
            verified.return_to.as_deref(),
            Some(&clear_cookie),
        );
    };

    let mut resp = StatusCode::FOUND.into_response();
    resp.headers_mut().insert(header::LOCATION, location);
    resp.headers_mut()
        .insert(header::SET_COOKIE, clear_cookie_header);
    resp.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    resp
}

async fn oidc_exchange(
    State(state): State<AppState>,
    ApiJson(req): ApiJson<OidcExchangeRequest>,
) -> Result<Json<LoginResponse>> {
    let oidc = state.oidc.as_ref().ok_or_else(|| ServerError::NotFound {
        resource: "oidc",
        id: "sso".to_owned(),
    })?;
    let response = oidc.consume_exchange_code(&req.code)?;
    Ok(Json(response))
}

async fn get_me(user: AuthUser) -> Json<UserProfile> {
    Json(user.profile)
}

async fn list_api_tokens(
    user: AuthUser,
    State(state): State<AppState>,
) -> Result<Json<Vec<ApiTokenSummary>>> {
    user.require_interactive_session()?;
    Ok(Json(state.store.list_personal_api_tokens(user.id()).await?))
}

async fn create_api_token(
    user: AuthUser,
    State(state): State<AppState>,
    ApiJson(req): ApiJson<CreateApiTokenRequest>,
) -> Result<(StatusCode, Json<CreateApiTokenResponse>)> {
    user.require_interactive_session()?;
    let created = state.store.create_personal_api_token(&user, req).await?;
    Ok((StatusCode::CREATED, Json(created)))
}

async fn revoke_api_token(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(token_id): ApiPath<Uuid>,
) -> Result<Json<RevokeApiTokenResponse>> {
    user.require_interactive_session()?;
    let revoked = state
        .store
        .revoke_personal_api_token(&user, token_id)
        .await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::UserSessionsRevoked,
        "api_token",
        revoked.id.to_string(),
        Some(user.id().to_string()),
        format!(
            "{} revoked personal API token {}",
            user.profile.username, revoked.name
        ),
        Some(vec![user.id()]),
        EventSeverity::Warning,
    );
    Ok(Json(revoked))
}

async fn list_oauth_applications(
    user: AuthUser,
    State(state): State<AppState>,
) -> Result<Json<Vec<OAuthApplicationSummary>>> {
    user.require_interactive_session()?;
    user.require_platform_admin()?;
    user.require_permission(Permission::UsersManage)?;
    Ok(Json(state.store.list_oauth_applications().await?))
}

async fn create_oauth_application(
    user: AuthUser,
    State(state): State<AppState>,
    ApiJson(req): ApiJson<CreateOAuthApplicationRequest>,
) -> Result<(StatusCode, Json<CreateOAuthApplicationResponse>)> {
    user.require_interactive_session()?;
    user.require_permission(Permission::UsersManage)?;
    let created = state.store.create_oauth_application(&user, req).await?;
    Ok((StatusCode::CREATED, Json(created)))
}

async fn update_oauth_application(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(app_id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<UpdateOAuthApplicationRequest>,
) -> Result<Json<OAuthApplicationSummary>> {
    user.require_interactive_session()?;
    user.require_permission(Permission::UsersManage)?;
    let updated = state
        .store
        .update_oauth_application(&user, app_id, req)
        .await?;
    Ok(Json(updated))
}

async fn rotate_oauth_application_secret(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(app_id): ApiPath<Uuid>,
    OptionalApiJson(req): OptionalApiJson<RotateOAuthApplicationSecretRequest>,
) -> Result<Json<RotateOAuthApplicationSecretResponse>> {
    user.require_interactive_session()?;
    user.require_permission(Permission::UsersManage)?;
    let rotated = state
        .store
        .rotate_oauth_application_secret(&user, app_id, req)
        .await?;
    Ok(Json(rotated))
}

async fn revoke_oauth_application(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(app_id): ApiPath<Uuid>,
) -> Result<Json<RevokeOAuthApplicationResponse>> {
    user.require_interactive_session()?;
    user.require_permission(Permission::UsersManage)?;
    let revoked = state.store.revoke_oauth_application(&user, app_id).await?;
    Ok(Json(revoked))
}

/// Extractor for `POST /api/auth/oauth/token` accepting RFC 6749
/// `application/x-www-form-urlencoded` or `application/json` payloads with sanitized errors.
struct OAuthTokenPayload(OAuthTokenRequest);

impl<S: Send + Sync> axum::extract::FromRequest<S> for OAuthTokenPayload {
    type Rejection = Response;

    async fn from_request(
        mut req: axum::extract::Request,
        state: &S,
    ) -> std::result::Result<Self, Self::Rejection> {
        let content_type = req
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();
        if content_type.starts_with("application/x-www-form-urlencoded") {
            let body = Bytes::from_request(req, state).await.map_err(|_| {
                ServerError::Validation("failed to read OAuth2 form request body".to_owned())
                    .into_response()
            })?;
            if body.len() > LOGIN_MAX_BODY_BYTES {
                return Err(ServerError::Validation(
                    "OAuth2 token request body exceeds maximum allowed size".to_owned(),
                )
                .into_response());
            }
            let raw = std::str::from_utf8(&body).map_err(|_| {
                ServerError::Validation("form body must be valid UTF-8".to_owned()).into_response()
            })?;
            let mut url = reqwest::Url::parse("https://placeholder.invalid").map_err(|_| {
                ServerError::Internal("failed to initialize form parser".to_owned()).into_response()
            })?;
            url.set_query(Some(raw));
            let mut grant_type = None;
            let mut client_id = None;
            let mut client_secret = None;
            let mut scope = None;
            for (k, v) in url.query_pairs() {
                match k.as_ref() {
                    "grant_type" => grant_type = Some(v.into_owned()),
                    "client_id" => client_id = Some(v.into_owned()),
                    "client_secret" => client_secret = Some(v.into_owned()),
                    "scope" => scope = Some(v.into_owned()),
                    _ => {}
                }
            }
            Ok(Self(OAuthTokenRequest {
                grant_type: grant_type.unwrap_or_default(),
                client_id: client_id.unwrap_or_default(),
                client_secret: client_secret.unwrap_or_default(),
                scope,
            }))
        } else if content_type.is_empty() || content_type.starts_with("application/json") {
            if content_type.is_empty() {
                req.headers_mut().insert(
                    header::CONTENT_TYPE,
                    HeaderValue::from_static("application/json"),
                );
            }
            let ApiJson(parsed) = ApiJson::<OAuthTokenRequest>::from_request(req, state).await?;
            Ok(Self(parsed))
        } else {
            Err(ServerError::Validation(
                "Content-Type must be application/x-www-form-urlencoded or application/json"
                    .to_owned(),
            )
            .into_response())
        }
    }
}

async fn oauth_token_exchange(
    State(state): State<AppState>,
    OptionalConnectInfo(connect_info): OptionalConnectInfo,
    OAuthTokenPayload(req): OAuthTokenPayload,
) -> Result<Response> {
    let peer_key = connect_info.map_or_else(|| "unknown-peer".to_owned(), |a| a.ip().to_string());
    let client_id = req.client_id.trim();
    let client_key = if client_id.is_empty() {
        "anonymous".to_owned()
    } else {
        client_id.chars().take(80).collect()
    };
    if !state
        .oauth_token_rate_limiter
        .check_and_record(&peer_key, &client_key)
    {
        return Err(ServerError::TooManyRequests(
            "OAuth2 token exchange rate limit exceeded; retry shortly".to_owned(),
        ));
    }
    if req.grant_type.trim() != "client_credentials" {
        if let Some(suppressed_prior) = state
            .oauth_unauth_audit_cap
            .try_claim_audit_slot(&peer_key, "unsupported_grant_type")
        {
            let _ = state
                .store
                .append_audit(AuditEvent {
                    actor_id: None,
                    actor_role: "anonymous".to_owned(),
                    action: "auth.oauth.token_failed".to_owned(),
                    resource_kind: "oauth_application".to_owned(),
                    resource_id: client_key.clone(),
                    metadata: json!({
                        "client_id": client_key,
                        "reason": "unsupported_grant_type",
                        "suppressed_prior": suppressed_prior,
                    }),
                    status: crate::models::AuditStatus::Failed,
                    error_message: Some("unsupported_grant_type".to_owned()),
                    workspace_id: DEFAULT_WORKSPACE_ID,
                })
                .await;
        } else {
            tracing::warn!(
                peer = %peer_key,
                reason = "unsupported_grant_type",
                "suppressed repeated unauthenticated OAuth2 token failure audit entry"
            );
        }
        return Err(ServerError::Validation(
            "unsupported_grant_type: grant_type must be `client_credentials`".to_owned(),
        ));
    }
    if client_id.is_empty() || req.client_secret.is_empty() {
        if let Some(suppressed_prior) = state
            .oauth_unauth_audit_cap
            .try_claim_audit_slot(&peer_key, "missing_credentials")
        {
            let _ = state
                .store
                .append_audit(AuditEvent {
                    actor_id: None,
                    actor_role: "anonymous".to_owned(),
                    action: "auth.oauth.token_failed".to_owned(),
                    resource_kind: "oauth_application".to_owned(),
                    resource_id: client_key.clone(),
                    metadata: json!({
                        "client_id": client_key,
                        "reason": "missing_credentials",
                        "suppressed_prior": suppressed_prior,
                    }),
                    status: crate::models::AuditStatus::Failed,
                    error_message: Some("missing_credentials".to_owned()),
                    workspace_id: DEFAULT_WORKSPACE_ID,
                })
                .await;
        } else {
            tracing::warn!(
                peer = %peer_key,
                reason = "missing_credentials",
                "suppressed repeated unauthenticated OAuth2 token failure audit entry"
            );
        }
        return Err(ServerError::Unauthorized(
            "client_id and client_secret are required".to_owned(),
        ));
    }

    let token_response = state
        .store
        .exchange_oauth_client_credentials(
            client_id,
            secret_string(req.client_secret),
            req.scope.as_deref(),
        )
        .await?;

    let mut resp = Json(token_response).into_response();
    resp.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    resp.headers_mut()
        .insert(header::PRAGMA, HeaderValue::from_static("no-cache"));
    Ok(resp)
}

async fn change_password(
    user: AuthUser,
    State(state): State<AppState>,
    headers: HeaderMap,
    OptionalConnectInfo(connect_info): OptionalConnectInfo,
    ApiJson(req): ApiJson<ChangePasswordRequest>,
) -> Result<Json<ChangePasswordResponse>> {
    user.require_interactive_session()?;
    if state
        .oidc
        .as_ref()
        .is_some_and(|oidc| oidc.config.require_sso_auth)
        && !state
            .store
            .is_service_account_username(&user.profile.username)
            .await?
    {
        return Err(ServerError::Forbidden(
            "local password change is disabled because SSO authentication is required".to_owned(),
        ));
    }
    let current_aad = format!("auth.change-password.current:{}", user.id());
    let (current_password, current_transport) = resolve_credential_password(
        &state,
        &current_aad,
        req.pqc_encrypted_current_password.as_ref(),
        req.current_password.as_deref(),
    )
    .await?;

    let new_aad = format!("auth.change-password.new:{}", user.id());
    let (new_password, new_transport) = resolve_credential_password(
        &state,
        &new_aad,
        req.pqc_encrypted_new_password.as_ref(),
        req.new_password.as_deref(),
    )
    .await?;

    let pqc_transport = if current_transport == PQC_CREDENTIAL_ENVELOPE_ALGORITHM
        && new_transport == PQC_CREDENTIAL_ENVELOPE_ALGORITHM
    {
        PQC_CREDENTIAL_ENVELOPE_ALGORITHM
    } else {
        PLAINTEXT_TRANSPORT_LABEL
    };

    let revoked = state
        .store
        .change_own_password(
            &user,
            current_password,
            new_password,
            pqc_transport,
            req.revoke_api_tokens,
            &state.argon2_limiter,
        )
        .await?;

    let ttl_hours = i64::try_from(state.runtime_settings_snapshot().session_max_length_hours)
        .unwrap_or(i64::try_from(DEFAULT_SESSION_MAX_LENGTH_HOURS).unwrap_or(12));
    let expires_at = Timestamp::now() + SignedDuration::from_hours(ttl_hours);
    let session_meta = extract_session_client_metadata(&headers, connect_info);
    let token = state
        .store
        .mint_pqc_session_token_with_metadata(user.id(), "session", expires_at, session_meta)
        .await?;
    let active_workspace = user.workspace_id.to_string();
    let refreshed_user = resolve_user_profile_for_workspace(
        state.store.as_ref(),
        user.id(),
        Some(active_workspace.as_str()),
    )
    .await?;

    emit_event(
        &state,
        &user,
        RealtimeEventKind::UserSessionsRevoked,
        "user",
        user.id().to_string(),
        None,
        format!(
            "{} changed their password and revoked {} active session(s) and {} personal API token(s)",
            user.profile.username, revoked.revoked_sessions, revoked.revoked_api_tokens
        ),
        Some(vec![user.id()]),
        EventSeverity::Warning,
    );

    Ok(Json(ChangePasswordResponse {
        access_token: token.expose_secret().as_str().to_owned(),
        token_type: "Bearer".to_owned(),
        expires_at,
        pqc_transport: pqc_transport.to_owned(),
        token_signature_algorithm: PQC_SIG_ALGORITHM.to_owned(),
        revoked_sessions: revoked.revoked_sessions,
        revoked_api_tokens: revoked.revoked_api_tokens,
        user: refreshed_user,
    }))
}

async fn resolve_user_profile_for_workspace(
    store: &dyn crate::store::MetadataStore,
    user_id: Uuid,
    requested_workspace: Option<&str>,
) -> Result<UserProfile> {
    let raw_user = store.get_user(user_id).await?;
    let interactive = AuthUser::interactive(raw_user.clone());
    match store
        .resolve_workspace_context(&interactive, requested_workspace)
        .await
    {
        Ok(scoped) => Ok(scoped.profile),
        Err(ServerError::Forbidden(_)) => {
            let mut unscoped = raw_user;
            unscoped.active_workspace_id = None;
            unscoped.roles.clear();
            unscoped.permissions.clear();
            Ok(unscoped)
        }
        Err(other) => Err(other),
    }
}

async fn logout(
    AuthenticatedSessionUser(user): AuthenticatedSessionUser,
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<LogoutResponse>> {
    let token_hash = extract_bearer_token_hash(&headers)?;
    let response = state.store.logout_session(&user, &token_hash).await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::UserSessionsRevoked,
        "user",
        user.id().to_string(),
        None,
        format!(
            "{} signed out of their current session",
            user.profile.username
        ),
        Some(vec![user.id()]),
        EventSeverity::Info,
    );
    Ok(Json(response))
}

async fn list_sessions(
    user: AuthUser,
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Vec<ActiveSessionSummary>>> {
    user.require_interactive_session()?;
    let token_hash = extract_bearer_token_hash(&headers)?;
    let sessions = state
        .store
        .list_user_sessions(user.id(), &token_hash)
        .await?;
    Ok(Json(sessions))
}

async fn revoke_session(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(session_id): ApiPath<Uuid>,
) -> Result<Json<RevokeSessionResponse>> {
    user.require_interactive_session()?;
    let revoked = state.store.revoke_user_session(&user, session_id).await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::UserSessionsRevoked,
        "session",
        session_id.to_string(),
        Some(user.id().to_string()),
        format!("{} revoked an active session", user.profile.username),
        Some(vec![user.id()]),
        EventSeverity::Warning,
    );
    Ok(Json(revoked))
}

async fn logout_other_sessions(
    user: AuthUser,
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<LogoutOtherSessionsResponse>> {
    user.require_interactive_session()?;
    let token_hash = extract_bearer_token_hash(&headers)?;
    let res = state
        .store
        .logout_other_sessions(&user, &token_hash)
        .await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::UserSessionsRevoked,
        "user",
        user.id().to_string(),
        None,
        format!(
            "{} signed out {} other active session(s)",
            user.profile.username, res.revoked_count
        ),
        Some(vec![user.id()]),
        EventSeverity::Warning,
    );
    Ok(Json(res))
}

async fn list_permissions(_user: AuthUser) -> Json<Vec<PermissionInfo>> {
    Json(Permission::ALL.into_iter().map(Permission::info).collect())
}

async fn list_users(
    user: AuthUser,
    State(state): State<AppState>,
) -> Result<Json<Vec<UserProfile>>> {
    user.require_platform_admin()?;
    user.require_permission(Permission::UsersManage)?;
    Ok(Json(state.store.list_users().await?))
}

async fn create_user(
    user: AuthUser,
    State(state): State<AppState>,
    ApiJson(req): ApiJson<CreateUserRequest>,
) -> Result<(StatusCode, Json<UserProfile>)> {
    user.require_permission(Permission::UsersManage)?;
    let aad = format!("users.create:{}", req.username.trim());
    let (password, pqc_transport) = resolve_credential_password(
        &state,
        &aad,
        req.pqc_encrypted_password.as_ref(),
        req.password.as_deref(),
    )
    .await?;
    validate_password_strength(&password)?;
    let password_hash = state.argon2_limiter.hash_password_async(password).await?;
    let created = state
        .store
        .create_user_admin(
            &user,
            req.username,
            req.display_name,
            req.email,
            password_hash,
            req.roles,
            req.permission_overrides,
            pqc_transport,
        )
        .await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::UserCreated,
        "user",
        created.id.to_string(),
        None,
        format!(
            "{} created user {}",
            user.profile.username, created.username
        ),
        Some(vec![created.id]),
        EventSeverity::Success,
    );
    Ok((StatusCode::CREATED, Json(created)))
}

fn extract_console_origin(headers: &HeaderMap, state: &AppState) -> Option<String> {
    if let Some(public_url) = state.runtime_settings_snapshot().public_url.as_deref() {
        return normalize_console_origin(public_url);
    }

    let mut origin_headers = headers.get_all(header::ORIGIN).iter();
    let origin_hv = origin_headers.next()?;
    if origin_headers.next().is_some() {
        return None;
    }
    let raw = origin_hv.to_str().ok()?;
    if raw.len() > 256 {
        return None;
    }
    let origin = crate::events::parse_origin(raw)?;
    let is_allowed = state.allowed_origins.iter().any(|allowed| {
        allowed
            .to_str()
            .ok()
            .and_then(crate::events::parse_origin)
            .is_some_and(|parsed| origin.matches_origin(&parsed))
    });
    if !is_allowed {
        return None;
    }
    Some(origin.to_normalized_string())
}

async fn deliver_invitation_email(
    state: &AppState,
    created: crate::store::CreatedUserInvitation,
    origin: Option<&str>,
) -> Result<CreateUserInvitationResponse> {
    let invite_path = format!("/invite/{}", created.raw_token.expose_secret().as_str());
    let invite_url = origin.map(|base| format!("{base}{invite_path}"));
    let link_for_email = invite_url.as_deref().unwrap_or(&invite_path);

    let remaining_hours = created
        .invitation
        .expires_at
        .duration_since(Timestamp::now())
        .as_hours()
        .max(1);
    let expires_in_hours =
        u32::try_from(remaining_hours).unwrap_or(DEFAULT_INVITATION_EXPIRY_HOURS);

    let email_content = build_invitation_email_content(
        &created.invitation.display_name,
        &created.invitation.username,
        &created.invitation.invited_by_username,
        &created.invitation.roles,
        link_for_email,
        expires_in_hours,
    );
    let outcome = send_transactional_email(
        state.store.as_ref(),
        &created.invitation.email,
        email_content,
        state.effective_notification_config(),
    )
    .await;

    let (delivery_status, delivery_error, sent_at, smtp_configured) = match outcome {
        TransactionalEmailOutcome::NotConfigured => {
            (InvitationDeliveryStatus::ManualLink, None, None, false)
        }
        TransactionalEmailOutcome::Sent => (
            InvitationDeliveryStatus::EmailSent,
            None,
            Some(Timestamp::now()),
            true,
        ),
        TransactionalEmailOutcome::Failed(detail) => (
            InvitationDeliveryStatus::EmailFailed,
            Some(detail),
            None,
            true,
        ),
    };

    let invitation = state
        .store
        .record_user_invitation_delivery(
            created.invitation.id,
            delivery_status,
            delivery_error,
            sent_at,
        )
        .await?;

    Ok(CreateUserInvitationResponse {
        invitation,
        invite_path,
        invite_url,
        smtp_configured,
    })
}

async fn list_user_invitations(
    user: AuthUser,
    State(state): State<AppState>,
) -> Result<Json<ListUserInvitationsResponse>> {
    user.require_platform_admin()?;
    user.require_permission(Permission::UsersManage)?;
    let invitations = state.store.list_user_invitations().await?;
    let smtp = state.store.get_smtp_settings().await?;
    Ok(Json(ListUserInvitationsResponse {
        invitations,
        smtp_configured: smtp.configured,
        default_expiry_hours: DEFAULT_INVITATION_EXPIRY_HOURS,
    }))
}

fn is_sso_required(state: &AppState) -> bool {
    state
        .oidc
        .as_ref()
        .is_some_and(|oidc| oidc.config.require_sso_auth)
}

async fn create_user_invitation(
    user: AuthUser,
    State(state): State<AppState>,
    headers: HeaderMap,
    ApiJson(req): ApiJson<CreateUserInvitationRequest>,
) -> Result<(StatusCode, Json<CreateUserInvitationResponse>)> {
    user.require_permission(Permission::UsersManage)?;
    if is_sso_required(&state) {
        return Err(ServerError::Forbidden(
            "local user invitations are disabled because SSO authentication is required".to_owned(),
        ));
    }
    let created = state.store.create_user_invitation(&user, req).await?;
    let origin = extract_console_origin(&headers, &state);
    let response = deliver_invitation_email(&state, created, origin.as_deref()).await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::UserUpdated,
        "user_invitation",
        response.invitation.id.to_string(),
        None,
        format!(
            "{} invited {} ({})",
            user.profile.username, response.invitation.username, response.invitation.email
        ),
        None,
        EventSeverity::Info,
    );
    Ok((StatusCode::CREATED, Json(response)))
}

async fn resend_user_invitation(
    user: AuthUser,
    State(state): State<AppState>,
    headers: HeaderMap,
    ApiPath(invitation_id): ApiPath<Uuid>,
) -> Result<Json<CreateUserInvitationResponse>> {
    user.require_permission(Permission::UsersManage)?;
    if is_sso_required(&state) {
        return Err(ServerError::Forbidden(
            "local user invitations are disabled because SSO authentication is required".to_owned(),
        ));
    }
    let created = state
        .store
        .resend_user_invitation(&user, invitation_id)
        .await?;
    let origin = extract_console_origin(&headers, &state);
    let response = deliver_invitation_email(&state, created, origin.as_deref()).await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::UserUpdated,
        "user_invitation",
        response.invitation.id.to_string(),
        None,
        format!(
            "{} resent invitation for {}",
            user.profile.username, response.invitation.username
        ),
        None,
        EventSeverity::Info,
    );
    Ok(Json(response))
}

async fn revoke_user_invitation(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(invitation_id): ApiPath<Uuid>,
) -> Result<Json<RevokeUserInvitationResponse>> {
    user.require_permission(Permission::UsersManage)?;
    let invitation = state
        .store
        .revoke_user_invitation(&user, invitation_id)
        .await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::UserUpdated,
        "user_invitation",
        invitation.id.to_string(),
        None,
        format!(
            "{} revoked invitation for {}",
            user.profile.username, invitation.username
        ),
        None,
        EventSeverity::Warning,
    );
    Ok(Json(RevokeUserInvitationResponse { invitation }))
}

async fn validate_user_invitation(
    State(state): State<AppState>,
    ApiPath(token): ApiPath<String>,
) -> Result<Json<ValidateInvitationResponse>> {
    if is_sso_required(&state) {
        return Err(ServerError::Forbidden(
            "local invitation activation is disabled because SSO authentication is required"
                .to_owned(),
        ));
    }
    let info = state.store.validate_user_invitation(&token).await?;
    Ok(Json(info))
}

async fn accept_user_invitation(
    State(state): State<AppState>,
    headers: HeaderMap,
    ApiPath(token): ApiPath<String>,
    ApiJson(req): ApiJson<AcceptInvitationRequest>,
) -> Result<Json<LoginResponse>> {
    if is_sso_required(&state) {
        return Err(ServerError::Forbidden(
            "local invitation activation is disabled because SSO authentication is required"
                .to_owned(),
        ));
    }
    let _permit = state.login_semaphore.try_acquire().map_err(|_| {
        ServerError::TooManyRequests(
            "authentication concurrency limit reached; retry shortly".to_owned(),
        )
    })?;
    let info = state.store.validate_user_invitation(&token).await?;
    let aad = format!("auth.invite.accept:{}", info.invitation_id);
    let (password, pqc_transport) = resolve_credential_password(
        &state,
        &aad,
        req.pqc_encrypted_password.as_ref(),
        req.password.as_deref(),
    )
    .await?;
    validate_password_strength(&password)?;
    let password_hash = state.argon2_limiter.hash_password_async(password).await?;
    let device = crate::store::summarize_user_agent(
        headers
            .get(header::USER_AGENT)
            .and_then(|v| v.to_str().ok()),
    );
    let login_res = state
        .store
        .accept_user_invitation(&token, password_hash, pqc_transport, &device)
        .await?;

    state.events.publish_global(RealtimeEventDraft {
        kind: RealtimeEventKind::UserCreated,
        actor_id: Some(login_res.user.id),
        actor_username: login_res.user.username.clone(),
        actor_role: login_res
            .user
            .roles
            .first()
            .cloned()
            .unwrap_or_else(|| "viewer".to_owned()),
        resource_kind: "user".to_owned(),
        resource_id: login_res.user.id.to_string(),
        parent_id: None,
        route_context: None,
        summary: format!(
            "{} activated their invited account",
            login_res.user.username
        ),
        affected_user_ids: Some(vec![login_res.user.id]),
        severity: EventSeverity::Success,
    });
    Ok(Json(login_res))
}

async fn get_signup_status(State(state): State<AppState>) -> Result<Json<SignupStatusResponse>> {
    let settings = state.store.get_signup_settings().await?;
    let require_sso = is_sso_required(&state);
    Ok(Json(SignupStatusResponse {
        enabled: settings.enabled && !require_sso,
    }))
}

async fn signup(
    State(state): State<AppState>,
    headers: HeaderMap,
    ApiJson(req): ApiJson<SignupRequest>,
) -> Result<(StatusCode, Json<LoginResponse>)> {
    if is_sso_required(&state) {
        return Err(ServerError::Forbidden(
            "self-service signup is disabled because SSO authentication is required".to_owned(),
        ));
    }
    let _permit = state.signup_semaphore.try_acquire().map_err(|_| {
        ServerError::TooManyRequests("signup concurrency limit reached; retry shortly".to_owned())
    })?;

    let settings = state.store.get_signup_settings().await?;
    if !settings.enabled {
        return Err(ServerError::Forbidden(
            "Self-service registration is currently disabled. Contact a workspace administrator for an invitation."
                .to_owned(),
        ));
    }

    let trimmed_user = req.username.trim().to_owned();
    validate_username(&trimmed_user)?;
    let trimmed_display = req.display_name.trim().to_owned();
    if trimmed_display.is_empty() {
        return Err(ServerError::Validation(
            "display_name must be non-empty".to_owned(),
        ));
    }
    if trimmed_display.len() > MAX_DISPLAY_NAME_LEN {
        return Err(ServerError::Validation(format!(
            "display_name must be at most {MAX_DISPLAY_NAME_LEN} bytes"
        )));
    }
    let normalized_email = validate_email_address(&req.email, "email")?;
    let domain = email_domain(&normalized_email)
        .ok_or_else(|| ServerError::Validation("email must include a valid domain".to_owned()))?;
    if !settings
        .allowed_domains
        .iter()
        .any(|allowed| allowed == &domain)
    {
        return Err(ServerError::Forbidden(
            "Self-service registration could not be completed for the supplied details. Contact a workspace administrator for an invitation."
                .to_owned(),
        ));
    }

    let aad = format!("auth.signup:{trimmed_user}");
    let (password, pqc_transport) = resolve_credential_password(
        &state,
        &aad,
        req.pqc_encrypted_password.as_ref(),
        req.password.as_deref(),
    )
    .await?;
    validate_password_strength(&password)?;
    let password_hash = state.argon2_limiter.hash_password_async(password).await?;
    let device = crate::store::summarize_user_agent(
        headers
            .get(header::USER_AGENT)
            .and_then(|v| v.to_str().ok()),
    );
    let login_res = state
        .store
        .signup_user(
            trimmed_user,
            trimmed_display,
            normalized_email,
            password_hash,
            pqc_transport,
            &device,
        )
        .await?;

    state.events.publish_global(RealtimeEventDraft {
        kind: RealtimeEventKind::UserCreated,
        actor_id: Some(login_res.user.id),
        actor_username: login_res.user.username.clone(),
        actor_role: login_res
            .user
            .roles
            .first()
            .cloned()
            .unwrap_or_else(|| "viewer".to_owned()),
        resource_kind: "user".to_owned(),
        resource_id: login_res.user.id.to_string(),
        parent_id: None,
        route_context: None,
        summary: format!(
            "{} created an account via self-service signup",
            login_res.user.username
        ),
        affected_user_ids: Some(vec![login_res.user.id]),
        severity: EventSeverity::Success,
    });
    Ok((StatusCode::CREATED, Json(login_res)))
}

async fn get_password_reset_status(
    State(state): State<AppState>,
) -> Result<Json<PasswordResetStatusResponse>> {
    let require_sso = is_sso_required(&state);
    let smtp = state.store.get_smtp_settings().await?;
    Ok(Json(PasswordResetStatusResponse {
        smtp_configured: smtp.configured && !require_sso,
    }))
}

async fn request_password_reset(
    State(state): State<AppState>,
    headers: HeaderMap,
    ApiJson(req): ApiJson<RequestPasswordResetRequest>,
) -> Result<Json<RequestPasswordResetResponse>> {
    if is_sso_required(&state) {
        return Err(ServerError::Forbidden(
            "local password reset is disabled because SSO authentication is required".to_owned(),
        ));
    }
    let smtp = state.store.get_smtp_settings().await?;
    if !smtp.configured {
        return Ok(Json(RequestPasswordResetResponse {
            accepted: false,
            smtp_configured: false,
            message: "Workspace SMTP relay is not configured. Contact a workspace administrator to reset your password in Users & Access.".to_owned(),
        }));
    }

    if let Some(created) = state
        .store
        .create_password_reset_for_identifier(&req.identifier)
        .await?
    {
        let origin = extract_console_origin(&headers, &state);
        let reset_path = format!(
            "/reset-password/{}",
            created.raw_token.expose_secret().as_str()
        );
        let reset_link = origin
            .as_deref()
            .map_or(reset_path.clone(), |base| format!("{base}{reset_path}"));
        let content = build_password_reset_email_content(
            &created.display_name,
            &created.username,
            &reset_link,
        );
        let _ = send_transactional_email(
            state.store.as_ref(),
            &created.email,
            content,
            state.effective_notification_config(),
        )
        .await;
    }

    Ok(Json(RequestPasswordResetResponse {
        accepted: true,
        smtp_configured: true,
        message: "If an active account matches that email or username, a password reset link has been sent (valid for 1 hour).".to_owned(),
    }))
}

async fn validate_password_reset(
    State(state): State<AppState>,
    ApiPath(token): ApiPath<String>,
) -> Result<Json<ValidatePasswordResetResponse>> {
    if is_sso_required(&state) {
        return Err(ServerError::Forbidden(
            "local password reset is disabled because SSO authentication is required".to_owned(),
        ));
    }
    let info = state.store.validate_password_reset(&token).await?;
    Ok(Json(info))
}

async fn confirm_password_reset(
    State(state): State<AppState>,
    ApiPath(token): ApiPath<String>,
    ApiJson(req): ApiJson<ConfirmPasswordResetRequest>,
) -> Result<Json<ConfirmPasswordResetResponse>> {
    if is_sso_required(&state) {
        return Err(ServerError::Forbidden(
            "local password reset is disabled because SSO authentication is required".to_owned(),
        ));
    }
    let _permit = state.login_semaphore.try_acquire().map_err(|_| {
        ServerError::TooManyRequests(
            "authentication concurrency limit reached; retry shortly".to_owned(),
        )
    })?;
    let info = state.store.validate_password_reset(&token).await?;
    let aad = format!("auth.password-reset.confirm:{}", info.reset_id);
    let (password, pqc_transport) = resolve_credential_password(
        &state,
        &aad,
        req.pqc_encrypted_password.as_ref(),
        req.password.as_deref(),
    )
    .await?;
    validate_password_strength(&password)?;
    let password_hash = state.argon2_limiter.hash_password_async(password).await?;
    let res = state
        .store
        .confirm_password_reset(&token, password_hash, pqc_transport)
        .await?;
    Ok(Json(res))
}

async fn update_user(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(user_id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<UpdateUserRequest>,
) -> Result<Json<UserProfile>> {
    user.require_permission(Permission::UsersManage)?;
    let updated = state.store.update_user(&user, user_id, req).await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::UserUpdated,
        "user",
        updated.id.to_string(),
        None,
        format!(
            "{} updated access for {}{}",
            user.profile.username,
            updated.username,
            if updated.active { "" } else { " (deactivated)" }
        ),
        Some(vec![updated.id]),
        if updated.active {
            EventSeverity::Info
        } else {
            EventSeverity::Warning
        },
    );
    Ok(Json(updated))
}

async fn delete_user(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(user_id): ApiPath<Uuid>,
) -> Result<Json<DeleteUserResponse>> {
    user.require_permission(Permission::UsersManage)?;
    let deleted = state.store.delete_user(&user, user_id).await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::UserDeleted,
        "user",
        user_id.to_string(),
        None,
        format!("{} deleted a user account", user.profile.username),
        Some(vec![user_id]),
        EventSeverity::Warning,
    );
    Ok(Json(deleted))
}

async fn reset_user_password(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(user_id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<ResetPasswordRequest>,
) -> Result<Json<RevokeSessionsResponse>> {
    user.require_permission(Permission::UsersManage)?;
    let aad = format!("users.reset-password:{user_id}");
    let (password, pqc_transport) = resolve_credential_password(
        &state,
        &aad,
        req.pqc_encrypted_password.as_ref(),
        req.password.as_deref(),
    )
    .await?;
    validate_password_strength(&password)?;
    let password_hash = state.argon2_limiter.hash_password_async(password).await?;
    let res = state
        .store
        .reset_user_password(&user, user_id, password_hash, pqc_transport)
        .await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::UserPasswordReset,
        "user",
        user_id.to_string(),
        None,
        format!(
            "{} reset a user password and revoked {} active session(s)",
            user.profile.username, res.revoked_count
        ),
        Some(vec![user_id]),
        EventSeverity::Warning,
    );
    Ok(Json(res))
}

async fn revoke_user_sessions(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(user_id): ApiPath<Uuid>,
) -> Result<Json<RevokeSessionsResponse>> {
    user.require_permission(Permission::UsersManage)?;
    let res = state.store.revoke_user_sessions(&user, user_id).await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::UserSessionsRevoked,
        "user",
        user_id.to_string(),
        None,
        format!(
            "{} revoked {} active session(s)",
            user.profile.username, res.revoked_count
        ),
        Some(vec![user_id]),
        EventSeverity::Warning,
    );
    Ok(Json(res))
}

#[derive(Debug, Default, Deserialize)]
struct ScimActivityQuery {
    limit: Option<usize>,
}

async fn list_scim_tokens(
    user: AuthUser,
    State(state): State<AppState>,
) -> Result<Json<Vec<ScimTokenSummary>>> {
    user.require_platform_admin()?;
    user.require_permission(Permission::UsersManage)?;
    Ok(Json(state.store.list_scim_tokens().await?))
}

async fn create_scim_token(
    user: AuthUser,
    State(state): State<AppState>,
    ApiJson(req): ApiJson<CreateScimTokenRequest>,
) -> Result<(StatusCode, Json<CreateScimTokenResponse>)> {
    user.require_permission(Permission::UsersManage)?;
    user.require_permission(Permission::RolesManage)?;
    let created = state.store.create_scim_token(&user, req).await?;
    Ok((StatusCode::CREATED, Json(created)))
}

async fn revoke_scim_token(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(token_id): ApiPath<Uuid>,
) -> Result<Json<ScimTokenSummary>> {
    user.require_permission(Permission::UsersManage)?;
    user.require_permission(Permission::RolesManage)?;
    let revoked = state.store.revoke_scim_token(&user, token_id).await?;
    Ok(Json(revoked))
}

async fn list_scim_groups(
    user: AuthUser,
    State(state): State<AppState>,
) -> Result<Json<Vec<ScimGroupSummary>>> {
    user.require_platform_admin()?;
    user.require_permission(Permission::UsersManage)?;
    Ok(Json(state.store.list_scim_group_summaries().await?))
}

async fn update_scim_group_mapping(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(group_id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<UpdateScimGroupMappingRequest>,
) -> Result<Json<ScimGroupSummary>> {
    user.require_permission(Permission::UsersManage)?;
    let (summary, affected_users) = state
        .store
        .update_scim_group_mapping(&user, group_id, req)
        .await?;
    if !affected_users.is_empty() {
        emit_event(
            &state,
            &user,
            RealtimeEventKind::UserUpdated,
            "user",
            group_id.to_string(),
            None,
            format!(
                "{} updated SCIM role mapping for group {}",
                user.profile.username, summary.display_name
            ),
            Some(affected_users),
            EventSeverity::Info,
        );
    }
    Ok(Json(summary))
}

async fn list_scim_activity(
    user: AuthUser,
    State(state): State<AppState>,
    ApiQuery(query): ApiQuery<ScimActivityQuery>,
) -> Result<Json<Vec<ScimActivityEntry>>> {
    user.require_platform_admin()?;
    user.require_permission(Permission::UsersManage)?;
    let limit = query.limit.unwrap_or(50);
    Ok(Json(state.store.list_scim_activity(limit).await?))
}

async fn list_roles(
    user: AuthUser,
    State(state): State<AppState>,
) -> Result<Json<Vec<RoleRecord>>> {
    user.require_platform_admin()?;
    user.require_any_permission(&[Permission::UsersManage, Permission::RolesManage])?;
    Ok(Json(state.store.list_roles().await?))
}

async fn create_role(
    user: AuthUser,
    State(state): State<AppState>,
    ApiJson(req): ApiJson<CreateRoleRequest>,
) -> Result<(StatusCode, Json<RoleRecord>)> {
    user.require_permission(Permission::RolesManage)?;
    let created = state.store.create_role(&user, req).await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::RoleCreated,
        "role",
        created.id.to_string(),
        None,
        format!(
            "{} created custom role \"{}\"",
            user.profile.username, created.display_name
        ),
        None,
        EventSeverity::Success,
    );
    Ok((StatusCode::CREATED, Json(created)))
}

async fn update_role(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(role_id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<UpdateRoleRequest>,
) -> Result<Json<RoleRecord>> {
    user.require_permission(Permission::RolesManage)?;
    let permissions_requested = req.permissions.is_some();
    let updated = state.store.update_role(&user, role_id, req).await?;
    let affected_user_ids = if permissions_requested {
        match state.store.list_user_ids_for_role(&updated.name).await {
            Ok(user_ids) => Some(user_ids),
            Err(err) => {
                tracing::warn!(
                    role_id = %updated.id,
                    error = %err,
                    "failed to list affected users after role update; falling back to broadcast revalidation"
                );
                None
            }
        }
    } else {
        Some(Vec::new())
    };
    emit_event(
        &state,
        &user,
        RealtimeEventKind::RoleUpdated,
        "role",
        updated.id.to_string(),
        None,
        format!(
            "{} updated permissions for role \"{}\"",
            user.profile.username, updated.display_name
        ),
        affected_user_ids,
        EventSeverity::Warning,
    );
    Ok(Json(updated))
}

async fn delete_role(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(role_id): ApiPath<Uuid>,
) -> Result<Json<DeleteRoleResponse>> {
    user.require_permission(Permission::RolesManage)?;
    let deleted = state.store.delete_role(&user, role_id).await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::RoleDeleted,
        "role",
        role_id.to_string(),
        None,
        format!("{} deleted a custom role", user.profile.username),
        Some(Vec::new()),
        EventSeverity::Warning,
    );
    Ok(Json(deleted))
}

async fn list_groups(
    user: AuthUser,
    State(state): State<AppState>,
) -> Result<Json<Vec<UserGroupRecord>>> {
    user.require_platform_admin()?;
    user.require_any_permission(&[Permission::UsersManage, Permission::RolesManage])?;
    Ok(Json(state.store.list_groups().await?))
}

async fn get_group(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(group_id): ApiPath<Uuid>,
) -> Result<Json<UserGroupRecord>> {
    user.require_platform_admin()?;
    user.require_any_permission(&[Permission::UsersManage, Permission::RolesManage])?;
    Ok(Json(state.store.get_group(group_id).await?))
}

async fn create_group(
    user: AuthUser,
    State(state): State<AppState>,
    ApiJson(req): ApiJson<CreateGroupRequest>,
) -> Result<(StatusCode, Json<UserGroupRecord>)> {
    user.require_permission(Permission::UsersManage)?;
    if !req.roles.is_empty() {
        user.require_permission(Permission::RolesManage)?;
    }
    let created = state.store.create_group(&user, req).await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::GroupCreated,
        "group",
        created.id.to_string(),
        None,
        format!(
            "{} created user group \"{}\"",
            user.profile.username, created.display_name
        ),
        None,
        EventSeverity::Success,
    );
    Ok((StatusCode::CREATED, Json(created)))
}

async fn update_group(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(group_id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<UpdateGroupRequest>,
) -> Result<Json<UserGroupRecord>> {
    let updates_metadata =
        req.display_name.is_some() || req.description.is_some() || req.external_claim.is_some();
    let updates_roles = req.roles.is_some();
    if updates_metadata || !updates_roles {
        user.require_permission(Permission::UsersManage)?;
    }
    if updates_roles {
        user.require_permission(Permission::RolesManage)?;
    }
    let (updated, affected_user_ids) = state.store.update_group(&user, group_id, req).await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::GroupUpdated,
        "group",
        updated.id.to_string(),
        None,
        format!(
            "{} updated user group \"{}\"",
            user.profile.username, updated.display_name
        ),
        Some(affected_user_ids),
        EventSeverity::Warning,
    );
    Ok(Json(updated))
}

async fn delete_group(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(group_id): ApiPath<Uuid>,
) -> Result<Json<DeleteGroupResponse>> {
    user.require_permission(Permission::UsersManage)?;
    let (deleted, affected_user_ids) = state.store.delete_group(&user, group_id).await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::GroupDeleted,
        "group",
        group_id.to_string(),
        None,
        format!("{} deleted a user group", user.profile.username),
        Some(affected_user_ids),
        EventSeverity::Warning,
    );
    Ok(Json(deleted))
}

async fn add_group_member(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(group_id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<crate::models::AddGroupMemberRequest>,
) -> Result<Json<UserGroupRecord>> {
    user.require_permission(Permission::UsersManage)?;
    let target_user_id = req.user_id;
    let updated = state.store.add_group_member(&user, group_id, req).await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::GroupUpdated,
        "group",
        updated.id.to_string(),
        None,
        format!(
            "{} added a member to user group \"{}\"",
            user.profile.username, updated.display_name
        ),
        Some(vec![target_user_id]),
        EventSeverity::Info,
    );
    Ok(Json(updated))
}

async fn remove_group_member(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath((group_id, user_id)): ApiPath<(Uuid, Uuid)>,
) -> Result<Json<UserGroupRecord>> {
    user.require_permission(Permission::UsersManage)?;
    let updated = state
        .store
        .remove_group_member(&user, group_id, user_id)
        .await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::GroupUpdated,
        "group",
        updated.id.to_string(),
        None,
        format!(
            "{} removed a member from user group \"{}\"",
            user.profile.username, updated.display_name
        ),
        Some(vec![user_id]),
        EventSeverity::Warning,
    );
    Ok(Json(updated))
}

async fn set_group_roles(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(group_id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<SetGroupRolesRequest>,
) -> Result<Json<UserGroupRecord>> {
    user.require_permission(Permission::RolesManage)?;
    let (updated, affected_user_ids) = state.store.set_group_roles(&user, group_id, req).await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::GroupUpdated,
        "group",
        updated.id.to_string(),
        None,
        format!(
            "{} updated RBAC roles for user group \"{}\"",
            user.profile.username, updated.display_name
        ),
        Some(affected_user_ids),
        EventSeverity::Warning,
    );
    Ok(Json(updated))
}

#[derive(Debug, Deserialize)]
struct ListWorkspacesQuery {
    #[serde(default)]
    include_archived: bool,
}

async fn list_workspaces(
    AuthenticatedSessionUser(user): AuthenticatedSessionUser,
    State(state): State<AppState>,
    ApiQuery(query): ApiQuery<ListWorkspacesQuery>,
) -> Result<Json<Vec<WorkspaceSummary>>> {
    Ok(Json(
        state
            .store
            .list_workspaces(&user, query.include_archived)
            .await?,
    ))
}

async fn create_workspace(
    user: AuthUser,
    State(state): State<AppState>,
    ApiJson(req): ApiJson<CreateWorkspaceRequest>,
) -> Result<(StatusCode, Json<Workspace>)> {
    user.require_platform_admin()?;
    let created = state.store.create_workspace(&user, req).await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::WorkspaceCreated,
        "workspace",
        created.id.to_string(),
        None,
        format!("Created workspace `{}`", created.display_name),
        None,
        EventSeverity::Info,
    );
    Ok((StatusCode::CREATED, Json(created)))
}

async fn get_workspace(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(workspace_id): ApiPath<Uuid>,
) -> Result<Json<WorkspaceDetail>> {
    Ok(Json(state.store.get_workspace(&user, workspace_id).await?))
}

async fn update_workspace(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(workspace_id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<UpdateWorkspaceRequest>,
) -> Result<Json<Workspace>> {
    user.require_platform_admin()?;
    let updated = state
        .store
        .update_workspace(&user, workspace_id, req)
        .await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::WorkspaceUpdated,
        "workspace",
        updated.id.to_string(),
        None,
        format!("Updated workspace `{}`", updated.display_name),
        None,
        EventSeverity::Info,
    );
    Ok(Json(updated))
}

async fn set_workspace_member_roles(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath((workspace_id, target_user_id)): ApiPath<(Uuid, Uuid)>,
    ApiJson(req): ApiJson<SetWorkspaceMemberRolesRequest>,
) -> Result<Json<WorkspaceDetail>> {
    user.require_platform_admin()?;
    let detail = state
        .store
        .set_workspace_member_roles(&user, workspace_id, target_user_id, req)
        .await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::WorkspaceMembershipUpdated,
        "workspace",
        workspace_id.to_string(),
        None,
        format!(
            "Updated member roles in workspace `{}`",
            detail.workspace.display_name
        ),
        Some(vec![target_user_id]),
        EventSeverity::Info,
    );
    Ok(Json(detail))
}

async fn remove_workspace_member(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath((workspace_id, target_user_id)): ApiPath<(Uuid, Uuid)>,
) -> Result<Json<RemoveWorkspaceBindingResponse>> {
    user.require_platform_admin()?;
    let res = state
        .store
        .remove_workspace_member(&user, workspace_id, target_user_id)
        .await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::WorkspaceMembershipUpdated,
        "workspace",
        workspace_id.to_string(),
        None,
        "Removed member from workspace".to_owned(),
        Some(vec![target_user_id]),
        EventSeverity::Info,
    );
    Ok(Json(res))
}

async fn set_workspace_group_roles(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath((workspace_id, group_id)): ApiPath<(Uuid, Uuid)>,
    ApiJson(req): ApiJson<SetWorkspaceGroupRolesRequest>,
) -> Result<Json<WorkspaceDetail>> {
    user.require_platform_admin()?;
    let detail = state
        .store
        .set_workspace_group_roles(&user, workspace_id, group_id, req)
        .await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::WorkspaceMembershipUpdated,
        "workspace",
        workspace_id.to_string(),
        None,
        format!(
            "Updated group role bindings in workspace `{}`",
            detail.workspace.display_name
        ),
        None,
        EventSeverity::Info,
    );
    Ok(Json(detail))
}

async fn remove_workspace_group(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath((workspace_id, group_id)): ApiPath<(Uuid, Uuid)>,
) -> Result<Json<RemoveWorkspaceBindingResponse>> {
    user.require_platform_admin()?;
    let res = state
        .store
        .remove_workspace_group(&user, workspace_id, group_id)
        .await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::WorkspaceMembershipUpdated,
        "workspace",
        workspace_id.to_string(),
        None,
        "Removed group binding from workspace".to_owned(),
        None,
        EventSeverity::Info,
    );
    Ok(Json(res))
}

async fn list_connections(
    user: AuthUser,
    State(state): State<AppState>,
) -> Result<Json<Vec<Connection>>> {
    user.require_permission(Permission::CatalogRead)?;
    let items: Vec<Connection> = state
        .store
        .list_connections()
        .await?
        .into_iter()
        .filter(|c| c.workspace_id == user.workspace_id)
        .collect();
    Ok(Json(items))
}

async fn get_connection(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(connection_id): ApiPath<Uuid>,
) -> Result<Json<Connection>> {
    user.require_permission(Permission::CatalogRead)?;
    let conn = state.store.get_connection(connection_id).await?;
    if conn.workspace_id != user.workspace_id {
        return Err(ServerError::NotFound {
            resource: "connection",
            id: connection_id.to_string(),
        });
    }
    Ok(Json(conn))
}

#[derive(Debug, Deserialize)]
struct ConnectionsOverviewQuery {
    snapshot_limit: Option<usize>,
    discovery_job_limit: Option<usize>,
}

async fn list_connections_overview(
    user: AuthUser,
    State(state): State<AppState>,
    ApiQuery(query): ApiQuery<ConnectionsOverviewQuery>,
) -> Result<Json<Vec<ConnectionOverview>>> {
    user.require_permission(Permission::CatalogRead)?;
    Ok(Json(
        state
            .store
            .list_connections_overview(ConnectionsOverviewParams {
                workspace_id: Some(user.workspace_id),
                snapshot_limit: query.snapshot_limit,
                discovery_job_limit: query.discovery_job_limit,
            })
            .await?,
    ))
}

async fn get_governance_readiness(
    user: AuthUser,
    State(state): State<AppState>,
) -> Result<Json<GovernanceReadiness>> {
    user.require_permission(Permission::CatalogRead)?;
    Ok(Json(
        state.store.governance_readiness(user.workspace_id).await?,
    ))
}

async fn create_connection(
    user: AuthUser,
    State(state): State<AppState>,
    ApiJson(req): ApiJson<CreateConnectionRequest>,
) -> Result<(StatusCode, Json<Connection>)> {
    user.require_permission(Permission::ConnectionsManage)?;
    let created = state.store.create_connection(&user, req).await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::ConnectionCreated,
        "connection",
        created.id.to_string(),
        None,
        format!(
            "{} registered source connection \"{}\"",
            user.profile.username, created.name
        ),
        None,
        EventSeverity::Success,
    );
    Ok((StatusCode::CREATED, Json(created)))
}

async fn update_connection(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(connection_id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<UpdateConnectionRequest>,
) -> Result<Json<Connection>> {
    user.require_permission(Permission::ConnectionsManage)?;
    let updated = state
        .store
        .update_connection(&user, connection_id, req)
        .await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::ConnectionUpdated,
        "connection",
        updated.id.to_string(),
        None,
        format!(
            "{} updated source connection \"{}\"",
            user.profile.username, updated.name
        ),
        None,
        EventSeverity::Info,
    );
    Ok(Json(updated))
}

async fn delete_connection(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(connection_id): ApiPath<Uuid>,
) -> Result<Json<DeleteConnectionResponse>> {
    user.require_permission(Permission::ConnectionsManage)?;
    let deleted = state.store.delete_connection(&user, connection_id).await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::ConnectionDeleted,
        "connection",
        connection_id.to_string(),
        None,
        format!("{} deleted a source connection", user.profile.username),
        None,
        EventSeverity::Warning,
    );
    Ok(Json(deleted))
}

async fn dispatch_and_wait_probe(
    user: &AuthUser,
    state: &AppState,
    target: ProbeJobTargetSpec,
    preflight: crate::probes::PreflightOutcome,
    started: Instant,
) -> Result<ConnectionTestResponse> {
    if preflight.has_fatal {
        let elapsed = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
        return Ok(finalize_response_with_meta(
            preflight.steps,
            elapsed,
            None,
            None,
        ));
    }

    let mut notify_rx = state.probe_notify.subscribe();
    let job = state
        .store
        .enqueue_probe_job(user, target.clone(), preflight.steps.clone())
        .await?;
    let job_id = job.id;

    emit_event(
        state,
        user,
        RealtimeEventKind::ProbeJobUpdated,
        "probe_job",
        job_id.to_string(),
        target.target_id.map(|id| id.to_string()),
        format!(
            "Queued worker verification probe for {} `{}`",
            match target.target_kind {
                ProbeJobTargetKind::Connection => "source",
                ProbeJobTargetKind::Sink => "sink",
            },
            target.connector_kind
        ),
        None,
        EventSeverity::Info,
    );

    let deadline =
        tokio::time::Instant::now() + state.runtime_settings_snapshot().probe_long_poll_timeout;
    let mut latest_job: Option<ProbeJob> = None;
    'poll: loop {
        if let Ok(current) = state.store.get_probe_job(user.workspace_id, job_id).await {
            if matches!(
                current.status,
                ProbeJobStatus::Completed | ProbeJobStatus::Failed
            ) && let Some(result) = current.result
            {
                return Ok(result);
            }
            latest_job = Some(current);
        }

        loop {
            let now = tokio::time::Instant::now();
            if now >= deadline {
                break 'poll;
            }
            let remaining = deadline.saturating_duration_since(now);
            match tokio::time::timeout(remaining, notify_rx.recv()).await {
                Ok(Ok(notified_id)) if notified_id == job_id => break,
                Ok(Ok(_)) => continue,
                Ok(Err(broadcast::error::RecvError::Lagged(_))) => break,
                Ok(Err(broadcast::error::RecvError::Closed)) | Err(_) => break 'poll,
            }
        }
    }

    let has_ssh_tunnel = parse_ssh_tunnel_config(&target.config)
        .ok()
        .flatten()
        .is_some();
    let current_job = state
        .store
        .get_probe_job(user.workspace_id, job_id)
        .await
        .ok()
        .or(latest_job);
    if let Some(current) = current_job {
        if matches!(
            current.status,
            ProbeJobStatus::Completed | ProbeJobStatus::Failed
        ) && let Some(result) = current.result
        {
            return Ok(result);
        }
        if current.status == ProbeJobStatus::Leased {
            return Ok(partial_leased_timeout_response_for_target(
                current,
                preflight.steps,
                target.target_kind,
                has_ssh_tunnel,
                started,
            ));
        }
    }

    Ok(partial_timeout_response_for_target(
        preflight.steps,
        target.target_kind,
        has_ssh_tunnel,
        job_id,
        started,
    ))
}

enum ProbeTargetInput {
    Draft {
        target_kind: ProbeJobTargetKind,
        name: Option<String>,
        kind: String,
        object_store_url: Option<String>,
        config: serde_json::Value,
        secret_id: Option<Uuid>,
        ssh_tunnel_secret_id: Option<Uuid>,
        worker_zone: Option<String>,
    },
    Saved {
        target_kind: ProbeJobTargetKind,
        target_id: Uuid,
    },
}

#[expect(clippy::too_many_arguments)]
async fn authorize_draft_probe_secret_binding(
    user: &AuthUser,
    state: &AppState,
    target_kind: ProbeJobTargetKind,
    secret_id: Option<Uuid>,
    ssh_tunnel_secret_id: Option<Uuid>,
    kind: &str,
    object_store_url: Option<&str>,
    config: &serde_json::Value,
) -> Result<()> {
    let tls_client_secret_id = extract_tls_client_secret_id(config)?;
    if secret_id.is_none() && ssh_tunnel_secret_id.is_none() && tls_client_secret_id.is_none() {
        return Ok(());
    }
    let supplied_secret_ids = [secret_id, ssh_tunnel_secret_id, tls_client_secret_id];
    if user.has_permission(Permission::KeysManage) {
        for sid in supplied_secret_ids.into_iter().flatten() {
            if let Some(meta) = state.store.get_secret_metadata(sid).await?
                && meta.workspace_id != user.workspace_id
            {
                return Err(ServerError::NotFound {
                    resource: "secret",
                    id: sid.to_string(),
                });
            }
        }
        return Ok(());
    }
    let mut all_secrets_in_workspace = true;
    for sid in supplied_secret_ids.into_iter().flatten() {
        let in_workspace = state
            .store
            .get_secret_metadata(sid)
            .await?
            .is_some_and(|meta| meta.workspace_id == user.workspace_id);
        if !in_workspace {
            all_secrets_in_workspace = false;
            break;
        }
    }
    let draft_binding = extract_secret_target_binding(target_kind, kind, object_store_url, config);
    let is_bound = all_secrets_in_workspace
        && match target_kind {
            ProbeJobTargetKind::Connection => {
                let connections: Vec<Connection> = state
                    .store
                    .list_connections()
                    .await?
                    .into_iter()
                    .filter(|conn| conn.workspace_id == user.workspace_id)
                    .collect();
                draft_binding.as_ref().is_some_and(|expected| {
                    let primary_ok = secret_id.is_none_or(|sid| {
                        connections.iter().any(|conn| {
                            conn.secret_id == Some(sid)
                                && extract_secret_target_binding(
                                    ProbeJobTargetKind::Connection,
                                    &conn.kind,
                                    None,
                                    &conn.config,
                                )
                                .as_ref()
                                    == Some(expected)
                        })
                    });
                    let tunnel_ok = ssh_tunnel_secret_id.is_none_or(|sid| {
                        connections.iter().any(|conn| {
                            conn.ssh_tunnel_secret_id == Some(sid)
                                && extract_secret_target_binding(
                                    ProbeJobTargetKind::Connection,
                                    &conn.kind,
                                    None,
                                    &conn.config,
                                )
                                .as_ref()
                                    == Some(expected)
                        })
                    });
                    let tls_ok = tls_client_secret_id.is_none_or(|sid| {
                        kind.trim().eq_ignore_ascii_case("postgres")
                            && connections.iter().any(|conn| {
                                conn.kind.trim().eq_ignore_ascii_case("postgres")
                                    && extract_tls_client_secret_id(&conn.config).ok().flatten()
                                        == Some(sid)
                                    && extract_secret_target_binding(
                                        ProbeJobTargetKind::Connection,
                                        &conn.kind,
                                        None,
                                        &conn.config,
                                    )
                                    .as_ref()
                                        == Some(expected)
                            })
                    });
                    primary_ok && tunnel_ok && tls_ok
                })
            }
            ProbeJobTargetKind::Sink => {
                let sinks: Vec<SinkRecord> = state
                    .store
                    .list_sinks()
                    .await?
                    .into_iter()
                    .filter(|sink| sink.workspace_id == user.workspace_id)
                    .collect();
                draft_binding.as_ref().is_some_and(|expected| {
                    let primary_ok = secret_id.is_none_or(|sid| {
                        sinks.iter().any(|sink| {
                            sink.secret_id == Some(sid)
                                && extract_secret_target_binding(
                                    ProbeJobTargetKind::Sink,
                                    &sink.kind,
                                    sink.object_store_url.as_deref(),
                                    &sink.config,
                                )
                                .as_ref()
                                    == Some(expected)
                        })
                    });
                    let tunnel_ok = ssh_tunnel_secret_id.is_none_or(|sid| {
                        sinks.iter().any(|sink| {
                            sink.ssh_tunnel_secret_id == Some(sid)
                                && extract_secret_target_binding(
                                    ProbeJobTargetKind::Sink,
                                    &sink.kind,
                                    sink.object_store_url.as_deref(),
                                    &sink.config,
                                )
                                .as_ref()
                                    == Some(expected)
                        })
                    });
                    let tls_ok = tls_client_secret_id.is_none();
                    primary_ok && tunnel_ok && tls_ok
                })
            }
        };
    if !is_bound {
        let resource = match target_kind {
            ProbeJobTargetKind::Connection => "connection",
            ProbeJobTargetKind::Sink => "sink",
        };
        return Err(ServerError::Forbidden(format!(
            "attaching a secret to a draft {resource} probe requires `keys:manage` permission unless the secret is already bound to a saved {resource} with the same kind, scheme, host, port, TLS mode, and SSH tunnel bastion"
        )));
    }
    Ok(())
}

async fn execute_probe(
    user: &AuthUser,
    state: &AppState,
    input: ProbeTargetInput,
) -> Result<ConnectionTestResponse> {
    user.require_permission(Permission::ConnectionsManage)?;
    if let ProbeTargetInput::Draft {
        target_kind,
        secret_id,
        ssh_tunnel_secret_id,
        kind,
        object_store_url,
        config,
        ..
    } = &input
    {
        authorize_draft_probe_secret_binding(
            user,
            state,
            *target_kind,
            *secret_id,
            *ssh_tunnel_secret_id,
            kind,
            object_store_url.as_deref(),
            config,
        )
        .await?;
    }

    let _permit = state
        .probe_semaphore
        .clone()
        .try_acquire_owned()
        .map_err(|_| {
            ServerError::TooManyRequests(
                "test probe concurrency limit reached; retry shortly".to_owned(),
            )
        })?;
    let started = Instant::now();

    let (
        target_kind,
        target_id,
        name,
        kind,
        object_store_url,
        config,
        secret_id,
        ssh_tunnel_secret_id,
        worker_zone,
    ) = match input {
        ProbeTargetInput::Draft {
            target_kind,
            name,
            kind,
            object_store_url,
            config,
            secret_id,
            ssh_tunnel_secret_id,
            worker_zone,
        } => (
            target_kind,
            None,
            name,
            kind,
            object_store_url,
            config,
            secret_id,
            ssh_tunnel_secret_id,
            normalize_optional_worker_zone(worker_zone.as_deref())
                .map_err(ServerError::Validation)?,
        ),
        ProbeTargetInput::Saved {
            target_kind: ProbeJobTargetKind::Connection,
            target_id,
        } => {
            let conn = state.store.get_connection(target_id).await?;
            if conn.workspace_id != user.workspace_id {
                return Err(ServerError::NotFound {
                    resource: "connection",
                    id: target_id.to_string(),
                });
            }
            if conn.is_sample {
                return Ok(ConnectionTestResponse {
                    ok: true,
                    status: ProbeStepStatus::Pass,
                    total_latency_ms: 0,
                    steps: vec![ProbeStepResult {
                        name: "Synthetic Sample Dataset".to_owned(),
                        status: ProbeStepStatus::Pass,
                        message: "Built-in synthetic sample source is ready for local catalog, classification, and policy preview without external network probes."
                            .to_owned(),
                        hint: None,
                        latency_ms: Some(0),
                    }],
                    job_id: None,
                    worker_id: None,
                });
            }
            (
                ProbeJobTargetKind::Connection,
                Some(target_id),
                Some(conn.name),
                conn.kind,
                None,
                conn.config,
                conn.secret_id,
                conn.ssh_tunnel_secret_id,
                conn.worker_zone,
            )
        }
        ProbeTargetInput::Saved {
            target_kind: ProbeJobTargetKind::Sink,
            target_id,
        } => {
            let sink = state.store.get_sink(target_id).await?;
            if sink.workspace_id != user.workspace_id {
                return Err(ServerError::NotFound {
                    resource: "sink",
                    id: target_id.to_string(),
                });
            }
            if sink.is_sample {
                return Ok(ConnectionTestResponse {
                    ok: true,
                    status: ProbeStepStatus::Pass,
                    total_latency_ms: 0,
                    steps: vec![ProbeStepResult {
                        name: "Synthetic Sample Dataset".to_owned(),
                        status: ProbeStepStatus::Pass,
                        message: "Built-in synthetic sample target sink is ready for local governance preview without external network probes."
                            .to_owned(),
                        hint: None,
                        latency_ms: Some(0),
                    }],
                    job_id: None,
                    worker_id: None,
                });
            }
            (
                ProbeJobTargetKind::Sink,
                Some(target_id),
                Some(sink.name),
                sink.kind,
                sink.object_store_url,
                sink.config,
                sink.secret_id,
                sink.ssh_tunnel_secret_id,
                sink.worker_zone,
            )
        }
    };

    let can_read_keys = user.has_permission(Permission::KeysRead);
    let (preflight, target) = match target_kind {
        ProbeJobTargetKind::Connection => {
            let req = TestConnectionRequest {
                name,
                kind,
                config,
                secret_id,
                ssh_tunnel_secret_id,
                worker_zone: worker_zone.clone(),
            };
            let preflight = preflight_connection_probe_for_user(
                state.store.as_ref(),
                &req,
                state.effective_probe_policy(),
                user.workspace_id,
                can_read_keys,
            )
            .await;
            let target = ProbeJobTargetSpec {
                target_kind: ProbeJobTargetKind::Connection,
                target_id,
                connector_kind: req.kind,
                config: req.config,
                object_store_url: None,
                secret_id: req.secret_id,
                ssh_tunnel_secret_id: req.ssh_tunnel_secret_id,
                worker_zone,
            };
            (preflight, target)
        }
        ProbeJobTargetKind::Sink => {
            let req = TestSinkRequest {
                name,
                kind,
                object_store_url,
                config,
                secret_id,
                ssh_tunnel_secret_id,
                worker_zone: worker_zone.clone(),
            };
            let preflight = preflight_sink_probe_for_user(
                state.store.as_ref(),
                &req,
                state.effective_probe_policy(),
                user.workspace_id,
                can_read_keys,
            )
            .await;
            let target = ProbeJobTargetSpec {
                target_kind: ProbeJobTargetKind::Sink,
                target_id,
                connector_kind: req.kind,
                config: req.config,
                object_store_url: req.object_store_url,
                secret_id: req.secret_id,
                ssh_tunnel_secret_id: req.ssh_tunnel_secret_id,
                worker_zone,
            };
            (preflight, target)
        }
    };

    dispatch_and_wait_probe(user, state, target, preflight, started).await
}

async fn test_connection_draft(
    user: AuthUser,
    State(state): State<AppState>,
    ApiJson(req): ApiJson<TestConnectionRequest>,
) -> Result<Json<ConnectionTestResponse>> {
    Ok(Json(
        execute_probe(
            &user,
            &state,
            ProbeTargetInput::Draft {
                target_kind: ProbeJobTargetKind::Connection,
                name: req.name,
                kind: req.kind,
                object_store_url: None,
                config: req.config,
                secret_id: req.secret_id,
                ssh_tunnel_secret_id: req.ssh_tunnel_secret_id,
                worker_zone: req.worker_zone,
            },
        )
        .await?,
    ))
}

async fn test_connection_by_id(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(connection_id): ApiPath<Uuid>,
) -> Result<Json<ConnectionTestResponse>> {
    Ok(Json(
        execute_probe(
            &user,
            &state,
            ProbeTargetInput::Saved {
                target_kind: ProbeJobTargetKind::Connection,
                target_id: connection_id,
            },
        )
        .await?,
    ))
}

async fn list_sinks(
    user: AuthUser,
    State(state): State<AppState>,
) -> Result<Json<Vec<SinkRecord>>> {
    user.require_permission(Permission::CatalogRead)?;
    let items: Vec<SinkRecord> = state
        .store
        .list_sinks()
        .await?
        .into_iter()
        .filter(|s| s.workspace_id == user.workspace_id)
        .collect();
    Ok(Json(items))
}

async fn get_sink(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(sink_id): ApiPath<Uuid>,
) -> Result<Json<SinkRecord>> {
    user.require_permission(Permission::CatalogRead)?;
    let sink = state.store.get_sink(sink_id).await?;
    if sink.workspace_id != user.workspace_id {
        return Err(ServerError::NotFound {
            resource: "sink",
            id: sink_id.to_string(),
        });
    }
    Ok(Json(sink))
}

async fn create_sink(
    user: AuthUser,
    State(state): State<AppState>,
    ApiJson(req): ApiJson<CreateSinkRequest>,
) -> Result<(StatusCode, Json<SinkRecord>)> {
    user.require_permission(Permission::ConnectionsManage)?;
    let created = state.store.create_sink(&user, req).await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::SinkCreated,
        "sink",
        created.id.to_string(),
        None,
        format!(
            "{} registered target sink \"{}\"",
            user.profile.username, created.name
        ),
        None,
        EventSeverity::Success,
    );
    Ok((StatusCode::CREATED, Json(created)))
}

async fn update_sink(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(sink_id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<UpdateSinkRequest>,
) -> Result<Json<SinkRecord>> {
    user.require_permission(Permission::ConnectionsManage)?;
    let updated = state.store.update_sink(&user, sink_id, req).await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::SinkUpdated,
        "sink",
        updated.id.to_string(),
        None,
        format!(
            "{} updated target sink \"{}\"",
            user.profile.username, updated.name
        ),
        None,
        EventSeverity::Info,
    );
    Ok(Json(updated))
}

async fn delete_sink(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(sink_id): ApiPath<Uuid>,
) -> Result<Json<DeleteSinkResponse>> {
    user.require_permission(Permission::ConnectionsManage)?;
    let deleted = state.store.delete_sink(&user, sink_id).await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::SinkDeleted,
        "sink",
        sink_id.to_string(),
        None,
        format!("{} deleted a target sink", user.profile.username),
        None,
        EventSeverity::Warning,
    );
    Ok(Json(deleted))
}

async fn list_sink_policy_tables(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(sink_id): ApiPath<Uuid>,
) -> Result<Json<Vec<SinkPolicyTablesEntry>>> {
    user.require_permission(Permission::CatalogRead)?;
    Ok(Json(
        state
            .store
            .list_sink_policy_tables(user.workspace_id, sink_id)
            .await?,
    ))
}

async fn seed_sample_dataset(
    user: AuthUser,
    State(state): State<AppState>,
) -> Result<Json<SeedSampleDatasetResponse>> {
    user.require_permission(Permission::ConnectionsManage)?;
    let seeded = state.store.seed_sample_dataset(Some(&user)).await?;
    if seeded.created {
        emit_event(
            &state,
            &user,
            RealtimeEventKind::ConnectionCreated,
            "connection",
            seeded.connection.id.to_string(),
            None,
            format!(
                "{} loaded sample source \"{}\"",
                user.profile.username, seeded.connection.name
            ),
            None,
            EventSeverity::Success,
        );
        emit_event(
            &state,
            &user,
            RealtimeEventKind::SinkCreated,
            "sink",
            seeded.sink.id.to_string(),
            None,
            format!(
                "{} loaded sample sink \"{}\"",
                user.profile.username, seeded.sink.name
            ),
            None,
            EventSeverity::Success,
        );
        emit_event(
            &state,
            &user,
            RealtimeEventKind::SnapshotDiscovered,
            "snapshot",
            seeded.snapshot.id.to_string(),
            Some(seeded.connection.id.to_string()),
            format!(
                "{} seeded sample snapshot \"{}\" ({} tables, {} classification suggestions)",
                user.profile.username,
                seeded.snapshot.snapshot_key,
                seeded.tables_count,
                seeded.suggestions_count,
            ),
            None,
            EventSeverity::Success,
        );
    }
    Ok(Json(seeded))
}

#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct DeleteSampleDatasetQuery {
    #[serde(default)]
    cascade: bool,
}

async fn delete_sample_dataset(
    user: AuthUser,
    State(state): State<AppState>,
    ApiQuery(query): ApiQuery<DeleteSampleDatasetQuery>,
) -> Result<Json<DeleteSampleDatasetResponse>> {
    user.require_permission(Permission::ConnectionsManage)?;
    if query.cascade {
        user.require_permission(Permission::PoliciesAuthor)?;
        user.require_permission(Permission::PipelinesManage)?;
    }
    let deleted = state
        .store
        .delete_sample_dataset(&user, query.cascade)
        .await?;
    if deleted.deleted {
        if deleted.connections_deleted > 0 {
            emit_event(
                &state,
                &user,
                RealtimeEventKind::ConnectionDeleted,
                "connection",
                sample_connection_id(user.workspace_id).to_string(),
                None,
                format!("{} removed the sample dataset", user.profile.username),
                None,
                EventSeverity::Info,
            );
        }
        if deleted.sinks_deleted > 0 {
            emit_event(
                &state,
                &user,
                RealtimeEventKind::SinkDeleted,
                "sink",
                sample_sink_id(user.workspace_id).to_string(),
                None,
                format!("{} removed the sample target sink", user.profile.username),
                None,
                EventSeverity::Info,
            );
        }
    }
    Ok(Json(deleted))
}

async fn test_sink_draft(
    user: AuthUser,
    State(state): State<AppState>,
    ApiJson(req): ApiJson<TestSinkRequest>,
) -> Result<Json<ConnectionTestResponse>> {
    Ok(Json(
        execute_probe(
            &user,
            &state,
            ProbeTargetInput::Draft {
                target_kind: ProbeJobTargetKind::Sink,
                name: req.name,
                kind: req.kind,
                object_store_url: req.object_store_url,
                config: req.config,
                secret_id: req.secret_id,
                ssh_tunnel_secret_id: req.ssh_tunnel_secret_id,
                worker_zone: req.worker_zone,
            },
        )
        .await?,
    ))
}

async fn test_sink_by_id(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(sink_id): ApiPath<Uuid>,
) -> Result<Json<ConnectionTestResponse>> {
    Ok(Json(
        execute_probe(
            &user,
            &state,
            ProbeTargetInput::Saved {
                target_kind: ProbeJobTargetKind::Sink,
                target_id: sink_id,
            },
        )
        .await?,
    ))
}

async fn get_probe_job(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(job_id): ApiPath<Uuid>,
) -> Result<Json<ProbeJob>> {
    user.require_permission(Permission::ConnectionsManage)?;
    Ok(Json(
        state.store.get_probe_job(user.workspace_id, job_id).await?,
    ))
}

async fn list_snapshots(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(connection_id): ApiPath<Uuid>,
) -> Result<Json<Vec<SourceSnapshot>>> {
    user.require_permission(Permission::CatalogRead)?;
    Ok(Json(
        state
            .store
            .list_snapshots(user.workspace_id, connection_id)
            .await?,
    ))
}

async fn enqueue_discovery_job(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(connection_id): ApiPath<Uuid>,
) -> Result<(StatusCode, Json<DiscoveryJob>)> {
    user.require_permission(Permission::ConnectionsManage)?;
    let job = state
        .store
        .enqueue_discovery_job(&user, connection_id)
        .await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::DiscoveryJobUpdated,
        "discovery_job",
        job.id.to_string(),
        Some(job.connection_id.to_string()),
        format!("{} queued a snapshot discovery scan", user.profile.username),
        None,
        EventSeverity::Info,
    );
    Ok((StatusCode::ACCEPTED, Json(job)))
}

async fn list_discovery_jobs(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(connection_id): ApiPath<Uuid>,
) -> Result<Json<Vec<DiscoveryJob>>> {
    user.require_permission(Permission::CatalogRead)?;
    Ok(Json(
        state
            .store
            .list_discovery_jobs(user.workspace_id, connection_id)
            .await?,
    ))
}

async fn cancel_discovery_job(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath((connection_id, job_id)): ApiPath<(Uuid, Uuid)>,
) -> Result<Json<DiscoveryJob>> {
    user.require_permission(Permission::ConnectionsManage)?;
    let job = state
        .store
        .cancel_discovery_job(&user, connection_id, job_id)
        .await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::DiscoveryJobUpdated,
        "discovery_job",
        job.id.to_string(),
        Some(job.connection_id.to_string()),
        format!(
            "{} cancelled a snapshot discovery scan",
            user.profile.username
        ),
        None,
        EventSeverity::Warning,
    );
    let deferred_outcomes = state
        .store
        .resolve_deferred_pipelines_for_discovery_job(job.id, Timestamp::now())
        .await?;
    crate::scheduler::publish_scheduled_tick_outcomes(&state.events, &deferred_outcomes);
    Ok(Json(job))
}

async fn get_catalog(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(snapshot_id): ApiPath<Uuid>,
) -> Result<Json<CatalogResponse>> {
    user.require_permission(Permission::CatalogRead)?;
    Ok(Json(
        state
            .store
            .get_catalog(user.workspace_id, snapshot_id)
            .await?,
    ))
}

#[derive(Debug, Default, Deserialize)]
struct SchemaChangesQuery {
    connection_id: Option<Uuid>,
    snapshot_id: Option<Uuid>,
    status: Option<SchemaChangeStatus>,
    severity: Option<SchemaChangeSeverity>,
    limit: Option<usize>,
    offset: Option<usize>,
}

async fn list_schema_changes(
    user: AuthUser,
    State(state): State<AppState>,
    ApiQuery(query): ApiQuery<SchemaChangesQuery>,
) -> Result<Json<Vec<SchemaChange>>> {
    user.require_permission(Permission::CatalogRead)?;
    Ok(Json(
        state
            .store
            .list_schema_changes(
                user.workspace_id,
                SchemaChangeListParams {
                    connection_id: query.connection_id,
                    snapshot_id: query.snapshot_id,
                    status: query.status,
                    severity: query.severity,
                    limit: query.limit,
                    offset: query.offset,
                },
            )
            .await?,
    ))
}

#[derive(Debug, Deserialize)]
struct SchemaChangesSummaryQuery {
    connection_id: Option<Uuid>,
}

async fn get_schema_changes_summary(
    user: AuthUser,
    State(state): State<AppState>,
    ApiQuery(query): ApiQuery<SchemaChangesSummaryQuery>,
) -> Result<Json<SchemaChangesSummary>> {
    user.require_permission(Permission::CatalogRead)?;
    Ok(Json(
        state
            .store
            .get_schema_changes_summary(
                user.workspace_id,
                SchemaChangesSummaryParams {
                    connection_id: query.connection_id,
                },
            )
            .await?,
    ))
}

async fn resolve_schema_change(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(change_id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<ResolveSchemaChangeRequest>,
) -> Result<Json<SchemaChange>> {
    user.require_permission(Permission::PoliciesAuthor)?;
    let updated = state
        .store
        .resolve_schema_change(&user, change_id, req)
        .await?;
    Ok(Json(updated))
}

async fn preview_schema_changes_for_draft(
    user: AuthUser,
    State(state): State<AppState>,
    ApiJson(req): ApiJson<PreviewSchemaChangesForDraftRequest>,
) -> Result<Json<PreviewSchemaChangesForDraftResponse>> {
    user.require_permission(Permission::PoliciesAuthor)?;
    let preview = state
        .store
        .preview_schema_changes_for_draft(user.workspace_id, req)
        .await?;
    Ok(Json(preview))
}

async fn apply_schema_changes_to_draft(
    user: AuthUser,
    State(state): State<AppState>,
    ApiJson(req): ApiJson<ApplySchemaChangesToDraftRequest>,
) -> Result<(StatusCode, Json<ApplySchemaChangesToDraftResponse>)> {
    user.require_permission(Permission::PoliciesAuthor)?;
    let staged = state
        .store
        .apply_schema_changes_to_draft(&user, req)
        .await?;
    let count = staged.applied_schema_change_ids.len();
    emit_event(
        &state,
        &user,
        RealtimeEventKind::PolicyVersionCreated,
        "policy_version",
        staged.draft_version.id.to_string(),
        Some(staged.policy_id.to_string()),
        format!(
            "{} staged draft policy \"{}\" v{} from {} schema {}",
            user.profile.username,
            staged.policy_name,
            staged.draft_version.version,
            count,
            if count == 1 { "change" } else { "changes" },
        ),
        None,
        EventSeverity::Info,
    );
    Ok((StatusCode::CREATED, Json(staged)))
}

async fn upsert_doc(
    user: AuthUser,
    State(state): State<AppState>,
    ApiJson(req): ApiJson<UpsertDocRequest>,
) -> Result<Json<DocEntry>> {
    user.require_permission(Permission::DocsWrite)?;
    let saved = state.store.upsert_doc(&user, req).await?;
    emit_event_with_route_context(
        &state,
        &user,
        RealtimeEventKind::CatalogDocUpdated,
        "doc",
        saved.id.to_string(),
        Some(saved.object_ref.clone()),
        Some(crate::events::RealtimeEventRouteContext {
            table: Some(saved.object_ref.clone()),
            ..Default::default()
        }),
        format!(
            "{} updated {:?} documentation for {}",
            user.profile.username, saved.object_kind, saved.object_ref
        ),
        None,
        EventSeverity::Info,
    );
    Ok(Json(saved))
}

#[derive(Debug, Default, Deserialize)]
struct ClassificationsQuery {
    status: Option<SuggestionStatus>,
    table_ref: Option<String>,
    label: Option<ClassificationLabel>,
    min_score: Option<u32>,
    search: Option<String>,
    limit: Option<usize>,
    offset: Option<usize>,
}

async fn list_classifications(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(snapshot_id): ApiPath<Uuid>,
    ApiQuery(query): ApiQuery<ClassificationsQuery>,
) -> Result<Json<ClassificationListResponse>> {
    user.require_permission(Permission::CatalogRead)?;
    // Viewers cannot see sample values (docs/plan/01-goals.md).
    let include_masked_samples = user.has_permission(Permission::SamplesViewMasked);
    Ok(Json(
        state
            .store
            .list_classifications(
                user.workspace_id,
                snapshot_id,
                include_masked_samples,
                ClassificationListParams {
                    status: query.status,
                    table_ref: query.table_ref,
                    label: query.label,
                    min_score: query.min_score,
                    search: query.search,
                    limit: query.limit,
                    offset: query.offset,
                },
            )
            .await?,
    ))
}

async fn review_classification(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(suggestion_id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<ReviewClassificationRequest>,
) -> Result<Json<ClassificationRecord>> {
    user.require_permission(Permission::ClassificationsReview)?;
    let decision = format!("{:?}", req.decision).to_lowercase();
    let reviewed = state
        .store
        .review_classification(&user, suggestion_id, req)
        .await?;
    let route_context = state
        .store
        .get_suggestion_route_context(suggestion_id)
        .await
        .ok()
        .flatten();
    emit_event_with_route_context(
        &state,
        &user,
        RealtimeEventKind::ClassificationReviewed,
        "classification",
        reviewed.id.to_string(),
        Some(reviewed.column_id.to_string()),
        route_context,
        format!(
            "{} {} classification ({})",
            user.profile.username,
            decision,
            reviewed.label.as_str()
        ),
        None,
        EventSeverity::Info,
    );
    Ok(Json(reviewed))
}

async fn list_classification_rule_packs(
    user: AuthUser,
    State(state): State<AppState>,
) -> Result<Json<Vec<ClassificationRulePackRecord>>> {
    user.require_permission(Permission::CatalogRead)?;
    let items: Vec<ClassificationRulePackRecord> = state
        .store
        .list_classification_rule_packs()
        .await?
        .into_iter()
        .filter(|p| p.built_in || p.workspace_id == user.workspace_id)
        .collect();
    Ok(Json(items))
}

async fn create_classification_rule_pack(
    user: AuthUser,
    State(state): State<AppState>,
    ApiJson(req): ApiJson<CreateClassificationRulePackRequest>,
) -> Result<(StatusCode, Json<ClassificationRulePackRecord>)> {
    user.require_permission(Permission::ClassificationsRulesManage)?;
    let created = state
        .store
        .create_classification_rule_pack(&user, req)
        .await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::ClassificationRulePackCreated,
        "classification_rule_pack",
        created.id.to_string(),
        None,
        format!(
            "{} created custom rule pack `{}` (v{}, {} rules)",
            user.profile.username,
            created.name,
            created.version,
            created.rules.len()
        ),
        None,
        EventSeverity::Info,
    );
    Ok((StatusCode::CREATED, Json(created)))
}

async fn update_classification_rule_pack(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(pack_id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<UpdateClassificationRulePackRequest>,
) -> Result<Json<ClassificationRulePackRecord>> {
    user.require_permission(Permission::ClassificationsRulesManage)?;
    let updated = state
        .store
        .update_classification_rule_pack(&user, pack_id, req)
        .await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::ClassificationRulePackUpdated,
        "classification_rule_pack",
        updated.id.to_string(),
        None,
        format!(
            "{} updated custom rule pack `{}` (enabled={})",
            user.profile.username, updated.name, updated.enabled
        ),
        None,
        EventSeverity::Info,
    );
    Ok(Json(updated))
}

async fn delete_classification_rule_pack(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(pack_id): ApiPath<Uuid>,
) -> Result<Json<DeleteClassificationRulePackResponse>> {
    user.require_permission(Permission::ClassificationsRulesManage)?;
    let deleted = state
        .store
        .delete_classification_rule_pack(&user, pack_id)
        .await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::ClassificationRulePackDeleted,
        "classification_rule_pack",
        deleted.id.to_string(),
        None,
        format!(
            "{} deleted custom rule pack {}",
            user.profile.username, deleted.id
        ),
        None,
        EventSeverity::Warning,
    );
    Ok(Json(deleted))
}

async fn list_transform_presets(
    user: AuthUser,
    State(state): State<AppState>,
) -> Result<Json<Vec<TransformPresetRecord>>> {
    user.require_permission(Permission::CatalogRead)?;
    let items: Vec<TransformPresetRecord> = state
        .store
        .list_transform_presets()
        .await?
        .into_iter()
        .filter(|p| p.built_in || p.workspace_id == user.workspace_id)
        .collect();
    Ok(Json(items))
}

async fn create_transform_preset(
    user: AuthUser,
    State(state): State<AppState>,
    ApiJson(req): ApiJson<CreateTransformPresetRequest>,
) -> Result<(StatusCode, Json<TransformPresetRecord>)> {
    user.require_permission(Permission::PoliciesAuthor)?;
    let created = state.store.create_transform_preset(&user, req).await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::TransformPresetCreated,
        "transform_preset",
        created.id.to_string(),
        None,
        format!(
            "{} created transform preset `{}` ({})",
            user.profile.username,
            created.name,
            created.action.as_str()
        ),
        None,
        EventSeverity::Info,
    );
    Ok((StatusCode::CREATED, Json(created)))
}

async fn update_transform_preset(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(preset_id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<UpdateTransformPresetRequest>,
) -> Result<Json<TransformPresetRecord>> {
    user.require_permission(Permission::PoliciesAuthor)?;
    let updated = state
        .store
        .update_transform_preset(&user, preset_id, req)
        .await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::TransformPresetUpdated,
        "transform_preset",
        updated.id.to_string(),
        None,
        format!(
            "{} updated transform preset `{}` ({})",
            user.profile.username,
            updated.name,
            updated.action.as_str()
        ),
        None,
        EventSeverity::Info,
    );
    Ok(Json(updated))
}

async fn delete_transform_preset(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(preset_id): ApiPath<Uuid>,
) -> Result<Json<DeleteTransformPresetResponse>> {
    user.require_permission(Permission::PoliciesAuthor)?;
    let deleted = state
        .store
        .delete_transform_preset(&user, preset_id)
        .await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::TransformPresetDeleted,
        "transform_preset",
        deleted.id.to_string(),
        None,
        format!(
            "{} deleted transform preset {}",
            user.profile.username, deleted.id
        ),
        None,
        EventSeverity::Warning,
    );
    Ok(Json(deleted))
}

#[derive(Debug, Default, Deserialize)]
struct TransformPresetUsageQuery {
    include_occurrences: Option<bool>,
    preset_id: Option<Uuid>,
}

async fn list_transform_preset_usage(
    user: AuthUser,
    State(state): State<AppState>,
    ApiQuery(query): ApiQuery<TransformPresetUsageQuery>,
) -> Result<Json<Vec<TransformPresetUsage>>> {
    user.require_permission(Permission::CatalogRead)?;
    Ok(Json(
        state
            .store
            .list_transform_preset_usage(
                user.workspace_id,
                crate::store::TransformPresetUsageParams {
                    include_occurrences: query.include_occurrences,
                    preset_id: query.preset_id,
                },
            )
            .await?,
    ))
}

#[derive(Debug, Default, Deserialize)]
struct ExportTransformPresetsQuery {
    ids: Option<String>,
}

async fn export_transform_presets(
    user: AuthUser,
    State(state): State<AppState>,
    ApiQuery(query): ApiQuery<ExportTransformPresetsQuery>,
) -> Result<Json<TransformPresetExportBundle>> {
    user.require_permission(Permission::CatalogRead)?;
    let parsed_ids = match query.ids {
        Some(raw) if !raw.trim().is_empty() => {
            let mut ids = Vec::new();
            for part in raw.split(',') {
                let trimmed = part.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let id = Uuid::parse_str(trimmed).map_err(|_| {
                    ServerError::Validation(format!(
                        "invalid preset UUID `{trimmed}` in `ids` query parameter"
                    ))
                })?;
                ids.push(id);
            }
            if ids.is_empty() { None } else { Some(ids) }
        }
        _ => None,
    };
    Ok(Json(
        state
            .store
            .export_transform_presets(user.workspace_id, parsed_ids)
            .await?,
    ))
}

fn validate_json_nesting_depth(bytes: &[u8], max_depth: usize) -> Result<()> {
    let mut depth = 0usize;
    let mut in_string = false;
    let mut escaped = false;
    for &b in bytes {
        if in_string {
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                in_string = false;
            }
            continue;
        }
        match b {
            b'"' => in_string = true,
            b'{' | b'[' => {
                depth = depth.saturating_add(1);
                if depth > max_depth {
                    return Err(ServerError::Validation(format!(
                        "import JSON nesting exceeds maximum depth of {max_depth}"
                    )));
                }
            }
            b'}' | b']' => depth = depth.saturating_sub(1),
            _ => {}
        }
    }
    Ok(())
}

async fn validate_transform_preset_import_depth(
    request: axum::extract::Request,
    next: axum::middleware::Next,
) -> Result<axum::response::Response> {
    let (parts, body) = request.into_parts();
    let bytes = axum::body::to_bytes(body, TRANSFORM_PRESET_IMPORT_MAX_BODY_BYTES)
        .await
        .map_err(|_| {
            ServerError::BadRequest(
                "transform preset import payload exceeds the 1 MiB limit".to_owned(),
            )
        })?;
    validate_json_nesting_depth(&bytes, MAX_TRANSFORM_PRESET_IMPORT_JSON_DEPTH)?;
    let rebuilt = axum::extract::Request::from_parts(parts, axum::body::Body::from(bytes));
    Ok(next.run(rebuilt).await)
}

async fn import_transform_presets(
    user: AuthUser,
    State(state): State<AppState>,
    ApiJson(req): ApiJson<ImportTransformPresetsRequest>,
) -> Result<Json<ImportTransformPresetsResponse>> {
    user.require_permission(Permission::PoliciesAuthor)?;
    let response = state.store.import_transform_presets(&user, req).await?;
    let total_imported = response.created_count + response.renamed_count;
    if total_imported > 0 {
        emit_event(
            &state,
            &user,
            RealtimeEventKind::TransformPresetCreated,
            "transform_preset",
            "batch".to_owned(),
            None,
            format!(
                "{} imported {total_imported} transform preset(s)",
                user.profile.username
            ),
            None,
            EventSeverity::Info,
        );
    }
    Ok(Json(response))
}

async fn propagate_transform_preset(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(preset_id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<PropagateTransformPresetRequest>,
) -> Result<Json<PropagateTransformPresetResponse>> {
    user.require_permission(Permission::PoliciesAuthor)?;
    let response = state
        .store
        .propagate_transform_preset(&user, preset_id, req)
        .await?;
    if response.drafts_created > 0 || response.drafts_updated > 0 {
        emit_event(
            &state,
            &user,
            RealtimeEventKind::TransformPresetUpdated,
            "transform_preset",
            response.preset_id.to_string(),
            None,
            format!(
                "{} propagated transform preset `{}` to {} policy draft(s)",
                user.profile.username,
                response.preset_name,
                response.drafts_created + response.drafts_updated
            ),
            None,
            EventSeverity::Info,
        );
        for item in &response.policies {
            if matches!(
                item.outcome,
                PropagatePolicyDraftOutcome::CreatedDraft
                    | PropagatePolicyDraftOutcome::UpdatedDraft
            ) && let (Some(version), Some(version_id)) = (item.version, item.version_id)
            {
                emit_event(
                    &state,
                    &user,
                    RealtimeEventKind::PolicyVersionCreated,
                    "policy_version",
                    version_id.to_string(),
                    Some(item.policy_id.to_string()),
                    format!(
                        "{} propagated preset `{}` into policy `{}` v{version} draft",
                        user.profile.username, response.preset_name, item.policy_name
                    ),
                    None,
                    EventSeverity::Info,
                );
            }
        }
    }
    Ok(Json(response))
}

async fn unmask_sample(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(sample_id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<UnmaskSampleRequest>,
) -> Result<Json<UnmaskSampleResponse>> {
    // Strictly requires `samples:unmask` (Approver by default, never Viewer/Steward/Operator/Admin).
    user.require_permission(Permission::SamplesUnmask)?;
    let resp = state.store.unmask_sample(&user, sample_id, req).await?;
    let route_context = state
        .store
        .get_suggestion_route_context(sample_id)
        .await
        .ok()
        .flatten();
    // SECURITY: NEVER include any sample values in real-time events — metadata only!
    emit_event_with_route_context(
        &state,
        &user,
        RealtimeEventKind::SampleUnmasked,
        "sample",
        sample_id.to_string(),
        None,
        route_context,
        format!(
            "{} performed an audited sample unmask",
            user.profile.username
        ),
        None,
        EventSeverity::Warning,
    );
    Ok(Json(resp))
}

#[derive(Debug, Default, Deserialize)]
struct ListPoliciesQuery {
    #[serde(default)]
    include_archived: bool,
}

async fn list_policies(
    user: AuthUser,
    State(state): State<AppState>,
    ApiQuery(query): ApiQuery<ListPoliciesQuery>,
) -> Result<Json<Vec<Policy>>> {
    user.require_permission(Permission::CatalogRead)?;
    let items: Vec<Policy> = state
        .store
        .list_policies(query.include_archived)
        .await?
        .into_iter()
        .filter(|p| p.workspace_id == user.workspace_id)
        .collect();
    Ok(Json(items))
}

async fn get_policy(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(policy_id): ApiPath<Uuid>,
) -> Result<Json<Policy>> {
    user.require_permission(Permission::CatalogRead)?;
    let policy = state.store.get_policy(policy_id).await?;
    if policy.workspace_id != user.workspace_id {
        return Err(ServerError::NotFound {
            resource: "policy",
            id: policy_id.to_string(),
        });
    }
    Ok(Json(policy))
}

async fn create_policy(
    user: AuthUser,
    State(state): State<AppState>,
    ApiJson(req): ApiJson<CreatePolicyRequest>,
) -> Result<(StatusCode, Json<Policy>)> {
    user.require_permission(Permission::PoliciesAuthor)?;
    let created = state.store.create_policy(&user, req).await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::PolicyCreated,
        "policy",
        created.id.to_string(),
        None,
        format!(
            "{} created policy \"{}\"",
            user.profile.username, created.name
        ),
        None,
        EventSeverity::Success,
    );
    Ok((StatusCode::CREATED, Json(created)))
}

async fn update_policy(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(policy_id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<UpdatePolicyRequest>,
) -> Result<Json<Policy>> {
    user.require_permission(Permission::PoliciesAuthor)?;
    let updated = state.store.update_policy(&user, policy_id, req).await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::PolicyUpdated,
        "policy",
        updated.id.to_string(),
        None,
        format!(
            "{} updated policy \"{}\"",
            user.profile.username, updated.name
        ),
        None,
        EventSeverity::Info,
    );
    Ok(Json(updated))
}

async fn clone_policy(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(source_policy_id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<ClonePolicyRequest>,
) -> Result<(StatusCode, Json<Policy>)> {
    user.require_permission(Permission::PoliciesAuthor)?;
    let cloned = state
        .store
        .clone_policy(&user, source_policy_id, req)
        .await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::PolicyCreated,
        "policy",
        cloned.id.to_string(),
        Some(source_policy_id.to_string()),
        format!(
            "{} cloned policy \"{}\"",
            user.profile.username, cloned.name
        ),
        None,
        EventSeverity::Success,
    );
    Ok((StatusCode::CREATED, Json(cloned)))
}

async fn get_policy_inheritance(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(policy_id): ApiPath<Uuid>,
) -> Result<Json<PolicyInheritanceStatusResponse>> {
    user.require_permission(Permission::CatalogRead)?;
    Ok(Json(
        state
            .store
            .get_policy_inheritance(user.workspace_id, policy_id)
            .await?,
    ))
}

async fn sync_policy_with_parent(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(policy_id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<SyncPolicyWithParentRequest>,
) -> Result<(StatusCode, Json<SyncPolicyWithParentResponse>)> {
    user.require_permission(Permission::PoliciesAuthor)?;
    let synced = state
        .store
        .sync_policy_with_parent(&user, policy_id, req)
        .await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::PolicyVersionCreated,
        "policy_version",
        synced.version.id.to_string(),
        Some(policy_id.to_string()),
        format!(
            "{} synced child policy \"{}\" with parent v{} (draft v{})",
            user.profile.username,
            synced.policy.name,
            synced.to_parent_version,
            synced.version.version
        ),
        None,
        EventSeverity::Success,
    );
    Ok((StatusCode::CREATED, Json(synced)))
}

async fn detach_policy(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(policy_id): ApiPath<Uuid>,
) -> Result<Json<Policy>> {
    user.require_permission(Permission::PoliciesAuthor)?;
    let detached = state.store.detach_policy(&user, policy_id).await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::PolicyUpdated,
        "policy",
        detached.id.to_string(),
        None,
        format!(
            "{} detached policy \"{}\" from its parent",
            user.profile.username, detached.name
        ),
        None,
        EventSeverity::Info,
    );
    Ok(Json(detached))
}

async fn archive_policy(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(policy_id): ApiPath<Uuid>,
) -> Result<Json<Policy>> {
    user.require_permission(Permission::PoliciesAuthor)?;
    let archived = state.store.archive_policy(&user, policy_id).await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::PolicyArchived,
        "policy",
        archived.id.to_string(),
        None,
        format!(
            "{} archived policy \"{}\"",
            user.profile.username, archived.name
        ),
        None,
        EventSeverity::Warning,
    );
    Ok(Json(archived))
}

async fn restore_policy(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(policy_id): ApiPath<Uuid>,
) -> Result<Json<Policy>> {
    user.require_permission(Permission::PoliciesAuthor)?;
    let restored = state.store.restore_policy(&user, policy_id).await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::PolicyRestored,
        "policy",
        restored.id.to_string(),
        None,
        format!(
            "{} restored policy \"{}\"",
            user.profile.username, restored.name
        ),
        None,
        EventSeverity::Success,
    );
    Ok(Json(restored))
}

fn default_include_definition() -> bool {
    true
}

#[derive(Debug, Deserialize)]
struct ListPolicyVersionsQuery {
    state: Option<PolicyVersionState>,
    #[serde(default = "default_include_definition")]
    include_definition: bool,
}

async fn list_policy_versions(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(policy_id): ApiPath<Uuid>,
    ApiQuery(query): ApiQuery<ListPolicyVersionsQuery>,
) -> Result<Json<Vec<PolicyVersionSummary>>> {
    user.require_permission(Permission::CatalogRead)?;
    Ok(Json(
        state
            .store
            .list_policy_versions(
                user.workspace_id,
                policy_id,
                query.state,
                query.include_definition,
            )
            .await?,
    ))
}

async fn create_policy_version(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(policy_id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<CreatePolicyVersionRequest>,
) -> Result<(StatusCode, Json<PolicyVersion>)> {
    user.require_permission(Permission::PoliciesAuthor)?;
    let created = state
        .store
        .create_policy_version(&user, policy_id, req)
        .await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::PolicyVersionCreated,
        "policy_version",
        created.id.to_string(),
        Some(policy_id.to_string()),
        format!(
            "{} saved draft policy version v{}",
            user.profile.username, created.version
        ),
        None,
        EventSeverity::Info,
    );
    Ok((StatusCode::CREATED, Json(created)))
}

async fn submit_policy_version(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath((policy_id, version)): ApiPath<(Uuid, u32)>,
) -> Result<Json<PolicyVersion>> {
    user.require_permission(Permission::PoliciesAuthor)?;
    let submitted = state
        .store
        .submit_policy_version(&user, policy_id, version)
        .await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::PolicyVersionSubmitted,
        "policy_version",
        submitted.id.to_string(),
        Some(policy_id.to_string()),
        format!(
            "{} submitted policy v{} for four-eyes approval",
            user.profile.username, submitted.version
        ),
        None,
        EventSeverity::Info,
    );
    Ok(Json(submitted))
}

async fn approve_policy_version(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath((policy_id, version)): ApiPath<(Uuid, u32)>,
    ApiJson(req): ApiJson<ApprovalDecisionRequest>,
) -> Result<Json<PolicyDecisionResponse>> {
    user.require_permission(Permission::PoliciesApprove)?;
    let decision = state
        .store
        .approve_policy_version(&user, policy_id, version, req)
        .await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::PolicyVersionApproved,
        "policy_version",
        decision.policy_version.id.to_string(),
        Some(policy_id.to_string()),
        format!(
            "{} approved policy v{}",
            user.profile.username, decision.policy_version.version
        ),
        None,
        EventSeverity::Success,
    );
    Ok(Json(decision))
}

async fn reject_policy_version(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath((policy_id, version)): ApiPath<(Uuid, u32)>,
    ApiJson(req): ApiJson<ApprovalDecisionRequest>,
) -> Result<Json<PolicyDecisionResponse>> {
    user.require_permission(Permission::PoliciesApprove)?;
    let decision = state
        .store
        .reject_policy_version(&user, policy_id, version, req)
        .await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::PolicyVersionRejected,
        "policy_version",
        decision.policy_version.id.to_string(),
        Some(policy_id.to_string()),
        format!(
            "{} rejected policy v{}",
            user.profile.username, decision.policy_version.version
        ),
        None,
        EventSeverity::Warning,
    );
    Ok(Json(decision))
}

#[derive(Debug, Deserialize)]
struct ExportPolicyQuery {
    version: Option<u32>,
}

async fn export_policy(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(policy_id): ApiPath<Uuid>,
    ApiQuery(query): ApiQuery<ExportPolicyQuery>,
) -> Result<Json<PolicyExport>> {
    user.require_permission(Permission::CatalogRead)?;
    Ok(Json(
        state
            .store
            .export_policy(user.workspace_id, policy_id, query.version)
            .await?,
    ))
}

#[derive(Debug)]
struct ApprovalQueueQuery {
    show_all: bool,
    include_policy_ids: Vec<Uuid>,
    version_id: Option<Uuid>,
    include_definitions: bool,
    limit: Option<usize>,
    offset: Option<usize>,
}

impl Default for ApprovalQueueQuery {
    fn default() -> Self {
        Self {
            show_all: false,
            include_policy_ids: Vec::new(),
            version_id: None,
            include_definitions: true,
            limit: None,
            offset: None,
        }
    }
}

impl<S> FromRequestParts<S> for ApprovalQueueQuery
where
    S: Send + Sync,
{
    type Rejection = ServerError;

    async fn from_request_parts(
        parts: &mut Parts,
        _state: &S,
    ) -> std::result::Result<Self, Self::Rejection> {
        let mut parsed = Self::default();
        let mut seen_show_all = false;
        let mut seen_version_id = false;
        let mut seen_include_definitions = false;
        let mut seen_limit = false;
        let mut seen_offset = false;
        let Some(raw_query) = parts.uri.query() else {
            return Ok(parsed);
        };
        for pair in raw_query.split('&') {
            if pair.is_empty() {
                continue;
            }
            let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
            match key {
                "show_all" => {
                    if seen_show_all {
                        return Err(ServerError::Validation(
                            "invalid query parameter format".to_owned(),
                        ));
                    }
                    seen_show_all = true;
                    parsed.show_all = match value {
                        "true" => true,
                        "false" => false,
                        _ => {
                            return Err(ServerError::Validation(
                                "invalid query parameter format".to_owned(),
                            ));
                        }
                    };
                }
                "include_policy_id" => {
                    let id = Uuid::parse_str(value).map_err(|_| {
                        ServerError::Validation("invalid query parameter format".to_owned())
                    })?;
                    parsed.include_policy_ids.push(id);
                }
                "version_id" => {
                    if seen_version_id {
                        return Err(ServerError::Validation(
                            "invalid query parameter format".to_owned(),
                        ));
                    }
                    seen_version_id = true;
                    let id = Uuid::parse_str(value).map_err(|_| {
                        ServerError::Validation("invalid query parameter format".to_owned())
                    })?;
                    parsed.version_id = Some(id);
                }
                "include_definitions" => {
                    if seen_include_definitions {
                        return Err(ServerError::Validation(
                            "invalid query parameter format".to_owned(),
                        ));
                    }
                    seen_include_definitions = true;
                    parsed.include_definitions = match value {
                        "true" => true,
                        "false" => false,
                        _ => {
                            return Err(ServerError::Validation(
                                "invalid query parameter format".to_owned(),
                            ));
                        }
                    };
                }
                "limit" => {
                    if seen_limit {
                        return Err(ServerError::Validation(
                            "invalid query parameter format".to_owned(),
                        ));
                    }
                    seen_limit = true;
                    let limit = value.parse::<usize>().map_err(|_| {
                        ServerError::Validation("invalid query parameter format".to_owned())
                    })?;
                    if limit == 0 {
                        return Err(ServerError::Validation(
                            "invalid query parameter format".to_owned(),
                        ));
                    }
                    parsed.limit = Some(limit);
                }
                "offset" => {
                    if seen_offset {
                        return Err(ServerError::Validation(
                            "invalid query parameter format".to_owned(),
                        ));
                    }
                    seen_offset = true;
                    let offset = value.parse::<usize>().map_err(|_| {
                        ServerError::Validation("invalid query parameter format".to_owned())
                    })?;
                    parsed.offset = Some(offset);
                }
                _ => {}
            }
        }
        Ok(parsed)
    }
}

async fn list_approval_queue(
    user: AuthUser,
    State(state): State<AppState>,
    query: ApprovalQueueQuery,
) -> Result<Json<Vec<ApprovalQueueEntry>>> {
    user.require_permission(Permission::CatalogRead)?;
    Ok(Json(
        state
            .store
            .list_approval_queue(
                user.workspace_id,
                query.show_all,
                &query.include_policy_ids,
                query.version_id,
                query.include_definitions,
                query.limit,
                query.offset,
            )
            .await?,
    ))
}

async fn preview_policy_columns(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(policy_id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<crate::models::PolicyPreviewRequest>,
) -> Result<Json<crate::models::PolicyPreviewResponse>> {
    user.require_permission(Permission::SamplesViewMasked)?;
    if !user.has_permission(Permission::PoliciesAuthor)
        && !user.has_permission(Permission::PoliciesApprove)
    {
        return Err(ServerError::Forbidden(
            "endpoint requires permission `policies:author` or `policies:approve`".to_owned(),
        ));
    }
    if req.use_unmasked {
        user.require_permission(Permission::SamplesUnmask)?;
    }

    // Stateless preview: never mutates policy versions and never broadcasts sample values over WS.
    let ctx = state
        .store
        .load_policy_preview_context(&user, policy_id, &req)
        .await?;
    let resp =
        tokio::task::spawn_blocking(move || crate::preview::execute_policy_preview(&req, &ctx))
            .await
            .map_err(|err| ServerError::Internal(format!("preview task failed: {err}")))??;
    Ok(Json(resp))
}

async fn policy_privacy_summary(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(policy_id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<crate::models::PolicyPrivacySummaryRequest>,
) -> Result<Json<crate::models::PolicyPrivacySummaryResponse>> {
    user.require_permission(Permission::CatalogRead)?;
    let ctx = state
        .store
        .load_policy_privacy_summary_context(user.workspace_id, policy_id, &req)
        .await?;
    let resp = tokio::task::spawn_blocking(move || {
        crate::privacy::compute_policy_privacy_summary(&ctx.as_input())
    })
    .await
    .map_err(|err| ServerError::Internal(format!("privacy summary task failed: {err}")))?;
    Ok(Json(resp))
}

async fn policy_subset_estimate(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(policy_id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<crate::models::PolicySubsetEstimateRequest>,
) -> Result<Json<crate::models::PolicySubsetEstimateResponse>> {
    user.require_permission(Permission::CatalogRead)?;
    let ctx = state
        .store
        .load_policy_subset_estimate_context(user.workspace_id, policy_id, &req)
        .await?;
    let resp = tokio::task::spawn_blocking(move || {
        crate::subset_estimate::compute_policy_subset_estimate(&ctx.as_input())
    })
    .await
    .map_err(|err| ServerError::Internal(format!("subset estimate task failed: {err}")))??;
    Ok(Json(resp))
}

async fn validate_policy_predicate(
    user: AuthUser,
    State(state): State<AppState>,
    ApiJson(req): ApiJson<crate::models::ValidatePredicateRequest>,
) -> Result<Json<crate::models::ValidatePredicateResponse>> {
    user.require_permission(Permission::CatalogRead)?;
    let trimmed = req.predicate.trim();
    if trimmed.is_empty() {
        return Ok(Json(crate::models::ValidatePredicateResponse {
            valid: false,
            error: Some("Predicate must not be empty.".to_owned()),
            referenced_columns: Vec::new(),
        }));
    }

    let validate_permit = state
        .predicate_validate_semaphore
        .clone()
        .try_acquire_owned()
        .map_err(|_| {
            ServerError::TooManyRequests(
                "predicate validation concurrency limit reached; retry shortly".to_owned(),
            )
        })?;

    let owned = trimmed.to_owned();
    let parsed = match tokio::task::spawn_blocking(move || {
        // Keep the concurrency permit alive for the full duration of blocking
        // predicate parsing even if the caller's future is cancelled or times out.
        let _permit = validate_permit;
        unbak_policy::RowPredicate::parse(&owned)
    })
    .await
    .map_err(|err| ServerError::Internal(format!("predicate validation task failed: {err}")))?
    {
        Ok(parsed) => parsed,
        Err(err) => {
            return Ok(Json(crate::models::ValidatePredicateResponse {
                valid: false,
                error: Some(err.to_string()),
                referenced_columns: Vec::new(),
            }));
        }
    };

    let referenced_columns: Vec<String> = parsed.referenced_columns().into_iter().collect();
    if !req.columns.is_empty() {
        let allowed: std::collections::HashSet<&str> =
            req.columns.iter().map(String::as_str).collect();
        let unknown: Vec<&str> = referenced_columns
            .iter()
            .map(String::as_str)
            .filter(|col| !allowed.contains(col))
            .collect();
        if !unknown.is_empty() {
            let target = req
                .table_name
                .as_deref()
                .map(str::trim)
                .filter(|name| !name.is_empty())
                .map(|name| format!(" in {name}"))
                .unwrap_or_default();
            let error = if unknown.len() == 1 {
                format!("Unknown column \"{}\"{target}.", unknown[0])
            } else {
                let joined = unknown
                    .iter()
                    .map(|col| format!("\"{col}\""))
                    .collect::<Vec<_>>()
                    .join(", ");
                format!("Unknown columns {joined}{target}.")
            };
            return Ok(Json(crate::models::ValidatePredicateResponse {
                valid: false,
                error: Some(error),
                referenced_columns,
            }));
        }
    }

    Ok(Json(crate::models::ValidatePredicateResponse {
        valid: true,
        error: None,
        referenced_columns,
    }))
}

async fn list_pipeline_tags(
    user: AuthUser,
    State(state): State<AppState>,
) -> Result<Json<Vec<PipelineTag>>> {
    user.require_permission(Permission::CatalogRead)?;
    let items: Vec<PipelineTag> = state
        .store
        .list_pipeline_tags()
        .await?
        .into_iter()
        .filter(|t| t.workspace_id == user.workspace_id)
        .collect();
    Ok(Json(items))
}

async fn create_pipeline_tag(
    user: AuthUser,
    State(state): State<AppState>,
    ApiJson(req): ApiJson<CreatePipelineTagRequest>,
) -> Result<(StatusCode, Json<PipelineTag>)> {
    user.require_permission(Permission::PipelinesManage)?;
    let created = state.store.create_pipeline_tag(&user, req).await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::PipelineUpdated,
        "pipeline_tag",
        created.id.to_string(),
        None,
        format!(
            "{} created pipeline tag \"{}\"",
            user.profile.username, created.name
        ),
        None,
        EventSeverity::Success,
    );
    Ok((StatusCode::CREATED, Json(created)))
}

async fn update_pipeline_tag(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(tag_id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<UpdatePipelineTagRequest>,
) -> Result<Json<PipelineTag>> {
    user.require_permission(Permission::PipelinesManage)?;
    let updated = state.store.update_pipeline_tag(&user, tag_id, req).await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::PipelineUpdated,
        "pipeline_tag",
        updated.id.to_string(),
        None,
        format!(
            "{} updated pipeline tag \"{}\"",
            user.profile.username, updated.name
        ),
        None,
        EventSeverity::Info,
    );
    Ok(Json(updated))
}

async fn delete_pipeline_tag(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(tag_id): ApiPath<Uuid>,
) -> Result<Json<DeletePipelineTagResponse>> {
    user.require_permission(Permission::PipelinesManage)?;
    let deleted = state.store.delete_pipeline_tag(&user, tag_id).await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::PipelineUpdated,
        "pipeline_tag",
        tag_id.to_string(),
        None,
        format!("{} deleted a pipeline tag", user.profile.username),
        None,
        EventSeverity::Warning,
    );
    Ok(Json(deleted))
}

#[derive(Debug, Deserialize)]
struct PipelineListQuery {
    q: Option<String>,
    schedule_status: Option<PipelineScheduleStatus>,
    tag_ids: Option<String>,
    health_status: Option<PipelineHealthStatus>,
    connection_id: Option<String>,
    sink_id: Option<String>,
}

fn parse_optional_uuid(raw: Option<&str>, field_name: &str) -> Result<Option<Uuid>> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let id = Uuid::parse_str(trimmed).map_err(|_| {
        ServerError::BadRequest(format!(
            "invalid UUID `{trimmed}` in `{field_name}` query parameter"
        ))
    })?;
    Ok(Some(id))
}

fn parse_csv_uuids(raw: Option<&str>, field_name: &str) -> Result<Vec<Uuid>> {
    let Some(raw) = raw else {
        return Ok(Vec::new());
    };
    let mut ids = Vec::new();
    for segment in raw.split(',') {
        let trimmed = segment.trim();
        if trimmed.is_empty() {
            continue;
        }
        let id = Uuid::parse_str(trimmed).map_err(|_| {
            ServerError::BadRequest(format!(
                "invalid UUID `{trimmed}` in `{field_name}` query parameter"
            ))
        })?;
        ids.push(id);
    }
    Ok(ids)
}

fn parse_pipeline_list_params(query: PipelineListQuery) -> Result<PipelineListParams> {
    let tag_ids = parse_csv_uuids(query.tag_ids.as_deref(), "tag_ids")?;
    let connection_id = parse_optional_uuid(query.connection_id.as_deref(), "connection_id")?;
    let sink_id = parse_optional_uuid(query.sink_id.as_deref(), "sink_id")?;
    Ok(PipelineListParams {
        workspace_id: None,
        q: query.q,
        schedule_status: query.schedule_status,
        tag_ids,
        health_status: query.health_status,
        connection_id,
        sink_id,
    })
}

async fn list_pipelines(
    user: AuthUser,
    State(state): State<AppState>,
    ApiQuery(query): ApiQuery<PipelineListQuery>,
) -> Result<Json<Vec<Pipeline>>> {
    user.require_permission(Permission::CatalogRead)?;
    let mut params = parse_pipeline_list_params(query)?;
    params.workspace_id = Some(user.workspace_id);
    Ok(Json(state.store.list_pipelines_filtered(params).await?))
}

async fn require_pipeline_in_workspace(
    state: &AppState,
    user: &AuthUser,
    pipeline_id: Uuid,
) -> Result<Pipeline> {
    let pipeline = state.store.get_pipeline(pipeline_id).await?;
    if pipeline.workspace_id != user.workspace_id {
        return Err(ServerError::NotFound {
            resource: "pipeline",
            id: pipeline_id.to_string(),
        });
    }
    Ok(pipeline)
}

async fn require_run_in_workspace(state: &AppState, user: &AuthUser, run_id: Uuid) -> Result<Run> {
    let run = state.store.get_run(run_id).await?;
    if run.workspace_id != user.workspace_id {
        return Err(ServerError::NotFound {
            resource: "run",
            id: run_id.to_string(),
        });
    }
    Ok(run)
}

async fn get_pipeline(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(pipeline_id): ApiPath<Uuid>,
) -> Result<Json<Pipeline>> {
    user.require_permission(Permission::CatalogRead)?;
    let pipeline = require_pipeline_in_workspace(&state, &user, pipeline_id).await?;
    Ok(Json(pipeline))
}

async fn get_workspace_pipeline_health_summary(
    user: AuthUser,
    State(state): State<AppState>,
    ApiQuery(query): ApiQuery<PipelineListQuery>,
) -> Result<Json<WorkspacePipelineHealthSummaryResponse>> {
    user.require_permission(Permission::CatalogRead)?;
    let mut params = parse_pipeline_list_params(query)?;
    params.workspace_id = Some(user.workspace_id);
    Ok(Json(
        state
            .store
            .get_workspace_pipeline_health_summary(params)
            .await?,
    ))
}

async fn create_pipeline(
    user: AuthUser,
    State(state): State<AppState>,
    ApiJson(req): ApiJson<CreatePipelineRequest>,
) -> Result<(StatusCode, Json<Pipeline>)> {
    user.require_permission(Permission::PipelinesManage)?;
    let created = state.store.create_pipeline(&user, req).await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::PipelineCreated,
        "pipeline",
        created.id.to_string(),
        None,
        format!(
            "{} created pipeline \"{}\"",
            user.profile.username, created.name
        ),
        None,
        EventSeverity::Success,
    );
    Ok((StatusCode::CREATED, Json(created)))
}

async fn clone_pipeline(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(source_pipeline_id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<ClonePipelineRequest>,
) -> Result<(StatusCode, Json<Pipeline>)> {
    user.require_permission(Permission::PipelinesManage)?;
    require_pipeline_in_workspace(&state, &user, source_pipeline_id).await?;
    let cloned = state
        .store
        .clone_pipeline(&user, source_pipeline_id, req)
        .await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::PipelineCreated,
        "pipeline",
        cloned.id.to_string(),
        Some(source_pipeline_id.to_string()),
        format!(
            "{} cloned pipeline \"{}\"",
            user.profile.username, cloned.name
        ),
        None,
        EventSeverity::Success,
    );
    Ok((StatusCode::CREATED, Json(cloned)))
}

async fn update_pipeline(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(pipeline_id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<UpdatePipelineRequest>,
) -> Result<Json<Pipeline>> {
    user.require_permission(Permission::PipelinesManage)?;
    let updated = state.store.update_pipeline(&user, pipeline_id, req).await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::PipelineUpdated,
        "pipeline",
        updated.id.to_string(),
        None,
        format!(
            "{} updated pipeline \"{}\"",
            user.profile.username, updated.name
        ),
        None,
        EventSeverity::Info,
    );
    Ok(Json(updated))
}

async fn export_pipeline(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(pipeline_id): ApiPath<Uuid>,
) -> Result<Json<PipelineExport>> {
    user.require_permission(Permission::CatalogRead)?;
    require_pipeline_in_workspace(&state, &user, pipeline_id).await?;
    let exported = state
        .store
        .export_pipeline(user.workspace_id, pipeline_id)
        .await?;
    state
        .store
        .append_audit(AuditEvent {
            workspace_id: user.workspace_id,
            actor_id: Some(user.id()),
            actor_role: user.primary_role_label(),
            action: "pipeline.export".to_owned(),
            resource_kind: "pipeline".to_owned(),
            resource_id: pipeline_id.to_string(),
            metadata: json!({
                "export_version": exported.export_version,
                "name": exported.pipeline.name,
            }),
            ..Default::default()
        })
        .await?;
    Ok(Json(exported))
}

fn sanitize_import_deser_error(msg: &str, resource: &str) -> String {
    if let Some((_, rest)) = msg.split_once("unknown field `")
        && let Some(field) = rest.split('`').next()
    {
        return format!("unknown field `{field}` is not allowed in {resource} import payload");
    }
    if let Some((_, rest)) = msg.split_once("missing field `")
        && let Some(field) = rest.split('`').next()
    {
        if field == "export_version" {
            return "export_version: missing required field `export_version`".to_owned();
        }
        return format!("missing required field `{field}` in {resource} import payload");
    }
    format!("request body does not match the v1 {resource} import JSON schema")
}

async fn import_pipeline(
    user: AuthUser,
    State(state): State<AppState>,
    payload: std::result::Result<Json<ImportPipelineRequest>, JsonRejection>,
) -> std::result::Result<(StatusCode, Json<Pipeline>), Response> {
    user.require_permission(Permission::PipelinesManage)
        .map_err(IntoResponse::into_response)?;
    let Json(req) = payload.map_err(|err| {
        if err.status() == StatusCode::PAYLOAD_TOO_LARGE {
            (
                StatusCode::PAYLOAD_TOO_LARGE,
                Json(json!({
                    "error": {
                        "code": "payload_too_large",
                        "message": "pipeline import payload exceeds the 1 MiB limit",
                    }
                })),
            )
                .into_response()
        } else {
            ServerError::BadRequest(sanitize_import_deser_error(&err.body_text(), "pipeline"))
                .into_response()
        }
    })?;
    if req.export.export_version != PIPELINE_EXPORT_VERSION {
        return Err(ServerError::BadRequest(format!(
            "export_version: unsupported pipeline export version (expected \"{PIPELINE_EXPORT_VERSION}\")"
        ))
        .into_response());
    }
    let mode = req.mode;
    let imported = state
        .store
        .import_pipeline(&user, req)
        .await
        .map_err(IntoResponse::into_response)?;
    match mode {
        PipelineImportMode::Create => {
            emit_event(
                &state,
                &user,
                RealtimeEventKind::PipelineCreated,
                "pipeline",
                imported.id.to_string(),
                None,
                format!(
                    "{} imported pipeline \"{}\"",
                    user.profile.username, imported.name
                ),
                None,
                EventSeverity::Success,
            );
            Ok((StatusCode::CREATED, Json(imported)))
        }
        PipelineImportMode::Update => {
            emit_event(
                &state,
                &user,
                RealtimeEventKind::PipelineUpdated,
                "pipeline",
                imported.id.to_string(),
                None,
                format!(
                    "{} updated pipeline \"{}\" via JSON import",
                    user.profile.username, imported.name
                ),
                None,
                EventSeverity::Info,
            );
            Ok((StatusCode::OK, Json(imported)))
        }
    }
}

async fn delete_pipeline(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(pipeline_id): ApiPath<Uuid>,
) -> Result<Json<DeletePipelineResponse>> {
    user.require_permission(Permission::PipelinesManage)?;
    let deleted = state.store.delete_pipeline(&user, pipeline_id).await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::PipelineDeleted,
        "pipeline",
        pipeline_id.to_string(),
        None,
        format!("{} deleted a pipeline", user.profile.username),
        None,
        EventSeverity::Warning,
    );
    Ok(Json(deleted))
}

async fn update_pipeline_schedule(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(pipeline_id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<UpdatePipelineScheduleRequest>,
) -> Result<Json<Pipeline>> {
    user.require_permission(Permission::PipelinesManage)?;
    let updated = state
        .store
        .update_pipeline_schedule(&user, pipeline_id, req)
        .await?;
    let tz_label = updated.schedule_timezone.as_deref().unwrap_or("UTC");
    let summary = if updated.schedules.len() > 1 {
        let active_count = updated.schedules.iter().filter(|s| s.enabled).count();
        format!(
            "{} updated {} schedule configurations ({active_count} active) on pipeline \"{}\"",
            user.profile.username,
            updated.schedules.len(),
            updated.name
        )
    } else {
        match (&updated.schedule_cron, updated.schedule_enabled) {
            (Some(cron), true) => format!(
                "{} enabled schedule ({cron} {tz_label}) on pipeline \"{}\"",
                user.profile.username, updated.name
            ),
            (Some(cron), false) => format!(
                "{} paused schedule ({cron} {tz_label}) on pipeline \"{}\"",
                user.profile.username, updated.name
            ),
            (None, _) => format!(
                "{} cleared schedule on pipeline \"{}\"",
                user.profile.username, updated.name
            ),
        }
    };
    emit_event(
        &state,
        &user,
        RealtimeEventKind::PipelineUpdated,
        "pipeline",
        updated.id.to_string(),
        None,
        summary,
        None,
        EventSeverity::Info,
    );
    Ok(Json(updated))
}

async fn bulk_update_pipeline_schedule(
    user: AuthUser,
    State(state): State<AppState>,
    ApiJson(req): ApiJson<BulkPipelineScheduleRequest>,
) -> Result<Json<BulkPipelineScheduleResponse>> {
    user.require_permission(Permission::PipelinesManage)?;
    let schedule_enabled = req.schedule_enabled;
    let response = state
        .store
        .bulk_update_pipeline_schedule(&user, req)
        .await?;
    for updated in &response.updated {
        let summary = if schedule_enabled {
            format!(
                "{} resumed schedule on pipeline \"{}\" (bulk)",
                user.profile.username, updated.name
            )
        } else {
            format!(
                "{} paused schedule on pipeline \"{}\" (bulk)",
                user.profile.username, updated.name
            )
        };
        emit_event(
            &state,
            &user,
            RealtimeEventKind::PipelineUpdated,
            "pipeline",
            updated.id.to_string(),
            None,
            summary,
            None,
            EventSeverity::Info,
        );
    }
    Ok(Json(response))
}

async fn dry_run_pipeline(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(pipeline_id): ApiPath<Uuid>,
) -> Result<Json<DryRunResponse>> {
    user.require_permission(Permission::PipelinesDryRun)?;
    require_pipeline_in_workspace(&state, &user, pipeline_id).await?;
    Ok(Json(state.store.dry_run_pipeline(pipeline_id).await?))
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct PipelineSyncSummaryQuery {
    limit: Option<usize>,
}

async fn get_pipeline_sync_summary(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(pipeline_id): ApiPath<Uuid>,
    ApiQuery(query): ApiQuery<PipelineSyncSummaryQuery>,
) -> Result<Json<PipelineSyncSummaryResponse>> {
    user.require_permission(Permission::CatalogRead)?;
    require_pipeline_in_workspace(&state, &user, pipeline_id).await?;
    Ok(Json(
        state
            .store
            .get_pipeline_sync_summary(pipeline_id, query.limit)
            .await?,
    ))
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct PipelineTimelineQuery {
    event_types: Option<String>,
    from: Option<Timestamp>,
    to: Option<Timestamp>,
    limit: Option<usize>,
    offset: Option<usize>,
}

async fn get_pipeline_timeline(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(pipeline_id): ApiPath<Uuid>,
    ApiQuery(query): ApiQuery<PipelineTimelineQuery>,
) -> Result<Json<PipelineTimelineResponse>> {
    user.require_permission(Permission::CatalogRead)?;
    let event_types = match query.event_types.as_deref() {
        None => None,
        Some(raw) => {
            let mut parsed = Vec::new();
            for token in raw.split(',') {
                let trimmed = token.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let category =
                    PipelineTimelineCategory::parse_query_token(trimmed).ok_or_else(|| {
                        ServerError::BadRequest(format!(
                            "unsupported timeline event_type `{trimmed}`; expected one of `run`, `config_schedule`, `auto_pause`, `schema_change`"
                        ))
                    })?;
                if !parsed.contains(&category) {
                    parsed.push(category);
                }
            }
            if parsed.is_empty() {
                None
            } else {
                Some(parsed)
            }
        }
    };
    require_pipeline_in_workspace(&state, &user, pipeline_id).await?;
    Ok(Json(
        state
            .store
            .get_pipeline_timeline(
                pipeline_id,
                PipelineTimelineParams {
                    event_types,
                    from: query.from,
                    to: query.to,
                    limit: query.limit,
                    offset: query.offset,
                },
            )
            .await?,
    ))
}

async fn list_pipeline_watermarks(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(pipeline_id): ApiPath<Uuid>,
) -> Result<Json<TableWatermarkListResponse>> {
    user.require_permission(Permission::CatalogRead)?;
    require_pipeline_in_workspace(&state, &user, pipeline_id).await?;
    Ok(Json(
        state.store.list_pipeline_watermarks(pipeline_id).await?,
    ))
}

async fn get_pipeline_table_watermark(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath((pipeline_id, schema_name, table_name)): ApiPath<(Uuid, String, String)>,
) -> Result<Json<TableWatermark>> {
    user.require_permission(Permission::CatalogRead)?;
    require_pipeline_in_workspace(&state, &user, pipeline_id).await?;
    let Some(wm) = state
        .store
        .get_pipeline_table_watermark(pipeline_id, &schema_name, &table_name)
        .await?
    else {
        return Err(ServerError::NotFound {
            resource: "pipeline_table_watermark",
            id: format!("{pipeline_id}:{schema_name}.{table_name}"),
        });
    };
    Ok(Json(wm))
}

async fn reset_pipeline_table_watermark(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath((pipeline_id, schema_name, table_name)): ApiPath<(Uuid, String, String)>,
) -> Result<Json<ResetTableWatermarkResponse>> {
    user.require_permission(Permission::PipelinesManage)?;
    let resp = state
        .store
        .reset_pipeline_table_watermark(&user, pipeline_id, &schema_name, &table_name)
        .await?;
    Ok(Json(resp))
}

async fn set_pipeline_table_watermark(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath((pipeline_id, schema_name, table_name)): ApiPath<(Uuid, String, String)>,
    ApiJson(req): ApiJson<SetTableWatermarkRequest>,
) -> Result<Json<TableWatermark>> {
    user.require_permission(Permission::PipelinesManage)?;
    let wm = state
        .store
        .set_pipeline_table_watermark(&user, pipeline_id, &schema_name, &table_name, req)
        .await?;
    Ok(Json(wm))
}

async fn start_run(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(pipeline_id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<StartRunRequest>,
) -> Result<(StatusCode, Json<Run>)> {
    user.require_permission(Permission::RunsExecute)?;
    if req.diagnostic_logging {
        user.require_permission(Permission::RunsDiagnosticLogs)?;
    }
    let run = state.store.start_run(&user, pipeline_id, req).await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::RunStarted,
        "run",
        run.id.to_string(),
        Some(pipeline_id.to_string()),
        format!(
            "{} started run {} ({} partitions)",
            user.profile.username,
            &run.id.to_string()[..8],
            run.partitions.len()
        ),
        None,
        EventSeverity::Info,
    );
    Ok((StatusCode::CREATED, Json(run)))
}

async fn clear_pipeline(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(pipeline_id): ApiPath<Uuid>,
    OptionalApiJson(req): OptionalApiJson<ClearPipelineRequest>,
) -> Result<(StatusCode, Json<Run>)> {
    user.require_permission(Permission::RunsExecute)?;
    let run = state.store.clear_pipeline(&user, pipeline_id, req).await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::RunStarted,
        "run",
        run.id.to_string(),
        Some(pipeline_id.to_string()),
        format!(
            "{} queued destination clear run {} ({} table(s))",
            user.profile.username,
            &run.id.to_string()[..8],
            run.partitions.len()
        ),
        None,
        EventSeverity::Warning,
    );
    Ok((StatusCode::CREATED, Json(run)))
}

#[derive(Debug, Deserialize)]
struct RunListQuery {
    pipeline_id: Option<Uuid>,
    status: Option<RunStatus>,
    q: Option<String>,
    limit: Option<usize>,
    offset: Option<usize>,
    include_partitions: Option<bool>,
    from: Option<Timestamp>,
    to: Option<Timestamp>,
}

async fn list_runs(
    user: AuthUser,
    State(state): State<AppState>,
    ApiQuery(query): ApiQuery<RunListQuery>,
) -> Result<Json<RunListResponse>> {
    user.require_permission(Permission::CatalogRead)?;
    Ok(Json(
        state
            .store
            .list_runs(RunListParams {
                workspace_id: Some(user.workspace_id),
                pipeline_id: query.pipeline_id,
                status: query.status,
                q: query.q,
                limit: query.limit,
                offset: query.offset,
                include_partitions: query.include_partitions,
                from: query.from,
                to: query.to,
            })
            .await?,
    ))
}

async fn get_run(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(run_id): ApiPath<Uuid>,
) -> Result<Json<Run>> {
    user.require_permission(Permission::CatalogRead)?;
    let run = require_run_in_workspace(&state, &user, run_id).await?;
    Ok(Json(run))
}

async fn commit_run(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(run_id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<CommitRunRequest>,
) -> Result<Json<Run>> {
    user.require_permission(Permission::RunsExecute)?;
    let run = state.store.commit_run(&user, run_id, req).await?;
    let (event_kind, severity, verb) = if run.status == RunStatus::Failed {
        (
            RealtimeEventKind::RunFailed,
            EventSeverity::Warning,
            "committed data but failed post-job scripts on run",
        )
    } else {
        (
            RealtimeEventKind::RunCommitted,
            EventSeverity::Success,
            "committed run",
        )
    };
    emit_event(
        &state,
        &user,
        event_kind,
        "run",
        run.id.to_string(),
        run.pipeline_id.map(|id| id.to_string()),
        format!(
            "{} {verb} {} ({} rows)",
            user.profile.username,
            &run.id.to_string()[..8],
            run.rows_out
        ),
        None,
        severity,
    );
    Ok(Json(run))
}

async fn start_run_post_job(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(run_id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<StartPostJobRequest>,
) -> Result<Json<Run>> {
    user.require_permission(Permission::RunsExecute)?;
    let run = state.store.start_run_post_job(&user, run_id, req).await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::RunUpdated,
        "run",
        run.id.to_string(),
        run.pipeline_id.map(|id| id.to_string()),
        format!(
            "{} started post-job SQL stage on run {}",
            user.profile.username,
            &run.id.to_string()[..8],
        ),
        None,
        EventSeverity::Info,
    );
    Ok(Json(run))
}

async fn record_run_post_job_result(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(run_id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<RecordPostJobResultRequest>,
) -> Result<Json<Run>> {
    user.require_permission(Permission::RunsExecute)?;
    let script_name = req.script_name.clone();
    let run = state
        .store
        .record_run_post_job_result(&user, run_id, req)
        .await?;
    let (event_kind, severity) = if run.status == RunStatus::Failed {
        (RealtimeEventKind::RunFailed, EventSeverity::Warning)
    } else {
        (RealtimeEventKind::RunUpdated, EventSeverity::Info)
    };
    emit_event(
        &state,
        &user,
        event_kind,
        "run",
        run.id.to_string(),
        run.pipeline_id.map(|id| id.to_string()),
        format!(
            "{} recorded post-job script `{script_name}` on run {}",
            user.profile.username,
            &run.id.to_string()[..8],
        ),
        None,
        severity,
    );
    Ok(Json(run))
}

async fn abort_run(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(run_id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<AbortRunRequest>,
) -> Result<Json<Run>> {
    user.require_permission(Permission::RunsExecute)?;
    let run = state.store.abort_run(&user, run_id, req).await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::RunAborted,
        "run",
        run.id.to_string(),
        run.pipeline_id.map(|id| id.to_string()),
        format!(
            "{} aborted run {}",
            user.profile.username,
            &run.id.to_string()[..8]
        ),
        None,
        EventSeverity::Warning,
    );
    Ok(Json(run))
}

async fn retry_failed_partitions(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(run_id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<RetryFailedPartitionsRequest>,
) -> Result<Json<Run>> {
    user.require_permission(Permission::RunsExecute)?;
    let run = state
        .store
        .retry_failed_partitions(&user, run_id, req)
        .await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::RunUpdated,
        "run",
        run.id.to_string(),
        run.pipeline_id.map(|id| id.to_string()),
        format!(
            "{} retried failed partitions on run {}",
            user.profile.username,
            &run.id.to_string()[..8]
        ),
        None,
        EventSeverity::Info,
    );
    Ok(Json(run))
}

async fn reset_partition_checkpoint(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath((run_id, partition_id)): ApiPath<(Uuid, String)>,
) -> Result<Json<Run>> {
    user.require_permission(Permission::RunsExecute)?;
    let run = state
        .store
        .reset_partition_checkpoint(&user, run_id, &partition_id)
        .await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::RunUpdated,
        "run",
        run.id.to_string(),
        run.pipeline_id.map(|id| id.to_string()),
        format!(
            "{} reset partition checkpoint on run {}",
            user.profile.username,
            &run.id.to_string()[..8]
        ),
        None,
        EventSeverity::Warning,
    );
    Ok(Json(run))
}

async fn get_compliance_report(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(run_id): ApiPath<Uuid>,
) -> Result<Json<ComplianceReport>> {
    user.require_permission(Permission::CatalogRead)?;
    require_run_in_workspace(&state, &user, run_id).await?;
    Ok(Json(state.store.get_compliance_report(run_id).await?))
}

#[derive(Debug, Deserialize)]
struct PrivacyReportQuery {
    format: Option<String>,
}

const PRIVACY_REPORT_CSV_HEADER: &str = "table,column,classification,privacy_status,action,privacy_rank,rationale,report_hash,policy_version,run_id\r\n";

fn render_privacy_report_csv(report: &RunPrivacyReport) -> String {
    let run_id_str = report.run_id.to_string();
    let policy_version_str = report.policy_version.to_string();
    let mut out = String::with_capacity(
        PRIVACY_REPORT_CSV_HEADER
            .len()
            .saturating_add(report.columns.len().saturating_mul(160)),
    );
    out.push_str(PRIVACY_REPORT_CSV_HEADER);
    for col in &report.columns {
        let rank_str = col.privacy_rank.to_string();
        let fields = [
            col.table.as_str(),
            col.column.as_str(),
            col.classification.as_str(),
            col.privacy_status.as_str(),
            col.action.as_str(),
            rank_str.as_str(),
            col.rationale.as_str(),
            report.report_hash.as_str(),
            policy_version_str.as_str(),
            run_id_str.as_str(),
        ];
        for (idx, field) in fields.iter().enumerate() {
            if idx > 0 {
                out.push(',');
            }
            push_sanitized_csv_cell(&mut out, field);
        }
        out.push_str("\r\n");
    }
    out
}

async fn get_privacy_report(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(run_id): ApiPath<Uuid>,
    ApiQuery(query): ApiQuery<PrivacyReportQuery>,
) -> Result<Response> {
    user.require_permission(Permission::CatalogRead)?;
    let format_raw = query.format.as_deref().unwrap_or("json").trim();
    let format = match format_raw.to_ascii_lowercase().as_str() {
        "" | "json" => "json",
        "csv" => "csv",
        _ => {
            return Err(ServerError::BadRequest(
                "unsupported privacy report format; expected `json` or `csv`".to_owned(),
            ));
        }
    };

    require_run_in_workspace(&state, &user, run_id).await?;
    let report = state.store.get_privacy_report(run_id).await?;
    if format == "csv" {
        let csv = render_privacy_report_csv(&report);
        let short_id = &run_id.to_string()[..8];
        let disposition = format!("attachment; filename=\"privacy-report-{short_id}.csv\"");
        let mut resp = csv.into_response();
        *resp.status_mut() = StatusCode::OK;
        resp.headers_mut().insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("text/csv; charset=utf-8"),
        );
        if let Ok(val) = HeaderValue::from_str(&disposition) {
            resp.headers_mut().insert(header::CONTENT_DISPOSITION, val);
        }
        return Ok(resp);
    }

    Ok(Json(report).into_response())
}

async fn get_run_lineage(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(run_id): ApiPath<Uuid>,
) -> Result<Json<Vec<LineageEdge>>> {
    user.require_permission(Permission::CatalogRead)?;
    require_run_in_workspace(&state, &user, run_id).await?;
    Ok(Json(state.store.get_lineage(run_id).await?))
}

#[derive(Debug, Deserialize)]
struct ListRunLogsQuery {
    mode: Option<String>,
    partition_id: Option<String>,
    attempt: Option<u32>,
    level: Option<String>,
    q: Option<String>,
    cursor: Option<u64>,
    limit: Option<usize>,
}

fn parse_run_log_mode(raw: Option<&str>) -> Result<RunLogMode> {
    match raw.map(str::trim).filter(|s| !s.is_empty()) {
        None => Ok(RunLogMode::Redacted),
        Some(token) => RunLogMode::parse_str(token).ok_or_else(|| {
            ServerError::BadRequest(
                "invalid log mode; expected `redacted` or `diagnostic`".to_owned(),
            )
        }),
    }
}

async fn list_run_logs(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(run_id): ApiPath<Uuid>,
    ApiQuery(query): ApiQuery<ListRunLogsQuery>,
) -> Result<Response> {
    user.require_permission(Permission::CatalogRead)?;
    let mode = parse_run_log_mode(query.mode.as_deref())?;
    if mode == RunLogMode::Diagnostic {
        user.require_permission(Permission::RunsDiagnosticLogs)?;
    }
    let level = match query
        .level
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(raw) => Some(RunLogLevel::parse_str(raw).ok_or_else(|| {
            ServerError::BadRequest(
                "invalid log level filter; expected `info`, `warn`, or `error`".to_owned(),
            )
        })?),
        None => None,
    };
    require_run_in_workspace(&state, &user, run_id).await?;
    let resp = state
        .store
        .list_run_logs(
            run_id,
            RunLogListParams {
                mode,
                partition_id: query.partition_id,
                attempt: query.attempt,
                level,
                q: query.q,
                cursor: query.cursor,
                limit: query.limit,
            },
        )
        .await?;
    if mode == RunLogMode::Diagnostic {
        if resp.diagnostic_enabled && !resp.diagnostic_expired {
            state
                .store
                .append_audit(AuditEvent {
                    workspace_id: user.workspace_id,
                    actor_id: Some(user.id()),
                    actor_role: user.primary_role_label(),
                    action: "run.diagnostic_logs.view".to_owned(),
                    resource_kind: "run".to_owned(),
                    resource_id: run_id.to_string(),
                    metadata: json!({
                        "run_id": run_id,
                        "mode": mode.as_str(),
                        "diagnostic_enabled": resp.diagnostic_enabled,
                        "diagnostic_expired": resp.diagnostic_expired,
                        "returned_entries": resp.entries.len(),
                    }),
                    ..Default::default()
                })
                .await?;
        }
        let mut headers = HeaderMap::new();
        headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        return Ok((StatusCode::OK, headers, Json(resp)).into_response());
    }
    Ok(Json(resp).into_response())
}

#[derive(Debug, Deserialize)]
struct DownloadRunLogsQuery {
    format: Option<String>,
    mode: Option<String>,
}

fn estimated_run_log_text_entry_bytes(entries: &[RunLogEntry]) -> usize {
    let Some(first) = entries.first() else {
        return 0;
    };
    // Timestamp (~30) + level (~5) + attempt (~4) + separators/brackets/newline (~12) ≈ 64 bytes.
    64usize
        .saturating_add(first.partition_id.len())
        .saturating_add(first.stage.len())
        .saturating_add(first.message.len())
}

fn estimated_run_log_jsonl_entry_bytes(entries: &[RunLogEntry]) -> usize {
    let Some(first) = entries.first() else {
        return 0;
    };
    // JSON field names, punctuation, seq, timestamp, run_id (36), attempt, level, and `\n` ≈ 192 bytes.
    192usize
        .saturating_add(first.partition_id.len())
        .saturating_add(first.worker_id.len())
        .saturating_add(first.stage.len())
        .saturating_add(first.message.len())
}

fn render_run_logs_text(entries: &[RunLogEntry], max_bytes: usize) -> (String, bool) {
    let per_entry = estimated_run_log_text_entry_bytes(entries);
    let initial_capacity = entries.len().saturating_mul(per_entry).min(max_bytes);
    let mut out = String::with_capacity(initial_capacity);
    let mut line = String::with_capacity(per_entry.min(max_bytes));
    let mut truncated_by_bytes = false;
    for entry in entries {
        line.clear();
        let _ = writeln!(
            line,
            "{} [{}] {} #{} [{}] {}",
            entry.timestamp,
            entry.level.as_upper_str(),
            entry.partition_id,
            entry.attempt,
            entry.stage,
            entry.message,
        );
        if out.len().saturating_add(line.len()) > max_bytes {
            truncated_by_bytes = true;
            break;
        }
        out.push_str(&line);
    }
    (out, truncated_by_bytes)
}

fn render_run_logs_jsonl(entries: &[RunLogEntry], max_bytes: usize) -> Result<(String, bool)> {
    let per_entry = estimated_run_log_jsonl_entry_bytes(entries);
    let initial_capacity = entries.len().saturating_mul(per_entry).min(max_bytes);
    let mut out = String::with_capacity(initial_capacity);
    let mut entry_buf = Vec::with_capacity(per_entry.min(max_bytes));
    let mut truncated_by_bytes = false;
    for entry in entries {
        entry_buf.clear();
        serde_json::to_writer(&mut entry_buf, entry)
            .map_err(|err| ServerError::Internal(format!("failed to serialize run log: {err}")))?;
        let encoded = std::str::from_utf8(&entry_buf)
            .map_err(|err| ServerError::Internal(format!("failed to serialize run log: {err}")))?;
        // Account for the trailing newline `\n`.
        let projected_len = out.len().saturating_add(encoded.len()).saturating_add(1);
        if projected_len > max_bytes {
            truncated_by_bytes = true;
            break;
        }
        out.push_str(encoded);
        out.push('\n');
    }
    Ok((out, truncated_by_bytes))
}

async fn download_run_logs(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(run_id): ApiPath<Uuid>,
    ApiQuery(query): ApiQuery<DownloadRunLogsQuery>,
) -> Result<Response> {
    user.require_permission(Permission::CatalogRead)?;
    let mode = parse_run_log_mode(query.mode.as_deref())?;
    if mode == RunLogMode::Diagnostic {
        user.require_permission(Permission::RunsDiagnosticLogs)?;
    }
    let format_raw = query.format.as_deref().unwrap_or("text").trim();
    let is_jsonl = match format_raw.to_ascii_lowercase().as_str() {
        "" | "text" | "txt" | "log" => false,
        "jsonl" | "ndjson" => true,
        _ => {
            return Err(ServerError::BadRequest(
                "unsupported run log download format; expected `text` or `jsonl`".to_owned(),
            ));
        }
    };

    require_run_in_workspace(&state, &user, run_id).await?;
    let download = state.store.list_run_logs_for_download(run_id, mode).await?;
    if mode == RunLogMode::Diagnostic {
        state
            .store
            .append_audit(AuditEvent {
                workspace_id: user.workspace_id,
                actor_id: Some(user.id()),
                actor_role: user.primary_role_label(),
                action: "run.diagnostic_logs.download".to_owned(),
                resource_kind: "run".to_owned(),
                resource_id: run_id.to_string(),
                metadata: json!({
                    "run_id": run_id,
                    "mode": mode.as_str(),
                    "format": if is_jsonl { "jsonl" } else { "text" },
                    "diagnostic_enabled": download.diagnostic_enabled,
                    "diagnostic_expired": download.diagnostic_expired,
                    "entry_count": download.entries.len(),
                }),
                ..Default::default()
            })
            .await?;
    }
    let entries = download.entries;
    let ring_truncated = download.truncated;
    #[cfg(test)]
    let blocking_gate = state
        .run_log_download_blocking_gate
        .lock()
        .ok()
        .and_then(|slot| slot.clone());
    let (body, bytes_truncated) = tokio::task::spawn_blocking(move || {
        #[cfg(test)]
        if let Some((entered, release)) = blocking_gate {
            entered.wait();
            release.wait();
        }
        if is_jsonl {
            render_run_logs_jsonl(&entries, MAX_RUN_LOG_BYTES_PER_RUN)
        } else {
            Ok(render_run_logs_text(&entries, MAX_RUN_LOG_BYTES_PER_RUN))
        }
    })
    .await
    .map_err(|err| ServerError::Internal(format!("run log download task failed: {err}")))??;
    let truncated = ring_truncated || bytes_truncated;

    let run_str = run_id.to_string();
    let short_id = &run_str[..8];
    let mode_suffix = if mode == RunLogMode::Diagnostic {
        "-diagnostic"
    } else {
        ""
    };
    let (content_type, filename) = if is_jsonl {
        (
            HeaderValue::from_static("application/x-ndjson; charset=utf-8"),
            format!("attachment; filename=\"unbak-run-{short_id}{mode_suffix}.jsonl\""),
        )
    } else {
        (
            HeaderValue::from_static("text/plain; charset=utf-8"),
            format!("attachment; filename=\"unbak-run-{short_id}{mode_suffix}.log\""),
        )
    };
    let disposition = HeaderValue::from_str(&filename)
        .unwrap_or_else(|_| HeaderValue::from_static("attachment; filename=\"unbak-run.log\""));

    let mut headers = HeaderMap::new();
    headers.insert(header::CONTENT_TYPE, content_type);
    headers.insert(header::CONTENT_DISPOSITION, disposition);
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::HeaderName::from_static("x-run-logs-truncated"),
        HeaderValue::from_static(if truncated { "true" } else { "false" }),
    );
    headers.insert(
        header::HeaderName::from_static("x-run-logs-mode"),
        HeaderValue::from_static(mode.as_str()),
    );
    headers.insert(
        header::HeaderName::from_static("x-run-logs-diagnostic-expired"),
        HeaderValue::from_static(if download.diagnostic_expired {
            "true"
        } else {
            "false"
        }),
    );
    Ok((StatusCode::OK, headers, body).into_response())
}

async fn push_partition_logs(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(partition_row_id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<PushPartitionLogsRequest>,
) -> Result<Json<PushPartitionLogsResponse>> {
    user.require_permission(Permission::WorkerExecute)?;
    let (run_id, resp) = state
        .store
        .push_partition_logs(partition_row_id, req, Timestamp::now())
        .await?;
    if resp.accepted > 0 {
        let workspace_id = resolve_run_workspace_id(&state, run_id, user.workspace_id).await;
        emit_event_in_workspace(
            &state,
            &user,
            workspace_id,
            RealtimeEventKind::RunUpdated,
            "run",
            run_id.to_string(),
            Some(partition_row_id.to_string()),
            format!(
                "Ingested {} log line(s) for run {}",
                resp.accepted,
                &run_id.to_string()[..8]
            ),
            None,
            EventSeverity::Info,
        );
    }
    Ok(Json(resp))
}

async fn lease_work(
    user: AuthUser,
    State(state): State<AppState>,
    ApiJson(req): ApiJson<LeaseWorkRequest>,
) -> Result<Json<LeasedWork>> {
    user.require_permission(Permission::WorkerExecute)?;
    let now = Timestamp::now();
    let worker_id = req.worker_id.clone();
    let reported_zone =
        normalize_optional_worker_zone(req.zone.as_deref()).map_err(ServerError::Validation)?;
    let memory_telemetry = WorkerMemoryTelemetry {
        default_memory_limit_bytes: req.default_memory_limit_bytes,
        effective_memory_ceiling_bytes: req.effective_memory_ceiling_bytes,
    };
    let work = state.store.lease_next_work(req, now).await?;
    let (activity_kind, active_job_id) = match &work {
        LeasedWork::Probe { lease } => (WorkerActivityKind::Probe, Some(lease.job.id.to_string())),
        LeasedWork::Discovery { lease } => (
            WorkerActivityKind::Discovery,
            Some(lease.job.id.to_string()),
        ),
        LeasedWork::Partition { partition } => (
            WorkerActivityKind::Partition,
            Some(partition.id.to_string()),
        ),
        LeasedWork::None => (WorkerActivityKind::Idle, None),
    };
    record_worker_heartbeat_with_telemetry_and_zone_and_publish(
        &state,
        &worker_id,
        activity_kind,
        active_job_id,
        memory_telemetry,
        Some(reported_zone),
        now,
    )
    .await?;
    match &work {
        LeasedWork::Probe { lease } => {
            emit_event_in_workspace(
                &state,
                &user,
                lease.job.workspace_id,
                RealtimeEventKind::ProbeJobUpdated,
                "probe_job",
                lease.job.id.to_string(),
                lease.job.target_id.map(|id| id.to_string()),
                format!(
                    "Worker `{}` leased {} verification probe",
                    lease.job.lease_owner.as_deref().unwrap_or("worker"),
                    lease.job.connector_kind
                ),
                None,
                EventSeverity::Info,
            );
        }
        LeasedWork::Discovery { lease } => {
            emit_event_in_workspace(
                &state,
                &user,
                lease.connection.workspace_id,
                RealtimeEventKind::DiscoveryJobUpdated,
                "discovery_job",
                lease.job.id.to_string(),
                Some(lease.job.connection_id.to_string()),
                format!(
                    "Worker \"{}\" started snapshot discovery for \"{}\"",
                    lease.job.lease_owner.as_deref().unwrap_or("worker"),
                    lease.connection.name
                ),
                None,
                EventSeverity::Info,
            );
        }
        LeasedWork::Partition { partition } => {
            let workspace_id =
                resolve_run_workspace_id(&state, partition.run_id, user.workspace_id).await;
            emit_event_in_workspace(
                &state,
                &user,
                workspace_id,
                RealtimeEventKind::RunUpdated,
                "run",
                partition.run_id.to_string(),
                Some(partition.id.to_string()),
                format!(
                    "Worker leased partition {} for run {}",
                    partition.partition_id,
                    &partition.run_id.to_string()[..8]
                ),
                None,
                EventSeverity::Info,
            );
        }
        LeasedWork::None => {}
    }
    Ok(Json(work))
}

async fn lease_partition(
    user: AuthUser,
    State(state): State<AppState>,
    ApiJson(req): ApiJson<LeasePartitionRequest>,
) -> Result<Json<LeasePartitionResponse>> {
    user.require_permission(Permission::WorkerExecute)?;
    let now = Timestamp::now();
    let worker_id = req.worker_id.clone();
    let reported_zone =
        normalize_optional_worker_zone(req.zone.as_deref()).map_err(ServerError::Validation)?;
    let memory_telemetry = WorkerMemoryTelemetry {
        default_memory_limit_bytes: req.default_memory_limit_bytes,
        effective_memory_ceiling_bytes: req.effective_memory_ceiling_bytes,
    };
    let partition = state.store.lease_next_partition(req, now).await?;
    let (activity_kind, active_job_id) = match &partition {
        Some(leased) => (WorkerActivityKind::Partition, Some(leased.id.to_string())),
        None => (WorkerActivityKind::Idle, None),
    };
    record_worker_heartbeat_with_telemetry_and_zone_and_publish(
        &state,
        &worker_id,
        activity_kind,
        active_job_id,
        memory_telemetry,
        Some(reported_zone),
        now,
    )
    .await?;
    if let Some(ref leased) = partition {
        let workspace_id = resolve_run_workspace_id(&state, leased.run_id, user.workspace_id).await;
        emit_event_in_workspace(
            &state,
            &user,
            workspace_id,
            RealtimeEventKind::RunUpdated,
            "run",
            leased.run_id.to_string(),
            Some(leased.id.to_string()),
            format!(
                "Worker leased partition {} for run {}",
                leased.partition_id,
                &leased.run_id.to_string()[..8]
            ),
            None,
            EventSeverity::Info,
        );
    }
    Ok(Json(LeasePartitionResponse { partition }))
}

async fn heartbeat_partition(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(partition_row_id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<HeartbeatRequest>,
) -> Result<Json<RunPartition>> {
    user.require_permission(Permission::WorkerExecute)?;
    let now = Timestamp::now();
    let worker_id = req.worker_id.clone();
    let partition = state
        .store
        .heartbeat_partition(partition_row_id, req, now)
        .await?;
    record_worker_heartbeat_and_publish(
        &state,
        &worker_id,
        WorkerActivityKind::Partition,
        Some(partition.id.to_string()),
        now,
    )
    .await?;
    Ok(Json(partition))
}

async fn complete_partition(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(partition_row_id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<CompletePartitionRequest>,
) -> Result<Json<RunPartition>> {
    user.require_permission(Permission::WorkerExecute)?;
    let partition = state
        .store
        .complete_partition(partition_row_id, req)
        .await?;
    let workspace_id = resolve_run_workspace_id(&state, partition.run_id, user.workspace_id).await;
    emit_event_in_workspace(
        &state,
        &user,
        workspace_id,
        RealtimeEventKind::RunUpdated,
        "run",
        partition.run_id.to_string(),
        Some(partition.id.to_string()),
        format!(
            "Partition {} completed for run {}",
            partition.partition_id,
            &partition.run_id.to_string()[..8]
        ),
        None,
        EventSeverity::Info,
    );
    Ok(Json(partition))
}

async fn fail_partition(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(partition_row_id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<FailPartitionRequest>,
) -> Result<Json<RunPartition>> {
    user.require_permission(Permission::WorkerExecute)?;
    let outcome = state
        .store
        .fail_partition_at(partition_row_id, req, Timestamp::now())
        .await?;
    let partition = outcome.partition;
    let workspace_id = resolve_run_workspace_id(&state, partition.run_id, user.workspace_id).await;
    let (event_kind, summary) = if partition.status == PartitionStatus::Failed {
        (
            RealtimeEventKind::RunFailed,
            format!(
                "Run {} failed after terminal partition {} failure",
                &partition.run_id.to_string()[..8],
                partition.partition_id
            ),
        )
    } else {
        (
            RealtimeEventKind::RunUpdated,
            format!(
                "Partition {} failed for run {} (requeued for retry)",
                partition.partition_id,
                &partition.run_id.to_string()[..8]
            ),
        )
    };
    emit_event_in_workspace(
        &state,
        &user,
        workspace_id,
        event_kind,
        "run",
        partition.run_id.to_string(),
        Some(partition.id.to_string()),
        summary,
        None,
        EventSeverity::Warning,
    );
    if let Some(alert) = outcome.pipeline_alert {
        match alert {
            PipelineFailureAlert::Warning { pipeline } => {
                emit_event_in_workspace(
                    &state,
                    &user,
                    pipeline.workspace_id,
                    RealtimeEventKind::PipelineFailureWarning,
                    "pipeline",
                    pipeline.id.to_string(),
                    Some(partition.run_id.to_string()),
                    format!(
                        "Pipeline \"{}\" reached {} consecutive failures (warning threshold: {})",
                        pipeline.name,
                        pipeline.consecutive_failures,
                        pipeline.failure_warning_count.unwrap_or(0),
                    ),
                    None,
                    EventSeverity::Warning,
                );
            }
            PipelineFailureAlert::AutoDisabled { pipeline } => {
                emit_event_in_workspace(
                    &state,
                    &user,
                    pipeline.workspace_id,
                    RealtimeEventKind::PipelineAutoDisabled,
                    "pipeline",
                    pipeline.id.to_string(),
                    Some(partition.run_id.to_string()),
                    format!(
                        "Pipeline \"{}\" schedule was auto-paused after {} consecutive failures",
                        pipeline.name, pipeline.consecutive_failures,
                    ),
                    None,
                    EventSeverity::Warning,
                );
            }
        }
    }
    Ok(Json(partition))
}

async fn lease_discovery_job(
    user: AuthUser,
    State(state): State<AppState>,
    ApiJson(req): ApiJson<LeaseDiscoveryJobRequest>,
) -> Result<Json<LeaseDiscoveryJobResponse>> {
    user.require_permission(Permission::WorkerExecute)?;
    let now = Timestamp::now();
    let worker_id = req.worker_id.clone();
    let reported_zone =
        normalize_optional_worker_zone(req.zone.as_deref()).map_err(ServerError::Validation)?;
    let lease = state.store.lease_next_discovery_job(req, now).await?;
    let (activity_kind, active_job_id) = match &lease {
        Some(leased) => (
            WorkerActivityKind::Discovery,
            Some(leased.job.id.to_string()),
        ),
        None => (WorkerActivityKind::Idle, None),
    };
    record_worker_heartbeat_with_telemetry_and_zone_and_publish(
        &state,
        &worker_id,
        activity_kind,
        active_job_id,
        WorkerMemoryTelemetry::default(),
        Some(reported_zone),
        now,
    )
    .await?;
    if let Some(ref leased) = lease {
        emit_event_in_workspace(
            &state,
            &user,
            leased.connection.workspace_id,
            RealtimeEventKind::DiscoveryJobUpdated,
            "discovery_job",
            leased.job.id.to_string(),
            Some(leased.job.connection_id.to_string()),
            format!(
                "Worker \"{}\" started snapshot discovery for \"{}\"",
                leased.job.lease_owner.as_deref().unwrap_or("worker"),
                leased.connection.name
            ),
            None,
            EventSeverity::Info,
        );
    }
    Ok(Json(LeaseDiscoveryJobResponse { lease }))
}

async fn heartbeat_discovery_job(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(job_id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<HeartbeatDiscoveryJobRequest>,
) -> Result<Json<DiscoveryJob>> {
    user.require_permission(Permission::WorkerExecute)?;
    let now = Timestamp::now();
    let worker_id = req.worker_id.clone();
    let job = state
        .store
        .heartbeat_discovery_job(job_id, req, now)
        .await?;
    record_worker_heartbeat_and_publish(
        &state,
        &worker_id,
        WorkerActivityKind::Discovery,
        Some(job.id.to_string()),
        now,
    )
    .await?;
    Ok(Json(job))
}

async fn complete_discovery_job(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(job_id): ApiPath<Uuid>,
    request: Request,
) -> axum::response::Result<Json<CompleteDiscoveryJobResponse>> {
    // Checked before the body is read, because this route accepts much larger bodies than others.
    user.require_permission(Permission::WorkerExecute)?;
    let _permit = Arc::clone(&state.discovery_complete_semaphore)
        .try_acquire_owned()
        .map_err(|_| {
            ServerError::TooManyRequests(
                "discovery completion concurrency limit reached; retry shortly".to_owned(),
            )
        })?;
    let ApiJson(req) =
        ApiJson::<CompleteDiscoveryJobRequest>::from_request(request, &state).await?;
    let completed = state
        .store
        .complete_discovery_job(&user, job_id, req)
        .await?;
    if !completed.idempotent_retry {
        let workspace_id = resolve_connection_workspace_id(
            &state,
            completed.snapshot.connection_id,
            user.workspace_id,
        )
        .await;
        emit_event_in_workspace(
            &state,
            &user,
            workspace_id,
            RealtimeEventKind::SnapshotDiscovered,
            "snapshot",
            completed.snapshot.id.to_string(),
            Some(completed.snapshot.connection_id.to_string()),
            format!(
                "Discovered snapshot \"{}\" ({} tables, {} classification suggestions)",
                completed.snapshot.snapshot_key,
                completed.job.tables_discovered,
                completed.job.suggestions_registered,
            ),
            None,
            EventSeverity::Success,
        );
        if completed.schema_changes_detected > 0 {
            let (drift_kind, severity) = if completed.breaking_changes_detected > 0 {
                (
                    RealtimeEventKind::SchemaDriftBreaking,
                    EventSeverity::Warning,
                )
            } else {
                (
                    RealtimeEventKind::SchemaDriftNonBreaking,
                    EventSeverity::Info,
                )
            };
            emit_event_in_workspace_with_route_context(
                &state,
                &user,
                workspace_id,
                drift_kind,
                "snapshot",
                completed.snapshot.id.to_string(),
                Some(completed.snapshot.connection_id.to_string()),
                Some(crate::events::RealtimeEventRouteContext {
                    connection_id: Some(completed.snapshot.connection_id),
                    snapshot_id: Some(completed.snapshot.id),
                    ..Default::default()
                }),
                format!(
                    "Detected {} schema change(s) ({} breaking) in snapshot \"{}\"",
                    completed.schema_changes_detected,
                    completed.breaking_changes_detected,
                    completed.snapshot.snapshot_key,
                ),
                None,
                severity,
            );
        }
        let deferred_outcomes = state
            .store
            .resolve_deferred_pipelines_for_discovery_job(completed.job.id, Timestamp::now())
            .await?;
        crate::scheduler::publish_scheduled_tick_outcomes(&state.events, &deferred_outcomes);
    }
    Ok(Json(completed))
}

async fn fail_discovery_job(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(job_id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<FailDiscoveryJobRequest>,
) -> Result<Json<DiscoveryJob>> {
    user.require_permission(Permission::WorkerExecute)?;
    let job = state.store.fail_discovery_job(&user, job_id, req).await?;
    let workspace_id =
        resolve_connection_workspace_id(&state, job.connection_id, user.workspace_id).await;
    emit_event_in_workspace(
        &state,
        &user,
        workspace_id,
        RealtimeEventKind::DiscoveryJobUpdated,
        "discovery_job",
        job.id.to_string(),
        Some(job.connection_id.to_string()),
        format!(
            "Snapshot discovery scan failed (worker: {})",
            job.lease_owner.as_deref().unwrap_or("worker")
        ),
        None,
        EventSeverity::Warning,
    );
    let deferred_outcomes = state
        .store
        .resolve_deferred_pipelines_for_discovery_job(job.id, Timestamp::now())
        .await?;
    crate::scheduler::publish_scheduled_tick_outcomes(&state.events, &deferred_outcomes);
    Ok(Json(job))
}

async fn get_key_metadata(
    user: AuthUser,
    State(state): State<AppState>,
) -> Result<Json<KeyMetadataResponse>> {
    user.require_any_permission(&[Permission::KeysRead, Permission::KeysManage])?;
    let active_kek_id = state.store.active_kek_id().await?;
    let external_backends = state.store.external_secret_backend_statuses().await?;
    Ok(Json(KeyMetadataResponse {
        active_kek_id,
        external_backends,
    }))
}

async fn validate_external_secret_ref(
    user: AuthUser,
    State(state): State<AppState>,
    ApiJson(req): ApiJson<crate::models::ValidateExternalSecretRefRequest>,
) -> Result<Json<crate::models::ValidateExternalSecretRefResponse>> {
    user.require_permission(Permission::KeysManage)?;
    let result = state.store.validate_external_secret_ref(req).await?;
    Ok(Json(result))
}

async fn lease_probe_job(
    user: AuthUser,
    State(state): State<AppState>,
    ApiJson(req): ApiJson<LeaseProbeJobRequest>,
) -> Result<Json<LeaseProbeJobResponse>> {
    user.require_permission(Permission::WorkerExecute)?;
    let now = Timestamp::now();
    let worker_id = req.worker_id.clone();
    let reported_zone =
        normalize_optional_worker_zone(req.zone.as_deref()).map_err(ServerError::Validation)?;
    let lease = state.store.lease_next_probe_job(req, now).await?;
    let (activity_kind, active_job_id) = match &lease {
        Some(leased) => (WorkerActivityKind::Probe, Some(leased.job.id.to_string())),
        None => (WorkerActivityKind::Idle, None),
    };
    record_worker_heartbeat_with_telemetry_and_zone_and_publish(
        &state,
        &worker_id,
        activity_kind,
        active_job_id,
        WorkerMemoryTelemetry::default(),
        Some(reported_zone),
        now,
    )
    .await?;
    if let Some(ref leased) = lease {
        emit_event_in_workspace(
            &state,
            &user,
            leased.job.workspace_id,
            RealtimeEventKind::ProbeJobUpdated,
            "probe_job",
            leased.job.id.to_string(),
            leased.job.target_id.map(|id| id.to_string()),
            format!(
                "Worker `{}` leased {} verification probe",
                leased.job.lease_owner.as_deref().unwrap_or("worker"),
                leased.job.connector_kind
            ),
            None,
            EventSeverity::Info,
        );
    }
    Ok(Json(LeaseProbeJobResponse { lease }))
}

async fn report_probe_progress(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(job_id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<ReportProbeProgressRequest>,
) -> Result<Json<ProbeJob>> {
    user.require_permission(Permission::WorkerExecute)?;
    let now = Timestamp::now();
    let worker_id = req.worker_id.clone();
    let job = state.store.report_probe_progress(job_id, req, now).await?;
    record_worker_heartbeat_and_publish(
        &state,
        &worker_id,
        WorkerActivityKind::Probe,
        Some(job.id.to_string()),
        now,
    )
    .await?;
    emit_event_in_workspace(
        &state,
        &user,
        job.workspace_id,
        RealtimeEventKind::ProbeJobUpdated,
        "probe_job",
        job.id.to_string(),
        job.target_id.map(|id| id.to_string()),
        format!(
            "Worker `{}` reported {} probe stage(s) for `{}`",
            job.lease_owner.as_deref().unwrap_or("worker"),
            job.steps.len(),
            job.connector_kind
        ),
        None,
        EventSeverity::Info,
    );
    Ok(Json(job))
}

async fn complete_probe_job(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(job_id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<CompleteProbeJobRequest>,
) -> Result<Json<ProbeJob>> {
    user.require_permission(Permission::WorkerExecute)?;
    let job = state.store.complete_probe_job(&user, job_id, req).await?;
    let _ = state.probe_notify.send(job_id);
    let severity = match job.result.as_ref().map(|r| r.status) {
        Some(ProbeStepStatus::Pass) => EventSeverity::Success,
        Some(ProbeStepStatus::Fatal | ProbeStepStatus::Warning | ProbeStepStatus::Skipped) => {
            EventSeverity::Warning
        }
        None => EventSeverity::Info,
    };
    emit_event_in_workspace(
        &state,
        &user,
        job.workspace_id,
        RealtimeEventKind::ProbeJobUpdated,
        "probe_job",
        job.id.to_string(),
        job.target_id.map(|id| id.to_string()),
        format!(
            "Worker `{}` completed `{}` verification probe",
            job.lease_owner.as_deref().unwrap_or("worker"),
            job.connector_kind
        ),
        None,
        severity,
    );
    Ok(Json(job))
}

async fn fail_probe_job(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(job_id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<FailProbeJobRequest>,
) -> Result<Json<ProbeJob>> {
    user.require_permission(Permission::WorkerExecute)?;
    let job = state.store.fail_probe_job(&user, job_id, req).await?;
    let _ = state.probe_notify.send(job_id);
    emit_event_in_workspace(
        &state,
        &user,
        job.workspace_id,
        RealtimeEventKind::ProbeJobUpdated,
        "probe_job",
        job.id.to_string(),
        job.target_id.map(|id| id.to_string()),
        format!(
            "Worker `{}` reported verification probe failure for `{}`",
            job.lease_owner.as_deref().unwrap_or("worker"),
            job.connector_kind
        ),
        None,
        EventSeverity::Warning,
    );
    Ok(Json(job))
}

async fn list_keys(user: AuthUser, State(state): State<AppState>) -> Result<Json<Vec<SecretRef>>> {
    user.require_permission(Permission::KeysRead)?;
    let items: Vec<SecretRef> = state
        .store
        .list_secrets()
        .await?
        .into_iter()
        .filter(|s| s.workspace_id == user.workspace_id)
        .collect();
    Ok(Json(items))
}

async fn get_key(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(secret_id): ApiPath<Uuid>,
) -> Result<Json<SecretRef>> {
    user.require_permission(Permission::KeysRead)?;
    let secret = state.store.get_secret(secret_id).await?;
    if secret.workspace_id != user.workspace_id {
        return Err(ServerError::NotFound {
            resource: "secret",
            id: secret_id.to_string(),
        });
    }
    Ok(Json(secret))
}

async fn list_connection_credential_keys(
    user: AuthUser,
    State(state): State<AppState>,
) -> Result<Json<Vec<SecretRef>>> {
    if !user.has_permission(Permission::ConnectionsManage)
        && !user.has_permission(Permission::KeysRead)
    {
        return Err(ServerError::Forbidden(
            "endpoint requires permission `connections:manage` or `keys:read`".to_owned(),
        ));
    }
    let items: Vec<SecretRef> = state
        .store
        .list_credential_secrets()
        .await?
        .into_iter()
        .filter(|s| s.workspace_id == user.workspace_id)
        .collect();
    Ok(Json(items))
}

async fn create_key(
    user: AuthUser,
    State(state): State<AppState>,
    ApiJson(req): ApiJson<CreateSecretRequest>,
) -> Result<(StatusCode, Json<SecretRef>)> {
    user.require_permission(Permission::KeysManage)?;
    let created = state.store.create_secret(&user, req).await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::KeyCreated,
        "secret",
        created.id.to_string(),
        None,
        format!(
            "{} created envelope key \"{}\"",
            user.profile.username, created.name
        ),
        None,
        EventSeverity::Success,
    );
    Ok((StatusCode::CREATED, Json(created)))
}

async fn update_key(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(secret_id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<UpdateSecretRequest>,
) -> Result<Json<SecretRef>> {
    user.require_permission(Permission::KeysManage)?;
    let updated = state.store.update_secret(&user, secret_id, req).await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::KeyUpdated,
        "secret",
        updated.id.to_string(),
        None,
        format!(
            "{} updated envelope key \"{}\" (v{})",
            user.profile.username, updated.name, updated.version
        ),
        None,
        EventSeverity::Info,
    );
    Ok(Json(updated))
}

async fn delete_key(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(secret_id): ApiPath<Uuid>,
) -> Result<Json<DeleteSecretResponse>> {
    user.require_permission(Permission::KeysManage)?;
    let deleted = state.store.delete_secret(&user, secret_id).await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::KeyDeleted,
        "secret",
        secret_id.to_string(),
        None,
        format!(
            "{} deleted envelope key {}",
            user.profile.username, secret_id
        ),
        None,
        EventSeverity::Warning,
    );
    Ok(Json(deleted))
}

async fn rotate_key(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(secret_id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<RotateSecretRequest>,
) -> Result<Json<SecretRef>> {
    // Strictly requires `keys:manage` to preserve separation of duties between Approvers and Key Admins.
    user.require_permission(Permission::KeysManage)?;
    let rotated = state.store.rotate_secret(&user, secret_id, req).await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::KeyRotated,
        "secret",
        rotated.id.to_string(),
        None,
        format!(
            "{} rotated envelope key \"{}\" to v{}",
            user.profile.username, rotated.name, rotated.version
        ),
        None,
        EventSeverity::Warning,
    );
    Ok(Json(rotated))
}

async fn get_lake_duckdb_views(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(sink_ref): ApiPath<String>,
) -> Result<Response> {
    user.require_permission(Permission::CatalogRead)?;
    let sql = state
        .store
        .render_duckdb_views(user.workspace_id, &sink_ref)
        .await?;
    Ok((
        StatusCode::OK,
        [(
            header::CONTENT_TYPE,
            HeaderValue::from_static("text/plain; charset=utf-8"),
        )],
        sql,
    )
        .into_response())
}

#[derive(Debug, Deserialize)]
struct AuditListQuery {
    limit: Option<usize>,
    offset: Option<usize>,
    order: Option<String>,
    actor_id: Option<Uuid>,
    actor_role: Option<String>,
    action: Option<String>,
    status: Option<String>,
    resource_kind: Option<String>,
    resource_id: Option<String>,
    from: Option<Timestamp>,
    to: Option<Timestamp>,
}

fn parse_audit_status_query(raw: Option<&str>) -> Result<Option<crate::models::AuditStatus>> {
    match raw {
        None => Ok(None),
        Some(value) => {
            let trimmed = value.trim();
            if trimmed.is_empty() {
                return Ok(None);
            }
            crate::models::AuditStatus::parse(trimmed)
                .map(Some)
                .ok_or_else(|| {
                    ServerError::BadRequest(
                        "unsupported audit status; expected `succeeded` or `failed`".to_owned(),
                    )
                })
        }
    }
}

async fn list_audit(
    user: AuthUser,
    State(state): State<AppState>,
    ApiQuery(query): ApiQuery<AuditListQuery>,
) -> Result<Json<AuditListResponse>> {
    user.require_permission(Permission::AuditRead)?;
    let order = match query.order.as_deref() {
        None => AuditSortOrder::Asc,
        Some(raw) => match raw.trim().to_ascii_lowercase().as_str() {
            "asc" => AuditSortOrder::Asc,
            "desc" => AuditSortOrder::Desc,
            _ => {
                return Err(ServerError::BadRequest(
                    "unsupported audit sort order; expected `asc` or `desc`".to_owned(),
                ));
            }
        },
    };
    let status = parse_audit_status_query(query.status.as_deref())?;
    Ok(Json(
        state
            .store
            .list_audit(AuditListParams {
                workspace_id: Some(user.workspace_id),
                limit: query.limit,
                offset: query.offset,
                order,
                actor_id: query.actor_id,
                actor_role: query.actor_role,
                action: query.action,
                resource_kind: query.resource_kind,
                resource_id: query.resource_id,
                from: query.from,
                to: query.to,
                status,
            })
            .await?,
    ))
}

#[derive(Debug, Deserialize)]
struct AuditExportQuery {
    format: Option<String>,
    limit: Option<usize>,
    actor_id: Option<Uuid>,
    actor_role: Option<String>,
    action: Option<String>,
    status: Option<String>,
    resource_kind: Option<String>,
    resource_id: Option<String>,
    from: Option<Timestamp>,
    to: Option<Timestamp>,
}

const AUDIT_CSV_HEADER: &str = "seq,id,occurred_at,actor_id,actor_role,action,status,error_message,resource_kind,resource_id,metadata,prev_hash,entry_hash,pqc_key_id,pqc_algorithm,pqc_signature_b64\r\n";

fn estimated_audit_entry_bytes(entries: &[AuditEntry]) -> usize {
    if entries
        .first()
        .and_then(|entry| entry.pqc_signature_b64.as_ref())
        .is_some()
    {
        6 * 1024
    } else {
        512
    }
}

/// Neutralize spreadsheet formula injection (`=`, `+`, `-`, `@`, tab, CR, LF, or leading
/// whitespace before `=`, `+`, `-`, `@`) and apply RFC 4180 CSV quoting when needed,
/// appending directly into `out`.
fn push_sanitized_csv_cell(out: &mut String, value: &str) {
    let needs_neutralize = value.starts_with(['=', '+', '-', '@', '\t', '\r', '\n'])
        || value.trim_start().starts_with(['=', '+', '-', '@']);
    let needs_quote = value.contains([',', '"', '\n', '\r']);
    if needs_quote {
        out.push('"');
        if needs_neutralize {
            out.push('\'');
        }
        for ch in value.chars() {
            if ch == '"' {
                out.push_str("\"\"");
            } else {
                out.push(ch);
            }
        }
        out.push('"');
    } else {
        if needs_neutralize {
            out.push('\'');
        }
        out.push_str(value);
    }
}

/// Neutralize spreadsheet formula injection (`=`, `+`, `-`, `@`, tab, CR, LF, or leading
/// whitespace before `=`, `+`, `-`, `@`) and apply RFC 4180 CSV quoting when needed.
#[cfg(test)]
fn sanitize_csv_cell(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    push_sanitized_csv_cell(&mut out, value);
    out
}

/// Render audit entries as RFC 4180 CSV while respecting `max_bytes`.
///
/// Returns `(csv_body, emitted_count, truncated_by_bytes)`.
fn render_audit_csv(entries: &[AuditEntry], max_bytes: usize) -> (String, usize, bool) {
    let per_entry = estimated_audit_entry_bytes(entries);
    let initial_capacity = AUDIT_CSV_HEADER
        .len()
        .saturating_add(entries.len().saturating_mul(per_entry))
        .min(max_bytes)
        .max(AUDIT_CSV_HEADER.len());
    let mut out = String::with_capacity(initial_capacity);
    out.push_str(AUDIT_CSV_HEADER);
    let mut row = String::with_capacity(per_entry.min(max_bytes));
    let mut emitted = 0usize;
    let mut truncated_by_bytes = false;

    for entry in entries {
        let seq = entry.seq.to_string();
        let id = entry.id.to_string();
        let occurred_at = entry.occurred_at.to_string();
        let actor_id = entry.actor_id.map(|u| u.to_string()).unwrap_or_default();
        let status = entry.status.as_str();
        let error_message = entry.error_message.as_deref().unwrap_or_default();
        let metadata = serde_json::to_string(&entry.metadata).unwrap_or_else(|_| "{}".to_owned());
        let pqc_key_id = entry.pqc_key_id.as_deref().unwrap_or_default();
        let pqc_algorithm = entry.pqc_algorithm.as_deref().unwrap_or_default();
        let pqc_signature_b64 = entry.pqc_signature_b64.as_deref().unwrap_or_default();
        let fields = [
            seq.as_str(),
            id.as_str(),
            occurred_at.as_str(),
            actor_id.as_str(),
            entry.actor_role.as_str(),
            entry.action.as_str(),
            status,
            error_message,
            entry.resource_kind.as_str(),
            entry.resource_id.as_str(),
            metadata.as_str(),
            entry.prev_hash.as_str(),
            entry.entry_hash.as_str(),
            pqc_key_id,
            pqc_algorithm,
            pqc_signature_b64,
        ];
        row.clear();
        for (idx, field) in fields.iter().enumerate() {
            if idx > 0 {
                row.push(',');
            }
            push_sanitized_csv_cell(&mut row, field);
        }
        row.push_str("\r\n");

        if emitted > 0 && out.len().saturating_add(row.len()) > max_bytes {
            truncated_by_bytes = true;
            break;
        }
        out.push_str(&row);
        emitted = emitted.saturating_add(1);
    }

    (out, emitted, truncated_by_bytes)
}

/// Render audit entries as compact JSON array while respecting `max_bytes`.
///
/// Returns `(json_body, emitted_count, truncated_by_bytes)`.
fn render_audit_json(entries: &[AuditEntry], max_bytes: usize) -> Result<(String, usize, bool)> {
    let per_entry = estimated_audit_entry_bytes(entries);
    let initial_capacity = 2usize
        .saturating_add(entries.len().saturating_mul(per_entry))
        .min(max_bytes)
        .max(2);
    let mut out = String::with_capacity(initial_capacity);
    out.push('[');
    let mut entry_buf = Vec::with_capacity(per_entry.min(max_bytes));
    let mut emitted = 0usize;
    let mut truncated_by_bytes = false;

    for entry in entries {
        entry_buf.clear();
        serde_json::to_writer(&mut entry_buf, entry)
            .map_err(|e| ServerError::Internal(format!("failed to serialize audit export: {e}")))?;
        let encoded = std::str::from_utf8(&entry_buf)
            .map_err(|e| ServerError::Internal(format!("failed to serialize audit export: {e}")))?;
        let sep_len = usize::from(emitted > 0);
        // Reserve 1 byte for the closing `]`.
        let projected_len = out
            .len()
            .saturating_add(sep_len)
            .saturating_add(encoded.len())
            .saturating_add(1);
        if emitted > 0 && projected_len > max_bytes {
            truncated_by_bytes = true;
            break;
        }
        if emitted > 0 {
            out.push(',');
        }
        out.push_str(encoded);
        emitted = emitted.saturating_add(1);
    }

    out.push(']');
    Ok((out, emitted, truncated_by_bytes))
}

async fn export_audit(
    user: AuthUser,
    State(state): State<AppState>,
    ApiQuery(query): ApiQuery<AuditExportQuery>,
) -> Result<Response> {
    user.require_permission(Permission::AuditRead)?;

    let format_raw = query.format.as_deref().unwrap_or("csv").trim();
    let format = match format_raw.to_ascii_lowercase().as_str() {
        "csv" => "csv",
        "json" => "json",
        _ => {
            return Err(ServerError::BadRequest(
                "unsupported audit export format; expected `csv` or `json`".to_owned(),
            ));
        }
    };

    let status = parse_audit_status_query(query.status.as_deref())?;
    let params = AuditListParams {
        workspace_id: Some(user.workspace_id),
        limit: query.limit,
        offset: Some(0),
        order: AuditSortOrder::Asc,
        actor_id: query.actor_id,
        actor_role: query.actor_role,
        action: query.action,
        resource_kind: query.resource_kind,
        resource_id: query.resource_id,
        from: query.from,
        to: query.to,
        status,
    }
    .normalized()?;

    let export_permit = state
        .audit_export_semaphore
        .clone()
        .try_acquire_owned()
        .map_err(|_| {
            ServerError::TooManyRequests(
                "audit export concurrency limit reached; retry shortly".to_owned(),
            )
        })?;

    let max_rows = params
        .limit
        .unwrap_or(MAX_AUDIT_EXPORT_LIMIT)
        .clamp(1, MAX_AUDIT_EXPORT_LIMIT);
    let exported = state
        .store
        .list_audit_export(params.clone(), max_rows)
        .await?;

    let max_bytes = state.runtime_settings_snapshot().audit_export_max_bytes;
    let is_json = format == "json";
    let (content_type, disposition) = if is_json {
        (
            HeaderValue::from_static("application/json; charset=utf-8"),
            HeaderValue::from_static("attachment; filename=\"unbak-audit-log.json\""),
        )
    } else {
        (
            HeaderValue::from_static("text/csv; charset=utf-8"),
            HeaderValue::from_static("attachment; filename=\"unbak-audit-log.csv\""),
        )
    };
    let entries = exported.entries;
    #[cfg(test)]
    let blocking_gate = state
        .audit_export_blocking_gate
        .lock()
        .ok()
        .and_then(|slot| slot.clone());
    let (body, emitted_count, bytes_truncated) = tokio::task::spawn_blocking(move || {
        // Keep the concurrency permit alive for the full duration of blocking
        // serialization even if the caller's future is cancelled or times out,
        // and release it once rendering finishes (before `append_audit`).
        let _permit = export_permit;
        #[cfg(test)]
        if let Some((entered, release)) = blocking_gate {
            entered.wait();
            release.wait();
        }
        if is_json {
            render_audit_json(&entries, max_bytes)
        } else {
            Ok(render_audit_csv(&entries, max_bytes))
        }
    })
    .await
    .map_err(|err| ServerError::Internal(format!("audit export task failed: {err}")))??;
    let truncated = exported.truncated || bytes_truncated;

    #[cfg(test)]
    let after_render_gate = state
        .audit_export_after_render_gate
        .lock()
        .ok()
        .and_then(|slot| slot.clone());
    #[cfg(test)]
    if let Some((entered, release)) = after_render_gate {
        entered.notify_one();
        release.notified().await;
    }

    state
        .store
        .append_audit(AuditEvent {
            workspace_id: user.workspace_id,
            actor_id: Some(user.id()),
            actor_role: user.primary_role_label(),
            action: "audit.export".to_owned(),
            resource_kind: "audit_log".to_owned(),
            resource_id: format.to_owned(),
            metadata: json!({
                "format": format,
                "exported_count": emitted_count,
                "exported_bytes": body.len(),
                "total_matching": exported.total_matching,
                "truncated": truncated,
                "actor_id": params.actor_id,
                "actor_role": params.actor_role,
                "action": params.action,
                "status": params.status.map(crate::models::AuditStatus::as_str),
                "resource_kind": params.resource_kind,
                "resource_id": params.resource_id,
                "from": params.from.map(|t| t.to_string()),
                "to": params.to.map(|t| t.to_string()),
            }),
            ..Default::default()
        })
        .await?;

    let truncated_header = if truncated {
        HeaderValue::from_static("true")
    } else {
        HeaderValue::from_static("false")
    };

    Ok((
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, content_type),
            (header::CONTENT_DISPOSITION, disposition),
            (header::CACHE_CONTROL, HeaderValue::from_static("no-store")),
            (
                header::HeaderName::from_static("x-audit-export-truncated"),
                truncated_header,
            ),
        ],
        body,
    )
        .into_response())
}

const USAGE_CSV_HEADER: &str = "run_id,pipeline_name,read_mode,table_schema,table_name,status,started_at,finished_at,rows_in,rows_out,bytes_written\r\n";

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct UsageQuery {
    from: Option<Timestamp>,
    to: Option<Timestamp>,
    pipeline_id: Option<Uuid>,
    connection_id: Option<Uuid>,
    sink_id: Option<Uuid>,
    #[serde(default)]
    include_non_committed: bool,
}

impl From<UsageQuery> for UsageQueryParams {
    fn from(query: UsageQuery) -> Self {
        Self {
            workspace_id: None,
            from: query.from,
            to: query.to,
            pipeline_id: query.pipeline_id,
            connection_id: query.connection_id,
            sink_id: query.sink_id,
            include_non_committed: query.include_non_committed,
        }
    }
}

/// Render workspace usage rows as RFC 4180 CSV while respecting `max_bytes`.
///
/// Returns `(csv_body, emitted_count, truncated_by_bytes)`.
fn render_usage_csv(rows: &[UsageExportRow], max_bytes: usize) -> (String, usize, bool) {
    const ESTIMATED_USAGE_ROW_BYTES: usize = 192;
    let initial_capacity = USAGE_CSV_HEADER
        .len()
        .saturating_add(rows.len().saturating_mul(ESTIMATED_USAGE_ROW_BYTES))
        .min(max_bytes)
        .max(USAGE_CSV_HEADER.len());
    let mut out = String::with_capacity(initial_capacity);
    out.push_str(USAGE_CSV_HEADER);
    let mut line = String::with_capacity(ESTIMATED_USAGE_ROW_BYTES.min(max_bytes));
    let mut emitted = 0usize;
    let mut truncated_by_bytes = false;

    for item in rows {
        let run_id = item.run_id.to_string();
        let started_at = item.started_at.to_string();
        let finished_at = item
            .finished_at
            .map(|ts| ts.to_string())
            .unwrap_or_default();
        let rows_in = item.rows_in.to_string();
        let rows_out = item.rows_out.to_string();
        let bytes_written = item.bytes_written.to_string();
        let fields = [
            run_id.as_str(),
            item.pipeline_name.as_str(),
            item.read_mode.as_str(),
            item.table_schema.as_str(),
            item.table_name.as_str(),
            item.status.as_str(),
            started_at.as_str(),
            finished_at.as_str(),
            rows_in.as_str(),
            rows_out.as_str(),
            bytes_written.as_str(),
        ];
        line.clear();
        for (idx, field) in fields.iter().enumerate() {
            if idx > 0 {
                line.push(',');
            }
            push_sanitized_csv_cell(&mut line, field);
        }
        line.push_str("\r\n");

        if emitted > 0 && out.len().saturating_add(line.len()) > max_bytes {
            truncated_by_bytes = true;
            break;
        }
        out.push_str(&line);
        emitted = emitted.saturating_add(1);
    }

    (out, emitted, truncated_by_bytes)
}

async fn get_usage_summary(
    user: AuthUser,
    State(state): State<AppState>,
    ApiQuery(query): ApiQuery<UsageQuery>,
) -> Result<Json<UsageSummaryResponse>> {
    user.require_permission(Permission::CatalogRead)?;
    let mut params = UsageQueryParams::from(query);
    params.workspace_id = Some(user.workspace_id);
    Ok(Json(state.store.get_usage_summary(params).await?))
}

async fn export_usage(
    user: AuthUser,
    State(state): State<AppState>,
    ApiQuery(query): ApiQuery<UsageQuery>,
) -> Result<Response> {
    user.require_permission(Permission::CatalogRead)?;
    let mut params = UsageQueryParams::from(query);
    params.workspace_id = Some(user.workspace_id);

    let export_permit = state
        .usage_export_semaphore
        .clone()
        .try_acquire_owned()
        .map_err(|_| {
            ServerError::TooManyRequests(
                "usage export concurrency limit reached; retry shortly".to_owned(),
            )
        })?;

    let exported = state
        .store
        .list_usage_export(params.clone(), MAX_USAGE_EXPORT_LIMIT)
        .await?;

    let max_bytes = state.runtime_settings_snapshot().usage_export_max_bytes;
    let rows = exported.rows;
    let (body, emitted_count, bytes_truncated) = tokio::task::spawn_blocking(move || {
        let _permit = export_permit;
        render_usage_csv(&rows, max_bytes)
    })
    .await
    .map_err(|err| ServerError::Internal(format!("usage export task failed: {err}")))?;
    let truncated = exported.truncated || bytes_truncated;

    state
        .store
        .append_audit(AuditEvent {
            workspace_id: user.workspace_id,
            actor_id: Some(user.id()),
            actor_role: user.primary_role_label(),
            action: "usage.export".to_owned(),
            resource_kind: "usage_report".to_owned(),
            resource_id: "csv".to_owned(),
            metadata: json!({
                "format": "csv",
                "exported_count": emitted_count,
                "exported_bytes": body.len(),
                "total_matching": exported.total_matching,
                "truncated": truncated,
                "from": exported.from.to_string(),
                "to": exported.to.to_string(),
                "pipeline_id": params.pipeline_id,
                "connection_id": params.connection_id,
                "sink_id": params.sink_id,
                "include_non_committed": params.include_non_committed,
            }),
            ..Default::default()
        })
        .await?;

    let truncated_header = if truncated {
        HeaderValue::from_static("true")
    } else {
        HeaderValue::from_static("false")
    };

    Ok((
        StatusCode::OK,
        [
            (
                header::CONTENT_TYPE,
                HeaderValue::from_static("text/csv; charset=utf-8"),
            ),
            (
                header::CONTENT_DISPOSITION,
                HeaderValue::from_static("attachment; filename=\"unbak-usage-report.csv\""),
            ),
            (header::CACHE_CONTROL, HeaderValue::from_static("no-store")),
            (
                header::HeaderName::from_static("x-usage-export-truncated"),
                truncated_header,
            ),
        ],
        body,
    )
        .into_response())
}

async fn verify_audit(
    user: AuthUser,
    State(state): State<AppState>,
) -> Result<Json<AuditVerifyResponse>> {
    user.require_permission(Permission::AuditRead)?;
    Ok(Json(state.store.verify_audit_log().await?))
}

#[derive(Debug, Deserialize)]
struct NotificationDeliveriesQuery {
    channel_id: Option<Uuid>,
    limit: Option<usize>,
}

async fn get_workspace_signup_settings(
    user: AuthUser,
    State(state): State<AppState>,
) -> Result<Json<WorkspaceSignupSettings>> {
    user.require_platform_admin()?;
    user.require_permission(Permission::UsersManage)?;
    let mut settings = state.store.get_signup_settings().await?;
    settings.overridden_by_sso = state
        .oidc
        .as_ref()
        .is_some_and(|oidc| oidc.config.require_sso_auth);
    Ok(Json(settings))
}

async fn update_workspace_signup_settings(
    user: AuthUser,
    State(state): State<AppState>,
    ApiJson(req): ApiJson<UpdateWorkspaceSignupSettingsRequest>,
) -> Result<Json<WorkspaceSignupSettings>> {
    user.require_platform_admin()?;
    user.require_permission(Permission::UsersManage)?;
    let mut updated = state.store.update_signup_settings(&user, req).await?;
    updated.overridden_by_sso = state
        .oidc
        .as_ref()
        .is_some_and(|oidc| oidc.config.require_sso_auth);
    Ok(Json(updated))
}

async fn get_workspace_smtp_settings(
    user: AuthUser,
    State(state): State<AppState>,
) -> Result<Json<WorkspaceSmtpSettings>> {
    user.require_platform_admin()?;
    user.require_permission(Permission::NotificationsManage)?;
    Ok(Json(state.store.get_smtp_settings().await?))
}

async fn update_workspace_smtp_settings(
    user: AuthUser,
    State(state): State<AppState>,
    ApiJson(req): ApiJson<UpdateWorkspaceSmtpSettingsRequest>,
) -> Result<Json<WorkspaceSmtpSettings>> {
    user.require_platform_admin()?;
    user.require_permission(Permission::NotificationsManage)?;
    let updated = state.store.update_smtp_settings(&user, req).await?;
    Ok(Json(updated))
}

async fn clear_workspace_smtp_settings(
    user: AuthUser,
    State(state): State<AppState>,
) -> Result<Json<WorkspaceSmtpSettings>> {
    user.require_platform_admin()?;
    user.require_permission(Permission::NotificationsManage)?;
    let cleared = state.store.clear_smtp_settings(&user).await?;
    Ok(Json(cleared))
}

async fn test_workspace_smtp_settings_handler(
    user: AuthUser,
    State(state): State<AppState>,
    ApiJson(req): ApiJson<TestWorkspaceSmtpSettingsRequest>,
) -> Result<Json<TestWorkspaceSmtpSettingsResponse>> {
    user.require_platform_admin()?;
    user.require_permission(Permission::NotificationsManage)?;
    let _permit = Arc::clone(&state.probe_semaphore)
        .try_acquire_owned()
        .map_err(|_| {
            ServerError::TooManyRequests(
                "too many concurrent outbound test requests in flight; retry shortly".to_owned(),
            )
        })?;
    let result = test_workspace_smtp_settings(
        state.store.as_ref(),
        &user,
        req,
        NotificationDispatcherConfig::production(state.effective_probe_policy()),
    )
    .await?;
    Ok(Json(result))
}

async fn test_notification_channel_draft_handler(
    user: AuthUser,
    State(state): State<AppState>,
    ApiJson(req): ApiJson<TestNotificationChannelDraftRequest>,
) -> Result<Json<TestNotificationChannelDraftResponse>> {
    user.require_permission(Permission::NotificationsManage)?;
    let _permit = Arc::clone(&state.probe_semaphore)
        .try_acquire_owned()
        .map_err(|_| {
            ServerError::TooManyRequests(
                "too many concurrent outbound test requests in flight; retry shortly".to_owned(),
            )
        })?;
    let result = test_notification_channel_draft(
        state.store.as_ref(),
        &user,
        req,
        NotificationDispatcherConfig::production(state.effective_probe_policy()),
    )
    .await?;
    Ok(Json(result))
}

async fn list_notification_channels(
    user: AuthUser,
    State(state): State<AppState>,
) -> Result<Json<Vec<NotificationChannel>>> {
    user.require_permission(Permission::NotificationsManage)?;
    let items: Vec<NotificationChannel> = state
        .store
        .list_notification_channels()
        .await?
        .into_iter()
        .filter(|c| c.workspace_id == user.workspace_id)
        .collect();
    Ok(Json(items))
}

async fn get_notification_channel(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(channel_id): ApiPath<Uuid>,
) -> Result<Json<NotificationChannel>> {
    user.require_permission(Permission::NotificationsManage)?;
    let channel = state.store.get_notification_channel(channel_id).await?;
    if channel.workspace_id != user.workspace_id {
        return Err(ServerError::NotFound {
            resource: "notification_channel",
            id: channel_id.to_string(),
        });
    }
    Ok(Json(channel))
}

async fn create_notification_channel(
    user: AuthUser,
    State(state): State<AppState>,
    ApiJson(req): ApiJson<CreateNotificationChannelRequest>,
) -> Result<(StatusCode, Json<NotificationChannel>)> {
    user.require_permission(Permission::NotificationsManage)?;
    let created = state.store.create_notification_channel(&user, req).await?;
    state.events.publish_in_workspace(
        Some(created.workspace_id),
        RealtimeEventDraft {
            kind: RealtimeEventKind::NotificationChannelCreated,
            actor_id: Some(user.id()),
            actor_username: user.profile.username.clone(),
            actor_role: user.primary_role_label(),
            resource_kind: "notification_channel".to_owned(),
            resource_id: created.id.to_string(),
            parent_id: None,
            route_context: None,
            summary: format!(
                "{} created alert channel {}",
                user.profile.username, created.id
            ),
            affected_user_ids: None,
            severity: EventSeverity::Success,
        },
    );
    Ok((StatusCode::CREATED, Json(created)))
}

async fn update_notification_channel(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(channel_id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<UpdateNotificationChannelRequest>,
) -> Result<Json<NotificationChannel>> {
    user.require_permission(Permission::NotificationsManage)?;
    let updated = state
        .store
        .update_notification_channel(&user, channel_id, req)
        .await?;
    state.events.publish_in_workspace(
        Some(updated.workspace_id),
        RealtimeEventDraft {
            kind: RealtimeEventKind::NotificationChannelUpdated,
            actor_id: Some(user.id()),
            actor_username: user.profile.username.clone(),
            actor_role: user.primary_role_label(),
            resource_kind: "notification_channel".to_owned(),
            resource_id: updated.id.to_string(),
            parent_id: None,
            route_context: None,
            summary: format!(
                "{} updated alert channel {}",
                user.profile.username, updated.id
            ),
            affected_user_ids: None,
            severity: EventSeverity::Info,
        },
    );
    Ok(Json(updated))
}

async fn delete_notification_channel(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(channel_id): ApiPath<Uuid>,
) -> Result<Json<DeleteNotificationChannelResponse>> {
    user.require_permission(Permission::NotificationsManage)?;
    let deleted = state
        .store
        .delete_notification_channel(&user, channel_id)
        .await?;
    state.events.publish_in_workspace(
        Some(user.workspace_id),
        RealtimeEventDraft {
            kind: RealtimeEventKind::NotificationChannelDeleted,
            actor_id: Some(user.id()),
            actor_username: user.profile.username.clone(),
            actor_role: user.primary_role_label(),
            resource_kind: "notification_channel".to_owned(),
            resource_id: deleted.id.to_string(),
            parent_id: None,
            route_context: None,
            summary: format!(
                "{} deleted alert channel {}",
                user.profile.username, deleted.id
            ),
            affected_user_ids: None,
            severity: EventSeverity::Warning,
        },
    );
    Ok(Json(deleted))
}

async fn test_notification_channel(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(channel_id): ApiPath<Uuid>,
) -> Result<Json<NotificationDelivery>> {
    user.require_permission(Permission::NotificationsManage)?;
    let _permit = Arc::clone(&state.probe_semaphore)
        .try_acquire_owned()
        .map_err(|_| {
            ServerError::TooManyRequests(
                "too many concurrent outbound test requests in flight; retry shortly".to_owned(),
            )
        })?;
    let channel = state.store.get_notification_channel(channel_id).await?;
    if channel.workspace_id != user.workspace_id {
        return Err(ServerError::NotFound {
            resource: "notification_channel",
            id: channel_id.to_string(),
        });
    }
    let delivery = send_test_notification(
        state.store.as_ref(),
        &channel,
        Some(user.id()),
        user.profile.username.clone(),
        user.primary_role_label(),
        NotificationDispatcherConfig::production(state.effective_probe_policy()),
    )
    .await;
    publish_delivery_recorded_event(
        &state.events,
        &delivery,
        Some(user.id()),
        user.profile.username.clone(),
        user.primary_role_label(),
    );
    Ok(Json(delivery))
}

async fn list_notification_deliveries(
    user: AuthUser,
    State(state): State<AppState>,
    ApiQuery(query): ApiQuery<NotificationDeliveriesQuery>,
) -> Result<Json<Vec<NotificationDelivery>>> {
    user.require_permission(Permission::NotificationsManage)?;
    let deliveries = state
        .store
        .list_notification_deliveries(user.workspace_id, query.channel_id, query.limit)
        .await?;
    Ok(Json(deliveries))
}

async fn retry_notification_delivery(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(delivery_id): ApiPath<Uuid>,
) -> Result<Json<NotificationDelivery>> {
    user.require_permission(Permission::NotificationsManage)?;
    let _permit = Arc::clone(&state.probe_semaphore)
        .try_acquire_owned()
        .map_err(|_| {
            ServerError::TooManyRequests(
                "too many concurrent outbound test requests in flight; retry shortly".to_owned(),
            )
        })?;
    let original = state.store.get_notification_delivery(delivery_id).await?;
    if original.workspace_id != user.workspace_id {
        return Err(ServerError::NotFound {
            resource: "notification_delivery",
            id: delivery_id.to_string(),
        });
    }
    let channel = state
        .store
        .get_notification_channel(original.channel_id)
        .await?;
    if channel.workspace_id != user.workspace_id {
        return Err(ServerError::NotFound {
            resource: "notification_channel",
            id: original.channel_id.to_string(),
        });
    }
    let replayed = replay_notification_delivery(
        state.store.as_ref(),
        &channel,
        &original,
        NotificationDispatcherConfig::production(state.effective_probe_policy()),
    )
    .await?;
    publish_delivery_recorded_event(
        &state.events,
        &replayed,
        Some(user.id()),
        user.profile.username.clone(),
        user.primary_role_label(),
    );
    state
        .store
        .append_audit(AuditEvent {
            workspace_id: user.workspace_id,
            actor_id: Some(user.id()),
            actor_role: user.primary_role_label(),
            action: "notification.delivery.retry".to_owned(),
            resource_kind: "notification_delivery".to_owned(),
            resource_id: replayed.id.to_string(),
            metadata: json!({
                "original_delivery_id": original.id,
                "channel_id": channel.id,
                "channel_name": channel.name,
                "event_kind": original.event_kind,
                "status": replayed.status,
                "http_status": replayed.http_status,
            }),
            ..Default::default()
        })
        .await?;
    Ok(Json(replayed))
}

#[cfg(test)]
mod audit_export_tests {
    use super::{render_audit_csv, render_audit_json, sanitize_csv_cell};
    use crate::models::AuditEntry;
    use jiff::Timestamp;
    use serde_json::json;
    use uuid::Uuid;

    #[test]
    fn csv_formula_injection_cells_are_neutralized_and_quoted() {
        assert_eq!(sanitize_csv_cell("=SUM(A1:A2)"), "'=SUM(A1:A2)");
        assert_eq!(
            sanitize_csv_cell("+cmd|' /C calc'!A0"),
            "'+cmd|' /C calc'!A0"
        );
        assert_eq!(sanitize_csv_cell("-2+3"), "'-2+3");
        assert_eq!(sanitize_csv_cell("@SUM(1+1)"), "'@SUM(1+1)");
        assert_eq!(sanitize_csv_cell("  =1+1"), "'  =1+1");
        assert_eq!(sanitize_csv_cell(" \t+cmd"), "' \t+cmd");
        assert_eq!(sanitize_csv_cell("\n=1+1"), "\"'\n=1+1\"");
        assert_eq!(sanitize_csv_cell("\r-2+3"), "\"'\r-2+3\"");
        assert_eq!(sanitize_csv_cell("=1+1,2"), "\"'=1+1,2\"");
        assert_eq!(sanitize_csv_cell("say \"hi\""), "\"say \"\"hi\"\"\"");
        assert_eq!(
            sanitize_csv_cell("policy.version.approve"),
            "policy.version.approve"
        );
    }

    #[test]
    fn render_audit_exports_respect_byte_bound_and_compact_json() {
        let make_entry = |seq: u64| AuditEntry {
            workspace_id: crate::models::DEFAULT_WORKSPACE_ID,
            id: Uuid::new_v4(),
            seq,
            occurred_at: Timestamp::now(),
            actor_id: None,
            actor_role: "admin".to_owned(),
            action: "policy.version.approve".to_owned(),
            status: crate::models::AuditStatus::Succeeded,
            error_message: None,
            resource_kind: "policy_version".to_owned(),
            resource_id: format!("pv-{seq}"),
            metadata: json!({"note": "x".repeat(120)}),
            prev_hash: "0".repeat(64),
            entry_hash: "a".repeat(64),
            pqc_key_id: None,
            pqc_algorithm: None,
            pqc_signature_b64: None,
        };
        let entries = vec![make_entry(1), make_entry(2), make_entry(3)];

        let (full_json, full_count, full_truncated) =
            render_audit_json(&entries, 1024 * 1024).expect("compact json");
        assert_eq!(full_count, 3);
        assert!(!full_truncated);
        assert!(!full_json.contains('\n'), "JSON export must be compact");

        // Cap below 2 entries -> emits 1 entry and sets truncated_by_bytes = true.
        let one_entry_len = render_audit_json(&entries[..1], 1024 * 1024)
            .expect("single json")
            .0
            .len();
        let (capped_json, capped_count, capped_truncated) =
            render_audit_json(&entries, one_entry_len + 10).expect("capped json");
        assert_eq!(capped_count, 1);
        assert!(capped_truncated);
        let parsed: Vec<AuditEntry> =
            serde_json::from_str(&capped_json).expect("capped JSON must remain valid");
        assert_eq!(parsed.len(), 1);

        // CSV byte bound truncates cleanly on a row boundary.
        let one_csv_len = render_audit_csv(&entries[..1], 1024 * 1024).0.len();
        let (capped_csv, csv_count, csv_truncated) = render_audit_csv(&entries, one_csv_len + 5);
        assert_eq!(csv_count, 1);
        assert!(csv_truncated);
        assert_eq!(capped_csv.lines().count(), 2); // header + 1 row
    }

    #[tokio::test]
    async fn export_audit_returns_429_with_retry_after_when_semaphore_is_saturated() {
        use super::{AppState, build_router};
        use crate::auth::{hash_password, secret_string};
        use crate::models::Role;
        use crate::store::{MetadataStore, NewUser};
        use crate::store_memory::InMemoryStore;
        use axum::body::Body;
        use axum::http::{Method, Request, StatusCode, header};
        use std::sync::Arc;
        use tower::ServiceExt;

        let store = Arc::new(InMemoryStore::new());
        let password_hash =
            hash_password(&secret_string("Synthetic-Export-Pass-1!")).expect("hash password");
        store
            .create_user(NewUser {
                username: "export.sem.admin".to_owned(),
                display_name: "Export Admin".to_owned(),
                password_hash,
                roles: vec![Role::Admin],
            })
            .await
            .expect("create admin");
        let state = AppState::new(store).with_audit_export_concurrency_limit(1);
        let export_semaphore = state.audit_export_semaphore.clone();
        let app = build_router(state);

        let login_req = Request::builder()
            .method(Method::POST)
            .uri("/api/auth/login")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(
                json!({
                    "username": "export.sem.admin",
                    "password": "Synthetic-Export-Pass-1!"
                })
                .to_string(),
            ))
            .expect("build login request");
        let login_resp = app.clone().oneshot(login_req).await.expect("login");
        assert_eq!(login_resp.status(), StatusCode::OK);
        let login_bytes = axum::body::to_bytes(login_resp.into_body(), usize::MAX)
            .await
            .expect("read login body");
        let login_json: serde_json::Value =
            serde_json::from_slice(&login_bytes).expect("parse login json");
        let raw_token = login_json["access_token"]
            .as_str()
            .expect("access_token")
            .to_owned();

        let held_permit = export_semaphore
            .try_acquire_owned()
            .expect("acquire sole export permit");

        let req = Request::builder()
            .method(Method::GET)
            .uri("/api/audit/export?format=csv")
            .header(header::AUTHORIZATION, format!("Bearer {raw_token}"))
            .body(Body::empty())
            .expect("build request");
        let resp = app.clone().oneshot(req).await.expect("send saturated");
        assert_eq!(resp.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(
            resp.headers()
                .get(header::RETRY_AFTER)
                .and_then(|v| v.to_str().ok()),
            Some("1")
        );

        drop(held_permit);
        let req2 = Request::builder()
            .method(Method::GET)
            .uri("/api/audit/export?format=csv")
            .header(header::AUTHORIZATION, format!("Bearer {raw_token}"))
            .body(Body::empty())
            .expect("build request 2");
        let resp2 = app.oneshot(req2).await.expect("send after release");
        assert_eq!(resp2.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn export_audit_cors_exposes_disposition_and_truncation_headers_for_allowed_origin() {
        use super::{AppState, build_router};
        use crate::auth::{hash_password, secret_string};
        use crate::models::Role;
        use crate::store::{MetadataStore, NewUser};
        use crate::store_memory::InMemoryStore;
        use axum::body::Body;
        use axum::http::{Method, Request, StatusCode, header};
        use std::sync::Arc;
        use tower::ServiceExt;

        let store = Arc::new(InMemoryStore::new());
        let password_hash =
            hash_password(&secret_string("Synthetic-Cors-Pass-1!")).expect("hash password");
        store
            .create_user(NewUser {
                username: "export.cors.admin".to_owned(),
                display_name: "Export CORS Admin".to_owned(),
                password_hash,
                roles: vec![Role::Admin],
            })
            .await
            .expect("create admin");
        let app = build_router(
            AppState::new(store).with_allowed_origins(["http://localhost:5173".to_owned()]),
        );

        let login_req = Request::builder()
            .method(Method::POST)
            .uri("/api/auth/login")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(
                json!({
                    "username": "export.cors.admin",
                    "password": "Synthetic-Cors-Pass-1!"
                })
                .to_string(),
            ))
            .expect("build login request");
        let login_resp = app.clone().oneshot(login_req).await.expect("login");
        assert_eq!(login_resp.status(), StatusCode::OK);
        let login_bytes = axum::body::to_bytes(login_resp.into_body(), usize::MAX)
            .await
            .expect("read login body");
        let login_json: serde_json::Value =
            serde_json::from_slice(&login_bytes).expect("parse login json");
        let raw_token = login_json["access_token"]
            .as_str()
            .expect("access_token")
            .to_owned();

        let allowed_req = Request::builder()
            .method(Method::GET)
            .uri("/api/audit/export?format=csv")
            .header(header::AUTHORIZATION, format!("Bearer {raw_token}"))
            .header(header::ORIGIN, "http://localhost:5173")
            .body(Body::empty())
            .expect("build allowed origin request");
        let allowed_resp = app
            .clone()
            .oneshot(allowed_req)
            .await
            .expect("send allowed");
        assert_eq!(allowed_resp.status(), StatusCode::OK);
        assert_eq!(
            allowed_resp
                .headers()
                .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                .and_then(|v| v.to_str().ok()),
            Some("http://localhost:5173")
        );
        let exposed = allowed_resp
            .headers()
            .get(header::ACCESS_CONTROL_EXPOSE_HEADERS)
            .and_then(|v| v.to_str().ok())
            .expect("Access-Control-Expose-Headers must be present")
            .to_ascii_lowercase();
        let exposed_list: Vec<&str> = exposed.split(',').map(str::trim).collect();
        assert!(
            exposed_list.contains(&"content-disposition"),
            "expected content-disposition in Access-Control-Expose-Headers, got: {exposed}"
        );
        assert!(
            exposed_list.contains(&"x-audit-export-truncated"),
            "expected x-audit-export-truncated in Access-Control-Expose-Headers, got: {exposed}"
        );

        // Disallowed origin must still not receive Access-Control-Allow-Origin.
        let denied_req = Request::builder()
            .method(Method::GET)
            .uri("/api/audit/export?format=csv")
            .header(header::AUTHORIZATION, format!("Bearer {raw_token}"))
            .header(header::ORIGIN, "https://untrusted.example")
            .body(Body::empty())
            .expect("build denied origin request");
        let denied_resp = app.oneshot(denied_req).await.expect("send denied");
        assert_eq!(denied_resp.status(), StatusCode::OK);
        assert!(
            denied_resp
                .headers()
                .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                .is_none()
        );
    }

    async fn login_admin_for_export_test(
        app: &axum::Router,
        username: &str,
        password: &str,
    ) -> String {
        use axum::body::Body;
        use axum::http::{Method, Request, StatusCode, header};
        use tower::ServiceExt;

        let login_req = Request::builder()
            .method(Method::POST)
            .uri("/api/auth/login")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(
                json!({
                    "username": username,
                    "password": password,
                })
                .to_string(),
            ))
            .expect("build login request");
        let login_resp = app.clone().oneshot(login_req).await.expect("login");
        assert_eq!(login_resp.status(), StatusCode::OK);
        let login_bytes = axum::body::to_bytes(login_resp.into_body(), usize::MAX)
            .await
            .expect("read login body");
        let login_json: serde_json::Value =
            serde_json::from_slice(&login_bytes).expect("parse login json");
        login_json["access_token"]
            .as_str()
            .expect("access_token")
            .to_owned()
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn export_audit_offloads_serialization_to_blocking_thread_and_holds_permit_on_cancel() {
        use super::{AppState, build_router};
        use crate::auth::{hash_password, secret_string};
        use crate::models::Role;
        use crate::store::{MetadataStore, NewUser};
        use crate::store_memory::InMemoryStore;
        use axum::body::Body;
        use axum::http::{Method, Request, StatusCode, header};
        use std::sync::{Arc, Barrier};
        use tower::ServiceExt;

        let store = Arc::new(InMemoryStore::new());
        let password = "Synthetic-Blocking-Pass-1!";
        let password_hash = hash_password(&secret_string(password)).expect("hash password");
        store
            .create_user(NewUser {
                username: "export.blocking.admin".to_owned(),
                display_name: "Export Blocking Admin".to_owned(),
                password_hash,
                roles: vec![Role::Admin],
            })
            .await
            .expect("create admin");

        let state = AppState::new(store).with_audit_export_concurrency_limit(1);
        let export_semaphore = state.audit_export_semaphore.clone();
        let blocking_gate_slot = state.audit_export_blocking_gate.clone();
        let app = build_router(state);
        let raw_token = login_admin_for_export_test(&app, "export.blocking.admin", password).await;

        let entered = Arc::new(Barrier::new(2));
        let release = Arc::new(Barrier::new(2));
        *blocking_gate_slot.lock().expect("lock gate") =
            Some((Arc::clone(&entered), Arc::clone(&release)));

        let app_export = app.clone();
        let token_export = raw_token.clone();
        let export_handle = tokio::spawn(async move {
            let req = Request::builder()
                .method(Method::GET)
                .uri("/api/audit/export?format=csv")
                .header(header::AUTHORIZATION, format!("Bearer {token_export}"))
                .body(Body::empty())
                .expect("build export request");
            app_export.oneshot(req).await.expect("export response")
        });

        tokio::task::spawn_blocking(move || entered.wait())
            .await
            .expect("wait for blocking serialization entry");

        // The single Tokio async worker remains responsive while serialization runs on the
        // blocking thread pool.
        let health_req = Request::builder()
            .method(Method::GET)
            .uri("/healthz")
            .body(Body::empty())
            .expect("build healthz request");
        let health_resp = app.clone().oneshot(health_req).await.expect("healthz");
        assert_eq!(health_resp.status(), StatusCode::OK);

        // Concurrency permit is occupied while serialization runs.
        assert_eq!(export_semaphore.available_permits(), 0);
        let concurrent_req = Request::builder()
            .method(Method::GET)
            .uri("/api/audit/export?format=json")
            .header(header::AUTHORIZATION, format!("Bearer {raw_token}"))
            .body(Body::empty())
            .expect("build concurrent export request");
        let concurrent_resp = app
            .clone()
            .oneshot(concurrent_req)
            .await
            .expect("concurrent export");
        assert_eq!(concurrent_resp.status(), StatusCode::TOO_MANY_REQUESTS);

        // Simulate client disconnect / HTTP timeout cancellation mid-serialization: the permit
        // must stay held inside `spawn_blocking` until the blocking closure exits.
        export_handle.abort();
        let join_err = export_handle.await.expect_err("export should be cancelled");
        assert!(join_err.is_cancelled());
        assert_eq!(
            export_semaphore.available_permits(),
            0,
            "permit must stay held until the blocking serialization closure exits"
        );

        *blocking_gate_slot.lock().expect("clear gate") = None;
        tokio::task::spawn_blocking(move || release.wait())
            .await
            .expect("release blocking serialization");
        let permit = export_semaphore
            .clone()
            .acquire_owned()
            .await
            .expect("permit released once blocking closure finishes");
        drop(permit);

        let follow_up_req = Request::builder()
            .method(Method::GET)
            .uri("/api/audit/export?format=json")
            .header(header::AUTHORIZATION, format!("Bearer {raw_token}"))
            .body(Body::empty())
            .expect("build follow-up request");
        let follow_up_resp = app.oneshot(follow_up_req).await.expect("follow-up export");
        assert_eq!(follow_up_resp.status(), StatusCode::OK);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn export_audit_releases_permit_after_serialization_before_append_audit() {
        use super::{AppState, build_router};
        use crate::auth::{hash_password, secret_string};
        use crate::models::Role;
        use crate::store::{MetadataStore, NewUser};
        use crate::store_memory::InMemoryStore;
        use axum::body::Body;
        use axum::http::{Method, Request, StatusCode, header};
        use std::sync::Arc;
        use tokio::sync::Notify;
        use tower::ServiceExt;

        let store = Arc::new(InMemoryStore::new());
        let password = "Synthetic-Permit-Pass-1!";
        let password_hash = hash_password(&secret_string(password)).expect("hash password");
        store
            .create_user(NewUser {
                username: "export.permit.admin".to_owned(),
                display_name: "Export Permit Admin".to_owned(),
                password_hash,
                roles: vec![Role::Admin],
            })
            .await
            .expect("create admin");

        let state = AppState::new(store).with_audit_export_concurrency_limit(1);
        let export_semaphore = state.audit_export_semaphore.clone();
        let after_render_gate_slot = state.audit_export_after_render_gate.clone();
        let app = build_router(state);
        let raw_token = login_admin_for_export_test(&app, "export.permit.admin", password).await;

        let entered = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        *after_render_gate_slot.lock().expect("lock after_render") =
            Some((Arc::clone(&entered), Arc::clone(&release)));

        let app_export = app.clone();
        let token_export = raw_token.clone();
        let export_handle = tokio::spawn(async move {
            let req = Request::builder()
                .method(Method::GET)
                .uri("/api/audit/export?format=json")
                .header(header::AUTHORIZATION, format!("Bearer {token_export}"))
                .body(Body::empty())
                .expect("build export request");
            app_export.oneshot(req).await.expect("export response")
        });

        entered.notified().await;
        // Serialization has finished and `append_audit` has not run yet: the permit must
        // already be released so another export is not blocked by `append_audit`.
        assert_eq!(
            export_semaphore.available_permits(),
            1,
            "export permit must be dropped before append_audit"
        );

        *after_render_gate_slot.lock().expect("clear after_render") = None;
        release.notify_one();

        let resp = export_handle.await.expect("join export");
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(export_semaphore.available_permits(), 1);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn large_audit_export_spawn_blocking_matches_inline_output_and_keeps_worker_polling() {
        // Build 2,000 synthetic PQC-signed-sized audit entries (~5.5 KiB each, ~11 MiB total)
        // to verify `spawn_blocking` offload produces byte-identical CSV and JSON output without
        // relying on wall-clock timing assertions (offload concurrency is barrier-verified above).
        let pqc_sig = "A".repeat(4412);
        let entries: Vec<AuditEntry> = (1..=2_000u64)
            .map(|seq| AuditEntry {
                workspace_id: crate::models::DEFAULT_WORKSPACE_ID,
                id: Uuid::new_v4(),
                seq,
                occurred_at: Timestamp::now(),
                actor_id: Some(Uuid::new_v4()),
                actor_role: "admin".to_owned(),
                action: "policy.version.approve".to_owned(),
                status: crate::models::AuditStatus::Succeeded,
                error_message: None,
                resource_kind: "policy_version".to_owned(),
                resource_id: format!("pv-{seq}"),
                metadata: json!({"note": format!("synthetic-entry-{seq}, \"quoted\""), "seq": seq}),
                prev_hash: "0".repeat(64),
                entry_hash: "a".repeat(64),
                pqc_key_id: Some("pqc-key-1".to_owned()),
                pqc_algorithm: Some("ML-DSA-65".to_owned()),
                pqc_signature_b64: Some(pqc_sig.clone()),
            })
            .collect();

        let max_bytes = crate::store::MAX_AUDIT_EXPORT_BYTES;
        let (inline_csv, inline_csv_count, inline_csv_trunc) =
            render_audit_csv(&entries, max_bytes);
        let (inline_json, inline_json_count, inline_json_trunc) =
            render_audit_json(&entries, max_bytes).expect("inline json");

        let (
            (blocking_csv, blocking_csv_count, blocking_csv_trunc),
            (blocking_json, blocking_json_count, blocking_json_trunc),
        ) = tokio::task::spawn_blocking(move || {
            let csv = render_audit_csv(&entries, max_bytes);
            let json = render_audit_json(&entries, max_bytes).expect("blocking json");
            (csv, json)
        })
        .await
        .expect("join blocking export");

        assert_eq!(inline_csv_count, blocking_csv_count);
        assert_eq!(inline_csv_trunc, blocking_csv_trunc);
        assert_eq!(inline_csv, blocking_csv);
        assert_eq!(inline_json_count, blocking_json_count);
        assert_eq!(inline_json_trunc, blocking_json_trunc);
        assert_eq!(inline_json, blocking_json);
    }
}

#[cfg(test)]
mod run_log_download_tests {
    use super::{AppState, build_router, render_run_logs_jsonl, render_run_logs_text};
    use crate::auth::{hash_password, secret_string};
    use crate::models::{Role, RunLogEntry, RunLogLevel};
    use crate::store::{MAX_RUN_LOG_BYTES_PER_RUN, MAX_RUN_LOGS_PER_RUN, MetadataStore, NewUser};
    use crate::store_memory::InMemoryStore;
    use axum::body::Body;
    use axum::http::{Method, Request, StatusCode, header};
    use jiff::Timestamp;
    use serde_json::json;
    use std::sync::{Arc, Barrier};
    use tower::ServiceExt;
    use uuid::Uuid;

    fn synthetic_run_log_entries(count: usize) -> Vec<RunLogEntry> {
        let run_id = Uuid::nil();
        let base_ts: Timestamp = "2026-01-15T12:00:00Z".parse().expect("valid timestamp");
        let levels = [RunLogLevel::Info, RunLogLevel::Warn, RunLogLevel::Error];
        let stages = ["lease", "execute", "complete", "fail"];
        (0..count)
            .map(|idx| RunLogEntry {
                seq: (idx as u64) + 1,
                timestamp: base_ts,
                run_id,
                partition_id: format!("dbo.SyntheticTable#{}", idx % 16),
                attempt: (idx % 3) as u32 + 1,
                worker_id: format!("worker-synth-{}", idx % 4),
                level: levels[idx % levels.len()],
                stage: stages[idx % stages.len()].to_owned(),
                message: format!(
                    "processed synthetic batch {idx} rows=250 status=ok \"quoted\" backslash=\\\\"
                ),
            })
            .collect()
    }

    #[test]
    fn render_run_logs_text_and_jsonl_match_reference_output_and_handle_empty_without_alloc() {
        let (empty_text, empty_text_trunc) = render_run_logs_text(&[], MAX_RUN_LOG_BYTES_PER_RUN);
        assert!(empty_text.is_empty());
        assert_eq!(empty_text.capacity(), 0);
        assert!(!empty_text_trunc);

        let (empty_jsonl, empty_jsonl_trunc) =
            render_run_logs_jsonl(&[], MAX_RUN_LOG_BYTES_PER_RUN).expect("empty jsonl");
        assert!(empty_jsonl.is_empty());
        assert_eq!(empty_jsonl.capacity(), 0);
        assert!(!empty_jsonl_trunc);

        let entries = synthetic_run_log_entries(MAX_RUN_LOGS_PER_RUN);
        let mut ref_text = String::new();
        let mut ref_text_trunc = false;
        let mut ref_jsonl = String::new();
        let mut ref_jsonl_trunc = false;
        for entry in &entries {
            let line = format!(
                "{} [{}] {} #{} [{}] {}\n",
                entry.timestamp,
                entry.level.as_upper_str(),
                entry.partition_id,
                entry.attempt,
                entry.stage,
                entry.message,
            );
            if !ref_text_trunc {
                if ref_text.len().saturating_add(line.len()) > MAX_RUN_LOG_BYTES_PER_RUN {
                    ref_text_trunc = true;
                } else {
                    ref_text.push_str(&line);
                }
            }

            if !ref_jsonl_trunc {
                let mut json_line = serde_json::to_string(entry).expect("ref jsonl");
                json_line.push('\n');
                if ref_jsonl.len().saturating_add(json_line.len()) > MAX_RUN_LOG_BYTES_PER_RUN {
                    ref_jsonl_trunc = true;
                } else {
                    ref_jsonl.push_str(&json_line);
                }
            }
        }

        let (text_out, text_trunc) = render_run_logs_text(&entries, MAX_RUN_LOG_BYTES_PER_RUN);
        assert_eq!(text_trunc, ref_text_trunc);
        assert_eq!(text_out, ref_text);

        let (jsonl_out, jsonl_trunc) =
            render_run_logs_jsonl(&entries, MAX_RUN_LOG_BYTES_PER_RUN).expect("render jsonl");
        assert_eq!(jsonl_trunc, ref_jsonl_trunc);
        assert_eq!(jsonl_out, ref_jsonl);
    }

    #[test]
    fn render_run_logs_respects_exact_max_bytes_truncation_boundaries() {
        let entries = synthetic_run_log_entries(3);
        let first_text = format!(
            "{} [{}] {} #{} [{}] {}\n",
            entries[0].timestamp,
            entries[0].level.as_upper_str(),
            entries[0].partition_id,
            entries[0].attempt,
            entries[0].stage,
            entries[0].message,
        );
        let second_text = format!(
            "{} [{}] {} #{} [{}] {}\n",
            entries[1].timestamp,
            entries[1].level.as_upper_str(),
            entries[1].partition_id,
            entries[1].attempt,
            entries[1].stage,
            entries[1].message,
        );

        // Single entry exceeding max_bytes returns empty body with truncated_by_bytes = true.
        let (out, trunc) = render_run_logs_text(&entries[..1], first_text.len() - 1);
        assert!(out.is_empty());
        assert!(trunc);

        // Exact fit for one entry is not truncated.
        let (out, trunc) = render_run_logs_text(&entries[..1], first_text.len());
        assert_eq!(out, first_text);
        assert!(!trunc);

        // Exact fit for two entries out of three truncates before the third.
        let (out, trunc) = render_run_logs_text(&entries, first_text.len() + second_text.len());
        assert_eq!(out, format!("{first_text}{second_text}"));
        assert!(trunc);

        // JSONL boundary checks including trailing newline accounting.
        let first_json = serde_json::to_string(&entries[0]).expect("first json");
        let second_json = serde_json::to_string(&entries[1]).expect("second json");

        // Room for JSON object bytes, but missing 1 byte for trailing '\n' -> truncated empty body.
        let (out, trunc) =
            render_run_logs_jsonl(&entries[..1], first_json.len()).expect("jsonl no newline room");
        assert!(out.is_empty());
        assert!(trunc);

        // Exact fit including trailing '\n' -> not truncated.
        let (out, trunc) =
            render_run_logs_jsonl(&entries[..1], first_json.len() + 1).expect("jsonl exact fit");
        assert_eq!(out, format!("{first_json}\n"));
        assert!(!trunc);

        // Exact fit for two entries out of three -> emits two lines and sets truncated = true.
        let two_len = first_json.len() + 1 + second_json.len() + 1;
        let (out, trunc) = render_run_logs_jsonl(&entries, two_len).expect("jsonl two fit");
        assert_eq!(out, format!("{first_json}\n{second_json}\n"));
        assert!(trunc);

        // Off-by-one below two entries -> emits only first line and sets truncated = true.
        let (out, trunc) = render_run_logs_jsonl(&entries, two_len - 1).expect("jsonl one fit");
        assert_eq!(out, format!("{first_json}\n"));
        assert!(trunc);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn download_run_logs_offloads_rendering_to_blocking_thread_on_single_worker() {
        let store = Arc::new(InMemoryStore::new());
        let password = "Synthetic-RunLog-Pass-1!";
        let password_hash = hash_password(&secret_string(password)).expect("hash password");
        store
            .create_user(NewUser {
                username: "runlogs.blocking.admin".to_owned(),
                display_name: "RunLogs Blocking Admin".to_owned(),
                password_hash: password_hash.clone(),
                roles: vec![Role::Admin, Role::Operator, Role::DataSteward],
            })
            .await
            .expect("create admin");
        store
            .create_user(NewUser {
                username: "runlogs.blocking.approver".to_owned(),
                display_name: "RunLogs Blocking Approver".to_owned(),
                password_hash,
                roles: vec![Role::Approver],
            })
            .await
            .expect("create approver");

        let state = AppState::new(store);
        let blocking_gate_slot = state.run_log_download_blocking_gate.clone();
        let app = build_router(state);

        let login_user = |username: &str| {
            let app = app.clone();
            let username = username.to_owned();
            async move {
                let login_req = Request::builder()
                    .method(Method::POST)
                    .uri("/api/auth/login")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(
                        json!({
                            "username": username,
                            "password": password,
                        })
                        .to_string(),
                    ))
                    .expect("build login request");
                let login_resp = app.oneshot(login_req).await.expect("login");
                assert_eq!(login_resp.status(), StatusCode::OK);
                let login_bytes = axum::body::to_bytes(login_resp.into_body(), usize::MAX)
                    .await
                    .expect("read login body");
                let login_json: serde_json::Value =
                    serde_json::from_slice(&login_bytes).expect("parse login json");
                login_json["access_token"]
                    .as_str()
                    .expect("access_token")
                    .to_owned()
            }
        };
        let raw_token = login_user("runlogs.blocking.admin").await;
        let approver_token = login_user("runlogs.blocking.approver").await;

        let conn_req = Request::builder()
            .method(Method::POST)
            .uri("/api/connections")
            .header(header::AUTHORIZATION, format!("Bearer {raw_token}"))
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(
                json!({
                    "name": "synth-conn-blocking-logs",
                    "kind": "mssql_bak",
                    "config": { "backup_path": "/tmp/synth-blocking-logs.bak" }
                })
                .to_string(),
            ))
            .expect("build conn req");
        let conn_resp = app.clone().oneshot(conn_req).await.expect("create conn");
        assert_eq!(conn_resp.status(), StatusCode::CREATED);
        let conn_val: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(conn_resp.into_body(), usize::MAX)
                .await
                .expect("conn body"),
        )
        .expect("conn json");
        let conn_id: Uuid = serde_json::from_value(conn_val["id"].clone()).expect("conn id");

        let sink_req = Request::builder()
            .method(Method::POST)
            .uri("/api/sinks")
            .header(header::AUTHORIZATION, format!("Bearer {raw_token}"))
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(
                json!({
                    "name": "synth-sink-blocking-logs",
                    "kind": "clickhouse",
                    "config": { "url": "http://127.0.0.1:8123", "database": "synth_blocking" }
                })
                .to_string(),
            ))
            .expect("build sink req");
        let sink_resp = app.clone().oneshot(sink_req).await.expect("create sink");
        assert_eq!(sink_resp.status(), StatusCode::CREATED);
        let sink_val: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(sink_resp.into_body(), usize::MAX)
                .await
                .expect("sink body"),
        )
        .expect("sink json");
        let sink_id: Uuid = serde_json::from_value(sink_val["id"].clone()).expect("sink id");

        let pol_req = Request::builder()
            .method(Method::POST)
            .uri("/api/policies")
            .header(header::AUTHORIZATION, format!("Bearer {raw_token}"))
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(
                json!({
                    "name": "synth-pol-blocking-logs",
                    "description": "Synthetic policy",
                    "connection_id": conn_id,
                    "sink_id": sink_id,
                    "environment": "lower-env",
                    "target_mode": "raw"
                })
                .to_string(),
            ))
            .expect("build pol req");
        let pol_resp = app.clone().oneshot(pol_req).await.expect("create pol");
        assert_eq!(pol_resp.status(), StatusCode::CREATED);
        let pol_val: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(pol_resp.into_body(), usize::MAX)
                .await
                .expect("pol body"),
        )
        .expect("pol json");
        let pol_id: Uuid = serde_json::from_value(pol_val["id"].clone()).expect("pol id");

        let ver_req = Request::builder()
            .method(Method::POST)
            .uri(format!("/api/policies/{pol_id}/versions"))
            .header(header::AUTHORIZATION, format!("Bearer {raw_token}"))
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(
                json!({
                    "definition": {
                        "tables": [{
                            "schema_name": "dbo",
                            "table_name": "Items",
                            "columns": [
                                { "column": "ItemId", "action": "keep", "classification": "public" }
                            ],
                            "row_rules": []
                        }]
                    }
                })
                .to_string(),
            ))
            .expect("build ver req");
        assert_eq!(
            app.clone()
                .oneshot(ver_req)
                .await
                .expect("create ver")
                .status(),
            StatusCode::CREATED
        );

        let sub_req = Request::builder()
            .method(Method::POST)
            .uri(format!("/api/policies/{pol_id}/versions/1/submit"))
            .header(header::AUTHORIZATION, format!("Bearer {raw_token}"))
            .body(Body::empty())
            .expect("build submit req");
        assert_eq!(
            app.clone()
                .oneshot(sub_req)
                .await
                .expect("submit ver")
                .status(),
            StatusCode::OK
        );

        let app_req = Request::builder()
            .method(Method::POST)
            .uri(format!("/api/policies/{pol_id}/versions/1/approve"))
            .header(header::AUTHORIZATION, format!("Bearer {approver_token}"))
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(json!({ "comment": "ok" }).to_string()))
            .expect("build approve req");
        assert_eq!(
            app.clone()
                .oneshot(app_req)
                .await
                .expect("approve ver")
                .status(),
            StatusCode::OK
        );

        let pipe_req = Request::builder()
            .method(Method::POST)
            .uri("/api/pipelines")
            .header(header::AUTHORIZATION, format!("Bearer {raw_token}"))
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(
                json!({
                    "name": "synth-pipe-blocking-logs",
                    "connection_id": conn_id,
                    "sink_id": sink_id,
                    "policy_id": pol_id,
                    "policy_version": 1,
                    "target_mode": "raw"
                })
                .to_string(),
            ))
            .expect("build pipe req");
        let pipe_resp = app.clone().oneshot(pipe_req).await.expect("create pipe");
        assert_eq!(pipe_resp.status(), StatusCode::CREATED);
        let pipe_val: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(pipe_resp.into_body(), usize::MAX)
                .await
                .expect("pipe body"),
        )
        .expect("pipe json");
        let pipe_id: Uuid = serde_json::from_value(pipe_val["id"].clone()).expect("pipe id");

        let run_req = Request::builder()
            .method(Method::POST)
            .uri(format!("/api/pipelines/{pipe_id}/runs"))
            .header(header::AUTHORIZATION, format!("Bearer {raw_token}"))
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(
                json!({ "partitions": [{ "partition_id": "dbo.Items#0" }] }).to_string(),
            ))
            .expect("build run req");
        let run_resp = app.clone().oneshot(run_req).await.expect("start run");
        assert_eq!(run_resp.status(), StatusCode::CREATED);
        let run_val: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(run_resp.into_body(), usize::MAX)
                .await
                .expect("run body"),
        )
        .expect("run json");
        let run_id: Uuid = serde_json::from_value(run_val["id"].clone()).expect("run id");

        let entered = Arc::new(Barrier::new(2));
        let release = Arc::new(Barrier::new(2));
        *blocking_gate_slot.lock().expect("lock gate") =
            Some((Arc::clone(&entered), Arc::clone(&release)));

        let app_dl = app.clone();
        let token_dl = raw_token.clone();
        let dl_handle = tokio::spawn(async move {
            let req = Request::builder()
                .method(Method::GET)
                .uri(format!("/api/runs/{run_id}/logs/download?format=jsonl"))
                .header(header::AUTHORIZATION, format!("Bearer {token_dl}"))
                .body(Body::empty())
                .expect("build download request");
            app_dl.oneshot(req).await.expect("download response")
        });

        tokio::task::spawn_blocking(move || entered.wait())
            .await
            .expect("wait for blocking render entry");

        // The single Tokio async worker remains responsive while rendering runs on the blocking
        // thread pool.
        let health_req = Request::builder()
            .method(Method::GET)
            .uri("/healthz")
            .body(Body::empty())
            .expect("build healthz request");
        let health_resp = app.clone().oneshot(health_req).await.expect("healthz");
        assert_eq!(health_resp.status(), StatusCode::OK);

        *blocking_gate_slot.lock().expect("clear gate") = None;
        tokio::task::spawn_blocking(move || release.wait())
            .await
            .expect("release blocking render");

        let dl_resp = dl_handle.await.expect("join download");
        assert_eq!(dl_resp.status(), StatusCode::OK);
        assert_eq!(
            dl_resp
                .headers()
                .get("x-run-logs-truncated")
                .and_then(|v| v.to_str().ok()),
            Some("false")
        );
    }
}

#[cfg(test)]
mod draft_probe_mtls_binding_tests {
    use super::{AppState, build_router};
    use crate::auth::{hash_password, secret_string};
    use crate::models::Role;
    use crate::probes::ProbePolicy;
    use crate::store::{MetadataStore, NewUser};
    use crate::store_memory::InMemoryStore;
    use axum::Router;
    use axum::body::Body;
    use axum::http::{Method, Request, StatusCode, header};
    use serde_json::{Value, json};
    use std::sync::Arc;
    use std::time::Duration;
    use tower::ServiceExt;

    async fn send_json(
        app: &Router,
        method: Method,
        uri: &str,
        token: &str,
        body: Value,
    ) -> (StatusCode, Value) {
        let req = Request::builder()
            .method(method)
            .uri(uri)
            .header(header::AUTHORIZATION, format!("Bearer {token}"))
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(body.to_string()))
            .expect("build request");
        let resp = app.clone().oneshot(req).await.expect("send request");
        let status = resp.status();
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .expect("read body");
        let val: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        (status, val)
    }

    async fn setup_fixture() -> (Router, String, String) {
        let store: Arc<dyn MetadataStore> = Arc::new(InMemoryStore::new());
        let password = "SynthPassword!MtlsDraftProbe2026#9";
        let password_hash = hash_password(&secret_string(password)).expect("hash password");
        store
            .create_user(NewUser {
                username: "mtls.draft.admin".to_owned(),
                display_name: "mTLS Draft Admin".to_owned(),
                password_hash: password_hash.clone(),
                roles: vec![Role::Admin],
            })
            .await
            .expect("create admin");
        store
            .create_user(NewUser {
                username: "mtls.draft.operator".to_owned(),
                display_name: "mTLS Draft Operator".to_owned(),
                password_hash,
                roles: vec![Role::Operator],
            })
            .await
            .expect("create operator");

        let state = AppState::new(store)
            .with_probe_policy(ProbePolicy::allow_loopback_for_tests())
            .with_probe_long_poll_timeout(Duration::from_millis(50));
        let app = build_router(state);

        let login = |username: &str| {
            let app = app.clone();
            let username = username.to_owned();
            async move {
                let req = Request::builder()
                    .method(Method::POST)
                    .uri("/api/auth/login")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(
                        json!({ "username": username, "password": password }).to_string(),
                    ))
                    .expect("build login");
                let resp = app.oneshot(req).await.expect("login");
                assert_eq!(resp.status(), StatusCode::OK);
                let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
                    .await
                    .expect("read login body");
                let val: Value = serde_json::from_slice(&bytes).expect("parse login");
                val["access_token"]
                    .as_str()
                    .expect("access_token")
                    .to_owned()
            }
        };

        let admin_token = login("mtls.draft.admin").await;
        let operator_token = login("mtls.draft.operator").await;
        (app, admin_token, operator_token)
    }

    async fn create_secret(app: &Router, admin_token: &str, name: &str, purpose: &str) -> String {
        let mut body = json!({
            "name": name,
            "purpose": purpose,
            "kek_id": "kek-synthetic-01"
        });
        if !crate::store::is_server_generated_secret_purpose(purpose) {
            body["ciphertext_hex"] = json!("deadbeef");
            body["wrapped_dek_hex"] = json!("cafebabe");
        }
        let (st, val) = send_json(app, Method::POST, "/api/keys", admin_token, body).await;
        assert_eq!(st, StatusCode::CREATED, "{val}");
        val["id"].as_str().expect("secret id").to_owned()
    }

    #[tokio::test]
    async fn draft_probe_rejects_unbound_tls_client_secret_id_for_operator() {
        let (app, admin_token, operator_token) = setup_fixture().await;
        let tls_secret_id =
            create_secret(&app, &admin_token, "pg-mtls-bound-cert", "tls_client_cert").await;

        let (st, conn_val) = send_json(
            &app,
            Method::POST,
            "/api/connections",
            &admin_token,
            json!({
                "name": "prod-postgres",
                "kind": "postgres",
                "secret_id": null,
                "ssh_tunnel_secret_id": null,
                "config": {
                    "host": "db-prod.example.com",
                    "port": 5432,
                    "database": "postgres",
                    "sslmode": "require",
                    "tls_client_secret_id": tls_secret_id
                }
            }),
        )
        .await;
        assert_eq!(st, StatusCode::CREATED, "{conn_val}");

        // Operator without keys:manage probing a different host with the bound TLS secret -> 403.
        let (st, body) = send_json(
            &app,
            Method::POST,
            "/api/connections/test",
            &operator_token,
            json!({
                "name": "draft-probe-other-host",
                "kind": "postgres",
                "secret_id": null,
                "ssh_tunnel_secret_id": null,
                "config": {
                    "host": "other-host.example.com",
                    "port": 5432,
                    "database": "postgres",
                    "sslmode": "require",
                    "tls_client_secret_id": tls_secret_id
                }
            }),
        )
        .await;
        assert_eq!(st, StatusCode::FORBIDDEN, "{body}");

        // Confirm no probe job was enqueued for leasing.
        let (st, leased) = send_json(
            &app,
            Method::POST,
            "/api/worker/probes/lease",
            &admin_token,
            json!({ "worker_id": "worker-mtls-check", "lease_ttl_secs": 30 }),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{leased}");
        assert!(leased["lease"].is_null(), "unexpected leased job: {leased}");

        // Operator cannot bypass binding via a non-postgres connection or sink draft.
        let (st, body) = send_json(
            &app,
            Method::POST,
            "/api/connections/test",
            &operator_token,
            json!({
                "name": "draft-probe-mssql-tls",
                "kind": "mssql-bak",
                "config": {
                    "backup_path": "/tmp/synthetic.bak",
                    "tls_client_secret_id": tls_secret_id
                }
            }),
        )
        .await;
        assert_eq!(st, StatusCode::FORBIDDEN, "{body}");

        let (st, body) = send_json(
            &app,
            Method::POST,
            "/api/sinks/test",
            &operator_token,
            json!({
                "name": "draft-probe-sink-tls",
                "kind": "clickhouse",
                "config": {
                    "url": "https://127.0.0.1:8443",
                    "database": "default",
                    "tls_client_secret_id": tls_secret_id
                }
            }),
        )
        .await;
        assert_eq!(st, StatusCode::FORBIDDEN, "{body}");
    }

    #[tokio::test]
    async fn draft_probe_allows_same_target_tls_client_secret_id_for_operator() {
        let (app, admin_token, operator_token) = setup_fixture().await;
        let tls_secret_id = create_secret(
            &app,
            &admin_token,
            "pg-mtls-same-target-cert",
            "tls_client_cert",
        )
        .await;

        let (st, conn_val) = send_json(
            &app,
            Method::POST,
            "/api/connections",
            &admin_token,
            json!({
                "name": "prod-postgres-same",
                "kind": "postgres",
                "secret_id": null,
                "ssh_tunnel_secret_id": null,
                "config": {
                    "host": "db-prod.example.com",
                    "port": 5432,
                    "database": "postgres",
                    "sslmode": "require",
                    "tls_client_secret_id": tls_secret_id
                }
            }),
        )
        .await;
        assert_eq!(st, StatusCode::CREATED, "{conn_val}");

        let (st, body) = send_json(
            &app,
            Method::POST,
            "/api/connections/test",
            &operator_token,
            json!({
                "name": "draft-probe-same-host",
                "kind": "postgres",
                "secret_id": null,
                "ssh_tunnel_secret_id": null,
                "config": {
                    "host": "db-prod.example.com",
                    "port": 5432,
                    "database": "analytics",
                    "sslmode": "require",
                    "tls_client_secret_id": tls_secret_id
                }
            }),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{body}");
    }

    #[tokio::test]
    async fn draft_probe_allows_keys_manage_user_with_unbound_tls_client_secret_id() {
        let (app, admin_token, _operator_token) = setup_fixture().await;
        let tls_secret_id = create_secret(
            &app,
            &admin_token,
            "pg-mtls-admin-probe-cert",
            "tls_client_cert",
        )
        .await;

        let (st, body) = send_json(
            &app,
            Method::POST,
            "/api/connections/test",
            &admin_token,
            json!({
                "name": "draft-probe-admin-any-host",
                "kind": "postgres",
                "secret_id": null,
                "ssh_tunnel_secret_id": null,
                "config": {
                    "host": "other-host.example.com",
                    "port": 5432,
                    "database": "postgres",
                    "sslmode": "require",
                    "tls_client_secret_id": tls_secret_id
                }
            }),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{body}");
    }

    #[tokio::test]
    async fn draft_probe_rejects_bound_primary_secret_combined_with_unbound_tls_secret() {
        let (app, admin_token, operator_token) = setup_fixture().await;
        let cred_secret_id = create_secret(
            &app,
            &admin_token,
            "pg-primary-cred",
            "connection_credential",
        )
        .await;
        let unbound_tls_secret_id = create_secret(
            &app,
            &admin_token,
            "pg-unbound-mtls-cert",
            "tls_client_cert",
        )
        .await;

        let (st, conn_val) = send_json(
            &app,
            Method::POST,
            "/api/connections",
            &admin_token,
            json!({
                "name": "prod-postgres-primary-only",
                "kind": "postgres",
                "secret_id": cred_secret_id,
                "ssh_tunnel_secret_id": null,
                "config": {
                    "host": "db-prod.example.com",
                    "port": 5432,
                    "database": "postgres",
                    "sslmode": "require"
                }
            }),
        )
        .await;
        assert_eq!(st, StatusCode::CREATED, "{conn_val}");

        // Primary secret_id is bound to db-prod.example.com:5432, but tls_client_secret_id is not -> 403.
        let (st, body) = send_json(
            &app,
            Method::POST,
            "/api/connections/test",
            &operator_token,
            json!({
                "name": "draft-probe-mixed-secrets",
                "kind": "postgres",
                "secret_id": cred_secret_id,
                "ssh_tunnel_secret_id": null,
                "config": {
                    "host": "db-prod.example.com",
                    "port": 5432,
                    "database": "postgres",
                    "sslmode": "require",
                    "tls_client_secret_id": unbound_tls_secret_id
                }
            }),
        )
        .await;
        assert_eq!(st, StatusCode::FORBIDDEN, "{body}");

        // Malformed tls_client_secret_id propagates validation error (422).
        let (st, body) = send_json(
            &app,
            Method::POST,
            "/api/connections/test",
            &operator_token,
            json!({
                "name": "draft-probe-malformed-tls",
                "kind": "postgres",
                "config": {
                    "host": "db-prod.example.com",
                    "port": 5432,
                    "database": "postgres",
                    "sslmode": "require",
                    "tls_client_secret_id": "not-a-valid-uuid"
                }
            }),
        )
        .await;
        assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY, "{body}");
    }

    #[tokio::test]
    async fn pipelines_list_and_health_summary_support_multi_facet_filters_and_sparklines() {
        use crate::models::{
            Pipeline, PipelineHealthStatus, RunStatus, WorkspacePipelineHealthSummaryResponse,
        };
        use uuid::Uuid;

        let store: Arc<dyn MetadataStore> = Arc::new(InMemoryStore::new());
        let password = "SynthPassword!HealthStrip2026#9";
        let password_hash = hash_password(&secret_string(password)).expect("hash password");
        store
            .create_user(NewUser {
                username: "health.admin".to_owned(),
                display_name: "Health Admin".to_owned(),
                password_hash: password_hash.clone(),
                roles: vec![Role::Admin],
            })
            .await
            .expect("create admin");
        store
            .create_user(NewUser {
                username: "health.approver".to_owned(),
                display_name: "Health Approver".to_owned(),
                password_hash,
                roles: vec![Role::Approver],
            })
            .await
            .expect("create approver");

        let app = build_router(AppState::new(store));

        let login = |username: &str| {
            let app = app.clone();
            let username = username.to_owned();
            async move {
                let req = Request::builder()
                    .method(Method::POST)
                    .uri("/api/auth/login")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(
                        json!({ "username": username, "password": password }).to_string(),
                    ))
                    .expect("build login");
                let resp = app.oneshot(req).await.expect("login");
                assert_eq!(resp.status(), StatusCode::OK);
                let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
                    .await
                    .expect("read login body");
                let val: Value = serde_json::from_slice(&bytes).expect("parse login");
                val["access_token"]
                    .as_str()
                    .expect("access_token")
                    .to_owned()
            }
        };

        let admin_token = login("health.admin").await;
        let approver_token = login("health.approver").await;

        // Create two connections and two sinks
        let (_, conn_a) = send_json(
            &app,
            Method::POST,
            "/api/connections",
            &admin_token,
            json!({
                "name": "health-conn-a",
                "kind": "mssql_bak",
                "config": { "path": "/tmp/a.bak" }
            }),
        )
        .await;
        let conn_a_id: Uuid = serde_json::from_value(conn_a["id"].clone()).expect("conn_a id");

        let (_, conn_b) = send_json(
            &app,
            Method::POST,
            "/api/connections",
            &admin_token,
            json!({
                "name": "health-conn-b",
                "kind": "mssql_bak",
                "config": { "path": "/tmp/b.bak" }
            }),
        )
        .await;
        let conn_b_id: Uuid = serde_json::from_value(conn_b["id"].clone()).expect("conn_b id");

        let (_, sink_a) = send_json(
            &app,
            Method::POST,
            "/api/sinks",
            &admin_token,
            json!({
                "name": "health-sink-a",
                "kind": "clickhouse",
                "config": { "endpoint": "http://127.0.0.1:8123", "database": "raw_a" }
            }),
        )
        .await;
        let sink_a_id: Uuid = serde_json::from_value(sink_a["id"].clone()).expect("sink_a id");

        let (_, sink_b) = send_json(
            &app,
            Method::POST,
            "/api/sinks",
            &admin_token,
            json!({
                "name": "health-sink-b",
                "kind": "clickhouse",
                "config": { "endpoint": "http://127.0.0.1:8123", "database": "raw_b" }
            }),
        )
        .await;
        let sink_b_id: Uuid = serde_json::from_value(sink_b["id"].clone()).expect("sink_b id");

        // Helper to create & approve a policy bound to (conn_id, sink_id)
        async fn make_approved_policy(
            app: &axum::Router,
            admin_token: &str,
            approver_token: &str,
            name: &str,
            conn_id: Uuid,
            sink_id: Uuid,
        ) -> Uuid {
            let (st, pol) = send_json(
                app,
                Method::POST,
                "/api/policies",
                admin_token,
                json!({
                    "name": name,
                    "description": "Synthetic policy",
                    "connection_id": conn_id,
                    "sink_id": sink_id,
                    "environment": "lower-env",
                    "target_mode": "raw"
                }),
            )
            .await;
            assert_eq!(st, StatusCode::CREATED, "{pol}");
            let pol_id: Uuid = serde_json::from_value(pol["id"].clone()).expect("pol id");

            let (st, _) = send_json(
                app,
                Method::POST,
                &format!("/api/policies/{pol_id}/versions"),
                admin_token,
                json!({
                    "definition": {
                        "tables": [{
                            "schema_name": "dbo",
                            "table_name": "Items",
                            "columns": [
                                { "column": "ItemId", "action": "keep", "classification": "public" }
                            ],
                            "row_rules": []
                        }]
                    }
                }),
            )
            .await;
            assert_eq!(st, StatusCode::CREATED);

            let sub_req = Request::builder()
                .method(Method::POST)
                .uri(format!("/api/policies/{pol_id}/versions/1/submit"))
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .body(Body::empty())
                .expect("submit req");
            assert_eq!(
                app.clone().oneshot(sub_req).await.expect("submit").status(),
                StatusCode::OK
            );

            let (st, _) = send_json(
                app,
                Method::POST,
                &format!("/api/policies/{pol_id}/versions/1/approve"),
                approver_token,
                json!({ "comment": "approved" }),
            )
            .await;
            assert_eq!(st, StatusCode::OK);
            pol_id
        }

        let pol_a = make_approved_policy(
            &app,
            &admin_token,
            &approver_token,
            "health-pol-a",
            conn_a_id,
            sink_a_id,
        )
        .await;
        let pol_b = make_approved_policy(
            &app,
            &admin_token,
            &approver_token,
            "health-pol-b",
            conn_b_id,
            sink_b_id,
        )
        .await;

        // 1) Never-run manual pipeline on (conn_a, sink_a)
        let (st, pipe_never) = send_json(
            &app,
            Method::POST,
            "/api/pipelines",
            &admin_token,
            json!({
                "name": "pipe-never-run",
                "connection_id": conn_a_id,
                "policy_id": pol_a,
                "policy_version": 1,
                "sink_id": sink_a_id,
                "target_mode": "raw"
            }),
        )
        .await;
        assert_eq!(st, StatusCode::CREATED, "{pipe_never}");
        let pipe_never_id: Uuid =
            serde_json::from_value(pipe_never["id"].clone()).expect("pipe_never id");

        // 2) Paused scheduled pipeline on (conn_a, sink_a)
        let (st, pipe_paused) = send_json(
            &app,
            Method::POST,
            "/api/pipelines",
            &admin_token,
            json!({
                "name": "pipe-paused-sched",
                "connection_id": conn_a_id,
                "policy_id": pol_a,
                "policy_version": 1,
                "sink_id": sink_a_id,
                "target_mode": "raw",
                "destination_table_prefix": "paused_"
            }),
        )
        .await;
        assert_eq!(st, StatusCode::CREATED, "{pipe_paused}");
        let pipe_paused_id: Uuid =
            serde_json::from_value(pipe_paused["id"].clone()).expect("pipe_paused id");
        let (st, sched_updated) = send_json(
            &app,
            Method::PATCH,
            &format!("/api/pipelines/{pipe_paused_id}/schedule"),
            &admin_token,
            json!({
                "schedule_cron": "0 3 * * *",
                "schedule_enabled": false
            }),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{sched_updated}");

        // 3) Running pipeline on (conn_b, sink_b) with > 8 historical runs + 1 active run
        let (st, pipe_running) = send_json(
            &app,
            Method::POST,
            "/api/pipelines",
            &admin_token,
            json!({
                "name": "pipe-active-run",
                "connection_id": conn_b_id,
                "policy_id": pol_b,
                "policy_version": 1,
                "sink_id": sink_b_id,
                "target_mode": "raw"
            }),
        )
        .await;
        assert_eq!(st, StatusCode::CREATED, "{pipe_running}");
        let pipe_running_id: Uuid =
            serde_json::from_value(pipe_running["id"].clone()).expect("pipe_running id");

        // Start & abort 9 runs so we have > 8 runs, then start 1 active run (total 10 runs -> sparkline keeps last 8)
        for _ in 0..9 {
            let (st, run_val) = send_json(
                &app,
                Method::POST,
                &format!("/api/pipelines/{pipe_running_id}/runs"),
                &admin_token,
                json!({}),
            )
            .await;
            assert_eq!(st, StatusCode::CREATED, "{run_val}");
            let run_id: Uuid = serde_json::from_value(run_val["id"].clone()).expect("run id");
            let (st, _) = send_json(
                &app,
                Method::POST,
                &format!("/api/runs/{run_id}/abort"),
                &admin_token,
                json!({ "reason": "synthetic" }),
            )
            .await;
            assert_eq!(st, StatusCode::OK);
        }
        let (st, active_run) = send_json(
            &app,
            Method::POST,
            &format!("/api/pipelines/{pipe_running_id}/runs"),
            &admin_token,
            json!({}),
        )
        .await;
        assert_eq!(st, StatusCode::CREATED, "{active_run}");
        let active_run_id: Uuid =
            serde_json::from_value(active_run["id"].clone()).expect("active run id");

        // Invalid UUID on connection_id and sink_id must return 400 Bad Request
        for uri in [
            "/api/pipelines?connection_id=not-a-uuid",
            "/api/pipelines?sink_id=not-a-uuid",
            "/api/pipelines/health-summary?connection_id=not-a-uuid",
            "/api/pipelines/health-summary?sink_id=not-a-uuid",
        ] {
            let req = Request::builder()
                .method(Method::GET)
                .uri(uri)
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .body(Body::empty())
                .expect("invalid uuid req");
            let resp = app.clone().oneshot(req).await.expect("invalid uuid resp");
            assert_eq!(resp.status(), StatusCode::BAD_REQUEST, "uri={uri}");
        }

        // Filter GET /api/pipelines by connection_id
        let req = Request::builder()
            .method(Method::GET)
            .uri(format!("/api/pipelines?connection_id={conn_a_id}"))
            .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
            .body(Body::empty())
            .expect("conn_a req");
        let resp = app.clone().oneshot(req).await.expect("conn_a resp");
        assert_eq!(resp.status(), StatusCode::OK);
        let pipes_a: Vec<Pipeline> = serde_json::from_slice(
            &axum::body::to_bytes(resp.into_body(), usize::MAX)
                .await
                .expect("body"),
        )
        .expect("pipes_a json");
        let ids_a: Vec<Uuid> = pipes_a.iter().map(|p| p.id).collect();
        assert_eq!(ids_a.len(), 2);
        assert!(ids_a.contains(&pipe_never_id));
        assert!(ids_a.contains(&pipe_paused_id));

        // Filter GET /api/pipelines by sink_id and health_status=running
        let req = Request::builder()
            .method(Method::GET)
            .uri(format!(
                "/api/pipelines?sink_id={sink_b_id}&health_status=running"
            ))
            .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
            .body(Body::empty())
            .expect("running req");
        let resp = app.clone().oneshot(req).await.expect("running resp");
        assert_eq!(resp.status(), StatusCode::OK);
        let running_pipes: Vec<Pipeline> = serde_json::from_slice(
            &axum::body::to_bytes(resp.into_body(), usize::MAX)
                .await
                .expect("body"),
        )
        .expect("running_pipes json");
        assert_eq!(running_pipes.len(), 1);
        assert_eq!(running_pipes[0].id, pipe_running_id);

        // GET /api/pipelines/health-summary with no filters returns all 3 pipelines + accurate counts + 8-run sparkline
        let req = Request::builder()
            .method(Method::GET)
            .uri("/api/pipelines/health-summary")
            .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
            .body(Body::empty())
            .expect("summary req");
        let resp = app.clone().oneshot(req).await.expect("summary resp");
        assert_eq!(resp.status(), StatusCode::OK);
        let summary: WorkspacePipelineHealthSummaryResponse = serde_json::from_slice(
            &axum::body::to_bytes(resp.into_body(), usize::MAX)
                .await
                .expect("body"),
        )
        .expect("summary json");
        assert_eq!(summary.counts.total, 3);
        assert_eq!(summary.counts.running, 1);
        assert_eq!(summary.counts.paused, 1);
        assert_eq!(summary.counts.never_run, 1);
        assert_eq!(summary.counts.failing, 0);
        assert_eq!(summary.counts.healthy, 0);

        let running_item = summary
            .pipelines
            .iter()
            .find(|item| item.pipeline_id == pipe_running_id)
            .expect("running pipeline item");
        assert_eq!(running_item.health_status, PipelineHealthStatus::Running);
        assert_eq!(
            running_item.recent_runs.len(),
            8,
            "sparkline must cap at 8 runs"
        );
        // Chronological order: newest run is last
        assert_eq!(
            running_item.recent_runs.last().expect("last run").run_id,
            active_run_id
        );
        assert_eq!(running_item.latest_run_status, Some(RunStatus::Planned));

        // GET /api/pipelines/health-summary respects connection_id filter
        let req = Request::builder()
            .method(Method::GET)
            .uri(format!(
                "/api/pipelines/health-summary?connection_id={conn_a_id}"
            ))
            .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
            .body(Body::empty())
            .expect("filtered summary req");
        let resp = app.clone().oneshot(req).await.expect("filtered summary");
        assert_eq!(resp.status(), StatusCode::OK);
        let filtered_summary: WorkspacePipelineHealthSummaryResponse = serde_json::from_slice(
            &axum::body::to_bytes(resp.into_body(), usize::MAX)
                .await
                .expect("body"),
        )
        .expect("filtered summary json");
        assert_eq!(filtered_summary.counts.total, 2);
        assert_eq!(filtered_summary.counts.paused, 1);
        assert_eq!(filtered_summary.counts.never_run, 1);
        assert_eq!(filtered_summary.counts.running, 0);

        // Unauthenticated request is rejected with 401
        let unauth_req = Request::builder()
            .method(Method::GET)
            .uri("/api/pipelines/health-summary")
            .body(Body::empty())
            .expect("unauth req");
        let unauth_resp = app.clone().oneshot(unauth_req).await.expect("unauth resp");
        assert_eq!(unauth_resp.status(), StatusCode::UNAUTHORIZED);
    }

    async fn setup_usage_test_fixture(
        app: &Router,
        admin_token: &str,
        approver_token: &str,
    ) -> (uuid::Uuid, uuid::Uuid, uuid::Uuid) {
        use uuid::Uuid;
        let (st, conn) = send_json(
            app,
            Method::POST,
            "/api/connections",
            admin_token,
            json!({
                "name": "usage-conn",
                "kind": "mssql_bak",
                "config": { "path": "/tmp/usage.bak" }
            }),
        )
        .await;
        assert_eq!(st, StatusCode::CREATED, "{conn}");
        let conn_id: Uuid = serde_json::from_value(conn["id"].clone()).expect("conn id");

        let (st, sink) = send_json(
            app,
            Method::POST,
            "/api/sinks",
            admin_token,
            json!({
                "name": "usage-sink",
                "kind": "clickhouse",
                "config": { "endpoint": "http://127.0.0.1:8123", "database": "lake" }
            }),
        )
        .await;
        assert_eq!(st, StatusCode::CREATED, "{sink}");
        let sink_id: Uuid = serde_json::from_value(sink["id"].clone()).expect("sink id");

        let (st, policy) = send_json(
            app,
            Method::POST,
            "/api/policies",
            admin_token,
            json!({
                "name": "usage-policy",
                "description": "Synthetic usage policy",
                "environment": "lower-env",
                "target_mode": "raw",
                "connection_id": conn_id,
                "sink_id": sink_id
            }),
        )
        .await;
        assert_eq!(st, StatusCode::CREATED, "{policy}");
        let policy_id: Uuid = serde_json::from_value(policy["id"].clone()).expect("policy id");

        let (st, ver) = send_json(
            app,
            Method::POST,
            &format!("/api/policies/{policy_id}/versions"),
            admin_token,
            json!({
                "definition": {
                    "tables": [{
                        "schema_name": "dbo",
                        "table_name": "orders",
                        "columns": [{ "column": "id", "action": "keep", "classification": "public" }],
                        "row_rules": []
                    }]
                }
            }),
        )
        .await;
        assert_eq!(st, StatusCode::CREATED, "{ver}");

        let sub_req = Request::builder()
            .method(Method::POST)
            .uri(format!("/api/policies/{policy_id}/versions/1/submit"))
            .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
            .body(Body::empty())
            .expect("submit req");
        assert_eq!(
            app.clone().oneshot(sub_req).await.expect("submit").status(),
            StatusCode::OK
        );

        let (app_st, app_val) = send_json(
            app,
            Method::POST,
            &format!("/api/policies/{policy_id}/versions/1/approve"),
            approver_token,
            json!({ "comment": "approved for usage tests" }),
        )
        .await;
        assert_eq!(app_st, StatusCode::OK, "{app_val}");

        (conn_id, sink_id, policy_id)
    }

    async fn run_and_commit_pipeline(
        app: &Router,
        admin_token: &str,
        pipeline_id: uuid::Uuid,
        rows_in: u64,
        rows_out: u64,
        bytes_written: u64,
    ) -> uuid::Uuid {
        use uuid::Uuid;
        let (st, run_val) = send_json(
            app,
            Method::POST,
            &format!("/api/pipelines/{pipeline_id}/runs"),
            admin_token,
            json!({}),
        )
        .await;
        assert_eq!(st, StatusCode::CREATED, "{run_val}");
        let run_id: Uuid = serde_json::from_value(run_val["id"].clone()).expect("run id");

        let mut remaining = (rows_in, rows_out, bytes_written);
        loop {
            let (lease_st, lease_val) = send_json(
                app,
                Method::POST,
                "/api/worker/lease",
                admin_token,
                json!({ "worker_id": "usage-worker-1", "lease_ttl_secs": 60 }),
            )
            .await;
            assert_eq!(lease_st, StatusCode::OK, "{lease_val}");
            if lease_val["partition"].is_null() {
                break;
            }
            let part_row_id: Uuid =
                serde_json::from_value(lease_val["partition"]["id"].clone()).expect("part id");
            let part_hex = lease_val["partition"]["partition_id"]
                .as_str()
                .expect("part hex")
                .to_owned();
            let (part_in, part_out, part_bytes) = remaining;
            remaining = (0, 0, 0);

            let (comp_st, comp_val) = send_json(
                app,
                Method::POST,
                &format!("/api/worker/partitions/{part_row_id}/complete"),
                admin_token,
                json!({
                    "worker_id": "usage-worker-1",
                    "write_manifest": {
                        "partition_id": part_hex,
                        "rows_in": part_in,
                        "rows_out": part_out,
                        "bytes_written": part_bytes,
                        "artifact_ids": [format!("part-{part_row_id}.parquet")]
                    },
                    "lineage": []
                }),
            )
            .await;
            assert_eq!(comp_st, StatusCode::OK, "{comp_val}");
        }

        let (commit_st, commit_val) = send_json(
            app,
            Method::POST,
            &format!("/api/runs/{run_id}/commit"),
            admin_token,
            json!({ "commit_id": format!("commit-{run_id}"), "leak_scan_passed": true }),
        )
        .await;
        assert_eq!(commit_st, StatusCode::OK, "{commit_val}");
        run_id
    }

    #[tokio::test]
    async fn usage_summary_empty_workspace_validation_and_rbac() {
        use crate::models::UsageSummaryResponse;
        use uuid::Uuid;
        let store: Arc<dyn MetadataStore> = Arc::new(InMemoryStore::new());
        let pass = format!("Synth!UsageRbac{}#9", Uuid::new_v4());
        let hash = hash_password(&secret_string(&pass)).expect("hash");
        store
            .create_user(NewUser {
                username: "usage.admin".to_owned(),
                display_name: "Usage Admin".to_owned(),
                password_hash: hash.clone(),
                roles: vec![Role::Admin],
            })
            .await
            .expect("create admin");
        let no_catalog_user = store
            .create_user(NewUser {
                username: "usage.nocat".to_owned(),
                display_name: "No Catalog".to_owned(),
                password_hash: hash,
                roles: vec![],
            })
            .await
            .expect("create no-catalog user");
        let app = build_router(AppState::new(store.clone()));

        let login = |username: &str| {
            let app = app.clone();
            let username = username.to_owned();
            let pass = pass.clone();
            async move {
                let req = Request::builder()
                    .method(Method::POST)
                    .uri("/api/auth/login")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(
                        json!({ "username": username, "password": pass }).to_string(),
                    ))
                    .expect("login req");
                let resp = app.oneshot(req).await.expect("login resp");
                assert_eq!(resp.status(), StatusCode::OK);
                let val: Value = serde_json::from_slice(
                    &axum::body::to_bytes(resp.into_body(), usize::MAX)
                        .await
                        .expect("body"),
                )
                .expect("json");
                val["access_token"].as_str().expect("token").to_owned()
            }
        };

        let admin_token = login("usage.admin").await;
        let nocat_token = login(&no_catalog_user.username).await;

        // Empty workspace returns zeroed totals
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::GET)
                    .uri("/api/usage/summary")
                    .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                    .body(Body::empty())
                    .expect("req"),
            )
            .await
            .expect("resp");
        assert_eq!(resp.status(), StatusCode::OK);
        let summary: UsageSummaryResponse = serde_json::from_slice(
            &axum::body::to_bytes(resp.into_body(), usize::MAX)
                .await
                .expect("body"),
        )
        .expect("summary");
        assert_eq!(summary.total_runs, 0);
        assert_eq!(summary.rows_in, 0);
        assert_eq!(summary.rows_out, 0);
        assert_eq!(summary.bytes_written, 0);
        assert!(summary.pipelines.is_empty());
        assert!(summary.tables.is_empty());

        // Inverted date range returns 422
        let bad_range = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::GET)
                    .uri("/api/usage/summary?from=2026-12-20T00:00:00Z&to=2026-12-10T00:00:00Z")
                    .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                    .body(Body::empty())
                    .expect("req"),
            )
            .await
            .expect("resp");
        assert_eq!(bad_range.status(), StatusCode::UNPROCESSABLE_ENTITY);

        // User without catalog:read receives 403 from both endpoints
        for uri in ["/api/usage/summary", "/api/usage/export"] {
            let forbidden = app
                .clone()
                .oneshot(
                    Request::builder()
                        .method(Method::GET)
                        .uri(uri)
                        .header(header::AUTHORIZATION, format!("Bearer {nocat_token}"))
                        .body(Body::empty())
                        .expect("req"),
                )
                .await
                .expect("resp");
            assert_eq!(forbidden.status(), StatusCode::FORBIDDEN, "uri={uri}");
        }
    }

    #[tokio::test]
    async fn usage_summary_and_export_deleted_pipeline_date_filter_and_csv_sanitization() {
        use crate::api::USAGE_CSV_HEADER;
        use crate::models::UsageSummaryResponse;
        use crate::store::AuditListParams;
        use uuid::Uuid;
        let store: Arc<dyn MetadataStore> = Arc::new(InMemoryStore::new());
        let pass = format!("Synth!UsageAgg{}#9", Uuid::new_v4());
        let hash = hash_password(&secret_string(&pass)).expect("hash");
        store
            .create_user(NewUser {
                username: "uagg.admin".to_owned(),
                display_name: "Uagg Admin".to_owned(),
                password_hash: hash.clone(),
                roles: vec![Role::Admin],
            })
            .await
            .expect("admin");
        store
            .create_user(NewUser {
                username: "uagg.approver".to_owned(),
                display_name: "Uagg Approver".to_owned(),
                password_hash: hash,
                roles: vec![Role::Approver],
            })
            .await
            .expect("approver");
        let app = build_router(AppState::new(store.clone()));

        let login = |username: &str| {
            let app = app.clone();
            let username = username.to_owned();
            let pass = pass.clone();
            async move {
                let req = Request::builder()
                    .method(Method::POST)
                    .uri("/api/auth/login")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(
                        json!({ "username": username, "password": pass }).to_string(),
                    ))
                    .expect("login req");
                let resp = app.oneshot(req).await.expect("login resp");
                let val: Value = serde_json::from_slice(
                    &axum::body::to_bytes(resp.into_body(), usize::MAX)
                        .await
                        .expect("body"),
                )
                .expect("json");
                val["access_token"].as_str().expect("token").to_owned()
            }
        };

        let admin_token = login("uagg.admin").await;
        let approver_token = login("uagg.approver").await;
        let (conn_id, sink_id, policy_id) =
            setup_usage_test_fixture(&app, &admin_token, &approver_token).await;

        let (st1, p1) = send_json(
            &app,
            Method::POST,
            "/api/pipelines",
            &admin_token,
            json!({
                "name": "Orders Sync",
                "connection_id": conn_id,
                "policy_id": policy_id,
                "policy_version": 1,
                "sink_id": sink_id,
                "target_mode": "raw"
            }),
        )
        .await;
        assert_eq!(st1, StatusCode::CREATED, "{p1}");
        let p1_id: Uuid = serde_json::from_value(p1["id"].clone()).expect("p1 id");

        let (st2, p2) = send_json(
            &app,
            Method::POST,
            "/api/pipelines",
            &admin_token,
            json!({
                "name": "=CMD|' /C calc'!A0",
                "connection_id": conn_id,
                "policy_id": policy_id,
                "policy_version": 1,
                "sink_id": sink_id,
                "target_mode": "raw",
                "destination_table_prefix": "p2_"
            }),
        )
        .await;
        assert_eq!(st2, StatusCode::CREATED, "{p2}");
        let p2_id: Uuid = serde_json::from_value(p2["id"].clone()).expect("p2 id");

        let _ = run_and_commit_pipeline(&app, &admin_token, p1_id, 1000, 950, 4096).await;
        let _ = run_and_commit_pipeline(&app, &admin_token, p2_id, 500, 500, 2048).await;

        // Start a non-committed run on p1 (left in Planned status)
        let (st, _) = send_json(
            &app,
            Method::POST,
            &format!("/api/pipelines/{p1_id}/runs"),
            &admin_token,
            json!({}),
        )
        .await;
        assert_eq!(st, StatusCode::CREATED);

        // Delete p2 — its committed run must still appear via snapshotted pipeline_name
        let (del_st, _) = send_json(
            &app,
            Method::DELETE,
            &format!("/api/pipelines/{p2_id}"),
            &admin_token,
            json!({}),
        )
        .await;
        assert_eq!(del_st, StatusCode::OK);

        // Summary default excludes non-committed run and includes deleted pipeline
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::GET)
                    .uri("/api/usage/summary")
                    .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                    .body(Body::empty())
                    .expect("req"),
            )
            .await
            .expect("resp");
        assert_eq!(resp.status(), StatusCode::OK);
        let summary: UsageSummaryResponse = serde_json::from_slice(
            &axum::body::to_bytes(resp.into_body(), usize::MAX)
                .await
                .expect("body"),
        )
        .expect("summary");
        assert_eq!(summary.total_runs, 2);
        assert_eq!(summary.rows_in, 1500);
        assert_eq!(summary.rows_out, 1450);
        assert_eq!(summary.bytes_written, 6144);
        assert_eq!(summary.pipelines.len(), 2);
        assert!(summary.pipelines.iter().any(|p| p.deleted
            && p.pipeline_id.is_none()
            && p.pipeline_name == "=CMD|' /C calc'!A0"));
        assert_eq!(summary.tables.len(), 1);
        assert_eq!(summary.tables[0].table_schema, "dbo");
        assert_eq!(summary.tables[0].table_name, "orders");
        assert_eq!(summary.tables[0].run_count, 2);
        assert_eq!(summary.tables[0].bytes_written, 6144);

        // include_non_committed=true includes the planned run
        let resp_all = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::GET)
                    .uri("/api/usage/summary?include_non_committed=true")
                    .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                    .body(Body::empty())
                    .expect("req"),
            )
            .await
            .expect("resp");
        let summary_all: UsageSummaryResponse = serde_json::from_slice(
            &axum::body::to_bytes(resp_all.into_body(), usize::MAX)
                .await
                .expect("body"),
        )
        .expect("summary_all");
        assert_eq!(summary_all.total_runs, 3);

        // Future date filter excludes all runs
        let resp_empty = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::GET)
                    .uri("/api/usage/summary?from=2099-01-01T00:00:00Z&to=2099-01-31T00:00:00Z")
                    .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                    .body(Body::empty())
                    .expect("req"),
            )
            .await
            .expect("resp");
        let summary_future: UsageSummaryResponse = serde_json::from_slice(
            &axum::body::to_bytes(resp_empty.into_body(), usize::MAX)
                .await
                .expect("body"),
        )
        .expect("summary_future");
        assert_eq!(summary_future.total_runs, 0);

        // Export CSV neutralizes formula injection and records usage.export audit event
        let csv_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::GET)
                    .uri("/api/usage/export")
                    .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                    .body(Body::empty())
                    .expect("req"),
            )
            .await
            .expect("csv resp");
        assert_eq!(csv_resp.status(), StatusCode::OK);
        assert_eq!(
            csv_resp.headers().get(header::CONTENT_TYPE).unwrap(),
            "text/csv; charset=utf-8"
        );
        assert_eq!(
            csv_resp.headers().get(header::CONTENT_DISPOSITION).unwrap(),
            "attachment; filename=\"unbak-usage-report.csv\""
        );
        assert_eq!(
            csv_resp.headers().get("x-usage-export-truncated").unwrap(),
            "false"
        );
        let csv_text = String::from_utf8(
            axum::body::to_bytes(csv_resp.into_body(), usize::MAX)
                .await
                .expect("body")
                .to_vec(),
        )
        .expect("utf8");
        assert!(csv_text.starts_with(USAGE_CSV_HEADER));
        assert!(
            csv_text.contains("'=CMD|' /C calc'!A0"),
            "formula-injection pipeline name must be neutralized with leading single quote: {csv_text}"
        );

        let audit = store
            .list_audit(AuditListParams {
                action: Some("usage.export".to_owned()),
                ..Default::default()
            })
            .await
            .expect("list audit");
        assert_eq!(audit.total, 1);
        assert_eq!(audit.entries[0].resource_kind, "usage_report");
    }

    #[test]
    fn render_usage_csv_truncates_at_max_bytes_and_sanitizes_cells() {
        use crate::api::render_usage_csv;
        use crate::models::{PlannedReadMode, RunStatus, UsageExportRow};
        use jiff::Timestamp;
        use uuid::Uuid;
        let now = Timestamp::now();
        let rows: Vec<UsageExportRow> = (0..5)
            .map(|idx| UsageExportRow {
                run_id: Uuid::new_v4(),
                pipeline_name: if idx == 0 {
                    "+SUM(1,2)".to_owned()
                } else {
                    format!("Pipeline {idx}")
                },
                read_mode: PlannedReadMode::Selective,
                table_schema: "dbo".to_owned(),
                table_name: format!("table_{idx}"),
                status: RunStatus::Committed,
                started_at: now,
                finished_at: Some(now),
                rows_in: 100,
                rows_out: 100,
                bytes_written: 1024,
            })
            .collect();
        let (csv, emitted, truncated) = render_usage_csv(&rows, 320);
        assert!(truncated, "expected byte cap truncation");
        assert!(emitted >= 1 && emitted < rows.len());
        assert!(csv.contains("'+SUM(1,2)"));
    }

    #[test]
    fn oauth_unauth_audit_cap_counts_suppressed_prior_without_double_counting() {
        use crate::api::{OAuthAuditCapState, OAuthUnauthAuditCap, StdMutex};
        use std::time::Instant;

        let cap = OAuthUnauthAuditCap {
            window: Duration::from_mins(1),
            max_per_key: 2,
            max_global: 3,
            state: Arc::new(StdMutex::new(OAuthAuditCapState::default())),
        };
        // Key A emits 2 times (hits per-key cap of 2).
        assert_eq!(cap.try_claim_audit_slot("10.0.0.1", "bad_grant"), Some(0));
        assert_eq!(cap.try_claim_audit_slot("10.0.0.1", "bad_grant"), Some(0));
        // Key A suppressed 2 times by per-key cap (not global cap).
        assert_eq!(cap.try_claim_audit_slot("10.0.0.1", "bad_grant"), None);
        assert_eq!(cap.try_claim_audit_slot("10.0.0.1", "bad_grant"), None);

        // Key B emits 1 time (hits global cap of 3); must NOT see Key A's per-key suppressions.
        assert_eq!(cap.try_claim_audit_slot("10.0.0.2", "bad_grant"), Some(0));
        // Key C suppressed 2 times by global cap.
        assert_eq!(cap.try_claim_audit_slot("10.0.0.3", "bad_grant"), None);
        assert_eq!(cap.try_claim_audit_slot("10.0.0.3", "bad_grant"), None);

        // Advance both global and per-key windows past expiry so next emits drain suppressed counts.
        {
            let mut guard = cap.state.lock().expect("lock");
            let expired = Instant::now() - Duration::from_secs(61);
            guard.global_window_start = expired;
            for (started, _, _) in guard.per_key.values_mut() {
                *started = expired;
            }
        }

        // Key A emits: drains its 2 per-key suppressions + 2 global suppressions = 4 (exact total, not 6 or 8).
        assert_eq!(cap.try_claim_audit_slot("10.0.0.1", "bad_grant"), Some(4));
        // Key C emits: 0 remaining suppressions.
        assert_eq!(cap.try_claim_audit_slot("10.0.0.3", "bad_grant"), Some(0));
    }

    #[tokio::test]
    async fn api_docs_serves_self_hosted_html_and_assets_without_external_cdns() {
        use crate::api_docs::API_DOCS_CSP;

        let store = Arc::new(InMemoryStore::new());
        let app = build_router(AppState::new(store));

        // 1. HTML shell at GET /api/docs
        let html_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::GET)
                    .uri("/api/docs")
                    .body(Body::empty())
                    .expect("docs request"),
            )
            .await
            .expect("docs response");
        assert_eq!(html_resp.status(), StatusCode::OK);
        assert_eq!(
            html_resp
                .headers()
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok()),
            Some("text/html; charset=utf-8")
        );
        assert_eq!(
            html_resp
                .headers()
                .get(header::X_CONTENT_TYPE_OPTIONS)
                .and_then(|v| v.to_str().ok()),
            Some("nosniff")
        );
        assert_eq!(
            html_resp
                .headers()
                .get(header::CONTENT_SECURITY_POLICY)
                .and_then(|v| v.to_str().ok()),
            Some(API_DOCS_CSP)
        );
        let html = String::from_utf8(
            axum::body::to_bytes(html_resp.into_body(), usize::MAX)
                .await
                .expect("html body")
                .to_vec(),
        )
        .expect("utf8 html");
        assert!(html.contains("/api/openapi.json"));
        assert!(html.contains("/api/docs/explorer.css"));
        assert!(html.contains("/api/docs/explorer.js"));
        assert!(html.contains("bearerAuth"));
        let html_without_svg_ns = html.replace("http://www.w3.org/2000/svg", "");
        for forbidden in [
            "https://",
            "http://",
            "//cdn.",
            "unpkg.com",
            "jsdelivr.net",
            "fonts.googleapis.com",
            "cdn.tailwindcss.com",
        ] {
            assert!(
                !html_without_svg_ns.contains(forbidden),
                "/api/docs HTML must not reference external CDN/URL {forbidden:?}"
            );
        }

        // 2. Companion CSS asset at GET /api/docs/explorer.css
        let css_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::GET)
                    .uri("/api/docs/explorer.css")
                    .body(Body::empty())
                    .expect("css request"),
            )
            .await
            .expect("css response");
        assert_eq!(css_resp.status(), StatusCode::OK);
        assert_eq!(
            css_resp
                .headers()
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok()),
            Some("text/css; charset=utf-8")
        );
        assert_eq!(
            css_resp
                .headers()
                .get(header::X_CONTENT_TYPE_OPTIONS)
                .and_then(|v| v.to_str().ok()),
            Some("nosniff")
        );
        let css = String::from_utf8(
            axum::body::to_bytes(css_resp.into_body(), usize::MAX)
                .await
                .expect("css body")
                .to_vec(),
        )
        .expect("utf8 css");
        assert!(!css.contains("https://") && !css.contains("http://"));

        // 3. Companion JS asset at GET /api/docs/explorer.js
        let js_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::GET)
                    .uri("/api/docs/explorer.js")
                    .body(Body::empty())
                    .expect("js request"),
            )
            .await
            .expect("js response");
        assert_eq!(js_resp.status(), StatusCode::OK);
        assert_eq!(
            js_resp
                .headers()
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok()),
            Some("application/javascript; charset=utf-8")
        );
        assert_eq!(
            js_resp
                .headers()
                .get(header::X_CONTENT_TYPE_OPTIONS)
                .and_then(|v| v.to_str().ok()),
            Some("nosniff")
        );
        let js = String::from_utf8(
            axum::body::to_bytes(js_resp.into_body(), usize::MAX)
                .await
                .expect("js body")
                .to_vec(),
        )
        .expect("utf8 js");
        assert!(js.contains("/api/openapi.json"));
        assert!(js.contains("Authorization"));
        let js_without_svg_ns = js.replace("http://www.w3.org/2000/svg", "");
        assert!(
            !js_without_svg_ns.contains("https://") && !js_without_svg_ns.contains("http://"),
            "/api/docs/explorer.js must not reference external URLs"
        );

        // 4. Serving /api/docs does not weaken bearerAuth on protected API routes.
        let unauth_resp = app
            .oneshot(
                Request::builder()
                    .method(Method::GET)
                    .uri("/api/connections")
                    .body(Body::empty())
                    .expect("connections request"),
            )
            .await
            .expect("connections response");
        assert_eq!(unauth_resp.status(), StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn validate_policy_predicate_enforces_rust_regex_and_column_rules() {
        let store = Arc::new(InMemoryStore::new());
        let pass = format!("Pw-{}!", uuid::Uuid::new_v4());
        let hash = hash_password(&secret_string(&pass)).expect("hash");
        store
            .create_user(NewUser {
                username: "pred.viewer".to_owned(),
                display_name: "Predicate Viewer".to_owned(),
                password_hash: hash.clone(),
                roles: vec![Role::Viewer],
            })
            .await
            .expect("create viewer");
        store
            .create_user(NewUser {
                username: "pred.nocat".to_owned(),
                display_name: "No Catalog".to_owned(),
                password_hash: hash,
                roles: vec![],
            })
            .await
            .expect("create no-catalog user");
        let state = AppState::new(store);
        let validate_semaphore = state.predicate_validate_semaphore();
        let app = build_router(state);

        let login = |username: &str| {
            let app = app.clone();
            let username = username.to_owned();
            let pass = pass.clone();
            async move {
                let req = Request::builder()
                    .method(Method::POST)
                    .uri("/api/auth/login")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(
                        json!({ "username": username, "password": pass }).to_string(),
                    ))
                    .expect("login req");
                let resp = app.oneshot(req).await.expect("login resp");
                assert_eq!(resp.status(), StatusCode::OK);
                let val: Value = serde_json::from_slice(
                    &axum::body::to_bytes(resp.into_body(), usize::MAX)
                        .await
                        .expect("body"),
                )
                .expect("json");
                val["access_token"].as_str().expect("token").to_owned()
            }
        };

        let viewer_token = login("pred.viewer").await;
        let nocat_token = login("pred.nocat").await;

        let post_validate = |token: Option<&str>, payload: Value| {
            let app = app.clone();
            let token = token.map(str::to_owned);
            async move {
                let mut builder = Request::builder()
                    .method(Method::POST)
                    .uri("/api/policies/validate-predicate")
                    .header(header::CONTENT_TYPE, "application/json");
                if let Some(tok) = token {
                    builder = builder.header(header::AUTHORIZATION, format!("Bearer {tok}"));
                }
                let resp = app
                    .oneshot(
                        builder
                            .body(Body::from(payload.to_string()))
                            .expect("validate req"),
                    )
                    .await
                    .expect("validate resp");
                let status = resp.status();
                let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
                    .await
                    .expect("resp bytes");
                let body: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
                (status, body)
            }
        };

        // Unauthenticated requests are rejected with 401.
        let (status, _) = post_validate(None, json!({ "predicate": "status = 'active'" })).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);

        // Callers without catalog:read are rejected with 403.
        let (status, _) = post_validate(
            Some(&nocat_token),
            json!({ "predicate": "status = 'active'" }),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);

        // Valid Rust regex inline flag (?i) passes.
        let (status, body) = post_validate(
            Some(&viewer_token),
            json!({
                "predicate": "status RLIKE '(?i)^active$'",
                "columns": ["status", "region_code"],
                "table_name": "public.orders"
            }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["valid"], json!(true));
        assert!(body.get("error").is_none());
        assert_eq!(body["referenced_columns"], json!(["status"]));

        // JS-only lookahead (?=foo)bar is rejected by Rust regex::RegexBuilder.
        let (status, body) = post_validate(
            Some(&viewer_token),
            json!({
                "predicate": "status RLIKE '(?=foo)bar'",
                "columns": ["status"]
            }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["valid"], json!(false));
        let err_msg = body["error"].as_str().expect("error string");
        assert!(
            err_msg.to_lowercase().contains("look-around")
                || err_msg.to_lowercase().contains("invalid rlike"),
            "unexpected lookahead error: {err_msg}"
        );

        // MAX_RLIKE_REGEX_BYTES is enforced for oversized compiled regex automata.
        let (status, body) = post_validate(
            Some(&viewer_token),
            json!({
                "predicate": "status RLIKE 'a{100000}'"
            }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["valid"], json!(false));
        let size_err = body["error"].as_str().expect("size error string");
        assert!(
            size_err.to_lowercase().contains("size limit")
                || size_err.to_lowercase().contains("exceeds"),
            "unexpected regex size limit error: {size_err}"
        );

        // Unknown columns are reported when columns list is provided.
        let (status, body) = post_validate(
            Some(&viewer_token),
            json!({
                "predicate": "ghost_col RLIKE '(?i)^active$'",
                "columns": ["status"],
                "table_name": "public.orders"
            }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["valid"], json!(false));
        assert_eq!(
            body["error"],
            json!("Unknown column \"ghost_col\" in public.orders.")
        );
        assert_eq!(body["referenced_columns"], json!(["ghost_col"]));

        // Empty predicates are rejected.
        let (status, body) =
            post_validate(Some(&viewer_token), json!({ "predicate": "   " })).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["valid"], json!(false));
        assert_eq!(body["error"], json!("Predicate must not be empty."));

        // Predicates exceeding MAX_RLIKE_CLAUSES are rejected.
        let excess_rlike = (0..=unbak_policy::MAX_RLIKE_CLAUSES)
            .map(|i| format!("status RLIKE '^v{i}$'"))
            .collect::<Vec<_>>()
            .join(" AND ");
        let (status, body) =
            post_validate(Some(&viewer_token), json!({ "predicate": excess_rlike })).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["valid"], json!(false));
        let rlike_cap_err = body["error"].as_str().expect("rlike cap error string");
        assert!(
            rlike_cap_err.contains(&unbak_policy::MAX_RLIKE_CLAUSES.to_string()),
            "unexpected RLIKE clause cap error: {rlike_cap_err}"
        );

        // Concurrent requests beyond the validation semaphore capacity receive HTTP 429.
        let held_permits = validate_semaphore
            .acquire_many_owned(
                u32::try_from(super::DEFAULT_PREDICATE_VALIDATE_CONCURRENCY_LIMIT)
                    .expect("u32 limit"),
            )
            .await
            .expect("acquire all predicate validation permits");
        let (status, _) = post_validate(
            Some(&viewer_token),
            json!({ "predicate": "status = 'active'" }),
        )
        .await;
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);

        drop(held_permits);
        let (status, body) = post_validate(
            Some(&viewer_token),
            json!({ "predicate": "status = 'active'" }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["valid"], json!(true));
    }

    async fn send_ws_json(
        app: &Router,
        method: Method,
        uri: &str,
        token: Option<&str>,
        workspace: Option<&str>,
        body: Value,
    ) -> (StatusCode, Value) {
        let mut builder = Request::builder()
            .method(method)
            .uri(uri)
            .header(header::CONTENT_TYPE, "application/json");
        if let Some(tok) = token {
            builder = builder.header(header::AUTHORIZATION, format!("Bearer {tok}"));
        }
        if let Some(ws) = workspace {
            builder = builder.header(crate::auth::WORKSPACE_HEADER, ws);
        }
        let req = builder.body(Body::from(body.to_string())).expect("request");
        let resp = app.clone().oneshot(req).await.expect("oneshot");
        let status = resp.status();
        let bytes = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
            .await
            .expect("body");
        let json_val = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        (status, json_val)
    }

    struct CrossWorkspaceKeyFixture {
        app: Router,
        admin_tok: String,
        op_tok: String,
        wsb_admin_tok: String,
        ws_a_ssh_id: String,
        ws_a_tls_id: String,
        base_conn_id: String,
        base_sink_id: String,
    }

    async fn setup_cross_workspace_key_fixture() -> CrossWorkspaceKeyFixture {
        use crate::auth::{hash_password, secret_string};
        use crate::store::NewUser;
        use uuid::Uuid;

        let store = Arc::new(InMemoryStore::new());
        let admin_pw = format!("Pw-{}!", Uuid::new_v4());
        let op_pw = format!("Pw-{}!", Uuid::new_v4());
        let wsb_admin_pw = format!("Pw-{}!", Uuid::new_v4());

        for (user, pw, role) in [
            ("platform_admin", &admin_pw, Role::Admin),
            ("ws_b_operator", &op_pw, Role::Viewer),
            ("ws_b_admin", &wsb_admin_pw, Role::Viewer),
        ] {
            store
                .create_user(NewUser {
                    username: user.to_owned(),
                    display_name: user.to_owned(),
                    password_hash: hash_password(&secret_string(pw)).expect("hash"),
                    roles: vec![role],
                })
                .await
                .expect("create user");
        }
        let op_uid = store
            .list_users()
            .await
            .expect("users")
            .into_iter()
            .find(|u| u.username == "ws_b_operator")
            .expect("op")
            .id;
        let wsb_admin_uid = store
            .list_users()
            .await
            .expect("users")
            .into_iter()
            .find(|u| u.username == "ws_b_admin")
            .expect("wsb_admin")
            .id;

        let app = build_router(AppState::new(store));
        let login = |u: &'static str, p: String| {
            let r = app.clone();
            async move {
                let (st, body) = send_ws_json(
                    &r,
                    Method::POST,
                    "/api/auth/login",
                    None,
                    None,
                    json!({ "username": u, "password": p }),
                )
                .await;
                assert_eq!(st, StatusCode::OK);
                body["access_token"].as_str().expect("token").to_owned()
            }
        };
        let admin_tok = login("platform_admin", admin_pw).await;
        let op_tok = login("ws_b_operator", op_pw).await;
        let wsb_admin_tok = login("ws_b_admin", wsb_admin_pw).await;

        let (st, _) = send_ws_json(
            &app,
            Method::POST,
            "/api/workspaces",
            Some(&admin_tok),
            None,
            json!({ "slug": "ws-alpha", "display_name": "Workspace Alpha" }),
        )
        .await;
        assert_eq!(st, StatusCode::CREATED);
        let (st, ws_b) = send_ws_json(
            &app,
            Method::POST,
            "/api/workspaces",
            Some(&admin_tok),
            None,
            json!({ "slug": "ws-beta", "display_name": "Workspace Beta" }),
        )
        .await;
        assert_eq!(st, StatusCode::CREATED);
        let ws_b_id = ws_b["id"].as_str().expect("ws_b id");

        for (uid, role) in [(op_uid, "operator"), (wsb_admin_uid, "admin")] {
            let (st, _) = send_ws_json(
                &app,
                Method::PUT,
                &format!("/api/workspaces/{ws_b_id}/members/{uid}"),
                Some(&admin_tok),
                None,
                json!({ "roles": [role] }),
            )
            .await;
            assert_eq!(st, StatusCode::OK);
        }

        let (st, ssh_key) = send_ws_json(
            &app,
            Method::POST,
            "/api/keys",
            Some(&admin_tok),
            Some("ws-alpha"),
            json!({
                "name": "ws-alpha-ssh",
                "purpose": "ssh_tunnel_credential",
                "storage_backend": "aws_secrets_manager",
                "external_ref": "alpha/ssh"
            }),
        )
        .await;
        assert_eq!(st, StatusCode::CREATED);
        let (st, tls_key) = send_ws_json(
            &app,
            Method::POST,
            "/api/keys",
            Some(&admin_tok),
            Some("ws-alpha"),
            json!({
                "name": "ws-alpha-tls",
                "purpose": "tls_client_cert",
                "storage_backend": "aws_secrets_manager",
                "external_ref": "alpha/tls"
            }),
        )
        .await;
        assert_eq!(st, StatusCode::CREATED);

        let (st, base_conn) = send_ws_json(
            &app,
            Method::POST,
            "/api/connections",
            Some(&op_tok),
            Some("ws-beta"),
            json!({
                "name": "ws-b-pg-base",
                "kind": "postgres",
                "config": { "host": "db.synthetic.example", "port": 5432, "database": "beta", "sslmode": "require" }
            }),
        )
        .await;
        assert_eq!(st, StatusCode::CREATED);
        let (st, base_sink) = send_ws_json(
            &app,
            Method::POST,
            "/api/sinks",
            Some(&op_tok),
            Some("ws-beta"),
            json!({
                "name": "ws-b-ch-base",
                "kind": "clickhouse",
                "config": { "endpoint": "https://ch.synthetic.example:8443", "database": "beta" }
            }),
        )
        .await;
        assert_eq!(st, StatusCode::CREATED);

        CrossWorkspaceKeyFixture {
            app,
            admin_tok,
            op_tok,
            wsb_admin_tok,
            ws_a_ssh_id: ssh_key["id"].as_str().expect("ssh id").to_owned(),
            ws_a_tls_id: tls_key["id"].as_str().expect("tls id").to_owned(),
            base_conn_id: base_conn["id"].as_str().expect("conn id").to_owned(),
            base_sink_id: base_sink["id"].as_str().expect("sink id").to_owned(),
        }
    }

    #[tokio::test]
    async fn cross_workspace_ssh_and_tls_secret_attachment_returns_422_and_preserves_binding() {
        let fx = setup_cross_workspace_key_fixture().await;
        let fp = "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

        for (idx, tok) in [fx.op_tok.as_str(), fx.wsb_admin_tok.as_str()]
            .into_iter()
            .enumerate()
        {
            let ssh_conn = json!({
                "name": format!("ws-b-ssh-conn-{idx}"),
                "kind": "postgres",
                "ssh_tunnel_secret_id": fx.ws_a_ssh_id,
                "config": {
                    "host": "db.synthetic.example",
                    "port": 5432,
                    "database": "beta",
                    "sslmode": "require",
                    "ssh_tunnel_method": "ssh_key",
                    "ssh_tunnel_host": "bastion.synthetic.example",
                    "ssh_tunnel_port": 22,
                    "ssh_tunnel_user": "tunnel",
                    "ssh_tunnel_host_key_fingerprint": fp
                }
            });
            for (method, uri) in [
                (Method::POST, "/api/connections".to_owned()),
                (
                    Method::PATCH,
                    format!("/api/connections/{}", fx.base_conn_id),
                ),
            ] {
                let (st, _) = send_ws_json(
                    &fx.app,
                    method,
                    &uri,
                    Some(tok),
                    Some("ws-beta"),
                    ssh_conn.clone(),
                )
                .await;
                assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);
            }

            let tls_conn = json!({
                "name": format!("ws-b-tls-conn-{idx}"),
                "kind": "postgres",
                "config": {
                    "host": "db.synthetic.example",
                    "port": 5432,
                    "database": "beta",
                    "sslmode": "require",
                    "tls_client_secret_id": fx.ws_a_tls_id
                }
            });
            for (method, uri) in [
                (Method::POST, "/api/connections".to_owned()),
                (
                    Method::PATCH,
                    format!("/api/connections/{}", fx.base_conn_id),
                ),
            ] {
                let (st, _) = send_ws_json(
                    &fx.app,
                    method,
                    &uri,
                    Some(tok),
                    Some("ws-beta"),
                    tls_conn.clone(),
                )
                .await;
                assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);
            }

            let ssh_sink = json!({
                "name": format!("ws-b-ssh-sink-{idx}"),
                "kind": "clickhouse",
                "ssh_tunnel_secret_id": fx.ws_a_ssh_id,
                "config": {
                    "endpoint": "https://ch.synthetic.example:8443",
                    "database": "beta",
                    "ssh_tunnel_method": "ssh_key",
                    "ssh_tunnel_host": "bastion.synthetic.example",
                    "ssh_tunnel_port": 22,
                    "ssh_tunnel_user": "tunnel",
                    "ssh_tunnel_host_key_fingerprint": fp
                }
            });
            for (method, uri) in [
                (Method::POST, "/api/sinks".to_owned()),
                (Method::PATCH, format!("/api/sinks/{}", fx.base_sink_id)),
            ] {
                let (st, _) = send_ws_json(
                    &fx.app,
                    method,
                    &uri,
                    Some(tok),
                    Some("ws-beta"),
                    ssh_sink.clone(),
                )
                .await;
                assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);
            }
        }

        // Workspace A can still bind its untouched keys to its own connection.
        let (st, _) = send_ws_json(
            &fx.app,
            Method::POST,
            "/api/connections",
            Some(&fx.admin_tok),
            Some("ws-alpha"),
            json!({
                "name": "ws-a-pg-valid",
                "kind": "postgres",
                "ssh_tunnel_secret_id": fx.ws_a_ssh_id,
                "config": {
                    "host": "alpha-db.synthetic.example",
                    "port": 5432,
                    "database": "alpha",
                    "sslmode": "require",
                    "tls_client_secret_id": fx.ws_a_tls_id,
                    "ssh_tunnel_method": "ssh_key",
                    "ssh_tunnel_host": "alpha-bastion.synthetic.example",
                    "ssh_tunnel_port": 22,
                    "ssh_tunnel_user": "tunnel",
                    "ssh_tunnel_host_key_fingerprint": fp
                }
            }),
        )
        .await;
        assert_eq!(st, StatusCode::CREATED);
    }
}
