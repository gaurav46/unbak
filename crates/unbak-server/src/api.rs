//! Axum HTTP router and granular permission-enforced RBAC + Post-Quantum Cryptography handlers
//! for `unbak-server`.

use std::sync::Arc;
use std::time::Duration;

use axum::extract::{DefaultBodyLimit, State};
use axum::http::{HeaderValue, Method, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, patch, post, put};
use axum::{Json, Router};
use jiff::{SignedDuration, Timestamp};
use serde::Deserialize;
use serde_json::json;
use tokio::sync::Semaphore;
use tower_http::cors::{AllowOrigin, CorsLayer};
use tower_http::limit::RequestBodyLimitLayer;
use tower_http::timeout::TimeoutLayer;
use tower_http::trace::TraceLayer;
use unbak_keys::{PQC_CREDENTIAL_ENVELOPE_ALGORITHM, PQC_SIG_ALGORITHM};
use uuid::Uuid;

use crate::audit::AuditEvent;
use crate::auth::{
    Argon2Limiter, AuthUser, ZeroizingSecret, default_login_concurrency_limit, secret_string,
};
use crate::error::{ApiJson, ApiPath, ApiQuery, Result, ServerError};
use crate::events::{
    EventHub, EventSeverity, RealtimeEventDraft, RealtimeEventKind, ws_events_handler,
};
use crate::models::{
    AbortRunRequest, ApprovalDecisionRequest, AuditListResponse, AuditVerifyResponse,
    CatalogResponse, ClassificationRecord, ClassificationSuggestion, CommitRunRequest,
    CompleteDiscoveryJobRequest, CompleteDiscoveryJobResponse, CompletePartitionRequest,
    ComplianceReport, Connection, ConnectionTestResponse, CreateConnectionRequest,
    CreatePipelineRequest, CreatePolicyRequest, CreatePolicyVersionRequest, CreateRoleRequest,
    CreateSecretRequest, CreateSinkRequest, CreateUserRequest, DeleteConnectionResponse,
    DeleteRoleResponse, DeleteSinkResponse, DeleteUserResponse, DiscoveryJob, DocEntry,
    DryRunResponse, FailDiscoveryJobRequest, FailPartitionRequest, HealthResponse,
    HeartbeatDiscoveryJobRequest, HeartbeatRequest, LeaseDiscoveryJobRequest,
    LeaseDiscoveryJobResponse, LeasePartitionRequest, LeasePartitionResponse, LineageEdge,
    LoginRequest, LoginResponse, Permission, PermissionInfo, Pipeline, Policy,
    PolicyDecisionResponse, PolicyExport, PolicyVersion, PolicyVersionState, PqcChallengeResponse,
    PqcEncryptedEnvelope, PqcPublicKeysResponse, ResetPasswordRequest, ReviewClassificationRequest,
    RevokeSessionsResponse, RoleRecord, RotatePqcKeysRequest, RotateSecretRequest, Run,
    RunPartition, RunStatus, SecretRef, SinkRecord, SourceSnapshot, StartRunRequest,
    TestConnectionRequest, TestSinkRequest, UnmaskSampleRequest, UnmaskSampleResponse,
    UpdateConnectionRequest, UpdateRoleRequest, UpdateSinkRequest, UpdateUserRequest,
    UpsertDocRequest, UserProfile,
};
use crate::openapi::build_openapi_spec;
use crate::probes::{ProbePolicy, probe_connection_with_policy, probe_sink_with_policy};
use crate::store::{AuditListParams, MetadataStore, RunListParams, validate_password_strength};

const SESSION_TTL_HOURS: i64 = 12;
const PLAINTEXT_TRANSPORT_LABEL: &str = "plaintext-over-tls";

/// Maximum request body size accepted by `POST /api/auth/login` (16 KiB).
///
/// Provides headroom for both plaintext and NIST ML-KEM-768 PQC-encrypted login payloads while
/// bounding unauthenticated request memory.
pub const LOGIN_MAX_BODY_BYTES: usize = 16 * 1024;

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

/// Default maximum number of simultaneous in-flight synchronous test probes per server instance.
pub const DEFAULT_PROBE_MAX_CONCURRENCY: usize = 8;

/// Shared application state injected into Axum handlers.
#[derive(Clone)]
pub struct AppState {
    /// Active metadata, governance, queue, and audit store.
    pub store: Arc<dyn MetadataStore>,
    /// Explicit CORS origin allow-list (empty = same-origin only; never wildcard `*`).
    pub allowed_origins: Vec<HeaderValue>,
    /// Real-time control-plane broadcast hub backing `GET /api/events/ws`.
    pub events: EventHub,
    /// Maximum simultaneous in-flight `POST /api/auth/login` requests before load shedding.
    pub login_concurrency_limit: usize,
    login_semaphore: Arc<Semaphore>,
    /// Maximum simultaneous in-flight `POST /api/crypto/pqc-challenge` requests before load
    /// shedding.
    pub pqc_challenge_concurrency_limit: usize,
    pqc_challenge_semaphore: Arc<Semaphore>,
    /// End-to-end request timeout enforced on `POST /api/auth/login`.
    pub login_request_timeout: Duration,
    /// End-to-end request timeout enforced on non-WebSocket HTTP routes.
    pub request_timeout: Duration,
    /// Per-instance Argon2id concurrency limiter for authenticated password hashing.
    pub argon2_limiter: Argon2Limiter,
    /// Network SSRF policy enforced by synchronous connection/sink test probes.
    pub probe_policy: ProbePolicy,
    /// Maximum simultaneous in-flight synchronous test probes before returning HTTP 429.
    pub probe_concurrency_limit: usize,
    probe_semaphore: Arc<Semaphore>,
}

impl AppState {
    /// Construct a new [`AppState`] wrapping `store` with strict same-origin CORS (no cross-origin
    /// origins allowed by default) and a fresh [`EventHub`].
    pub fn new(store: Arc<dyn MetadataStore>) -> Self {
        let login_concurrency_limit = default_login_concurrency_limit().max(1);
        let probe_concurrency_limit = DEFAULT_PROBE_MAX_CONCURRENCY;
        Self {
            store,
            allowed_origins: Vec::new(),
            events: EventHub::new(),
            login_concurrency_limit,
            login_semaphore: Arc::new(Semaphore::new(login_concurrency_limit)),
            pqc_challenge_concurrency_limit: DEFAULT_PQC_CHALLENGE_CONCURRENCY_LIMIT,
            pqc_challenge_semaphore: Arc::new(Semaphore::new(
                DEFAULT_PQC_CHALLENGE_CONCURRENCY_LIMIT,
            )),
            login_request_timeout: DEFAULT_LOGIN_REQUEST_TIMEOUT,
            request_timeout: DEFAULT_HTTP_REQUEST_TIMEOUT,
            argon2_limiter: Argon2Limiter::default(),
            probe_policy: ProbePolicy::strict(),
            probe_concurrency_limit,
            probe_semaphore: Arc::new(Semaphore::new(probe_concurrency_limit)),
        }
    }

    /// Override the SSRF network policy applied to synchronous connection/sink test probes.
    #[must_use]
    pub fn with_probe_policy(mut self, policy: ProbePolicy) -> Self {
        self.probe_policy = policy;
        self
    }

    /// Override the maximum number of simultaneous in-flight synchronous test probes allowed
    /// before excess requests are rejected with HTTP 429 (`too_many_requests`).
    #[must_use]
    pub fn with_probe_concurrency_limit(mut self, limit: usize) -> Self {
        let cap = limit.max(1);
        self.probe_concurrency_limit = cap;
        self.probe_semaphore = Arc::new(Semaphore::new(cap));
        self
    }

    /// Access the synchronous test probe concurrency semaphore (for diagnostics and tests).
    #[must_use]
    pub fn probe_semaphore(&self) -> Arc<Semaphore> {
        Arc::clone(&self.probe_semaphore)
    }

    /// Override the maximum number of simultaneous in-flight `POST /api/auth/login` requests
    /// allowed before excess requests are shed with HTTP 429 (`too_many_requests`).
    #[must_use]
    pub fn with_login_concurrency_limit(mut self, limit: usize) -> Self {
        let cap = limit.max(1);
        self.login_concurrency_limit = cap;
        self.login_semaphore = Arc::new(Semaphore::new(cap));
        self
    }

    /// Override the maximum number of simultaneous in-flight `POST /api/crypto/pqc-challenge`
    /// requests allowed before excess requests are shed with HTTP 429 (`too_many_requests`).
    #[must_use]
    pub fn with_pqc_challenge_concurrency_limit(mut self, limit: usize) -> Self {
        let cap = limit.max(1);
        self.pqc_challenge_concurrency_limit = cap;
        self.pqc_challenge_semaphore = Arc::new(Semaphore::new(cap));
        self
    }

    /// Override the end-to-end request timeout enforced on `POST /api/auth/login`.
    #[must_use]
    pub fn with_login_request_timeout(mut self, timeout: Duration) -> Self {
        self.login_request_timeout = timeout;
        self
    }

    /// Override the end-to-end request timeout enforced on non-WebSocket HTTP routes.
    #[must_use]
    pub fn with_request_timeout(mut self, timeout: Duration) -> Self {
        self.request_timeout = timeout;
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
        self.allowed_origins = origins
            .into_iter()
            .filter(|o| {
                let trimmed = o.trim();
                !trimmed.is_empty()
                    && trimmed != "*"
                    && (trimmed.starts_with("http://") || trimmed.starts_with("https://"))
            })
            .filter_map(|o| HeaderValue::from_str(o.trim()).ok())
            .collect();
        self
    }
}

#[allow(clippy::too_many_arguments)]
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
    state.events.publish(RealtimeEventDraft {
        kind,
        actor_id: Some(actor.id()),
        actor_username: actor.profile.username.clone(),
        actor_role: actor.primary_role_label(),
        resource_kind: resource_kind.to_owned(),
        resource_id: resource_id.into(),
        parent_id,
        summary,
        affected_user_ids,
        severity,
    });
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
        .allow_headers([header::AUTHORIZATION, header::CONTENT_TYPE]);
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
        .layer(DefaultBodyLimit::max(LOGIN_MAX_BODY_BYTES))
        .layer(RequestBodyLimitLayer::new(LOGIN_MAX_BODY_BYTES))
        .layer(TimeoutLayer::with_status_code(
            StatusCode::REQUEST_TIMEOUT,
            state.login_request_timeout,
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
        .route("/api/crypto/pqc-keys", get(get_pqc_keys))
        .route("/api/crypto/pqc-keys/rotate", post(rotate_pqc_keys))
        .route("/api/auth/me", get(get_me))
        .route("/api/permissions", get(list_permissions))
        .route("/api/users", get(list_users).post(create_user))
        .route("/api/users/{id}", patch(update_user).delete(delete_user))
        .route("/api/users/{id}/reset-password", post(reset_user_password))
        .route(
            "/api/users/{id}/revoke-sessions",
            post(revoke_user_sessions),
        )
        .route("/api/roles", get(list_roles).post(create_role))
        .route("/api/roles/{id}", patch(update_role).delete(delete_role))
        .route(
            "/api/connections",
            get(list_connections).post(create_connection),
        )
        .route("/api/connections/test", post(test_connection_draft))
        .route(
            "/api/connections/{id}",
            patch(update_connection).delete(delete_connection),
        )
        .route("/api/connections/{id}/test", post(test_connection_by_id))
        .route("/api/sinks", get(list_sinks).post(create_sink))
        .route("/api/sinks/test", post(test_sink_draft))
        .route("/api/sinks/{id}", patch(update_sink).delete(delete_sink))
        .route("/api/sinks/{id}/test", post(test_sink_by_id))
        .route("/api/connections/{id}/snapshots", get(list_snapshots))
        .route(
            "/api/connections/{id}/discover",
            post(enqueue_discovery_job),
        )
        .route(
            "/api/connections/{id}/discovery-jobs",
            get(list_discovery_jobs),
        )
        .route("/api/snapshots/{id}/catalog", get(get_catalog))
        .route("/api/catalog/docs", put(upsert_doc))
        .route(
            "/api/snapshots/{id}/classifications",
            get(list_classifications),
        )
        .route(
            "/api/classifications/{id}/review",
            post(review_classification),
        )
        .route("/api/samples/{id}/unmask", post(unmask_sample))
        .route("/api/policies", get(list_policies).post(create_policy))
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
        .route("/api/pipelines", get(list_pipelines).post(create_pipeline))
        .route("/api/pipelines/{id}/dry-run", post(dry_run_pipeline))
        .route("/api/pipelines/{id}/runs", post(start_run))
        .route("/api/runs", get(list_runs))
        .route("/api/runs/{id}", get(get_run))
        .route("/api/runs/{id}/commit", post(commit_run))
        .route("/api/runs/{id}/abort", post(abort_run))
        .route(
            "/api/runs/{id}/compliance-report",
            get(get_compliance_report),
        )
        .route("/api/runs/{id}/lineage", get(get_run_lineage))
        .route("/api/worker/lease", post(lease_partition))
        .route(
            "/api/worker/partitions/{id}/heartbeat",
            post(heartbeat_partition),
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
            post(complete_discovery_job),
        )
        .route(
            "/api/worker/discovery/{job_id}/fail",
            post(fail_discovery_job),
        )
        .route("/api/keys", get(list_keys).post(create_key))
        .route("/api/keys/{id}/rotate", post(rotate_key))
        .route("/api/lake/{sink}/duckdb.sql", get(get_lake_duckdb_views))
        .route("/api/audit", get(list_audit))
        .route("/api/audit/verify", get(verify_audit))
        .layer(TimeoutLayer::with_status_code(
            StatusCode::REQUEST_TIMEOUT,
            state.request_timeout,
        ));

    Router::new()
        .merge(login_route)
        .merge(pqc_challenge_route)
        .merge(http_routes)
        .merge(ws_routes)
        .layer(cors)
        .layer(TraceLayer::new_for_http())
        .with_state(state)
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

async fn healthz() -> Json<HealthResponse> {
    Json(HealthResponse {
        status: "ok".to_owned(),
        version: env!("CARGO_PKG_VERSION").to_owned(),
    })
}

async fn get_openapi() -> Json<serde_json::Value> {
    Json(build_openapi_spec())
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

async fn login(
    State(state): State<AppState>,
    ApiJson(req): ApiJson<LoginRequest>,
) -> Result<Json<LoginResponse>> {
    let Ok(_permit) = Arc::clone(&state.login_semaphore).try_acquire_owned() else {
        return Err(ServerError::TooManyRequests(
            "login concurrency limit exceeded; retry shortly".to_owned(),
        ));
    };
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
    let expires_at = Timestamp::now() + SignedDuration::from_hours(SESSION_TTL_HOURS);
    let token = state
        .store
        .mint_pqc_session_token(authenticated.id, "session", expires_at)
        .await?;

    let user = state.store.get_user(authenticated.id).await?;
    let primary_role = AuthUser {
        profile: user.clone(),
    }
    .primary_role_label();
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

async fn get_me(user: AuthUser) -> Json<UserProfile> {
    Json(user.profile)
}

async fn list_permissions(_user: AuthUser) -> Json<Vec<PermissionInfo>> {
    Json(Permission::ALL.into_iter().map(Permission::info).collect())
}

async fn list_users(
    user: AuthUser,
    State(state): State<AppState>,
) -> Result<Json<Vec<UserProfile>>> {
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

async fn list_roles(
    user: AuthUser,
    State(state): State<AppState>,
) -> Result<Json<Vec<RoleRecord>>> {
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
        match state.store.list_users().await {
            Ok(users) => Some(
                users
                    .into_iter()
                    .filter(|u| u.roles.iter().any(|r| r == &updated.name))
                    .map(|u| u.id)
                    .collect(),
            ),
            Err(err) => {
                tracing::warn!(
                    role_id = %updated.id,
                    error = %err,
                    "failed to list users after role update; falling back to broadcast revalidation"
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

async fn list_connections(
    user: AuthUser,
    State(state): State<AppState>,
) -> Result<Json<Vec<Connection>>> {
    user.require_permission(Permission::CatalogRead)?;
    Ok(Json(state.store.list_connections().await?))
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

async fn test_connection_draft(
    user: AuthUser,
    State(state): State<AppState>,
    ApiJson(req): ApiJson<TestConnectionRequest>,
) -> Result<Json<ConnectionTestResponse>> {
    user.require_permission(Permission::ConnectionsManage)?;
    let _permit = state
        .probe_semaphore
        .clone()
        .try_acquire_owned()
        .map_err(|_| {
            ServerError::TooManyRequests(
                "synchronous test probe concurrency limit reached; retry shortly".to_owned(),
            )
        })?;
    Ok(Json(
        probe_connection_with_policy(state.store.as_ref(), &req, state.probe_policy).await,
    ))
}

async fn test_connection_by_id(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(connection_id): ApiPath<Uuid>,
) -> Result<Json<ConnectionTestResponse>> {
    user.require_permission(Permission::ConnectionsManage)?;
    let _permit = state
        .probe_semaphore
        .clone()
        .try_acquire_owned()
        .map_err(|_| {
            ServerError::TooManyRequests(
                "synchronous test probe concurrency limit reached; retry shortly".to_owned(),
            )
        })?;
    let conn = state.store.get_connection(connection_id).await?;
    let req = TestConnectionRequest {
        name: Some(conn.name),
        kind: conn.kind,
        config: conn.config,
        secret_id: conn.secret_id,
    };
    Ok(Json(
        probe_connection_with_policy(state.store.as_ref(), &req, state.probe_policy).await,
    ))
}

async fn list_sinks(
    user: AuthUser,
    State(state): State<AppState>,
) -> Result<Json<Vec<SinkRecord>>> {
    user.require_permission(Permission::CatalogRead)?;
    Ok(Json(state.store.list_sinks().await?))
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

async fn test_sink_draft(
    user: AuthUser,
    State(state): State<AppState>,
    ApiJson(req): ApiJson<TestSinkRequest>,
) -> Result<Json<ConnectionTestResponse>> {
    user.require_permission(Permission::ConnectionsManage)?;
    let _permit = state
        .probe_semaphore
        .clone()
        .try_acquire_owned()
        .map_err(|_| {
            ServerError::TooManyRequests(
                "synchronous test probe concurrency limit reached; retry shortly".to_owned(),
            )
        })?;
    Ok(Json(
        probe_sink_with_policy(state.store.as_ref(), &req, state.probe_policy).await,
    ))
}

async fn test_sink_by_id(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(sink_id): ApiPath<Uuid>,
) -> Result<Json<ConnectionTestResponse>> {
    user.require_permission(Permission::ConnectionsManage)?;
    let _permit = state
        .probe_semaphore
        .clone()
        .try_acquire_owned()
        .map_err(|_| {
            ServerError::TooManyRequests(
                "synchronous test probe concurrency limit reached; retry shortly".to_owned(),
            )
        })?;
    let sink = state.store.get_sink(sink_id).await?;
    let req = TestSinkRequest {
        name: Some(sink.name),
        kind: sink.kind,
        object_store_url: sink.object_store_url,
        config: sink.config,
        secret_id: sink.secret_id,
    };
    Ok(Json(
        probe_sink_with_policy(state.store.as_ref(), &req, state.probe_policy).await,
    ))
}

async fn list_snapshots(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(connection_id): ApiPath<Uuid>,
) -> Result<Json<Vec<SourceSnapshot>>> {
    user.require_permission(Permission::CatalogRead)?;
    Ok(Json(state.store.list_snapshots(connection_id).await?))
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
    Ok((StatusCode::ACCEPTED, Json(job)))
}

async fn list_discovery_jobs(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(connection_id): ApiPath<Uuid>,
) -> Result<Json<Vec<DiscoveryJob>>> {
    user.require_permission(Permission::CatalogRead)?;
    Ok(Json(state.store.list_discovery_jobs(connection_id).await?))
}

async fn get_catalog(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(snapshot_id): ApiPath<Uuid>,
) -> Result<Json<CatalogResponse>> {
    user.require_permission(Permission::CatalogRead)?;
    Ok(Json(state.store.get_catalog(snapshot_id).await?))
}

async fn upsert_doc(
    user: AuthUser,
    State(state): State<AppState>,
    ApiJson(req): ApiJson<UpsertDocRequest>,
) -> Result<Json<DocEntry>> {
    user.require_permission(Permission::DocsWrite)?;
    let saved = state.store.upsert_doc(&user, req).await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::CatalogDocUpdated,
        "doc",
        saved.id.to_string(),
        Some(saved.object_ref.clone()),
        format!(
            "{} updated {:?} documentation for {}",
            user.profile.username, saved.object_kind, saved.object_ref
        ),
        None,
        EventSeverity::Info,
    );
    Ok(Json(saved))
}

async fn list_classifications(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(snapshot_id): ApiPath<Uuid>,
) -> Result<Json<Vec<ClassificationSuggestion>>> {
    user.require_permission(Permission::CatalogRead)?;
    // Viewers cannot see sample values (docs/plan/01-goals.md).
    let include_masked_samples = user.has_permission(Permission::SamplesViewMasked);
    Ok(Json(
        state
            .store
            .list_classifications(snapshot_id, include_masked_samples)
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
    emit_event(
        &state,
        &user,
        RealtimeEventKind::ClassificationReviewed,
        "classification",
        reviewed.id.to_string(),
        Some(reviewed.column_id.to_string()),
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

async fn unmask_sample(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(sample_id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<UnmaskSampleRequest>,
) -> Result<Json<UnmaskSampleResponse>> {
    // Strictly requires `samples:unmask` (Approver by default, never Viewer/Steward/Operator/Admin).
    user.require_permission(Permission::SamplesUnmask)?;
    let resp = state.store.unmask_sample(&user, sample_id, req).await?;
    // SECURITY: NEVER include any sample values in real-time events — metadata only!
    emit_event(
        &state,
        &user,
        RealtimeEventKind::SampleUnmasked,
        "sample",
        sample_id.to_string(),
        None,
        format!(
            "{} performed an audited sample unmask",
            user.profile.username
        ),
        None,
        EventSeverity::Warning,
    );
    Ok(Json(resp))
}

async fn list_policies(user: AuthUser, State(state): State<AppState>) -> Result<Json<Vec<Policy>>> {
    user.require_permission(Permission::CatalogRead)?;
    Ok(Json(state.store.list_policies().await?))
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

#[derive(Debug, Deserialize)]
struct ListPolicyVersionsQuery {
    state: Option<PolicyVersionState>,
}

async fn list_policy_versions(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(policy_id): ApiPath<Uuid>,
    ApiQuery(query): ApiQuery<ListPolicyVersionsQuery>,
) -> Result<Json<Vec<PolicyVersion>>> {
    user.require_permission(Permission::CatalogRead)?;
    Ok(Json(
        state
            .store
            .list_policy_versions(policy_id, query.state)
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
        state.store.export_policy(policy_id, query.version).await?,
    ))
}

async fn list_pipelines(
    user: AuthUser,
    State(state): State<AppState>,
) -> Result<Json<Vec<Pipeline>>> {
    user.require_permission(Permission::CatalogRead)?;
    Ok(Json(state.store.list_pipelines().await?))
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

async fn dry_run_pipeline(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(pipeline_id): ApiPath<Uuid>,
) -> Result<Json<DryRunResponse>> {
    user.require_permission(Permission::PipelinesDryRun)?;
    Ok(Json(state.store.dry_run_pipeline(pipeline_id).await?))
}

async fn start_run(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(pipeline_id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<StartRunRequest>,
) -> Result<(StatusCode, Json<Run>)> {
    user.require_permission(Permission::RunsExecute)?;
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

#[derive(Debug, Deserialize)]
struct RunListQuery {
    pipeline_id: Option<Uuid>,
    status: Option<RunStatus>,
    limit: Option<usize>,
    offset: Option<usize>,
}

async fn list_runs(
    user: AuthUser,
    State(state): State<AppState>,
    ApiQuery(query): ApiQuery<RunListQuery>,
) -> Result<Json<Vec<Run>>> {
    user.require_permission(Permission::CatalogRead)?;
    Ok(Json(
        state
            .store
            .list_runs(RunListParams {
                pipeline_id: query.pipeline_id,
                status: query.status,
                limit: query.limit,
                offset: query.offset,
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
    Ok(Json(state.store.get_run(run_id).await?))
}

async fn commit_run(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(run_id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<CommitRunRequest>,
) -> Result<Json<Run>> {
    user.require_permission(Permission::RunsExecute)?;
    let run = state.store.commit_run(&user, run_id, req).await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::RunCommitted,
        "run",
        run.id.to_string(),
        Some(run.pipeline_id.to_string()),
        format!(
            "{} committed run {} ({} rows)",
            user.profile.username,
            &run.id.to_string()[..8],
            run.rows_out
        ),
        None,
        EventSeverity::Success,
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
        Some(run.pipeline_id.to_string()),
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

async fn get_compliance_report(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(run_id): ApiPath<Uuid>,
) -> Result<Json<ComplianceReport>> {
    user.require_permission(Permission::CatalogRead)?;
    Ok(Json(state.store.get_compliance_report(run_id).await?))
}

async fn get_run_lineage(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(run_id): ApiPath<Uuid>,
) -> Result<Json<Vec<LineageEdge>>> {
    user.require_permission(Permission::CatalogRead)?;
    Ok(Json(state.store.get_lineage(run_id).await?))
}

async fn lease_partition(
    user: AuthUser,
    State(state): State<AppState>,
    ApiJson(req): ApiJson<LeasePartitionRequest>,
) -> Result<Json<LeasePartitionResponse>> {
    user.require_permission(Permission::RunsExecute)?;
    let partition = state
        .store
        .lease_next_partition(req, Timestamp::now())
        .await?;
    if let Some(ref leased) = partition {
        emit_event(
            &state,
            &user,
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
    user.require_permission(Permission::RunsExecute)?;
    Ok(Json(
        state
            .store
            .heartbeat_partition(partition_row_id, req, Timestamp::now())
            .await?,
    ))
}

async fn complete_partition(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(partition_row_id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<CompletePartitionRequest>,
) -> Result<Json<RunPartition>> {
    user.require_permission(Permission::RunsExecute)?;
    let partition = state
        .store
        .complete_partition(partition_row_id, req)
        .await?;
    emit_event(
        &state,
        &user,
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
    user.require_permission(Permission::RunsExecute)?;
    let partition = state.store.fail_partition(partition_row_id, req).await?;
    emit_event(
        &state,
        &user,
        RealtimeEventKind::RunUpdated,
        "run",
        partition.run_id.to_string(),
        Some(partition.id.to_string()),
        format!(
            "Partition {} failed for run {}",
            partition.partition_id,
            &partition.run_id.to_string()[..8]
        ),
        None,
        EventSeverity::Warning,
    );
    Ok(Json(partition))
}

async fn lease_discovery_job(
    user: AuthUser,
    State(state): State<AppState>,
    ApiJson(req): ApiJson<LeaseDiscoveryJobRequest>,
) -> Result<Json<LeaseDiscoveryJobResponse>> {
    user.require_permission(Permission::RunsExecute)?;
    let lease = state
        .store
        .lease_next_discovery_job(req, Timestamp::now())
        .await?;
    Ok(Json(LeaseDiscoveryJobResponse { lease }))
}

async fn heartbeat_discovery_job(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(job_id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<HeartbeatDiscoveryJobRequest>,
) -> Result<Json<DiscoveryJob>> {
    user.require_permission(Permission::RunsExecute)?;
    Ok(Json(
        state
            .store
            .heartbeat_discovery_job(job_id, req, Timestamp::now())
            .await?,
    ))
}

async fn complete_discovery_job(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(job_id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<CompleteDiscoveryJobRequest>,
) -> Result<Json<CompleteDiscoveryJobResponse>> {
    user.require_permission(Permission::RunsExecute)?;
    let completed = state
        .store
        .complete_discovery_job(&user, job_id, req)
        .await?;
    emit_event(
        &state,
        &user,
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
    Ok(Json(completed))
}

async fn fail_discovery_job(
    user: AuthUser,
    State(state): State<AppState>,
    ApiPath(job_id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<FailDiscoveryJobRequest>,
) -> Result<Json<DiscoveryJob>> {
    user.require_permission(Permission::RunsExecute)?;
    let job = state.store.fail_discovery_job(&user, job_id, req).await?;
    Ok(Json(job))
}

async fn list_keys(user: AuthUser, State(state): State<AppState>) -> Result<Json<Vec<SecretRef>>> {
    user.require_permission(Permission::KeysRead)?;
    Ok(Json(state.store.list_secrets().await?))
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
    let sql = state.store.render_duckdb_views(&sink_ref).await?;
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
}

async fn list_audit(
    user: AuthUser,
    State(state): State<AppState>,
    ApiQuery(query): ApiQuery<AuditListQuery>,
) -> Result<Json<AuditListResponse>> {
    user.require_permission(Permission::AuditRead)?;
    Ok(Json(
        state
            .store
            .list_audit(AuditListParams {
                limit: query.limit,
                offset: query.offset,
            })
            .await?,
    ))
}

async fn verify_audit(
    user: AuthUser,
    State(state): State<AppState>,
) -> Result<Json<AuditVerifyResponse>> {
    user.require_permission(Permission::AuditRead)?;
    Ok(Json(state.store.verify_audit_log().await?))
}
