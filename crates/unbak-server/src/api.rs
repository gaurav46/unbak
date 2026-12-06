//! Axum HTTP router and per-endpoint RBAC handlers for `unbak-server`.

use std::sync::Arc;

use axum::extract::{Path, Query, State};
use axum::http::{HeaderValue, Method, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use jiff::{SignedDuration, Timestamp};
use serde::Deserialize;
use serde_json::json;
use tower_http::cors::{AllowOrigin, CorsLayer};
use tower_http::trace::TraceLayer;
use uuid::Uuid;

use crate::audit::AuditEvent;
use crate::auth::{AuthUser, generate_bearer_token, hash_bearer_token, secret_string};
use crate::error::Result;
use crate::models::{
    AbortRunRequest, ApprovalDecisionRequest, AuditListResponse, CatalogResponse,
    ClassificationRecord, ClassificationSuggestion, CommitRunRequest, CompletePartitionRequest,
    ComplianceReport, Connection, CreateConnectionRequest, CreatePipelineRequest,
    CreatePolicyRequest, CreatePolicyVersionRequest, CreateSecretRequest, CreateSinkRequest,
    DocEntry, DryRunResponse, FailPartitionRequest, HealthResponse, HeartbeatRequest,
    LeasePartitionRequest, LeasePartitionResponse, LineageEdge, LoginRequest, LoginResponse,
    Pipeline, Policy, PolicyDecisionResponse, PolicyExport, PolicyVersion,
    ReviewClassificationRequest, Role, RotateSecretRequest, Run, RunPartition, SecretRef,
    SinkRecord, SourceSnapshot, StartRunRequest, UnmaskSampleRequest, UnmaskSampleResponse,
    UpsertDocRequest, UserProfile,
};
use crate::openapi::build_openapi_spec;
use crate::store::MetadataStore;

const SESSION_TTL_HOURS: i64 = 12;

/// Shared application state injected into Axum handlers.
#[derive(Clone)]
pub struct AppState {
    /// Active metadata, governance, queue, and audit store.
    pub store: Arc<dyn MetadataStore>,
    /// Explicit CORS origin allow-list (empty = same-origin only; never wildcard `*`).
    pub allowed_origins: Vec<HeaderValue>,
}

impl AppState {
    /// Construct a new [`AppState`] wrapping `store` with strict same-origin CORS (no cross-origin
    /// origins allowed by default).
    pub fn new(store: Arc<dyn MetadataStore>) -> Self {
        Self {
            store,
            allowed_origins: Vec::new(),
        }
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

fn build_cors_layer(allowed_origins: &[HeaderValue]) -> CorsLayer {
    let base = CorsLayer::new()
        .allow_methods([Method::GET, Method::POST, Method::PUT, Method::OPTIONS])
        .allow_headers([header::AUTHORIZATION, header::CONTENT_TYPE]);
    if allowed_origins.is_empty() {
        base
    } else {
        base.allow_origin(AllowOrigin::list(allowed_origins.to_vec()))
    }
}

/// Build the complete Axum [`Router`] with all control-plane endpoints, RBAC enforcement,
/// explicit-origin CORS middleware, and structured tracing.
pub fn build_router(state: AppState) -> Router {
    let cors = build_cors_layer(&state.allowed_origins);
    Router::new()
        .route("/healthz", get(healthz))
        .route("/api/openapi.json", get(get_openapi))
        .route("/api/auth/login", post(login))
        .route("/api/auth/me", get(get_me))
        .route(
            "/api/connections",
            get(list_connections).post(create_connection),
        )
        .route("/api/sinks", get(list_sinks).post(create_sink))
        .route("/api/connections/{id}/snapshots", get(list_snapshots))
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
        .route("/api/policies/{id}/versions", post(create_policy_version))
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
        .route("/api/keys", get(list_keys).post(create_key))
        .route("/api/keys/{id}/rotate", post(rotate_key))
        .route("/api/lake/{sink}/duckdb.sql", get(get_lake_duckdb_views))
        .route("/api/audit", get(list_audit))
        .layer(cors)
        .layer(TraceLayer::new_for_http())
        .with_state(state)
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

async fn login(
    State(state): State<AppState>,
    Json(req): Json<LoginRequest>,
) -> Result<Json<LoginResponse>> {
    let password = secret_string(req.password);
    let user = state
        .store
        .authenticate_password(&req.username, password)
        .await?;
    let token = generate_bearer_token()?;
    let token_hash = hash_bearer_token(&token);
    let expires_at = Timestamp::now() + SignedDuration::from_hours(SESSION_TTL_HOURS);
    state
        .store
        .store_token(user.id, "session", token_hash, expires_at)
        .await?;

    let primary_role = AuthUser {
        profile: user.clone(),
    }
    .primary_role_label()
    .to_owned();
    state
        .store
        .append_audit(AuditEvent {
            actor_id: Some(user.id),
            actor_role: primary_role,
            action: "auth.login".to_owned(),
            resource_kind: "user".to_owned(),
            resource_id: user.id.to_string(),
            metadata: json!({"username": user.username}),
        })
        .await?;

    Ok(Json(LoginResponse {
        access_token: token.expose_secret().as_str().to_owned(),
        token_type: "Bearer".to_owned(),
        expires_at,
        user,
    }))
}

async fn get_me(user: AuthUser) -> Json<UserProfile> {
    Json(user.profile)
}

async fn list_connections(
    _user: AuthUser,
    State(state): State<AppState>,
) -> Result<Json<Vec<Connection>>> {
    Ok(Json(state.store.list_connections().await?))
}

async fn create_connection(
    user: AuthUser,
    State(state): State<AppState>,
    Json(req): Json<CreateConnectionRequest>,
) -> Result<(StatusCode, Json<Connection>)> {
    user.require_any_role(&[Role::Operator, Role::Admin])?;
    let created = state.store.create_connection(&user, req).await?;
    Ok((StatusCode::CREATED, Json(created)))
}

async fn list_sinks(
    _user: AuthUser,
    State(state): State<AppState>,
) -> Result<Json<Vec<SinkRecord>>> {
    Ok(Json(state.store.list_sinks().await?))
}

async fn create_sink(
    user: AuthUser,
    State(state): State<AppState>,
    Json(req): Json<CreateSinkRequest>,
) -> Result<(StatusCode, Json<SinkRecord>)> {
    user.require_any_role(&[Role::Operator, Role::Admin])?;
    let created = state.store.create_sink(&user, req).await?;
    Ok((StatusCode::CREATED, Json(created)))
}

async fn list_snapshots(
    _user: AuthUser,
    State(state): State<AppState>,
    Path(connection_id): Path<Uuid>,
) -> Result<Json<Vec<SourceSnapshot>>> {
    Ok(Json(state.store.list_snapshots(connection_id).await?))
}

async fn get_catalog(
    _user: AuthUser,
    State(state): State<AppState>,
    Path(snapshot_id): Path<Uuid>,
) -> Result<Json<CatalogResponse>> {
    Ok(Json(state.store.get_catalog(snapshot_id).await?))
}

async fn upsert_doc(
    user: AuthUser,
    State(state): State<AppState>,
    Json(req): Json<UpsertDocRequest>,
) -> Result<Json<DocEntry>> {
    user.require_any_role(&[Role::DataSteward, Role::Admin])?;
    Ok(Json(state.store.upsert_doc(&user, req).await?))
}

async fn list_classifications(
    user: AuthUser,
    State(state): State<AppState>,
    Path(snapshot_id): Path<Uuid>,
) -> Result<Json<Vec<ClassificationSuggestion>>> {
    // Viewers cannot see sample values (docs/plan/01-goals.md).
    let include_masked_samples =
        user.has_any_role(&[Role::DataSteward, Role::Approver, Role::Admin]);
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
    Path(suggestion_id): Path<Uuid>,
    Json(req): Json<ReviewClassificationRequest>,
) -> Result<Json<ClassificationRecord>> {
    user.require_any_role(&[Role::DataSteward, Role::Approver, Role::Admin])?;
    Ok(Json(
        state
            .store
            .review_classification(&user, suggestion_id, req)
            .await?,
    ))
}

async fn unmask_sample(
    user: AuthUser,
    State(state): State<AppState>,
    Path(sample_id): Path<Uuid>,
    Json(req): Json<UnmaskSampleRequest>,
) -> Result<Json<UnmaskSampleResponse>> {
    // Strictly Approver-only! Not even Viewer, DataSteward, Operator, or Admin without Approver.
    user.require_any_role(&[Role::Approver])?;
    Ok(Json(
        state.store.unmask_sample(&user, sample_id, req).await?,
    ))
}

async fn list_policies(
    _user: AuthUser,
    State(state): State<AppState>,
) -> Result<Json<Vec<Policy>>> {
    Ok(Json(state.store.list_policies().await?))
}

async fn create_policy(
    user: AuthUser,
    State(state): State<AppState>,
    Json(req): Json<CreatePolicyRequest>,
) -> Result<(StatusCode, Json<Policy>)> {
    user.require_any_role(&[Role::DataSteward, Role::Admin])?;
    let created = state.store.create_policy(&user, req).await?;
    Ok((StatusCode::CREATED, Json(created)))
}

async fn create_policy_version(
    user: AuthUser,
    State(state): State<AppState>,
    Path(policy_id): Path<Uuid>,
    Json(req): Json<CreatePolicyVersionRequest>,
) -> Result<(StatusCode, Json<PolicyVersion>)> {
    user.require_any_role(&[Role::DataSteward, Role::Admin])?;
    let created = state
        .store
        .create_policy_version(&user, policy_id, req)
        .await?;
    Ok((StatusCode::CREATED, Json(created)))
}

async fn submit_policy_version(
    user: AuthUser,
    State(state): State<AppState>,
    Path((policy_id, version)): Path<(Uuid, u32)>,
) -> Result<Json<PolicyVersion>> {
    user.require_any_role(&[Role::DataSteward, Role::Admin])?;
    Ok(Json(
        state
            .store
            .submit_policy_version(&user, policy_id, version)
            .await?,
    ))
}

async fn approve_policy_version(
    user: AuthUser,
    State(state): State<AppState>,
    Path((policy_id, version)): Path<(Uuid, u32)>,
    Json(req): Json<ApprovalDecisionRequest>,
) -> Result<Json<PolicyDecisionResponse>> {
    user.require_any_role(&[Role::Approver])?;
    Ok(Json(
        state
            .store
            .approve_policy_version(&user, policy_id, version, req)
            .await?,
    ))
}

async fn reject_policy_version(
    user: AuthUser,
    State(state): State<AppState>,
    Path((policy_id, version)): Path<(Uuid, u32)>,
    Json(req): Json<ApprovalDecisionRequest>,
) -> Result<Json<PolicyDecisionResponse>> {
    user.require_any_role(&[Role::Approver])?;
    Ok(Json(
        state
            .store
            .reject_policy_version(&user, policy_id, version, req)
            .await?,
    ))
}

#[derive(Debug, Deserialize)]
struct ExportPolicyQuery {
    version: Option<u32>,
}

async fn export_policy(
    _user: AuthUser,
    State(state): State<AppState>,
    Path(policy_id): Path<Uuid>,
    Query(query): Query<ExportPolicyQuery>,
) -> Result<Json<PolicyExport>> {
    Ok(Json(
        state.store.export_policy(policy_id, query.version).await?,
    ))
}

async fn list_pipelines(
    _user: AuthUser,
    State(state): State<AppState>,
) -> Result<Json<Vec<Pipeline>>> {
    Ok(Json(state.store.list_pipelines().await?))
}

async fn create_pipeline(
    user: AuthUser,
    State(state): State<AppState>,
    Json(req): Json<CreatePipelineRequest>,
) -> Result<(StatusCode, Json<Pipeline>)> {
    user.require_any_role(&[Role::Operator, Role::Admin])?;
    let created = state.store.create_pipeline(&user, req).await?;
    Ok((StatusCode::CREATED, Json(created)))
}

async fn dry_run_pipeline(
    user: AuthUser,
    State(state): State<AppState>,
    Path(pipeline_id): Path<Uuid>,
) -> Result<Json<DryRunResponse>> {
    user.require_any_role(&[Role::DataSteward, Role::Operator, Role::Admin])?;
    Ok(Json(state.store.dry_run_pipeline(pipeline_id).await?))
}

async fn start_run(
    user: AuthUser,
    State(state): State<AppState>,
    Path(pipeline_id): Path<Uuid>,
    Json(req): Json<StartRunRequest>,
) -> Result<(StatusCode, Json<Run>)> {
    user.require_any_role(&[Role::Operator, Role::Admin])?;
    let run = state.store.start_run(&user, pipeline_id, req).await?;
    Ok((StatusCode::CREATED, Json(run)))
}

async fn get_run(
    _user: AuthUser,
    State(state): State<AppState>,
    Path(run_id): Path<Uuid>,
) -> Result<Json<Run>> {
    Ok(Json(state.store.get_run(run_id).await?))
}

async fn commit_run(
    user: AuthUser,
    State(state): State<AppState>,
    Path(run_id): Path<Uuid>,
    Json(req): Json<CommitRunRequest>,
) -> Result<Json<Run>> {
    user.require_any_role(&[Role::Operator, Role::Admin])?;
    Ok(Json(state.store.commit_run(&user, run_id, req).await?))
}

async fn abort_run(
    user: AuthUser,
    State(state): State<AppState>,
    Path(run_id): Path<Uuid>,
    Json(req): Json<AbortRunRequest>,
) -> Result<Json<Run>> {
    user.require_any_role(&[Role::Operator, Role::Admin])?;
    Ok(Json(state.store.abort_run(&user, run_id, req).await?))
}

async fn get_compliance_report(
    _user: AuthUser,
    State(state): State<AppState>,
    Path(run_id): Path<Uuid>,
) -> Result<Json<ComplianceReport>> {
    Ok(Json(state.store.get_compliance_report(run_id).await?))
}

async fn get_run_lineage(
    _user: AuthUser,
    State(state): State<AppState>,
    Path(run_id): Path<Uuid>,
) -> Result<Json<Vec<LineageEdge>>> {
    Ok(Json(state.store.get_lineage(run_id).await?))
}

async fn lease_partition(
    user: AuthUser,
    State(state): State<AppState>,
    Json(req): Json<LeasePartitionRequest>,
) -> Result<Json<LeasePartitionResponse>> {
    user.require_any_role(&[Role::Operator, Role::Admin])?;
    let partition = state
        .store
        .lease_next_partition(req, Timestamp::now())
        .await?;
    Ok(Json(LeasePartitionResponse { partition }))
}

async fn heartbeat_partition(
    user: AuthUser,
    State(state): State<AppState>,
    Path(partition_row_id): Path<Uuid>,
    Json(req): Json<HeartbeatRequest>,
) -> Result<Json<RunPartition>> {
    user.require_any_role(&[Role::Operator, Role::Admin])?;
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
    Path(partition_row_id): Path<Uuid>,
    Json(req): Json<CompletePartitionRequest>,
) -> Result<Json<RunPartition>> {
    user.require_any_role(&[Role::Operator, Role::Admin])?;
    Ok(Json(
        state
            .store
            .complete_partition(partition_row_id, req)
            .await?,
    ))
}

async fn fail_partition(
    user: AuthUser,
    State(state): State<AppState>,
    Path(partition_row_id): Path<Uuid>,
    Json(req): Json<FailPartitionRequest>,
) -> Result<Json<RunPartition>> {
    user.require_any_role(&[Role::Operator, Role::Admin])?;
    Ok(Json(
        state.store.fail_partition(partition_row_id, req).await?,
    ))
}

async fn list_keys(user: AuthUser, State(state): State<AppState>) -> Result<Json<Vec<SecretRef>>> {
    user.require_any_role(&[Role::Admin, Role::Approver])?;
    Ok(Json(state.store.list_secrets().await?))
}

async fn create_key(
    user: AuthUser,
    State(state): State<AppState>,
    Json(req): Json<CreateSecretRequest>,
) -> Result<(StatusCode, Json<SecretRef>)> {
    user.require_any_role(&[Role::Admin])?;
    let created = state.store.create_secret(&user, req).await?;
    Ok((StatusCode::CREATED, Json(created)))
}

async fn rotate_key(
    user: AuthUser,
    State(state): State<AppState>,
    Path(secret_id): Path<Uuid>,
    Json(req): Json<RotateSecretRequest>,
) -> Result<Json<SecretRef>> {
    // Strictly Admin-only to preserve separation of duties between Approvers and Key Admins.
    user.require_any_role(&[Role::Admin])?;
    Ok(Json(
        state.store.rotate_secret(&user, secret_id, req).await?,
    ))
}

async fn get_lake_duckdb_views(
    _user: AuthUser,
    State(state): State<AppState>,
    Path(sink_ref): Path<String>,
) -> Result<Response> {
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

async fn list_audit(
    user: AuthUser,
    State(state): State<AppState>,
) -> Result<Json<AuditListResponse>> {
    user.require_any_role(&[Role::Admin, Role::Approver])?;
    Ok(Json(state.store.list_audit().await?))
}
