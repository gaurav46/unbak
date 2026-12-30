//! Native SCIM 2.0 Users and Groups provisioning endpoints (RFC 7643 & RFC 7644).
//!
//! Exposes discovery routes (`/scim/v2/ServiceProviderConfig`, `/scim/v2/ResourceTypes`,
//! `/scim/v2/Schemas`), `/scim/v2/Users`, and `/scim/v2/Groups` authenticated exclusively with
//! SHA-256 hashed SCIM bearer tokens (`scim_live_*`) that never grant access to `/api/*`
//! control-plane routes.

use axum::Router;
use axum::body::Bytes;
use axum::extract::{FromRequest, FromRequestParts, Path, Query, Request, State};
use axum::http::header::{AUTHORIZATION, CONTENT_TYPE};
use axum::http::request::Parts;
use axum::http::{HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::api::AppState;
use crate::auth::{hash_bearer_token, secret_string};
use crate::error::ServerError;
use crate::events::{EventSeverity, RealtimeEventDraft, RealtimeEventKind};
use crate::models::{
    ScimGroupPatchInput, ScimGroupRecord, ScimGroupWriteInput, ScimTokenAuth, ScimUserCreateInput,
    ScimUserPatchInput, ScimUserRecord,
};

/// RFC 7644 SCIM JSON media type.
pub const SCIM_CONTENT_TYPE: &str = "application/scim+json";

const SCHEMA_USER: &str = "urn:ietf:params:scim:schemas:core:2.0:User";
const SCHEMA_GROUP: &str = "urn:ietf:params:scim:schemas:core:2.0:Group";
const SCHEMA_LIST_RESPONSE: &str = "urn:ietf:params:scim:api:messages:2.0:ListResponse";
const SCHEMA_PATCH_OP: &str = "urn:ietf:params:scim:api:messages:2.0:PatchOp";
const SCHEMA_ERROR: &str = "urn:ietf:params:scim:api:messages:2.0:Error";
const SCHEMA_SERVICE_PROVIDER_CONFIG: &str =
    "urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig";
const SCHEMA_RESOURCE_TYPE: &str = "urn:ietf:params:scim:schemas:core:2.0:ResourceType";
const SCHEMA_SCHEMA: &str = "urn:ietf:params:scim:schemas:core:2.0:Schema";

const DEFAULT_PAGE_COUNT: usize = 100;
const MAX_PAGE_COUNT: usize = 500;
const MAX_FILTER_LEN: usize = 2048;
const MAX_FILTER_CLAUSES: usize = 16;
const MAX_PATCH_OPERATIONS: usize = 200;
const MAX_GROUP_MEMBERS: usize = 10_000;

/// Authenticated SCIM 2.0 identity provider client extracted from `Authorization: Bearer <token>`.
///
/// Accepts only active, non-revoked SCIM bearer tokens persisted in `scim_tokens`. User session
/// tokens (`unbak_pqt_*`) and personal API tokens are rejected with HTTP 401.
#[derive(Debug, Clone)]
pub struct ScimCaller(pub ScimTokenAuth);

impl FromRequestParts<AppState> for ScimCaller {
    type Rejection = ScimError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &AppState,
    ) -> std::result::Result<Self, Self::Rejection> {
        let header = parts
            .headers
            .get(AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .ok_or_else(|| {
                ScimError::new(
                    StatusCode::UNAUTHORIZED,
                    None,
                    "missing Authorization Bearer header",
                )
            })?;

        let (scheme, raw_token) = header.split_once(' ').ok_or_else(|| {
            ScimError::new(
                StatusCode::UNAUTHORIZED,
                None,
                "Authorization header must use Bearer scheme",
            )
        })?;
        if !scheme.eq_ignore_ascii_case("bearer") {
            return Err(ScimError::new(
                StatusCode::UNAUTHORIZED,
                None,
                "Authorization header must use Bearer scheme",
            ));
        }
        if raw_token.trim().is_empty() {
            return Err(ScimError::new(
                StatusCode::UNAUTHORIZED,
                None,
                "empty SCIM bearer token",
            ));
        }

        let secret = secret_string(raw_token.trim());
        let hash = hash_bearer_token(&secret);
        let auth = state
            .store
            .authenticate_scim_token(&hash)
            .await
            .map_err(ScimError::from)?;
        Ok(Self(auth))
    }
}

/// JSON body extractor accepting both `application/scim+json` and `application/json`.
pub struct ScimJson<T>(pub T);

impl<S, T> FromRequest<S> for ScimJson<T>
where
    S: Send + Sync,
    T: DeserializeOwned,
{
    type Rejection = ScimError;

    async fn from_request(req: Request, state: &S) -> std::result::Result<Self, Self::Rejection> {
        if let Some(ct) = req
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
        {
            let mime = ct
                .split(';')
                .next()
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase();
            if !mime.is_empty() && mime != SCIM_CONTENT_TYPE && mime != "application/json" {
                return Err(ScimError::new(
                    StatusCode::UNSUPPORTED_MEDIA_TYPE,
                    Some("invalidSyntax"),
                    "Content-Type must be application/scim+json or application/json",
                ));
            }
        }
        let bytes = Bytes::from_request(req, state).await.map_err(|err| {
            ScimError::new(
                StatusCode::BAD_REQUEST,
                Some("invalidSyntax"),
                format!("failed to read SCIM request body: {err}"),
            )
        })?;
        let parsed = serde_json::from_slice::<T>(&bytes).map_err(|err| {
            ScimError::new(
                StatusCode::BAD_REQUEST,
                Some("invalidSyntax"),
                format!("invalid SCIM JSON payload: {err}"),
            )
        })?;
        Ok(Self(parsed))
    }
}

/// RFC 7644 SCIM error response envelope.
#[derive(Debug)]
pub struct ScimError {
    status: StatusCode,
    scim_type: Option<&'static str>,
    detail: String,
}

impl ScimError {
    fn new(status: StatusCode, scim_type: Option<&'static str>, detail: impl Into<String>) -> Self {
        Self {
            status,
            scim_type,
            detail: detail.into(),
        }
    }
}

impl From<ServerError> for ScimError {
    fn from(err: ServerError) -> Self {
        match err {
            ServerError::Unauthorized(msg) => Self::new(StatusCode::UNAUTHORIZED, None, msg),
            ServerError::Forbidden(msg) => Self::new(StatusCode::FORBIDDEN, None, msg),
            ServerError::NotFound { resource, id } => Self::new(
                StatusCode::NOT_FOUND,
                None,
                format!("{resource} '{id}' not found"),
            ),
            ServerError::Conflict(msg) => Self::new(StatusCode::CONFLICT, Some("uniqueness"), msg),
            ServerError::Validation(msg) | ServerError::BadRequest(msg) => {
                Self::new(StatusCode::BAD_REQUEST, Some("invalidValue"), msg)
            }
            other => {
                tracing::error!(error = %other, "SCIM internal server error");
                Self::new(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    None,
                    "internal server error",
                )
            }
        }
    }
}

impl IntoResponse for ScimError {
    fn into_response(self) -> Response {
        let mut body = serde_json::Map::new();
        body.insert("schemas".to_owned(), json!([SCHEMA_ERROR]));
        body.insert("status".to_owned(), json!(self.status.as_u16().to_string()));
        if let Some(scim_type) = self.scim_type {
            body.insert("scimType".to_owned(), json!(scim_type));
        }
        body.insert("detail".to_owned(), json!(self.detail));
        scim_json_response(self.status, Value::Object(body))
    }
}

fn scim_json_response(status: StatusCode, value: Value) -> Response {
    let bytes = serde_json::to_vec(&value).unwrap_or_else(|_| b"{}".to_vec());
    let mut res = (status, bytes).into_response();
    res.headers_mut()
        .insert(CONTENT_TYPE, HeaderValue::from_static(SCIM_CONTENT_TYPE));
    res
}

/// Build the Axum router for all `/scim/v2/*` endpoints.
pub fn build_scim_router() -> Router<AppState> {
    Router::new()
        .route(
            "/scim/v2/ServiceProviderConfig",
            get(get_service_provider_config),
        )
        .route("/scim/v2/ResourceTypes", get(get_resource_types))
        .route("/scim/v2/Schemas", get(get_schemas))
        .route(
            "/scim/v2/Users",
            get(list_scim_users).post(create_scim_user),
        )
        .route(
            "/scim/v2/Users/{id}",
            get(get_scim_user)
                .put(replace_scim_user)
                .patch(patch_scim_user)
                .delete(delete_scim_user),
        )
        .route(
            "/scim/v2/Groups",
            get(list_scim_groups).post(create_scim_group),
        )
        .route(
            "/scim/v2/Groups/{id}",
            get(get_scim_group)
                .put(replace_scim_group)
                .patch(patch_scim_group)
                .delete(delete_scim_group),
        )
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ScimListQuery {
    filter: Option<String>,
    start_index: Option<usize>,
    count: Option<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ScimNamePayload {
    formatted: Option<String>,
    given_name: Option<String>,
    family_name: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ScimEmailPayload {
    value: String,
    #[serde(default)]
    primary: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ScimUserPayload {
    user_name: String,
    external_id: Option<String>,
    display_name: Option<String>,
    name: Option<ScimNamePayload>,
    #[serde(default)]
    emails: Vec<ScimEmailPayload>,
    #[serde(default)]
    active: Option<Value>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ScimMemberPayload {
    value: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ScimGroupPayload {
    display_name: String,
    external_id: Option<String>,
    #[serde(default)]
    members: Vec<ScimMemberPayload>,
}

#[derive(Debug, Deserialize)]
struct ScimPatchRequest {
    #[serde(default)]
    schemas: Vec<String>,
    #[serde(rename = "Operations", default)]
    operations: Vec<ScimPatchOperation>,
}

#[derive(Debug, Deserialize)]
struct ScimPatchOperation {
    op: String,
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    value: Option<Value>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ScimListEnvelope {
    schemas: Vec<&'static str>,
    total_results: usize,
    start_index: usize,
    items_per_page: usize,
    #[serde(rename = "Resources")]
    resources: Vec<Value>,
}

// ---------------------------------------------------------------------------
// Discovery endpoints (RFC 7643 §5–§7 & RFC 7644 §4)
// ---------------------------------------------------------------------------

async fn get_service_provider_config() -> Response {
    scim_json_response(
        StatusCode::OK,
        json!({
            "schemas": [SCHEMA_SERVICE_PROVIDER_CONFIG],
            "documentationUri": "https://docs.unbak.dev/access-management/scim",
            "patch": { "supported": true },
            "bulk": { "supported": false, "maxOperations": 0, "maxPayloadSize": 0 },
            "filter": { "supported": true, "maxResults": MAX_PAGE_COUNT },
            "changePassword": { "supported": false },
            "sort": { "supported": false },
            "etag": { "supported": false },
            "authenticationSchemes": [
                {
                    "type": "oauthbearertoken",
                    "name": "OAuth Bearer Token",
                    "description": "Scoped SCIM 2.0 bearer token generated in unbak Users & Access -> SCIM Provisioning.",
                    "specUri": "https://www.rfc-editor.org/rfc/rfc6750",
                    "primary": true
                }
            ],
            "meta": {
                "resourceType": "ServiceProviderConfig",
                "location": "/scim/v2/ServiceProviderConfig"
            }
        }),
    )
}

async fn get_resource_types() -> Response {
    let resources = vec![
        json!({
            "schemas": [SCHEMA_RESOURCE_TYPE],
            "id": "User",
            "name": "User",
            "endpoint": "/Users",
            "description": "unbak User Account",
            "schema": SCHEMA_USER,
            "meta": {
                "resourceType": "ResourceType",
                "location": "/scim/v2/ResourceTypes/User"
            }
        }),
        json!({
            "schemas": [SCHEMA_RESOURCE_TYPE],
            "id": "Group",
            "name": "Group",
            "endpoint": "/Groups",
            "description": "unbak RBAC Group",
            "schema": SCHEMA_GROUP,
            "meta": {
                "resourceType": "ResourceType",
                "location": "/scim/v2/ResourceTypes/Group"
            }
        }),
    ];
    scim_json_response(
        StatusCode::OK,
        json!({
            "schemas": [SCHEMA_LIST_RESPONSE],
            "totalResults": resources.len(),
            "startIndex": 1,
            "itemsPerPage": resources.len(),
            "Resources": resources
        }),
    )
}

async fn get_schemas() -> Response {
    let resources = vec![
        json!({
            "schemas": [SCHEMA_SCHEMA],
            "id": SCHEMA_USER,
            "name": "User",
            "description": "User Account",
            "attributes": [
                {
                    "name": "userName",
                    "type": "string",
                    "multiValued": false,
                    "required": true,
                    "caseExact": false,
                    "mutability": "readWrite",
                    "returned": "default",
                    "uniqueness": "server"
                },
                {
                    "name": "displayName",
                    "type": "string",
                    "multiValued": false,
                    "required": false,
                    "caseExact": false,
                    "mutability": "readWrite",
                    "returned": "default",
                    "uniqueness": "none"
                },
                {
                    "name": "emails",
                    "type": "complex",
                    "multiValued": true,
                    "required": false,
                    "mutability": "readWrite",
                    "returned": "default"
                },
                {
                    "name": "active",
                    "type": "boolean",
                    "multiValued": false,
                    "required": false,
                    "mutability": "readWrite",
                    "returned": "default"
                }
            ],
            "meta": {
                "resourceType": "Schema",
                "location": format!("/scim/v2/Schemas/{SCHEMA_USER}")
            }
        }),
        json!({
            "schemas": [SCHEMA_SCHEMA],
            "id": SCHEMA_GROUP,
            "name": "Group",
            "description": "Group",
            "attributes": [
                {
                    "name": "displayName",
                    "type": "string",
                    "multiValued": false,
                    "required": true,
                    "caseExact": false,
                    "mutability": "readWrite",
                    "returned": "default",
                    "uniqueness": "server"
                },
                {
                    "name": "members",
                    "type": "complex",
                    "multiValued": true,
                    "required": false,
                    "mutability": "readWrite",
                    "returned": "default"
                }
            ],
            "meta": {
                "resourceType": "Schema",
                "location": format!("/scim/v2/Schemas/{SCHEMA_GROUP}")
            }
        }),
    ];
    scim_json_response(
        StatusCode::OK,
        json!({
            "schemas": [SCHEMA_LIST_RESPONSE],
            "totalResults": resources.len(),
            "startIndex": 1,
            "itemsPerPage": resources.len(),
            "Resources": resources
        }),
    )
}

// ---------------------------------------------------------------------------
// Users endpoints (/scim/v2/Users)
// ---------------------------------------------------------------------------

async fn list_scim_users(
    _caller: ScimCaller,
    State(state): State<AppState>,
    Query(query): Query<ScimListQuery>,
) -> std::result::Result<Response, ScimError> {
    let filter = match query.filter.as_deref() {
        Some(raw) if !raw.trim().is_empty() => {
            let clauses = parse_scim_filter(raw)?;
            validate_user_filter_clauses(&clauses)?;
            Some(clauses)
        }
        _ => None,
    };
    let all_users = state.store.scim_list_users().await?;
    let filtered: Vec<ScimUserRecord> = all_users
        .into_iter()
        .filter(|u| match &filter {
            Some(clauses) => clauses.iter().all(|c| match_user_filter(u, c)),
            None => true,
        })
        .collect();
    let total = filtered.len();
    let (start_index, count) = normalize_pagination(query.start_index, query.count);
    let offset = start_index.saturating_sub(1);
    let resources: Vec<Value> = filtered
        .into_iter()
        .skip(offset)
        .take(count)
        .map(|u| format_scim_user(&u))
        .collect();
    let envelope = ScimListEnvelope {
        schemas: vec![SCHEMA_LIST_RESPONSE],
        total_results: total,
        start_index,
        items_per_page: resources.len(),
        resources,
    };
    Ok(scim_json_response(
        StatusCode::OK,
        serde_json::to_value(envelope).unwrap_or_else(|_| json!({})),
    ))
}

async fn get_scim_user(
    _caller: ScimCaller,
    State(state): State<AppState>,
    Path(id_raw): Path<String>,
) -> std::result::Result<Response, ScimError> {
    let user_id = parse_scim_uuid(&id_raw, "user")?;
    let user = state.store.scim_get_user(user_id).await?;
    Ok(scim_json_response(StatusCode::OK, format_scim_user(&user)))
}

async fn create_scim_user(
    ScimCaller(caller): ScimCaller,
    State(state): State<AppState>,
    ScimJson(payload): ScimJson<ScimUserPayload>,
) -> std::result::Result<Response, ScimError> {
    let active = match payload.active {
        Some(ref v) => parse_scim_bool(v)?,
        None => true,
    };
    let display_name = resolve_scim_display_name(
        payload.display_name.as_deref(),
        payload.name.as_ref(),
        &payload.user_name,
    );
    let email = resolve_scim_email(&payload.emails, &payload.user_name);
    let created = state
        .store
        .scim_create_user(
            &caller,
            ScimUserCreateInput {
                username: payload.user_name,
                display_name,
                email,
                external_id: payload.external_id,
                active,
            },
        )
        .await?;

    emit_scim_event(
        &state,
        RealtimeEventKind::UserCreated,
        "user",
        created.profile.id.to_string(),
        format!("SCIM provisioned user @{}", created.profile.username),
        Some(vec![created.profile.id]),
        EventSeverity::Info,
    );
    Ok(scim_json_response(
        StatusCode::CREATED,
        format_scim_user(&created),
    ))
}

async fn replace_scim_user(
    ScimCaller(caller): ScimCaller,
    State(state): State<AppState>,
    Path(id_raw): Path<String>,
    ScimJson(payload): ScimJson<ScimUserPayload>,
) -> std::result::Result<Response, ScimError> {
    let user_id = parse_scim_uuid(&id_raw, "user")?;
    let active = match payload.active {
        Some(ref v) => parse_scim_bool(v)?,
        None => true,
    };
    let display_name = resolve_scim_display_name(
        payload.display_name.as_deref(),
        payload.name.as_ref(),
        &payload.user_name,
    );
    let email = resolve_scim_email(&payload.emails, &payload.user_name);
    let result = state
        .store
        .scim_update_user(
            &caller,
            user_id,
            ScimUserPatchInput {
                username: Some(payload.user_name),
                display_name: Some(display_name),
                email: Some(email),
                external_id: Some(payload.external_id),
                active: Some(active),
            },
            true,
        )
        .await?;

    emit_scim_user_mutation_event(&state, &result.user, result.revoked_sessions);
    Ok(scim_json_response(
        StatusCode::OK,
        format_scim_user(&result.user),
    ))
}

async fn patch_scim_user(
    ScimCaller(caller): ScimCaller,
    State(state): State<AppState>,
    Path(id_raw): Path<String>,
    ScimJson(payload): ScimJson<ScimPatchRequest>,
) -> std::result::Result<Response, ScimError> {
    let user_id = parse_scim_uuid(&id_raw, "user")?;
    validate_patch_schemas(&payload.schemas)?;
    let patch = parse_user_patch_ops(&payload.operations)?;
    let result = state
        .store
        .scim_update_user(&caller, user_id, patch, false)
        .await?;

    emit_scim_user_mutation_event(&state, &result.user, result.revoked_sessions);
    Ok(scim_json_response(
        StatusCode::OK,
        format_scim_user(&result.user),
    ))
}

async fn delete_scim_user(
    ScimCaller(caller): ScimCaller,
    State(state): State<AppState>,
    Path(id_raw): Path<String>,
) -> std::result::Result<Response, ScimError> {
    let user_id = parse_scim_uuid(&id_raw, "user")?;
    let result = state.store.scim_deactivate_user(&caller, user_id).await?;
    emit_scim_user_mutation_event(&state, &result.user, result.revoked_sessions);
    Ok(StatusCode::NO_CONTENT.into_response())
}

// ---------------------------------------------------------------------------
// Groups endpoints (/scim/v2/Groups)
// ---------------------------------------------------------------------------

async fn list_scim_groups(
    _caller: ScimCaller,
    State(state): State<AppState>,
    Query(query): Query<ScimListQuery>,
) -> std::result::Result<Response, ScimError> {
    let filter = match query.filter.as_deref() {
        Some(raw) if !raw.trim().is_empty() => Some(parse_scim_filter(raw)?),
        _ => None,
    };
    let all_groups = state.store.scim_list_groups().await?;
    let filtered: Vec<ScimGroupRecord> = all_groups
        .into_iter()
        .filter(|g| match &filter {
            Some(clauses) => clauses.iter().all(|c| match_group_filter(g, c)),
            None => true,
        })
        .collect();
    let total = filtered.len();
    let (start_index, count) = normalize_pagination(query.start_index, query.count);
    let offset = start_index.saturating_sub(1);
    let resources: Vec<Value> = filtered
        .into_iter()
        .skip(offset)
        .take(count)
        .map(|g| format_scim_group(&g))
        .collect();
    let envelope = ScimListEnvelope {
        schemas: vec![SCHEMA_LIST_RESPONSE],
        total_results: total,
        start_index,
        items_per_page: resources.len(),
        resources,
    };
    Ok(scim_json_response(
        StatusCode::OK,
        serde_json::to_value(envelope).unwrap_or_else(|_| json!({})),
    ))
}

async fn get_scim_group(
    _caller: ScimCaller,
    State(state): State<AppState>,
    Path(id_raw): Path<String>,
) -> std::result::Result<Response, ScimError> {
    let group_id = parse_scim_uuid(&id_raw, "group")?;
    let group = state.store.scim_get_group(group_id).await?;
    Ok(scim_json_response(
        StatusCode::OK,
        format_scim_group(&group),
    ))
}

async fn create_scim_group(
    ScimCaller(caller): ScimCaller,
    State(state): State<AppState>,
    ScimJson(payload): ScimJson<ScimGroupPayload>,
) -> std::result::Result<Response, ScimError> {
    let member_ids = parse_member_ids(&payload.members)?;
    let result = state
        .store
        .scim_create_group(
            &caller,
            ScimGroupWriteInput {
                display_name: payload.display_name,
                external_id: payload.external_id,
                member_ids,
            },
        )
        .await?;

    if !result.affected_user_ids.is_empty() {
        emit_scim_event(
            &state,
            RealtimeEventKind::UserUpdated,
            "user",
            result.group.id.to_string(),
            format!(
                "SCIM synced roles for {} user(s) in group {}",
                result.affected_user_ids.len(),
                result.group.display_name
            ),
            Some(result.affected_user_ids),
            EventSeverity::Info,
        );
    }
    Ok(scim_json_response(
        StatusCode::CREATED,
        format_scim_group(&result.group),
    ))
}

async fn replace_scim_group(
    ScimCaller(caller): ScimCaller,
    State(state): State<AppState>,
    Path(id_raw): Path<String>,
    ScimJson(payload): ScimJson<ScimGroupPayload>,
) -> std::result::Result<Response, ScimError> {
    let group_id = parse_scim_uuid(&id_raw, "group")?;
    let member_ids = parse_member_ids(&payload.members)?;
    let result = state
        .store
        .scim_replace_group(
            &caller,
            group_id,
            ScimGroupWriteInput {
                display_name: payload.display_name,
                external_id: payload.external_id,
                member_ids,
            },
        )
        .await?;

    if !result.affected_user_ids.is_empty() {
        emit_scim_event(
            &state,
            RealtimeEventKind::UserUpdated,
            "user",
            result.group.id.to_string(),
            format!(
                "SCIM updated membership for group {}",
                result.group.display_name
            ),
            Some(result.affected_user_ids),
            EventSeverity::Info,
        );
    }
    Ok(scim_json_response(
        StatusCode::OK,
        format_scim_group(&result.group),
    ))
}

async fn patch_scim_group(
    ScimCaller(caller): ScimCaller,
    State(state): State<AppState>,
    Path(id_raw): Path<String>,
    ScimJson(payload): ScimJson<ScimPatchRequest>,
) -> std::result::Result<Response, ScimError> {
    let group_id = parse_scim_uuid(&id_raw, "group")?;
    validate_patch_schemas(&payload.schemas)?;
    let patch = parse_group_patch_ops(&payload.operations)?;
    let result = state
        .store
        .scim_patch_group(&caller, group_id, patch)
        .await?;

    if !result.affected_user_ids.is_empty() {
        emit_scim_event(
            &state,
            RealtimeEventKind::UserUpdated,
            "user",
            result.group.id.to_string(),
            format!(
                "SCIM updated membership for group {}",
                result.group.display_name
            ),
            Some(result.affected_user_ids),
            EventSeverity::Info,
        );
    }
    Ok(scim_json_response(
        StatusCode::OK,
        format_scim_group(&result.group),
    ))
}

async fn delete_scim_group(
    ScimCaller(caller): ScimCaller,
    State(state): State<AppState>,
    Path(id_raw): Path<String>,
) -> std::result::Result<Response, ScimError> {
    let group_id = parse_scim_uuid(&id_raw, "group")?;
    let result = state.store.scim_delete_group(&caller, group_id).await?;
    if !result.affected_user_ids.is_empty() {
        emit_scim_event(
            &state,
            RealtimeEventKind::UserUpdated,
            "user",
            result.group.id.to_string(),
            format!("SCIM deleted group {}", result.group.display_name),
            Some(result.affected_user_ids),
            EventSeverity::Warning,
        );
    }
    Ok(StatusCode::NO_CONTENT.into_response())
}

// ---------------------------------------------------------------------------
// Formatting & parsing helpers
// ---------------------------------------------------------------------------

fn format_scim_user(record: &ScimUserRecord) -> Value {
    let u = &record.profile;
    let emails: Vec<Value> = u
        .email
        .as_ref()
        .map(|email| {
            vec![json!({
                "value": email,
                "type": "work",
                "primary": true
            })]
        })
        .unwrap_or_default();
    let groups: Vec<Value> = record
        .groups
        .iter()
        .map(|g| {
            json!({
                "value": g.id.to_string(),
                "display": g.display_name,
                "$ref": format!("/scim/v2/Groups/{}", g.id)
            })
        })
        .collect();
    let mut obj = serde_json::Map::new();
    obj.insert("schemas".to_owned(), json!([SCHEMA_USER]));
    obj.insert("id".to_owned(), json!(u.id.to_string()));
    if let Some(ref ext) = u.scim_external_id {
        obj.insert("externalId".to_owned(), json!(ext));
    }
    obj.insert("userName".to_owned(), json!(u.username));
    obj.insert("displayName".to_owned(), json!(u.display_name));
    obj.insert("name".to_owned(), json!({ "formatted": u.display_name }));
    obj.insert("emails".to_owned(), Value::Array(emails));
    obj.insert("active".to_owned(), json!(u.active));
    obj.insert("groups".to_owned(), Value::Array(groups));
    obj.insert(
        "meta".to_owned(),
        json!({
            "resourceType": "User",
            "created": u.created_at.to_string(),
            "location": format!("/scim/v2/Users/{}", u.id)
        }),
    );
    Value::Object(obj)
}

fn format_scim_group(group: &ScimGroupRecord) -> Value {
    let members: Vec<Value> = group
        .members
        .iter()
        .map(|m| {
            json!({
                "value": m.user_id.to_string(),
                "display": m.display_name,
                "$ref": format!("/scim/v2/Users/{}", m.user_id)
            })
        })
        .collect();
    let mut obj = serde_json::Map::new();
    obj.insert("schemas".to_owned(), json!([SCHEMA_GROUP]));
    obj.insert("id".to_owned(), json!(group.id.to_string()));
    if let Some(ref ext) = group.external_id {
        obj.insert("externalId".to_owned(), json!(ext));
    }
    obj.insert("displayName".to_owned(), json!(group.display_name));
    obj.insert("members".to_owned(), Value::Array(members));
    obj.insert(
        "meta".to_owned(),
        json!({
            "resourceType": "Group",
            "created": group.created_at.to_string(),
            "lastModified": group.updated_at.to_string(),
            "location": format!("/scim/v2/Groups/{}", group.id)
        }),
    );
    Value::Object(obj)
}

fn parse_scim_uuid(raw: &str, resource: &str) -> std::result::Result<Uuid, ScimError> {
    Uuid::parse_str(raw.trim()).map_err(|_| {
        ScimError::new(
            StatusCode::NOT_FOUND,
            None,
            format!("{resource} '{raw}' not found"),
        )
    })
}

fn parse_member_ids(members: &[ScimMemberPayload]) -> std::result::Result<Vec<Uuid>, ScimError> {
    if members.len() > MAX_GROUP_MEMBERS {
        return Err(ScimError::new(
            StatusCode::BAD_REQUEST,
            Some("tooMany"),
            format!("SCIM group members payload exceeds maximum of {MAX_GROUP_MEMBERS} entries"),
        ));
    }
    let mut ids = Vec::with_capacity(members.len());
    for m in members {
        let uid = Uuid::parse_str(m.value.trim()).map_err(|_| {
            ScimError::new(
                StatusCode::BAD_REQUEST,
                Some("invalidValue"),
                format!("invalid member UUID '{}'", m.value),
            )
        })?;
        ids.push(uid);
    }
    Ok(ids)
}

fn parse_scim_bool(v: &Value) -> std::result::Result<bool, ScimError> {
    match v {
        Value::Bool(b) => Ok(*b),
        Value::String(s) if s.eq_ignore_ascii_case("true") => Ok(true),
        Value::String(s) if s.eq_ignore_ascii_case("false") => Ok(false),
        _ => Err(ScimError::new(
            StatusCode::BAD_REQUEST,
            Some("invalidValue"),
            "active attribute must be a boolean",
        )),
    }
}

fn resolve_scim_display_name(
    display_name: Option<&str>,
    name: Option<&ScimNamePayload>,
    fallback_username: &str,
) -> String {
    if let Some(dn) = display_name.map(str::trim).filter(|s| !s.is_empty()) {
        return dn.to_owned();
    }
    if let Some(n) = name {
        if let Some(formatted) = n
            .formatted
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return formatted.to_owned();
        }
        let given = n.given_name.as_deref().map(str::trim).unwrap_or("");
        let family = n.family_name.as_deref().map(str::trim).unwrap_or("");
        let combined = format!("{given} {family}").trim().to_owned();
        if !combined.is_empty() {
            return combined;
        }
    }
    fallback_username.trim().to_owned()
}

fn resolve_scim_email(emails: &[ScimEmailPayload], fallback_username: &str) -> Option<String> {
    if let Some(primary) = emails
        .iter()
        .find(|e| e.primary == Some(true) && !e.value.trim().is_empty())
    {
        return Some(primary.value.trim().to_owned());
    }
    if let Some(first) = emails.iter().find(|e| !e.value.trim().is_empty()) {
        return Some(first.value.trim().to_owned());
    }
    let trimmed = fallback_username.trim();
    if trimmed.contains('@') {
        Some(trimmed.to_owned())
    } else {
        None
    }
}

fn validate_patch_schemas(schemas: &[String]) -> std::result::Result<(), ScimError> {
    if !schemas.is_empty() && !schemas.iter().any(|s| s == SCHEMA_PATCH_OP) {
        return Err(ScimError::new(
            StatusCode::BAD_REQUEST,
            Some("invalidSyntax"),
            format!("PATCH request must declare schema {SCHEMA_PATCH_OP}"),
        ));
    }
    Ok(())
}

fn parse_user_patch_ops(
    ops: &[ScimPatchOperation],
) -> std::result::Result<ScimUserPatchInput, ScimError> {
    if ops.len() > MAX_PATCH_OPERATIONS {
        return Err(ScimError::new(
            StatusCode::BAD_REQUEST,
            Some("tooMany"),
            format!("SCIM PATCH request exceeds maximum of {MAX_PATCH_OPERATIONS} operations"),
        ));
    }
    let mut patch = ScimUserPatchInput::default();
    let mut given_name: Option<String> = None;
    let mut family_name: Option<String> = None;

    for op in ops {
        let op_kind = op.op.trim().to_ascii_lowercase();
        if !matches!(op_kind.as_str(), "add" | "replace" | "remove") {
            return Err(ScimError::new(
                StatusCode::BAD_REQUEST,
                Some("invalidSyntax"),
                format!("unsupported SCIM PATCH op '{}'", op.op),
            ));
        }
        let path = op
            .path
            .as_deref()
            .map(|p| p.trim().to_ascii_lowercase())
            .filter(|p| !p.is_empty());

        match (op_kind.as_str(), path.as_deref()) {
            ("add" | "replace", None) => {
                let Some(Value::Object(map)) = &op.value else {
                    return Err(ScimError::new(
                        StatusCode::BAD_REQUEST,
                        Some("invalidValue"),
                        "pathless SCIM PATCH operation requires an object value",
                    ));
                };
                for (k, v) in map {
                    apply_user_patch_attr(
                        &k.to_ascii_lowercase(),
                        v,
                        &mut patch,
                        &mut given_name,
                        &mut family_name,
                    )?;
                }
            }
            ("add" | "replace", Some(p)) => {
                let v = op.value.as_ref().ok_or_else(|| {
                    ScimError::new(
                        StatusCode::BAD_REQUEST,
                        Some("invalidValue"),
                        format!("SCIM PATCH {op_kind} for '{p}' requires a value"),
                    )
                })?;
                apply_user_patch_attr(p, v, &mut patch, &mut given_name, &mut family_name)?;
            }
            ("remove", Some(p)) => {
                if p.starts_with("emails") {
                    patch.email = Some(None);
                } else if p == "externalid" {
                    patch.external_id = Some(None);
                }
            }
            ("remove", None) => {
                return Err(ScimError::new(
                    StatusCode::BAD_REQUEST,
                    Some("noTarget"),
                    "SCIM PATCH remove operation requires a path",
                ));
            }
            _ => {}
        }
    }

    if patch.display_name.is_none() && (given_name.is_some() || family_name.is_some()) {
        let combined = format!(
            "{} {}",
            given_name.as_deref().unwrap_or(""),
            family_name.as_deref().unwrap_or("")
        )
        .trim()
        .to_owned();
        if !combined.is_empty() {
            patch.display_name = Some(combined);
        }
    }

    Ok(patch)
}

fn apply_user_patch_attr(
    attr_lower: &str,
    v: &Value,
    patch: &mut ScimUserPatchInput,
    given_name: &mut Option<String>,
    family_name: &mut Option<String>,
) -> std::result::Result<(), ScimError> {
    match attr_lower {
        "active" => {
            patch.active = Some(parse_scim_bool(v)?);
        }
        "username" => {
            let s = v.as_str().ok_or_else(|| {
                ScimError::new(
                    StatusCode::BAD_REQUEST,
                    Some("invalidValue"),
                    "userName must be a string",
                )
            })?;
            patch.username = Some(s.to_owned());
        }
        "displayname" | "name.formatted" => {
            let s = v.as_str().ok_or_else(|| {
                ScimError::new(
                    StatusCode::BAD_REQUEST,
                    Some("invalidValue"),
                    "displayName must be a string",
                )
            })?;
            patch.display_name = Some(s.to_owned());
        }
        "name.givenname" => {
            if let Some(s) = v.as_str() {
                *given_name = Some(s.trim().to_owned());
            }
        }
        "name.familyname" => {
            if let Some(s) = v.as_str() {
                *family_name = Some(s.trim().to_owned());
            }
        }
        "name" => {
            if let Some(obj) = v.as_object() {
                if let Some(fmt) = obj
                    .get("formatted")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    patch.display_name = Some(fmt.to_owned());
                } else {
                    if let Some(g) = obj.get("givenName").and_then(Value::as_str) {
                        *given_name = Some(g.trim().to_owned());
                    }
                    if let Some(f) = obj.get("familyName").and_then(Value::as_str) {
                        *family_name = Some(f.trim().to_owned());
                    }
                }
            }
        }
        "externalid" => {
            if v.is_null() {
                patch.external_id = Some(None);
            } else if let Some(s) = v.as_str() {
                patch.external_id = Some(Some(s.to_owned()));
            }
        }
        "emails" => {
            if let Ok(emails) = serde_json::from_value::<Vec<ScimEmailPayload>>(v.clone()) {
                let chosen = emails
                    .iter()
                    .find(|e| e.primary == Some(true) && !e.value.trim().is_empty())
                    .or_else(|| emails.iter().find(|e| !e.value.trim().is_empty()))
                    .map(|e| e.value.trim().to_owned());
                patch.email = Some(chosen);
            }
        }
        p if p.starts_with("emails[") && p.ends_with("].value") => {
            if let Some(s) = v.as_str() {
                patch.email = Some(Some(s.trim().to_owned()));
            }
        }
        _ => {}
    }
    Ok(())
}

fn parse_group_patch_ops(
    ops: &[ScimPatchOperation],
) -> std::result::Result<ScimGroupPatchInput, ScimError> {
    if ops.len() > MAX_PATCH_OPERATIONS {
        return Err(ScimError::new(
            StatusCode::BAD_REQUEST,
            Some("tooMany"),
            format!("SCIM PATCH request exceeds maximum of {MAX_PATCH_OPERATIONS} operations"),
        ));
    }
    let mut patch = ScimGroupPatchInput::default();

    for op in ops {
        let op_kind = op.op.trim().to_ascii_lowercase();
        if !matches!(op_kind.as_str(), "add" | "replace" | "remove") {
            return Err(ScimError::new(
                StatusCode::BAD_REQUEST,
                Some("invalidSyntax"),
                format!("unsupported SCIM PATCH op '{}'", op.op),
            ));
        }
        let path_raw = op.path.as_deref().map(str::trim).filter(|p| !p.is_empty());
        let path_lower = path_raw.map(str::to_ascii_lowercase);

        match (op_kind.as_str(), path_lower.as_deref()) {
            ("add" | "replace", None) => {
                let Some(Value::Object(map)) = &op.value else {
                    return Err(ScimError::new(
                        StatusCode::BAD_REQUEST,
                        Some("invalidValue"),
                        "pathless SCIM Group PATCH operation requires an object value",
                    ));
                };
                for (k, v) in map {
                    match k.to_ascii_lowercase().as_str() {
                        "displayname" => {
                            if let Some(s) = v.as_str() {
                                patch.display_name = Some(s.to_owned());
                            }
                        }
                        "externalid" => {
                            patch.external_id = Some(v.as_str().map(str::to_owned));
                        }
                        "members" => {
                            let ids = extract_member_uuids_from_value(v)?;
                            if op_kind == "replace" {
                                patch.replace_members = Some(ids);
                            } else {
                                patch.add_members.extend(ids);
                            }
                        }
                        _ => {}
                    }
                }
            }
            ("replace", Some("displayname")) => {
                let s = op.value.as_ref().and_then(Value::as_str).ok_or_else(|| {
                    ScimError::new(
                        StatusCode::BAD_REQUEST,
                        Some("invalidValue"),
                        "displayName must be a string",
                    )
                })?;
                patch.display_name = Some(s.to_owned());
            }
            ("replace" | "add", Some("externalid")) => {
                patch.external_id =
                    Some(op.value.as_ref().and_then(Value::as_str).map(str::to_owned));
            }
            ("add", Some("members")) => {
                let v = op.value.as_ref().ok_or_else(|| {
                    ScimError::new(
                        StatusCode::BAD_REQUEST,
                        Some("invalidValue"),
                        "add members requires a value",
                    )
                })?;
                patch
                    .add_members
                    .extend(extract_member_uuids_from_value(v)?);
            }
            ("replace", Some("members")) => {
                let ids = match op.value.as_ref() {
                    Some(v) => extract_member_uuids_from_value(v)?,
                    None => Vec::new(),
                };
                patch.replace_members = Some(ids);
            }
            ("remove", Some("members")) => {
                if let Some(v) = op.value.as_ref() {
                    patch
                        .remove_members
                        .extend(extract_member_uuids_from_value(v)?);
                } else {
                    patch.replace_members = Some(Vec::new());
                }
            }
            ("remove", Some(p)) if p.starts_with("members[") => {
                let orig_path = path_raw.unwrap_or(p);
                let uid = extract_member_uuid_from_path_filter(orig_path)?;
                patch.remove_members.push(uid);
            }
            _ => {}
        }
    }

    let total_members = patch
        .replace_members
        .as_ref()
        .map_or(0, Vec::len)
        .saturating_add(patch.add_members.len())
        .saturating_add(patch.remove_members.len());
    if total_members > MAX_GROUP_MEMBERS {
        return Err(ScimError::new(
            StatusCode::BAD_REQUEST,
            Some("tooMany"),
            format!("SCIM group PATCH members exceed maximum of {MAX_GROUP_MEMBERS} entries"),
        ));
    }

    Ok(patch)
}

fn extract_member_uuids_from_value(v: &Value) -> std::result::Result<Vec<Uuid>, ScimError> {
    let mut ids = Vec::new();
    match v {
        Value::Array(items) => {
            if items.len() > MAX_GROUP_MEMBERS {
                return Err(ScimError::new(
                    StatusCode::BAD_REQUEST,
                    Some("tooMany"),
                    format!(
                        "SCIM group members payload exceeds maximum of {MAX_GROUP_MEMBERS} entries"
                    ),
                ));
            }
            for item in items {
                ids.push(extract_single_member_uuid(item)?);
            }
        }
        Value::Object(_) | Value::String(_) => {
            ids.push(extract_single_member_uuid(v)?);
        }
        _ => {
            return Err(ScimError::new(
                StatusCode::BAD_REQUEST,
                Some("invalidValue"),
                "members value must be an array or member object",
            ));
        }
    }
    Ok(ids)
}

fn extract_single_member_uuid(v: &Value) -> std::result::Result<Uuid, ScimError> {
    let raw = match v {
        Value::String(s) => s.as_str(),
        Value::Object(map) => map.get("value").and_then(Value::as_str).ok_or_else(|| {
            ScimError::new(
                StatusCode::BAD_REQUEST,
                Some("invalidValue"),
                "member object missing string 'value' field",
            )
        })?,
        _ => {
            return Err(ScimError::new(
                StatusCode::BAD_REQUEST,
                Some("invalidValue"),
                "invalid member entry",
            ));
        }
    };
    Uuid::parse_str(raw.trim()).map_err(|_| {
        ScimError::new(
            StatusCode::BAD_REQUEST,
            Some("invalidValue"),
            format!("invalid member UUID '{raw}'"),
        )
    })
}

fn extract_member_uuid_from_path_filter(path: &str) -> std::result::Result<Uuid, ScimError> {
    let start = path.find('[').ok_or_else(|| {
        ScimError::new(
            StatusCode::BAD_REQUEST,
            Some("invalidPath"),
            "invalid members filter path",
        )
    })?;
    let end = path.rfind(']').ok_or_else(|| {
        ScimError::new(
            StatusCode::BAD_REQUEST,
            Some("invalidPath"),
            "unclosed bracket in members filter path",
        )
    })?;
    if end <= start {
        return Err(ScimError::new(
            StatusCode::BAD_REQUEST,
            Some("invalidPath"),
            "invalid members filter path",
        ));
    }
    let inner = path[start + 1..end].trim();
    let clauses = parse_scim_filter(inner)?;
    let clause = clauses.first().ok_or_else(|| {
        ScimError::new(
            StatusCode::BAD_REQUEST,
            Some("invalidPath"),
            "empty members filter path",
        )
    })?;
    if clause.attr != "value" || clause.op != FilterOp::Eq {
        return Err(ScimError::new(
            StatusCode::BAD_REQUEST,
            Some("invalidPath"),
            "members remove filter must use value eq \"<uuid>\"",
        ));
    }
    Uuid::parse_str(clause.value.trim()).map_err(|_| {
        ScimError::new(
            StatusCode::BAD_REQUEST,
            Some("invalidValue"),
            format!("invalid member UUID '{}'", clause.value),
        )
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FilterOp {
    Eq,
    Co,
    Sw,
}

#[derive(Debug, Clone)]
struct FilterClause {
    attr: String,
    op: FilterOp,
    value: String,
}

fn parse_scim_filter(raw: &str) -> std::result::Result<Vec<FilterClause>, ScimError> {
    if raw.len() > MAX_FILTER_LEN {
        return Err(ScimError::new(
            StatusCode::BAD_REQUEST,
            Some("invalidFilter"),
            format!("SCIM filter exceeds maximum length of {MAX_FILTER_LEN} bytes"),
        ));
    }
    let mut clauses = Vec::new();
    for part in split_filter_and(raw) {
        let trimmed = part.trim();
        if trimmed.is_empty() {
            continue;
        }
        if clauses.len() >= MAX_FILTER_CLAUSES {
            return Err(ScimError::new(
                StatusCode::BAD_REQUEST,
                Some("invalidFilter"),
                format!("SCIM filter exceeds maximum of {MAX_FILTER_CLAUSES} clauses"),
            ));
        }
        let mut iter = trimmed.splitn(3, char::is_whitespace);
        let attr = iter
            .next()
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                ScimError::new(
                    StatusCode::BAD_REQUEST,
                    Some("invalidFilter"),
                    "missing attribute in SCIM filter",
                )
            })?;
        let op_str = iter
            .next()
            .map(|s| s.trim().to_ascii_lowercase())
            .ok_or_else(|| {
                ScimError::new(
                    StatusCode::BAD_REQUEST,
                    Some("invalidFilter"),
                    "missing operator in SCIM filter",
                )
            })?;
        let op = match op_str.as_str() {
            "eq" => FilterOp::Eq,
            "co" => FilterOp::Co,
            "sw" => FilterOp::Sw,
            other => {
                return Err(ScimError::new(
                    StatusCode::BAD_REQUEST,
                    Some("invalidFilter"),
                    format!("unsupported SCIM filter operator '{other}'"),
                ));
            }
        };
        let rest = iter.next().map(str::trim).ok_or_else(|| {
            ScimError::new(
                StatusCode::BAD_REQUEST,
                Some("invalidFilter"),
                "missing comparison value in SCIM filter",
            )
        })?;
        let value = unquote_scim_value(rest)?;
        clauses.push(FilterClause { attr, op, value });
    }
    if clauses.is_empty() {
        return Err(ScimError::new(
            StatusCode::BAD_REQUEST,
            Some("invalidFilter"),
            "empty SCIM filter expression",
        ));
    }
    Ok(clauses)
}

fn split_filter_and(raw: &str) -> Vec<&str> {
    let bytes = raw.as_bytes();
    let mut parts = Vec::new();
    let mut in_quotes = false;
    let mut escaped = false;
    let mut start = 0usize;
    let mut i = 0usize;

    while i < bytes.len() {
        let ch = bytes[i];
        if escaped {
            escaped = false;
            i += 1;
            continue;
        }
        if ch == b'\\' && in_quotes {
            escaped = true;
            i += 1;
            continue;
        }
        if ch == b'"' {
            in_quotes = !in_quotes;
            i += 1;
            continue;
        }
        if !in_quotes && i + 5 <= bytes.len() && bytes[i..i + 5].eq_ignore_ascii_case(b" and ") {
            parts.push(&raw[start..i]);
            i += 5;
            start = i;
            continue;
        }
        i += 1;
    }
    parts.push(&raw[start..]);
    parts
}

fn unquote_scim_value(raw: &str) -> std::result::Result<String, ScimError> {
    if raw.starts_with('"') {
        if raw.len() < 2 || !raw.ends_with('"') {
            return Err(ScimError::new(
                StatusCode::BAD_REQUEST,
                Some("invalidFilter"),
                "unterminated quoted string in SCIM filter",
            ));
        }
        let inner = &raw[1..raw.len() - 1];
        Ok(inner.replace("\\\"", "\"").replace("\\\\", "\\"))
    } else {
        Ok(raw.to_owned())
    }
}

fn match_str(candidate: Option<&str>, clause: &FilterClause) -> bool {
    let Some(cand) = candidate else {
        return false;
    };
    match clause.op {
        FilterOp::Eq => cand.eq_ignore_ascii_case(&clause.value),
        FilterOp::Co => cand
            .to_ascii_lowercase()
            .contains(&clause.value.to_ascii_lowercase()),
        FilterOp::Sw => cand
            .to_ascii_lowercase()
            .starts_with(&clause.value.to_ascii_lowercase()),
    }
}

fn validate_user_filter_clauses(clauses: &[FilterClause]) -> std::result::Result<(), ScimError> {
    for clause in clauses {
        if clause.attr == "active"
            && (clause.op != FilterOp::Eq
                || (!clause.value.eq_ignore_ascii_case("true")
                    && !clause.value.eq_ignore_ascii_case("false")))
        {
            return Err(ScimError::new(
                StatusCode::BAD_REQUEST,
                Some("invalidFilter"),
                "active filter must use 'eq' with boolean value 'true' or 'false'",
            ));
        }
    }
    Ok(())
}

fn match_user_filter(record: &ScimUserRecord, clause: &FilterClause) -> bool {
    match clause.attr.as_str() {
        "username" => match_str(Some(record.profile.username.as_str()), clause),
        "externalid" => match_str(record.profile.scim_external_id.as_deref(), clause),
        "displayname" => match_str(Some(record.profile.display_name.as_str()), clause),
        "emails.value" => match_str(record.profile.email.as_deref(), clause),
        "active" => {
            let expected = clause.value.eq_ignore_ascii_case("true");
            record.profile.active == expected
        }
        _ => false,
    }
}

fn match_group_filter(record: &ScimGroupRecord, clause: &FilterClause) -> bool {
    match clause.attr.as_str() {
        "displayname" => match_str(Some(record.display_name.as_str()), clause),
        "externalid" => match_str(record.external_id.as_deref(), clause),
        _ => false,
    }
}

fn normalize_pagination(start_index: Option<usize>, count: Option<usize>) -> (usize, usize) {
    let start = start_index.unwrap_or(1).max(1);
    let cnt = count.unwrap_or(DEFAULT_PAGE_COUNT).min(MAX_PAGE_COUNT);
    (start, cnt)
}

fn emit_scim_user_mutation_event(state: &AppState, user: &ScimUserRecord, revoked_sessions: u32) {
    if !user.profile.active {
        emit_scim_event(
            state,
            RealtimeEventKind::UserSessionsRevoked,
            "user",
            user.profile.id.to_string(),
            format!(
                "SCIM deactivated @{} and revoked {} active session(s)",
                user.profile.username, revoked_sessions
            ),
            Some(vec![user.profile.id]),
            EventSeverity::Warning,
        );
    } else {
        emit_scim_event(
            state,
            RealtimeEventKind::UserUpdated,
            "user",
            user.profile.id.to_string(),
            format!("SCIM updated user @{}", user.profile.username),
            Some(vec![user.profile.id]),
            EventSeverity::Info,
        );
    }
}

fn emit_scim_event(
    state: &AppState,
    kind: RealtimeEventKind,
    resource_kind: &'static str,
    resource_id: String,
    summary: String,
    target_user_ids: Option<Vec<Uuid>>,
    severity: EventSeverity,
) {
    state.events.publish(RealtimeEventDraft {
        kind,
        resource_kind: resource_kind.to_owned(),
        resource_id,
        parent_id: None,
        route_context: None,
        actor_id: None,
        actor_username: "scim".to_owned(),
        actor_role: "scim".to_owned(),
        summary,
        affected_user_ids: target_user_ids,
        severity,
    });
}
