//! Complete OpenAPI 3.1.0 specification generator for `unbak-server`.
//!
//! Served live at `GET /api/openapi.json` and exported to `docs/api/openapi.json` so `ui/`
//! generates TypeScript types directly from the server contract.

use std::sync::LazyLock;

use axum::body::Bytes;
use serde_json::{Value, json};

use crate::models::ClassificationLabel;

/// Build the complete OpenAPI 3.1.0 specification document as a [`serde_json::Value`].
pub fn build_openapi_spec() -> Value {
    json!({
        "openapi": "3.1.0",
        "info": {
            "title": "unbak Control Plane API",
            "version": env!("CARGO_PKG_VERSION"),
            "license": {
                "name": "Apache-2.0",
                "identifier": "Apache-2.0"
            },
            "description": "Control-plane REST API for unbak: catalog discovery, classification review, four-eyes policy governance, distributed partition leasing (ADR 0010), envelope-encrypted key refs (ADR 0008), and hash-chained audit logs."
        },
        "components": {
            "securitySchemes": {
                "bearerAuth": {
                    "type": "http",
                    "scheme": "bearer",
                    "bearerFormat": "ML-DSA-65",
                    "description": "ML-DSA-65 signed bearer token prefixed with `unbak_pqt_` (issued by POST /api/auth/login or POST /api/auth/tokens)"
                }
            },
            "schemas": build_schemas()
        },
        "paths": build_paths()
    })
}

/// Render the OpenAPI 3.1.0 specification as deterministically formatted pretty JSON.
///
/// # Errors
/// Returns a [`serde_json::Error`] only if JSON serialization fails.
pub fn openapi_json_pretty() -> serde_json::Result<String> {
    let mut out = serde_json::to_string_pretty(&build_openapi_spec())?;
    out.push('\n');
    Ok(out)
}

/// Return the compact OpenAPI 3.1.0 specification as pre-serialized JSON bytes cached in a
/// process-wide [`LazyLock`].
///
/// Subsequent calls return an O(1) reference-counted clone of the shared [`axum::body::Bytes`]
/// buffer without rebuilding or re-serializing the specification tree.
///
/// # Errors
/// Returns an error string only if JSON serialization of the static OpenAPI specification fails.
pub fn openapi_json_bytes() -> std::result::Result<Bytes, String> {
    static OPENAPI_JSON_BYTES: LazyLock<std::result::Result<Bytes, String>> = LazyLock::new(|| {
        serde_json::to_vec(&build_openapi_spec())
            .map(Bytes::from)
            .map_err(|err| err.to_string())
    });
    OPENAPI_JSON_BYTES.clone()
}

fn ref_schema(name: &str) -> Value {
    json!({ "$ref": format!("#/components/schemas/{name}") })
}

fn json_content(schema: Value) -> Value {
    json!({
        "content": {
            "application/json": {
                "schema": schema
            }
        }
    })
}

fn error_responses() -> Value {
    json!({
        "401": { "description": "Unauthorized", "content": { "application/json": { "schema": ref_schema("ErrorEnvelope") } } },
        "403": { "description": "Forbidden / RBAC or four-eyes violation", "content": { "application/json": { "schema": ref_schema("ErrorEnvelope") } } },
        "404": { "description": "Resource not found", "content": { "application/json": { "schema": ref_schema("ErrorEnvelope") } } },
        "408": { "description": "Request Timeout (default 30 s HTTP timeout; empty body)" },
        "409": { "description": "State or uniqueness conflict", "content": { "application/json": { "schema": ref_schema("ErrorEnvelope") } } },
        "422": { "description": "Validation error", "content": { "application/json": { "schema": ref_schema("ErrorEnvelope") } } }
    })
}

#[expect(clippy::too_many_arguments)]
fn op(
    operation_id: &str,
    tag: &str,
    summary: &str,
    secured: bool,
    params: Value,
    request_body: Option<Value>,
    ok_status: &str,
    ok_schema: Value,
) -> Value {
    let mut responses = error_responses();
    if let Value::Object(ref mut map) = responses {
        map.insert(
            ok_status.to_owned(),
            json!({
                "description": "Success",
                "content": {
                    "application/json": {
                        "schema": ok_schema
                    }
                }
            }),
        );
    }

    let mut obj = serde_json::Map::new();
    obj.insert("operationId".to_owned(), json!(operation_id));
    obj.insert("tags".to_owned(), json!([tag]));
    obj.insert("summary".to_owned(), json!(summary));
    if secured {
        obj.insert("security".to_owned(), json!([{ "bearerAuth": [] }]));
    }
    if let Value::Array(ref arr) = params
        && !arr.is_empty()
    {
        obj.insert("parameters".to_owned(), params);
    }
    if let Some(body) = request_body {
        obj.insert("requestBody".to_owned(), body);
    }
    obj.insert("responses".to_owned(), responses);
    Value::Object(obj)
}

fn with_400_response(mut operation: Value, description: &str) -> Value {
    if let Some(responses) = operation
        .get_mut("responses")
        .and_then(Value::as_object_mut)
    {
        responses.insert(
            "400".to_owned(),
            json!({
                "description": description,
                "content": {
                    "application/json": {
                        "schema": ref_schema("ErrorEnvelope")
                    }
                }
            }),
        );
    }
    operation
}

fn with_429_response(mut operation: Value, description: &str) -> Value {
    if let Some(responses) = operation
        .get_mut("responses")
        .and_then(Value::as_object_mut)
    {
        responses.insert(
            "429".to_owned(),
            json!({
                "description": description,
                "content": {
                    "application/json": {
                        "schema": ref_schema("ErrorEnvelope")
                    }
                }
            }),
        );
    }
    operation
}

fn with_rate_limit_response(operation: Value) -> Value {
    with_429_response(
        operation,
        "Too many concurrent audit verifications; retry shortly",
    )
}

fn path_param(name: &str, schema_type: &str, desc: &str) -> Value {
    json!({
        "name": name,
        "in": "path",
        "required": true,
        "description": desc,
        "schema": { "type": schema_type }
    })
}

fn req_body(schema_name: &str) -> Value {
    let mut body = json_content(ref_schema(schema_name));
    if let Value::Object(ref mut map) = body {
        map.insert("required".to_owned(), json!(true));
    }
    body
}

fn build_paths() -> Value {
    let id_param = path_param("id", "string", "Resource UUID");
    let job_id_param = path_param("job_id", "string", "Discovery job UUID");
    let ver_param = path_param("v", "integer", "Policy version number");
    let mut paths = serde_json::Map::new();
    let mut add = |path: &str, item: Value| {
        paths.insert(path.to_owned(), item);
    };

    add(
        "/healthz",
        json!({ "get": op("healthz", "system", "Service health check", false, json!([]), None, "200", ref_schema("HealthResponse")) }),
    );
    add(
        "/api/openapi.json",
        json!({ "get": op("getOpenApi", "system", "Serve OpenAPI 3.1.0 specification", false, json!([]), None, "200", json!({ "type": "object" })) }),
    );
    add(
        "/api/docs",
        json!({
            "get": {
                "operationId": "getApiDocs",
                "tags": ["system"],
                "summary": "Serve self-hosted interactive OpenAPI 3.1.0 explorer",
                "responses": {
                    "200": {
                        "description": "Interactive HTML API documentation explorer",
                        "content": { "text/html": { "schema": { "type": "string" } } }
                    },
                    "408": { "description": "Request Timeout (default 30 s HTTP timeout; empty body)" }
                }
            }
        }),
    );
    add(
        "/api/system/status",
        json!({ "get": op("getSystemStatus", "system", "Return active runtime storage mode, ephemeral-state flags, and live worker fleet summary", true, json!([]), None, "200", ref_schema("SystemStatusResponse")) }),
    );
    add(
        "/api/system/workers",
        json!({ "get": op("listSystemWorkers", "system", "List passively tracked unbak-worker instances with health state, uptime, and active lease metadata", true, json!([]), None, "200", json!({ "type": "array", "items": ref_schema("WorkerStatus") })) }),
    );
    let setting_key_param = path_param(
        "key",
        "string",
        "Canonical runtime environment setting key (e.g. public_url, probe_allow_private_networks)",
    );
    add(
        "/api/system/settings",
        json!({
            "get": op(
                "listSystemSettings",
                "system",
                "List effective live-reloadable and restart-only runtime environment settings with provenance and reload metadata",
                true,
                json!([]),
                None,
                "200",
                ref_schema("RuntimeEnvironmentSettingsResponse"),
            )
        }),
    );
    add(
        "/api/system/settings/{key}",
        json!({
            "put": with_400_response(
                op(
                    "updateSystemSetting",
                    "system",
                    "Save a validated live override for a reloadable runtime environment setting without restarting (system:settings_manage)",
                    true,
                    json!([setting_key_param.clone()]),
                    Some(req_body("UpdateRuntimeEnvironmentSettingRequest")),
                    "200",
                    ref_schema("RuntimeEnvironmentSettingEntry"),
                ),
                "Validation error (malformed value, out-of-range limit, or restart-only setting)",
            ),
            "delete": with_400_response(
                op(
                    "resetSystemSetting",
                    "system",
                    "Delete a live runtime environment setting override and restore the startup flag or built-in default immediately (system:settings_manage)",
                    true,
                    json!([setting_key_param]),
                    None,
                    "200",
                    ref_schema("RuntimeEnvironmentSettingEntry"),
                ),
                "Validation error (setting is restart-only)",
            ),
        }),
    );
    add(
        "/api/events/ws",
        json!({
            "get": {
                "operationId": "streamRealtimeEvents",
                "tags": ["realtime"],
                "summary": "Upgrade to an authenticated WebSocket stream of RBAC-filtered real-time control-plane notifications (in-band ML-DSA-65 auth frame; zero tokens in URL)",
                "responses": {
                    "101": {
                        "description": "Switching Protocols (WebSocket upgraded; streams RealtimeEvent frames after in-band auth; in-band authentication failures or revoked sessions close the socket with code 4401)",
                        "content": {
                            "application/json": {
                                "schema": ref_schema("RealtimeEvent")
                            }
                        }
                    },
                    "403": { "description": "Forbidden (disallowed WebSocket Origin header)", "content": { "application/json": { "schema": ref_schema("ErrorEnvelope") } } },
                    "429": { "description": "WebSocket concurrent connection limit exceeded (includes Retry-After)", "content": { "application/json": { "schema": ref_schema("ErrorEnvelope") } } },
                    "503": { "description": "Service Unavailable (server is shutting down)", "content": { "application/json": { "schema": ref_schema("ErrorEnvelope") } } }
                }
            }
        }),
    );
    add(
        "/api/crypto/pqc-keys",
        json!({ "get": op("getPqcKeys", "crypto", "Fetch active and retired NIST PQC public keys (ML-KEM-768 and ML-DSA-65)", false, json!([]), None, "200", ref_schema("PqcPublicKeysResponse")) }),
    );
    let mut pqc_challenge_op = op(
        "issuePqcChallenge",
        "crypto",
        "Issue a short-lived single-use challenge token scoped to the active ML-KEM-768 credential key",
        false,
        json!([]),
        None,
        "200",
        ref_schema("PqcChallengeResponse"),
    );
    if let Some(responses) = pqc_challenge_op
        .get_mut("responses")
        .and_then(Value::as_object_mut)
    {
        responses.insert(
            "408".to_owned(),
            json!({
                "description": "Request Timeout (default 10 s challenge timeout; empty body)"
            }),
        );
        responses.insert(
            "413".to_owned(),
            json!({
                "description": "Payload Too Large (challenge request body exceeds 1 KiB limit; empty body)"
            }),
        );
        responses.insert(
            "429".to_owned(),
            json!({
                "description": "Too many concurrent PQC challenge requests (load shed); retry after the indicated delay",
                "headers": {
                    "Retry-After": {
                        "description": "Suggested delay in seconds before retrying the challenge request",
                        "schema": { "type": "integer", "minimum": 1 }
                    }
                },
                "content": {
                    "application/json": {
                        "schema": ref_schema("ErrorEnvelope")
                    }
                }
            }),
        );
    }
    add(
        "/api/crypto/pqc-challenge",
        json!({ "post": pqc_challenge_op }),
    );
    add(
        "/api/crypto/pqc-keys/rotate",
        json!({ "post": op("rotatePqcKeys", "crypto", "Rotate active ML-KEM-768 and/or ML-DSA-65 keypairs (keys:manage)", true, json!([]), Some(req_body("RotatePqcKeysRequest")), "200", ref_schema("PqcPublicKeysResponse")) }),
    );
    let mut login_op = op(
        "login",
        "auth",
        "Authenticate with local username and ML-KEM-768 encapsulated password (Argon2id + ML-DSA-65 bearer token)",
        false,
        json!([]),
        Some(req_body("LoginRequest")),
        "200",
        ref_schema("LoginResponse"),
    );
    if let Some(responses) = login_op.get_mut("responses").and_then(Value::as_object_mut) {
        responses.insert(
            "408".to_owned(),
            json!({
                "description": "Request Timeout (default 10 s login timeout; empty body)"
            }),
        );
        responses.insert(
            "413".to_owned(),
            json!({
                "description": "Payload Too Large (login request body exceeds 16 KiB limit; empty body)"
            }),
        );
        responses.insert(
            "429".to_owned(),
            json!({
                "description": "Too many concurrent login requests (load shed); retry after the indicated delay",
                "headers": {
                    "Retry-After": {
                        "description": "Suggested delay in seconds before retrying the login request",
                        "schema": { "type": "integer", "minimum": 1 }
                    }
                },
                "content": {
                    "application/json": {
                        "schema": ref_schema("ErrorEnvelope")
                    }
                }
            }),
        );
    }
    add("/api/auth/login", json!({ "post": login_op }));
    add(
        "/api/auth/oidc/status",
        json!({
            "get": op(
                "getOidcStatus",
                "auth",
                "Return public OIDC SSO capability flags (enabled state, provider label, and SSO-only enforcement)",
                false,
                json!([]),
                None,
                "200",
                ref_schema("OidcStatusResponse")
            )
        }),
    );
    add(
        "/api/auth/oidc/authorize",
        json!({
            "get": {
                "operationId": "oidcAuthorize",
                "tags": ["auth"],
                "summary": "Redirect the browser to the configured OIDC identity provider with PKCE (S256), state, nonce, and a browser-bound CSRF cookie",
                "security": [],
                "parameters": [
                    {
                        "name": "return_to",
                        "in": "query",
                        "required": false,
                        "schema": { "type": "string" },
                        "description": "Optional safe relative console path to restore after callback exchange"
                    }
                ],
                "responses": {
                    "302": { "description": "Redirect to OIDC identity provider authorization endpoint" },
                    "404": { "description": "OIDC SSO is not enabled", "content": { "application/json": { "schema": ref_schema("ErrorEnvelope") } } }
                }
            }
        }),
    );
    add(
        "/api/auth/oidc/callback",
        json!({
            "get": {
                "operationId": "oidcCallback",
                "tags": ["auth"],
                "summary": "Validate OIDC callback state/nonce/PKCE, verify ID token against issuer JWKS, sync RBAC roles, mint an ML-DSA-65 session, and redirect with a single-use exchange code",
                "security": [],
                "parameters": [
                    { "name": "code", "in": "query", "required": false, "schema": { "type": "string" } },
                    { "name": "state", "in": "query", "required": false, "schema": { "type": "string" } },
                    { "name": "error", "in": "query", "required": false, "schema": { "type": "string" } },
                    { "name": "error_description", "in": "query", "required": false, "schema": { "type": "string" } }
                ],
                "responses": {
                    "302": { "description": "Redirect to /auth/oidc/callback with a short-lived single-use exchange code" },
                    "401": { "description": "Invalid state, nonce, cookie, PKCE verifier, ID token signature, or unmapped groups", "content": { "application/json": { "schema": ref_schema("ErrorEnvelope") } } },
                    "404": { "description": "OIDC SSO is not enabled", "content": { "application/json": { "schema": ref_schema("ErrorEnvelope") } } }
                }
            }
        }),
    );
    add(
        "/api/auth/oidc/exchange",
        json!({
            "post": op(
                "oidcExchange",
                "auth",
                "Exchange a short-lived single-use OIDC callback code for a LoginResponse containing the ML-DSA-65 bearer token",
                false,
                json!([]),
                Some(req_body("OidcExchangeRequest")),
                "200",
                ref_schema("LoginResponse")
            )
        }),
    );
    add(
        "/api/auth/oidc/config",
        json!({
            "get": op(
                "getOidcAdminConfig",
                "auth",
                "Return read-only active OIDC SSO deployment configuration (issuer URL, callback URI, enforcement state, and group-to-role mappings; never exposes client secrets; requires users:manage)",
                true,
                json!([]),
                None,
                "200",
                ref_schema("OidcAdminConfigResponse")
            )
        }),
    );
    add(
        "/api/auth/me",
        json!({ "get": op("getMe", "auth", "Return current authenticated user profile, assigned roles, and effective permissions", true, json!([]), None, "200", ref_schema("UserProfile")) }),
    );
    let mut change_password_op = op(
        "changePassword",
        "auth",
        "Change the authenticated user's own local password (ML-KEM-768 or TLS plaintext), revoke sibling sessions, and rotate the active ML-DSA-65 bearer token",
        true,
        json!([]),
        Some(req_body("ChangePasswordRequest")),
        "200",
        ref_schema("ChangePasswordResponse"),
    );
    if let Some(responses) = change_password_op
        .get_mut("responses")
        .and_then(Value::as_object_mut)
    {
        responses.insert(
            "408".to_owned(),
            json!({
                "description": "Request Timeout (default 10 s credential timeout; empty body)"
            }),
        );
        responses.insert(
            "413".to_owned(),
            json!({
                "description": "Payload Too Large (request body exceeds 16 KiB limit; empty body)"
            }),
        );
        responses.insert(
            "429".to_owned(),
            json!({
                "description": "Too many concurrent password verification requests (load shed); retry after the indicated delay",
                "headers": {
                    "Retry-After": {
                        "description": "Suggested delay in seconds before retrying",
                        "schema": { "type": "integer", "minimum": 1 }
                    }
                },
                "content": {
                    "application/json": {
                        "schema": ref_schema("ErrorEnvelope")
                    }
                }
            }),
        );
    }
    add(
        "/api/auth/change-password",
        json!({ "post": change_password_op }),
    );
    add(
        "/api/auth/logout",
        json!({ "post": op("logout", "auth", "Revoke the caller's current bearer token hash and record an auth.logout audit event", true, json!([]), None, "200", ref_schema("LogoutResponse")) }),
    );
    add(
        "/api/auth/logout-all",
        json!({ "post": op("logoutOtherSessions", "auth", "Revoke all active interactive sessions owned by the caller except the current bearer token while preserving personal API tokens, and record an auth.sessions_revoked_other audit event", true, json!([]), None, "200", ref_schema("LogoutOtherSessionsResponse")) }),
    );
    add(
        "/api/auth/sessions",
        json!({ "get": op("listSessions", "auth", "List active interactive sessions owned by the authenticated user (excluding personal API tokens; raw tokens and hashes are never returned)", true, json!([]), None, "200", json!({ "type": "array", "items": ref_schema("ActiveSessionSummary") })) }),
    );
    add(
        "/api/auth/sessions/{id}",
        json!({ "delete": op("revokeSession", "auth", "Revoke a single active interactive session owned by the authenticated user without affecting other sessions or personal API tokens, and record an auth.session_revoked audit event", true, json!([id_param.clone()]), None, "200", ref_schema("RevokeSessionResponse")) }),
    );
    add(
        "/api/auth/tokens",
        json!({
            "get": op("listApiTokens", "auth", "List the authenticated user's personal API token metadata ordered newest first (secrets and hashes are never returned)", true, json!([]), None, "200", json!({ "type": "array", "items": ref_schema("ApiTokenSummary") })),
            "post": op("createApiToken", "auth", "Create a named personal ML-DSA-65 API token (returns cleartext access_token once; up to 25 active tokens per user)", true, json!([]), Some(req_body("CreateApiTokenRequest")), "201", ref_schema("CreateApiTokenResponse"))
        }),
    );
    add(
        "/api/auth/tokens/{id}",
        json!({
            "delete": op("revokeApiToken", "auth", "Revoke a single personal API token owned by the authenticated user without invalidating other tokens or interactive sessions", true, json!([id_param.clone()]), None, "200", ref_schema("RevokeApiTokenResponse"))
        }),
    );
    add(
        "/api/auth/applications",
        json!({
            "get": op("listOAuthApplications", "auth", "List workspace-owned OAuth2 applications ordered newest first (never returns client secrets or hashes; users:manage)", true, json!([]), None, "200", json!({ "type": "array", "items": ref_schema("OAuthApplicationSummary") })),
            "post": op("createOAuthApplication", "auth", "Create a workspace-owned OAuth2 application for machine client_credentials authentication (returns cleartext client_secret once; users:manage)", true, json!([]), Some(req_body("CreateOAuthApplicationRequest")), "201", ref_schema("CreateOAuthApplicationResponse"))
        }),
    );
    add(
        "/api/auth/applications/{id}",
        json!({
            "patch": op("updateOAuthApplication", "auth", "Update an active workspace OAuth2 application's name, description, scopes, or token TTL (users:manage)", true, json!([id_param.clone()]), Some(req_body("UpdateOAuthApplicationRequest")), "200", ref_schema("OAuthApplicationSummary")),
            "delete": op("revokeOAuthApplication", "auth", "Revoke a workspace OAuth2 application and immediately invalidate its credentials and any active minted bearer tokens (users:manage)", true, json!([id_param.clone()]), None, "200", ref_schema("RevokeOAuthApplicationResponse"))
        }),
    );
    add(
        "/api/auth/applications/{id}/rotate-secret",
        json!({
            "post": op("rotateOAuthApplicationSecret", "auth", "Rotate an active workspace OAuth2 application's client_secret with an optional overlap window (returns new cleartext client_secret once; users:manage)", true, json!([id_param.clone()]), Some(json!({ "required": false, "content": { "application/json": { "schema": ref_schema("RotateOAuthApplicationSecretRequest") } } })), "200", ref_schema("RotateOAuthApplicationSecretResponse"))
        }),
    );
    add(
        "/api/auth/oauth/token",
        json!({
            "post": with_429_response(
                op(
                    "exchangeOAuthToken",
                    "auth",
                    "Exchange workspace OAuth2 client_credentials (application/x-www-form-urlencoded or application/json) for a short-lived ML-DSA-65 signed unbak_pqt_ bearer token",
                    false,
                    json!([]),
                    Some(json!({
                        "required": true,
                        "content": {
                            "application/x-www-form-urlencoded": { "schema": ref_schema("OAuthTokenRequest") },
                            "application/json": { "schema": ref_schema("OAuthTokenRequest") }
                        }
                    })),
                    "200",
                    ref_schema("OAuthTokenResponse"),
                ),
                "OAuth2 token exchange rate limit or Argon2id verification concurrency limit reached; retry shortly",
            )
        }),
    );
    add(
        "/api/permissions",
        json!({ "get": op("listPermissions", "rbac", "List all granular control-plane permissions with metadata and risk classification", true, json!([]), None, "200", json!({ "type": "array", "items": ref_schema("PermissionInfo") })) }),
    );
    let token_param = json!({
        "name": "token",
        "in": "path",
        "required": true,
        "schema": { "type": "string" }
    });
    add(
        "/api/users",
        json!({
            "get": op("listUsers", "users", "List all user accounts, roles, effective permissions, overrides, and session counts (users:manage)", true, json!([]), None, "200", json!({ "type": "array", "items": ref_schema("UserProfile") })),
            "post": op("createUser", "users", "Create a new local user with ML-KEM-768 protected password (users:manage)", true, json!([]), Some(req_body("CreateUserRequest")), "201", ref_schema("UserProfile"))
        }),
    );
    add(
        "/api/users/invitations",
        json!({
            "get": op("listUserInvitations", "users", "List workspace user invitations with delivery status and expiry (never returns raw tokens; users:manage)", true, json!([]), None, "200", ref_schema("ListUserInvitationsResponse")),
            "post": op("createUserInvitation", "users", "Create a time-limited email invitation, send via workspace SMTP when configured, and return a one-time activation link (users:manage)", true, json!([]), Some(req_body("CreateUserInvitationRequest")), "201", ref_schema("CreateUserInvitationResponse"))
        }),
    );
    add(
        "/api/users/invitations/{id}/resend",
        json!({
            "post": op("resendUserInvitation", "users", "Rotate a pending or expired invitation token, re-attempt SMTP delivery, and return a one-time activation link (users:manage)", true, json!([id_param.clone()]), None, "200", ref_schema("CreateUserInvitationResponse"))
        }),
    );
    add(
        "/api/users/invitations/{id}/revoke",
        json!({
            "post": op("revokeUserInvitation", "users", "Revoke an open user invitation so it can no longer be redeemed (users:manage)", true, json!([id_param.clone()]), None, "200", ref_schema("RevokeUserInvitationResponse"))
        }),
    );
    add(
        "/api/invitations/{token}",
        json!({
            "get": op("validateUserInvitation", "auth", "Validate a public invitation token before self-service account activation", false, json!([token_param.clone()]), None, "200", ref_schema("ValidateInvitationResponse"))
        }),
    );
    add(
        "/api/invitations/{token}/accept",
        json!({
            "post": op("acceptUserInvitation", "auth", "Redeem a single-use invitation token with a user-chosen password (ML-KEM-768 or TLS) and sign in", false, json!([token_param.clone()]), Some(req_body("AcceptInvitationRequest")), "200", ref_schema("LoginResponse"))
        }),
    );
    add(
        "/api/auth/signup/status",
        json!({
            "get": op("getSignupStatus", "auth", "Check whether opt-in self-service account registration is enabled", false, json!([]), None, "200", ref_schema("SignupStatusResponse"))
        }),
    );
    add(
        "/api/auth/signup",
        json!({
            "post": with_429_response(
                op("signup", "auth", "Self-register a new account with an allowed corporate email domain and ML-KEM-768 encrypted password", false, json!([]), Some(req_body("SignupRequest")), "201", ref_schema("LoginResponse")),
                "Authentication concurrency limit reached; retry shortly",
            )
        }),
    );
    add(
        "/api/auth/password-reset/status",
        json!({
            "get": op("getPasswordResetStatus", "auth", "Check whether workspace SMTP relay is active for self-service password recovery", false, json!([]), None, "200", ref_schema("PasswordResetStatusResponse"))
        }),
    );
    add(
        "/api/auth/password-reset/request",
        json!({
            "post": op("requestPasswordReset", "auth", "Request a 1-hour self-service password reset email via workspace SMTP", false, json!([]), Some(req_body("RequestPasswordResetRequest")), "200", ref_schema("RequestPasswordResetResponse"))
        }),
    );
    add(
        "/api/auth/password-reset/{token}",
        json!({
            "get": op("validatePasswordReset", "auth", "Validate a public self-service password reset token", false, json!([token_param.clone()]), None, "200", ref_schema("ValidatePasswordResetResponse"))
        }),
    );
    add(
        "/api/auth/password-reset/{token}/confirm",
        json!({
            "post": op("confirmPasswordReset", "auth", "Redeem a single-use password reset token with a new password (ML-KEM-768 or TLS) and revoke active sessions", false, json!([token_param]), Some(req_body("ConfirmPasswordResetRequest")), "200", ref_schema("ConfirmPasswordResetResponse"))
        }),
    );
    add(
        "/api/users/{id}",
        json!({
            "patch": op("updateUser", "users", "Update user profile, active status, assigned roles, or permission overrides (users:manage)", true, json!([id_param.clone()]), Some(req_body("UpdateUserRequest")), "200", ref_schema("UserProfile")),
            "delete": op("deleteUser", "users", "Delete a user account (users:manage; self and last-admin deletion blocked)", true, json!([id_param.clone()]), None, "200", ref_schema("DeleteUserResponse"))
        }),
    );
    add(
        "/api/users/{id}/reset-password",
        json!({ "post": op("resetUserPassword", "users", "Reset a user's password via ML-KEM-768 and immediately revoke active sessions (users:manage)", true, json!([id_param.clone()]), Some(req_body("ResetPasswordRequest")), "200", ref_schema("RevokeSessionsResponse")) }),
    );
    add(
        "/api/users/{id}/revoke-sessions",
        json!({ "post": op("revokeUserSessions", "users", "Immediately revoke all active bearer tokens for a user (users:manage)", true, json!([id_param.clone()]), None, "200", ref_schema("RevokeSessionsResponse")) }),
    );
    add(
        "/api/scim/tokens",
        json!({
            "get": op("listScimTokens", "scim", "List SCIM 2.0 bearer tokens and lifecycle metadata without exposing hashes or plaintext (users:manage)", true, json!([]), None, "200", json!({ "type": "array", "items": ref_schema("ScimTokenSummary") })),
            "post": op("createScimToken", "scim", "Generate a new SCIM 2.0 bearer token for IdP provisioning; plaintext returned once (users:manage, roles:manage)", true, json!([]), Some(req_body("CreateScimTokenRequest")), "201", ref_schema("CreateScimTokenResponse"))
        }),
    );
    add(
        "/api/scim/tokens/{id}",
        json!({
            "delete": op("revokeScimToken", "scim", "Revoke a SCIM 2.0 bearer token immediately (users:manage, roles:manage)", true, json!([id_param.clone()]), None, "200", ref_schema("ScimTokenSummary"))
        }),
    );
    add(
        "/api/scim/groups",
        json!({
            "get": op("listScimGroups", "scim", "List synced SCIM 2.0 IdP groups, member counts, and mapped unbak RBAC roles (users:manage)", true, json!([]), None, "200", json!({ "type": "array", "items": ref_schema("ScimGroupSummary") }))
        }),
    );
    add(
        "/api/scim/groups/{id}/mapping",
        json!({
            "put": op("updateScimGroupMapping", "scim", "Map or unmap a synced SCIM 2.0 IdP group to an unbak RBAC role and sync member roles immediately (users:manage)", true, json!([id_param.clone()]), Some(req_body("UpdateScimGroupMappingRequest")), "200", ref_schema("ScimGroupSummary"))
        }),
    );
    add(
        "/api/scim/activity",
        json!({
            "get": op(
                "listScimActivity",
                "scim",
                "List recent PQC-signed SCIM 2.0 provisioning activity entries from the audit log (users:manage)",
                true,
                json!([{
                    "name": "limit",
                    "in": "query",
                    "required": false,
                    "schema": { "type": "integer", "minimum": 1, "maximum": 200, "default": 50 }
                }]),
                None,
                "200",
                json!({ "type": "array", "items": ref_schema("ScimActivityEntry") })
            )
        }),
    );
    add(
        "/api/roles",
        json!({
            "get": op("listRoles", "roles", "List built-in and custom roles with granular permission matrices (users:manage or roles:manage)", true, json!([]), None, "200", json!({ "type": "array", "items": ref_schema("RoleRecord") })),
            "post": op("createRole", "roles", "Create a custom RBAC role with granular permissions (roles:manage)", true, json!([]), Some(req_body("CreateRoleRequest")), "201", ref_schema("RoleRecord"))
        }),
    );
    add(
        "/api/roles/{id}",
        json!({
            "patch": op("updateRole", "roles", "Update a role's metadata or permission matrix (roles:manage)", true, json!([id_param.clone()]), Some(req_body("UpdateRoleRequest")), "200", ref_schema("RoleRecord")),
            "delete": op("deleteRole", "roles", "Delete an unassigned custom role (roles:manage)", true, json!([id_param.clone()]), None, "200", ref_schema("DeleteRoleResponse"))
        }),
    );
    let user_id_param = json!({
        "name": "user_id",
        "in": "path",
        "required": true,
        "schema": { "type": "string", "format": "uuid" }
    });
    add(
        "/api/groups",
        json!({
            "get": op("listGroups", "groups", "List named user groups with assigned RBAC roles, members, and resolved effective permissions (users:manage or roles:manage)", true, json!([]), None, "200", json!({ "type": "array", "items": ref_schema("UserGroupRecord") })),
            "post": op("createGroup", "groups", "Create a named user group with optional OIDC claim binding and initial roles (users:manage; roles:manage when roles are provided)", true, json!([]), Some(req_body("CreateGroupRequest")), "201", ref_schema("UserGroupRecord"))
        }),
    );
    add(
        "/api/groups/{id}",
        json!({
            "get": op("getGroup", "groups", "Get a named user group with its members, roles, and resolved effective permissions (users:manage or roles:manage)", true, json!([id_param.clone()]), None, "200", ref_schema("UserGroupRecord")),
            "patch": op("updateGroup", "groups", "Update a user group's display name, description, external OIDC claim, or role bindings (users:manage for metadata, roles:manage for roles)", true, json!([id_param.clone()]), Some(req_body("UpdateGroupRequest")), "200", ref_schema("UserGroupRecord")),
            "delete": op("deleteGroup", "groups", "Delete a user group and immediately revoke active sessions for all affected members (users:manage)", true, json!([id_param.clone()]), None, "200", ref_schema("DeleteGroupResponse"))
        }),
    );
    add(
        "/api/groups/{id}/members",
        json!({
            "post": op("addGroupMember", "groups", "Add a user to a named user group with separation-of-duties enforcement (users:manage)", true, json!([id_param.clone()]), Some(req_body("AddGroupMemberRequest")), "200", ref_schema("UserGroupRecord"))
        }),
    );
    add(
        "/api/groups/{id}/members/{user_id}",
        json!({
            "delete": op("removeGroupMember", "groups", "Remove a user from a named user group and immediately revoke their active sessions (users:manage)", true, json!([id_param.clone(), user_id_param]), None, "200", ref_schema("UserGroupRecord"))
        }),
    );
    add(
        "/api/groups/{id}/roles",
        json!({
            "put": op("setGroupRoles", "groups", "Replace a user group's assigned RBAC roles with separation-of-duties enforcement and immediate session revocation when roles are removed (roles:manage)", true, json!([id_param.clone()]), Some(req_body("SetGroupRolesRequest")), "200", ref_schema("UserGroupRecord"))
        }),
    );
    let group_id_param = json!({
        "name": "group_id",
        "in": "path",
        "required": true,
        "schema": { "type": "string", "format": "uuid" }
    });
    add(
        "/api/workspaces",
        json!({
            "get": op(
                "listWorkspaces",
                "workspaces",
                "List workspaces accessible to the authenticated caller with caller role and resource counts",
                true,
                json!([
                    {
                        "name": "include_archived",
                        "in": "query",
                        "required": false,
                        "description": "Include archived workspaces (platform admins only; default false)",
                        "schema": { "type": "boolean", "default": false }
                    }
                ]),
                None,
                "200",
                json!({ "type": "array", "items": ref_schema("WorkspaceSummary") })
            ),
            "post": op(
                "createWorkspace",
                "workspaces",
                "Create a new multi-tenant workspace (platform admins only)",
                true,
                json!([]),
                Some(req_body("CreateWorkspaceRequest")),
                "201",
                ref_schema("Workspace")
            )
        }),
    );
    add(
        "/api/workspaces/{id}",
        json!({
            "get": op(
                "getWorkspace",
                "workspaces",
                "Get workspace details including direct member and group role bindings",
                true,
                json!([id_param.clone()]),
                None,
                "200",
                ref_schema("WorkspaceDetail")
            ),
            "patch": op(
                "updateWorkspace",
                "workspaces",
                "Update workspace metadata or archive/unarchive status (platform admins only)",
                true,
                json!([id_param.clone()]),
                Some(req_body("UpdateWorkspaceRequest")),
                "200",
                ref_schema("Workspace")
            )
        }),
    );
    add(
        "/api/workspaces/{id}/members/{user_id}",
        json!({
            "put": op(
                "setWorkspaceMemberRoles",
                "workspaces",
                "Assign or update a user's direct RBAC roles inside a workspace (platform admins only)",
                true,
                json!([id_param.clone(), user_id_param.clone()]),
                Some(req_body("SetWorkspaceMemberRolesRequest")),
                "200",
                ref_schema("WorkspaceDetail")
            ),
            "delete": op(
                "removeWorkspaceMember",
                "workspaces",
                "Remove a user's direct membership from a workspace (platform admins only)",
                true,
                json!([id_param.clone(), user_id_param]),
                None,
                "200",
                ref_schema("RemoveWorkspaceBindingResponse")
            )
        }),
    );
    add(
        "/api/workspaces/{id}/groups/{group_id}",
        json!({
            "put": op(
                "setWorkspaceGroupRoles",
                "workspaces",
                "Bind or update a user group's RBAC roles inside a workspace (platform admins only)",
                true,
                json!([id_param.clone(), group_id_param.clone()]),
                Some(req_body("SetWorkspaceGroupRolesRequest")),
                "200",
                ref_schema("WorkspaceDetail")
            ),
            "delete": op(
                "removeWorkspaceGroup",
                "workspaces",
                "Remove a user group role binding from a workspace (platform admins only)",
                true,
                json!([id_param.clone(), group_id_param]),
                None,
                "200",
                ref_schema("RemoveWorkspaceBindingResponse")
            )
        }),
    );
    add(
        "/api/connections",
        json!({
            "get": op("listConnections", "connections", "List configured source connections", true, json!([]), None, "200", json!({ "type": "array", "items": ref_schema("Connection") })),
            "post": op("createConnection", "connections", "Create a source connection (connections:manage)", true, json!([]), Some(req_body("CreateConnectionRequest")), "201", ref_schema("Connection"))
        }),
    );
    add(
        "/api/connections/overview",
        json!({
            "get": op(
                "listConnectionsOverview",
                "connections",
                "List configured source connections paired with bounded slices of their recent snapshots and discovery jobs",
                true,
                json!([
                    {
                        "name": "snapshot_limit",
                        "in": "query",
                        "required": false,
                        "description": "Maximum number of newest snapshots to return per connection (default 20, clamped to 1..=100; returned in (discovered_at, id) ascending order)",
                        "schema": { "type": "integer", "minimum": 1, "maximum": 100, "default": 20 }
                    },
                    {
                        "name": "discovery_job_limit",
                        "in": "query",
                        "required": false,
                        "description": "Maximum number of newest discovery jobs to return per connection (default 5, clamped to 1..=100; returned newest first)",
                        "schema": { "type": "integer", "minimum": 1, "maximum": 100, "default": 5 }
                    }
                ]),
                None,
                "200",
                json!({ "type": "array", "items": ref_schema("ConnectionOverview") })
            )
        }),
    );
    add(
        "/api/governance/readiness",
        json!({
            "get": op(
                "getGovernanceReadiness",
                "governance",
                "Return lightweight O(1) workspace readiness booleans for connections and snapshots",
                true,
                json!([]),
                None,
                "200",
                ref_schema("GovernanceReadiness")
            )
        }),
    );
    add(
        "/api/onboarding/sample-dataset",
        json!({
            "post": op(
                "seedSampleDataset",
                "onboarding",
                "Idempotently seed a synthetic healthcare sample dataset (1 source, 1 sink, 1 snapshot, 4 tables, 5 masked classification suggestions; connections:manage)",
                true,
                json!([]),
                None,
                "200",
                ref_schema("SeedSampleDatasetResponse")
            ),
            "delete": op(
                "deleteSampleDataset",
                "onboarding",
                "Remove synthetic sample dataset records while preserving user-created resources. Returns 409 Conflict if policies or pipelines still reference sample resources unless cascade=true (connections:manage; cascade=true also requires policies:author and pipelines:manage)",
                true,
                json!([
                    {
                        "name": "cascade",
                        "in": "query",
                        "required": false,
                        "description": "When true, atomically delete sample-bound policies, policy versions, approvals, and pipelines along with sample snapshots, connections, and sinks (blocked with 409 Conflict if any dependent run is active).",
                        "schema": { "type": "boolean", "default": false }
                    }
                ]),
                None,
                "200",
                ref_schema("DeleteSampleDatasetResponse")
            )
        }),
    );
    add(
        "/api/connections/credential-keys",
        json!({
            "get": op(
                "listConnectionCredentialKeys",
                "connections",
                "List credential-purpose secret metadata references usable for source connections and target sinks (connections:manage or keys:read; metadata only per ADR 0008)",
                true,
                json!([]),
                None,
                "200",
                json!({ "type": "array", "items": ref_schema("SecretRef") })
            )
        }),
    );
    add(
        "/api/connections/test",
        json!({
            "post": with_429_response(
                op("testConnectionDraft", "connections", "Run a worker-dispatched test probe for a draft source connection (connections:manage)", true, json!([]), Some(req_body("TestConnectionRequest")), "200", ref_schema("ConnectionTestResponse")),
                "Test probe concurrency limit reached; retry shortly"
            )
        }),
    );
    add(
        "/api/connections/{id}",
        json!({
            "get": op("getConnection", "connections", "Get a single source connection by ID (catalog:read)", true, json!([id_param.clone()]), None, "200", ref_schema("Connection")),
            "patch": op("updateConnection", "connections", "Update a source connection (connections:manage)", true, json!([id_param.clone()]), Some(req_body("UpdateConnectionRequest")), "200", ref_schema("Connection")),
            "delete": op("deleteConnection", "connections", "Delete an unused source connection (connections:manage; 409 Conflict if referenced)", true, json!([id_param.clone()]), None, "200", ref_schema("DeleteConnectionResponse"))
        }),
    );
    add(
        "/api/connections/{id}/test",
        json!({
            "post": with_429_response(
                op("testConnection", "connections", "Run a worker-dispatched test probe for a registered source connection (connections:manage)", true, json!([id_param.clone()]), None, "200", ref_schema("ConnectionTestResponse")),
                "Test probe concurrency limit reached; retry shortly"
            )
        }),
    );
    add(
        "/api/sinks",
        json!({
            "get": op("listSinks", "sinks", "List configured target sinks", true, json!([]), None, "200", json!({ "type": "array", "items": ref_schema("SinkRecord") })),
            "post": op("createSink", "sinks", "Create a target sink (connections:manage)", true, json!([]), Some(req_body("CreateSinkRequest")), "201", ref_schema("SinkRecord"))
        }),
    );
    add(
        "/api/sinks/test",
        json!({
            "post": with_429_response(
                op("testSinkDraft", "sinks", "Run a worker-dispatched test probe for a draft target sink (connections:manage)", true, json!([]), Some(req_body("TestSinkRequest")), "200", ref_schema("ConnectionTestResponse")),
                "Test probe concurrency limit reached; retry shortly"
            )
        }),
    );
    add(
        "/api/sinks/{id}",
        json!({
            "get": op("getSink", "sinks", "Get a single target sink by ID (catalog:read)", true, json!([id_param.clone()]), None, "200", ref_schema("SinkRecord")),
            "patch": op("updateSink", "sinks", "Update a target sink (connections:manage)", true, json!([id_param.clone()]), Some(req_body("UpdateSinkRequest")), "200", ref_schema("SinkRecord")),
            "delete": op("deleteSink", "sinks", "Delete an unused target sink (connections:manage; 409 Conflict if referenced)", true, json!([id_param.clone()]), None, "200", ref_schema("DeleteSinkResponse"))
        }),
    );
    add(
        "/api/sinks/{id}/policy-tables",
        json!({
            "get": op(
                "listSinkPolicyTables",
                "sinks",
                "List deduplicated policy-version table-name projections for pipelines targeting a sink (catalog:read)",
                true,
                json!([id_param.clone()]),
                None,
                "200",
                json!({ "type": "array", "items": ref_schema("SinkPolicyTablesEntry") })
            )
        }),
    );
    add(
        "/api/sinks/{id}/test",
        json!({
            "post": with_429_response(
                op("testSink", "sinks", "Run a worker-dispatched test probe for a registered target sink (connections:manage)", true, json!([id_param.clone()]), None, "200", ref_schema("ConnectionTestResponse")),
                "Test probe concurrency limit reached; retry shortly"
            )
        }),
    );
    add(
        "/api/probe-jobs/{job_id}",
        json!({
            "get": op("getProbeJob", "connections", "Fetch the current state of a worker-dispatched connection or sink probe job (connections:manage)", true, json!([job_id_param.clone()]), None, "200", ref_schema("ProbeJob"))
        }),
    );
    add(
        "/api/connections/{id}/snapshots",
        json!({ "get": op("listSnapshots", "catalog", "List snapshots discovered for a connection", true, json!([id_param.clone()]), None, "200", json!({ "type": "array", "items": ref_schema("SourceSnapshot") })) }),
    );
    add(
        "/api/connections/{id}/discover",
        json!({
            "post": with_429_response(
                op(
                    "enqueueDiscoveryJob",
                    "catalog",
                    "Enqueue an asynchronous worker-driven snapshot discovery scan (connections:manage)",
                    true,
                    json!([id_param.clone()]),
                    None,
                    "202",
                    ref_schema("DiscoveryJob")
                ),
                "Discovery job queue capacity reached; try again later"
            )
        }),
    );
    add(
        "/api/connections/{id}/discovery-jobs",
        json!({ "get": op("listDiscoveryJobs", "catalog", "List asynchronous snapshot discovery jobs for a connection", true, json!([id_param.clone()]), None, "200", json!({ "type": "array", "items": ref_schema("DiscoveryJob") })) }),
    );
    add(
        "/api/connections/{id}/discovery-jobs/{job_id}/cancel",
        json!({ "post": op("cancelDiscoveryJob", "catalog", "Cancel an active (pending or leased) snapshot discovery job (connections:manage)", true, json!([id_param.clone(), job_id_param.clone()]), None, "200", ref_schema("DiscoveryJob")) }),
    );
    add(
        "/api/snapshots/{id}/catalog",
        json!({ "get": op("getCatalog", "catalog", "Get tables, columns, FKs, docs, and approved classifications for a snapshot", true, json!([id_param.clone()]), None, "200", ref_schema("CatalogResponse")) }),
    );
    add(
        "/api/schema-changes",
        json!({
            "get": op(
                "listSchemaChanges",
                "catalog",
                "List persisted schema drift records with optional connection, snapshot, status, severity, and pagination filters (catalog:read)",
                true,
                json!([
                    { "name": "connection_id", "in": "query", "required": false, "schema": { "type": "string", "format": "uuid" } },
                    { "name": "snapshot_id", "in": "query", "required": false, "schema": { "type": "string", "format": "uuid" } },
                    { "name": "status", "in": "query", "required": false, "schema": ref_schema("SchemaChangeStatus") },
                    { "name": "severity", "in": "query", "required": false, "schema": ref_schema("SchemaChangeSeverity") },
                    {
                        "name": "limit",
                        "in": "query",
                        "required": false,
                        "description": "Maximum number of schema changes to return (default 100, max 500)",
                        "schema": { "type": "integer", "minimum": 1, "maximum": 500 }
                    },
                    {
                        "name": "offset",
                        "in": "query",
                        "required": false,
                        "description": "Zero-based starting offset into the canonical schema-change ordering (default 0)",
                        "schema": { "type": "integer", "minimum": 0 }
                    }
                ]),
                None,
                "200",
                json!({ "type": "array", "items": ref_schema("SchemaChange") })
            )
        }),
    );
    add(
        "/api/schema-changes/summary",
        json!({
            "get": op(
                "getSchemaChangesSummary",
                "catalog",
                "Get lightweight counts of unresolved schema drift records, optionally scoped to a connection (catalog:read)",
                true,
                json!([
                    { "name": "connection_id", "in": "query", "required": false, "schema": { "type": "string", "format": "uuid" } }
                ]),
                None,
                "200",
                ref_schema("SchemaChangesSummary")
            )
        }),
    );
    add(
        "/api/schema-changes/preview-draft",
        json!({
            "post": with_400_response(
                op(
                    "previewSchemaChangesForDraft",
                    "catalog",
                    "Compute authoritative read-only drift preview rows (resolved classification, recommended default action, lower-env forbidden actions, and existing base policy rule) for a target policy without mutating state (policies:author)",
                    true,
                    json!([]),
                    Some(req_body("PreviewSchemaChangesForDraftRequest")),
                    "200",
                    ref_schema("PreviewSchemaChangesForDraftResponse")
                ),
                "Empty schema_change_ids, resolved schema change, or mixed source connections"
            )
        }),
    );
    add(
        "/api/schema-changes/apply-to-draft",
        json!({
            "post": with_400_response(
                op(
                    "applySchemaChangesToDraft",
                    "catalog",
                    "Clone a policy's latest approved definition, apply selected schema drift changes with safe defaults or overrides into a new Draft PolicyVersion, and record a linked audit event (policies:author)",
                    true,
                    json!([]),
                    Some(req_body("ApplySchemaChangesToDraftRequest")),
                    "201",
                    ref_schema("ApplySchemaChangesToDraftResponse")
                ),
                "Empty schema_change_ids, mixed source connections, invalid column override, or lower-env governance violation"
            )
        }),
    );
    add(
        "/api/schema-changes/{id}/resolve",
        json!({
            "post": op(
                "resolveSchemaChange",
                "catalog",
                "Acknowledge or resolve a schema drift record with hash-chained audit logging (policies:author)",
                true,
                json!([id_param.clone()]),
                Some(req_body("ResolveSchemaChangeRequest")),
                "200",
                ref_schema("SchemaChange")
            )
        }),
    );
    add(
        "/api/catalog/docs",
        json!({ "put": op("upsertCatalogDoc", "catalog", "Create or update data dictionary documentation (docs:write)", true, json!([]), Some(req_body("UpsertDocRequest")), "200", ref_schema("DocEntry")) }),
    );
    add(
        "/api/snapshots/{id}/classifications",
        json!({
            "get": op(
                "listClassifications",
                "classification",
                "List paginated, server-filtered classification suggestions (catalog:read; masked samples require samples:view_masked)",
                true,
                json!([
                    id_param.clone(),
                    { "name": "status", "in": "query", "required": false, "schema": ref_schema("SuggestionStatus") },
                    { "name": "table_ref", "in": "query", "required": false, "description": "Exact schema-qualified table reference (e.g. dbo.Patients)", "schema": { "type": "string" } },
                    { "name": "label", "in": "query", "required": false, "description": "Effective sensitivity label (approved_classification.label or suggested_label)", "schema": ref_schema("ClassificationLabel") },
                    { "name": "min_score", "in": "query", "required": false, "description": "Minimum rounded confidence percentage (0-100)", "schema": { "type": "integer", "minimum": 0, "maximum": 100 } },
                    { "name": "search", "in": "query", "required": false, "description": "Case-insensitive substring matched against table_ref.column_name", "schema": { "type": "string" } },
                    { "name": "limit", "in": "query", "required": false, "description": "Maximum number of suggestions to return (default 100, clamped to 1..=500)", "schema": { "type": "integer", "minimum": 1, "maximum": 500 } },
                    { "name": "offset", "in": "query", "required": false, "description": "Zero-based starting offset into the canonical suggestion ordering (default 0)", "schema": { "type": "integer", "minimum": 0 } }
                ]),
                None,
                "200",
                ref_schema("ClassificationListResponse")
            )
        }),
    );
    add(
        "/api/classifications/{id}/review",
        json!({ "post": op("reviewClassification", "classification", "Accept, reject, or override a classification suggestion (classifications:review)", true, json!([id_param.clone()]), Some(req_body("ReviewClassificationRequest")), "200", ref_schema("ClassificationRecord")) }),
    );
    add(
        "/api/classification-rules",
        json!({
            "get": op(
                "listClassificationRulePacks",
                "classification",
                "List read-only built-in and custom sensitivity classification rule packs (catalog:read)",
                true,
                json!([]),
                None,
                "200",
                json!({ "type": "array", "items": ref_schema("ClassificationRulePackRecord") })
            ),
            "post": with_400_response(
                op(
                    "createClassificationRulePack",
                    "classification",
                    "Validate and create a custom sensitivity classification rule pack (classifications:rules_manage)",
                    true,
                    json!([]),
                    Some(req_body("CreateClassificationRulePackRequest")),
                    "201",
                    ref_schema("ClassificationRulePackRecord")
                ),
                "Invalid rule pack definition, out-of-range score, or malformed/oversized regex pattern"
            )
        }),
    );
    add(
        "/api/classification-rules/{id}",
        json!({
            "patch": with_400_response(
                op(
                    "updateClassificationRulePack",
                    "classification",
                    "Validate and update or toggle a custom sensitivity classification rule pack (classifications:rules_manage)",
                    true,
                    json!([id_param.clone()]),
                    Some(req_body("UpdateClassificationRulePackRequest")),
                    "200",
                    ref_schema("ClassificationRulePackRecord")
                ),
                "Invalid rule pack definition, out-of-range score, or malformed/oversized regex pattern"
            ),
            "delete": op(
                "deleteClassificationRulePack",
                "classification",
                "Delete a custom sensitivity classification rule pack (classifications:rules_manage)",
                true,
                json!([id_param.clone()]),
                None,
                "200",
                ref_schema("DeleteClassificationRulePackResponse")
            )
        }),
    );
    add(
        "/api/transform-presets",
        json!({
            "get": op(
                "listTransformPresets",
                "policies",
                "List read-only built-in and custom workspace transform presets (catalog:read)",
                true,
                json!([]),
                None,
                "200",
                json!({ "type": "array", "items": ref_schema("TransformPresetRecord") })
            ),
            "post": op(
                "createTransformPreset",
                "policies",
                "Validate and create a custom workspace transform preset (policies:author)",
                true,
                json!([]),
                Some(req_body("CreateTransformPresetRequest")),
                "201",
                ref_schema("TransformPresetRecord")
            )
        }),
    );
    add(
        "/api/transform-presets/usage",
        json!({
            "get": op(
                "listTransformPresetUsage",
                "policies",
                "Compute baseline and override occurrence counts per preset across active policies (catalog:read)",
                true,
                json!([
                    {
                        "name": "include_occurrences",
                        "in": "query",
                        "required": false,
                        "description": "Whether to include detailed TransformPresetOccurrence entries for each preset (default true). Pass false to return summary counts with empty occurrences arrays.",
                        "schema": { "type": "boolean", "default": true }
                    },
                    {
                        "name": "preset_id",
                        "in": "query",
                        "required": false,
                        "description": "Optional transform preset UUID filter to return usage for a single preset.",
                        "schema": { "type": "string", "format": "uuid" }
                    }
                ]),
                None,
                "200",
                json!({ "type": "array", "items": ref_schema("TransformPresetUsage") })
            )
        }),
    );
    add(
        "/api/transform-presets/export",
        json!({
            "get": op(
                "exportTransformPresets",
                "policies",
                "Export custom workspace transform presets as portable JSON without raw key material (catalog:read)",
                true,
                json!([
                    {
                        "name": "ids",
                        "in": "query",
                        "required": false,
                        "description": "Optional comma-separated custom preset UUIDs to export",
                        "schema": { "type": "string" }
                    }
                ]),
                None,
                "200",
                ref_schema("TransformPresetExportBundle")
            )
        }),
    );
    add(
        "/api/transform-presets/import",
        json!({
            "post": op(
                "importTransformPresets",
                "policies",
                "Validate and import custom transform presets from JSON with conflict handling (policies:author)",
                true,
                json!([]),
                Some(req_body("ImportTransformPresetsRequest")),
                "200",
                ref_schema("ImportTransformPresetsResponse")
            )
        }),
    );
    add(
        "/api/transform-presets/{id}",
        json!({
            "patch": op(
                "updateTransformPreset",
                "policies",
                "Validate and update a custom workspace transform preset (policies:author)",
                true,
                json!([id_param.clone()]),
                Some(req_body("UpdateTransformPresetRequest")),
                "200",
                ref_schema("TransformPresetRecord")
            ),
            "delete": op(
                "deleteTransformPreset",
                "policies",
                "Delete a custom workspace transform preset (policies:author)",
                true,
                json!([id_param.clone()]),
                None,
                "200",
                ref_schema("DeleteTransformPresetResponse")
            )
        }),
    );
    add(
        "/api/transform-presets/{id}/propagate",
        json!({
            "post": op(
                "propagateTransformPreset",
                "policies",
                "Propagate a transform preset into draft versions for selected policies without mutating approved versions (policies:author)",
                true,
                json!([id_param.clone()]),
                Some(req_body("PropagateTransformPresetRequest")),
                "200",
                ref_schema("PropagateTransformPresetResponse")
            )
        }),
    );
    add(
        "/api/samples/{id}/unmask",
        json!({ "post": op("unmaskSample", "classification", "Unmask sample values (samples:unmask; mandatory reason, audited)", true, json!([id_param.clone()]), Some(req_body("UnmaskSampleRequest")), "200", ref_schema("UnmaskSampleResponse")) }),
    );
    add(
        "/api/approvals/queue",
        json!({
            "get": op(
                "listApprovalQueue",
                "policies",
                "List aggregated approval queue entries with current and previous policy version exports",
                true,
                json!([
                    {
                        "name": "show_all",
                        "in": "query",
                        "required": false,
                        "description": "Include decided and draft policy versions in addition to in_review versions (defaults to false)",
                        "schema": { "type": "boolean", "default": false }
                    },
                    {
                        "name": "include_policy_id",
                        "in": "query",
                        "required": false,
                        "style": "form",
                        "explode": true,
                        "description": "Optional policy IDs to include in addition to in_review policies (repeatable)",
                        "schema": { "type": "array", "items": { "type": "string", "format": "uuid" } }
                    },
                    {
                        "name": "version_id",
                        "in": "query",
                        "required": false,
                        "description": "Optional policy version ID to resolve and include directly (for version-only deep links)",
                        "schema": { "type": "string", "format": "uuid" }
                    },
                    {
                        "name": "include_definitions",
                        "in": "query",
                        "required": false,
                        "description": "Include full PolicyDefinition rule trees on current and previous exports (defaults to true; set false for compact summary entries with table_count)",
                        "schema": { "type": "boolean", "default": true }
                    },
                    {
                        "name": "limit",
                        "in": "query",
                        "required": false,
                        "description": "Optional maximum number of deterministically ordered approval queue entries to return",
                        "schema": { "type": "integer", "minimum": 1 }
                    },
                    {
                        "name": "offset",
                        "in": "query",
                        "required": false,
                        "description": "Optional number of deterministically ordered approval queue entries to skip before returning results",
                        "schema": { "type": "integer", "minimum": 0 }
                    }
                ]),
                None,
                "200",
                json!({ "type": "array", "items": ref_schema("ApprovalQueueEntry") })
            )
        }),
    );
    add(
        "/api/policies",
        json!({
            "get": op(
                "listPolicies",
                "policies",
                "List governance policies (active only by default; pass include_archived=true to include soft-archived policies)",
                true,
                json!([
                    {
                        "name": "include_archived",
                        "in": "query",
                        "required": false,
                        "description": "Include soft-archived policies when true (defaults to false)",
                        "schema": { "type": "boolean" }
                    }
                ]),
                None,
                "200",
                json!({ "type": "array", "items": ref_schema("Policy") })
            ),
            "post": op("createPolicy", "policies", "Create a governance policy (policies:author)", true, json!([]), Some(req_body("CreatePolicyRequest")), "201", ref_schema("Policy"))
        }),
    );
    add(
        "/api/policies/{id}",
        json!({
            "get": op("getPolicy", "policies", "Get a single governance policy by ID (catalog:read)", true, json!([id_param.clone()]), None, "200", ref_schema("Policy")),
            "patch": op("updatePolicy", "policies", "Update policy metadata or bindings on an active policy (policies:author)", true, json!([id_param.clone()]), Some(req_body("UpdatePolicyRequest")), "200", ref_schema("Policy"))
        }),
    );
    add(
        "/api/policies/{id}/clone",
        json!({
            "post": op("clonePolicy", "policies", "Atomically clone a policy and optionally copy rules as draft v1 or link as a child policy (policies:author)", true, json!([id_param.clone()]), Some(req_body("ClonePolicyRequest")), "201", ref_schema("Policy"))
        }),
    );
    add(
        "/api/policies/{id}/inheritance",
        json!({
            "get": op("getPolicyInheritance", "policies", "Get parent-child inheritance status, column origins, and pending parent updates for a policy", true, json!([id_param.clone()]), None, "200", ref_schema("PolicyInheritanceStatusResponse"))
        }),
    );
    add(
        "/api/policies/{id}/sync-parent",
        json!({
            "post": op("syncPolicyWithParent", "policies", "Sync a linked child policy with a newer approved parent version by staging a new child draft version (policies:author)", true, json!([id_param.clone()]), Some(req_body("SyncPolicyWithParentRequest")), "201", ref_schema("SyncPolicyWithParentResponse"))
        }),
    );
    add(
        "/api/policies/{id}/detach",
        json!({
            "post": op("detachPolicy", "policies", "Detach a linked child policy into a standalone policy while retaining its resolved definition and version history (policies:author)", true, json!([id_param.clone()]), None, "200", ref_schema("Policy"))
        }),
    );
    add(
        "/api/policies/{id}/archive",
        json!({
            "post": op("archivePolicy", "policies", "Soft-archive an unbound policy with no active runs (policies:author)", true, json!([id_param.clone()]), None, "200", ref_schema("Policy"))
        }),
    );
    add(
        "/api/policies/{id}/restore",
        json!({
            "post": op("restorePolicy", "policies", "Restore a soft-archived policy (policies:author)", true, json!([id_param.clone()]), None, "200", ref_schema("Policy"))
        }),
    );
    add(
        "/api/policies/{id}/versions",
        json!({
            "get": op(
                "listPolicyVersions",
                "policies",
                "List immutable versions of a policy sorted by version descending, optionally filtered by lifecycle state (pass include_definition=false for metadata-only summaries)",
                true,
                json!([
                    id_param.clone(),
                    {
                        "name": "state",
                        "in": "query",
                        "required": false,
                        "description": "Optional lifecycle state filter",
                        "schema": ref_schema("PolicyVersionState")
                    },
                    {
                        "name": "include_definition",
                        "in": "query",
                        "required": false,
                        "description": "Include full PolicyDefinition rule trees on each item (defaults to true; set to false for metadata-only summaries)",
                        "schema": { "type": "boolean", "default": true }
                    }
                ]),
                None,
                "200",
                json!({ "type": "array", "items": ref_schema("PolicyVersionSummary") })
            ),
            "post": op("createPolicyVersion", "policies", "Draft a new immutable policy version (policies:author)", true, json!([id_param.clone()]), Some(req_body("CreatePolicyVersionRequest")), "201", ref_schema("PolicyVersion"))
        }),
    );
    add(
        "/api/policies/{id}/versions/{v}/submit",
        json!({ "post": op("submitPolicyVersion", "policies", "Submit a draft policy version for four-eyes review (policies:author)", true, json!([id_param.clone(), ver_param.clone()]), None, "200", ref_schema("PolicyVersion")) }),
    );
    add(
        "/api/policies/{id}/versions/{v}/approve",
        json!({ "post": op("approvePolicyVersion", "policies", "Approve a submitted policy version (policies:approve; enforces four-eyes)", true, json!([id_param.clone(), ver_param.clone()]), Some(req_body("ApprovalDecisionRequest")), "200", ref_schema("PolicyDecisionResponse")) }),
    );
    add(
        "/api/policies/{id}/versions/{v}/reject",
        json!({ "post": op("rejectPolicyVersion", "policies", "Reject a submitted policy version (policies:approve)", true, json!([id_param.clone(), ver_param]), Some(req_body("ApprovalDecisionRequest")), "200", ref_schema("PolicyDecisionResponse")) }),
    );
    add(
        "/api/policies/{id}/export",
        json!({
            "get": op(
                "exportPolicy",
                "policies",
                "Export policy and version metadata for backup or environment promotion",
                true,
                json!([
                    id_param.clone(),
                    {
                        "name": "version",
                        "in": "query",
                        "required": false,
                        "description": "Optional explicit version number",
                        "schema": { "type": "integer", "minimum": 1 }
                    }
                ]),
                None,
                "200",
                ref_schema("PolicyExport")
            )
        }),
    );
    let mut preview_op = op(
        "previewPolicyColumns",
        "policies",
        "Statelessly preview column de-identification transforms and PolicyCompiler warnings on cached masked or audited unmasked samples (samples:view_masked + policies:author|policies:approve; samples:unmask when use_unmasked)",
        true,
        json!([id_param.clone()]),
        Some(req_body("PolicyPreviewRequest")),
        "200",
        ref_schema("PolicyPreviewResponse"),
    );
    if let Some(responses) = preview_op
        .get_mut("responses")
        .and_then(Value::as_object_mut)
    {
        responses.insert(
            "413".to_owned(),
            json!({
                "description": "Payload Too Large (preview request body exceeds 128 KiB limit; empty body)"
            }),
        );
    }
    add("/api/policies/{id}/preview", json!({ "post": preview_op }));
    let mut privacy_summary_op = op(
        "getPolicyPrivacySummary",
        "policies",
        "Compute policy-wide Privacy Hub protection coverage counts, per-table risk counts, and grouped recommended column rules for a saved version or unsaved draft (catalog:read; never returns sample values)",
        true,
        json!([id_param.clone()]),
        Some(req_body("PolicyPrivacySummaryRequest")),
        "200",
        ref_schema("PolicyPrivacySummaryResponse"),
    );
    if let Some(responses) = privacy_summary_op
        .get_mut("responses")
        .and_then(Value::as_object_mut)
    {
        responses.insert(
            "413".to_owned(),
            json!({
                "description": "Payload Too Large (privacy summary request body exceeds 1 MiB limit; empty body)"
            }),
        );
    }
    add(
        "/api/policies/{id}/privacy-summary",
        json!({ "post": privacy_summary_op }),
    );
    let mut subset_estimate_op = op(
        "estimatePolicySubset",
        "policies",
        "Compute stateless server-side subset row and byte volume estimates for a policy draft or version (catalog:read)",
        true,
        json!([id_param.clone()]),
        Some(req_body("PolicySubsetEstimateRequest")),
        "200",
        ref_schema("PolicySubsetEstimateResponse"),
    );
    if let Some(responses) = subset_estimate_op
        .get_mut("responses")
        .and_then(Value::as_object_mut)
    {
        responses.insert(
            "413".to_owned(),
            json!({
                "description": "Payload Too Large (subset estimate request body exceeds 1 MiB limit; empty body)"
            }),
        );
    }
    add(
        "/api/policies/{id}/subset-estimate",
        json!({ "post": subset_estimate_op }),
    );
    let mut validate_predicate_op = op(
        "validatePolicyPredicate",
        "policies",
        "Statelessly parse and validate a row predicate expression including Rust RLIKE regex compilation under MAX_RLIKE_REGEX_BYTES (catalog:read)",
        true,
        json!([]),
        Some(req_body("ValidatePredicateRequest")),
        "200",
        ref_schema("ValidatePredicateResponse"),
    );
    if let Some(responses) = validate_predicate_op
        .get_mut("responses")
        .and_then(Value::as_object_mut)
    {
        responses.insert(
            "413".to_owned(),
            json!({
                "description": "Payload Too Large (predicate validation request body exceeds 128 KiB limit; empty body)"
            }),
        );
    }
    add(
        "/api/policies/validate-predicate",
        json!({ "post": validate_predicate_op }),
    );
    let mut create_pipeline_op = op(
        "createPipeline",
        "pipelines",
        "Create a pipeline referencing an approved policy version (pipelines:manage)",
        true,
        json!([]),
        Some(req_body("CreatePipelineRequest")),
        "201",
        ref_schema("Pipeline"),
    );
    if let Some(responses) = create_pipeline_op
        .get_mut("responses")
        .and_then(Value::as_object_mut)
    {
        responses.insert(
            "400".to_owned(),
            json!({
                "description": "Invalid 5-field UTC cron schedule expression",
                "content": { "application/json": { "schema": ref_schema("ErrorEnvelope") } }
            }),
        );
    }
    add(
        "/api/pipeline-tags",
        json!({
            "get": op(
                "listPipelineTags",
                "pipelines",
                "List workspace-managed pipeline tags sorted by name (catalog:read)",
                true,
                json!([]),
                None,
                "200",
                json!({ "type": "array", "items": ref_schema("PipelineTag") })
            ),
            "post": op(
                "createPipelineTag",
                "pipelines",
                "Create a workspace-managed color-coded pipeline tag (pipelines:manage)",
                true,
                json!([]),
                Some(req_body("CreatePipelineTagRequest")),
                "201",
                ref_schema("PipelineTag")
            )
        }),
    );
    add(
        "/api/pipeline-tags/{id}",
        json!({
            "patch": op(
                "updatePipelineTag",
                "pipelines",
                "Rename or recolor a workspace-managed pipeline tag (pipelines:manage)",
                true,
                json!([id_param.clone()]),
                Some(req_body("UpdatePipelineTagRequest")),
                "200",
                ref_schema("PipelineTag")
            ),
            "delete": op(
                "deletePipelineTag",
                "pipelines",
                "Delete a workspace-managed pipeline tag and remove it from all pipelines (pipelines:manage)",
                true,
                json!([id_param.clone()]),
                None,
                "200",
                ref_schema("DeletePipelineTagResponse")
            )
        }),
    );
    let pipeline_filter_params = json!([
        {
            "name": "q",
            "in": "query",
            "required": false,
            "description": "Optional case-insensitive substring match on pipeline name",
            "schema": { "type": "string" }
        },
        {
            "name": "schedule_status",
            "in": "query",
            "required": false,
            "description": "Optional schedule status filter (active, paused, or manual)",
            "schema": ref_schema("PipelineScheduleStatus")
        },
        {
            "name": "tag_ids",
            "in": "query",
            "required": false,
            "description": "Optional comma-separated workspace tag UUIDs (returns pipelines assigned all listed tags)",
            "schema": { "type": "string" }
        },
        {
            "name": "health_status",
            "in": "query",
            "required": false,
            "description": "Optional sync health status filter (failing, running, healthy, paused, or never_run)",
            "schema": ref_schema("PipelineHealthStatus")
        },
        {
            "name": "connection_id",
            "in": "query",
            "required": false,
            "description": "Optional source connection UUID filter",
            "schema": { "type": "string", "format": "uuid" }
        },
        {
            "name": "sink_id",
            "in": "query",
            "required": false,
            "description": "Optional destination sink UUID filter",
            "schema": { "type": "string", "format": "uuid" }
        }
    ]);
    add(
        "/api/pipelines",
        json!({
            "get": op(
                "listPipelines",
                "pipelines",
                "List configured pipelines with optional name substring, schedule status, tag, health status, source connection, and destination sink filters",
                true,
                pipeline_filter_params.clone(),
                None,
                "200",
                json!({ "type": "array", "items": ref_schema("Pipeline") })
            ),
            "post": create_pipeline_op
        }),
    );
    add(
        "/api/pipelines/health-summary",
        json!({
            "get": op(
                "getWorkspacePipelineHealthSummary",
                "pipelines",
                "Return aggregate workspace pipeline health status counts and chronological 8-run sparklines for matching pipelines (catalog:read)",
                true,
                pipeline_filter_params,
                None,
                "200",
                ref_schema("WorkspacePipelineHealthSummaryResponse")
            )
        }),
    );
    add(
        "/api/pipelines/bulk-schedule",
        json!({
            "post": op(
                "bulkUpdatePipelineSchedule",
                "pipelines",
                "Bulk pause or resume schedules across multiple pipelines with per-pipeline results (pipelines:manage)",
                true,
                json!([]),
                Some(req_body("BulkPipelineScheduleRequest")),
                "200",
                ref_schema("BulkPipelineScheduleResponse")
            )
        }),
    );
    let mut import_pipeline_op = op(
        "importPipeline",
        "pipelines",
        "Import a versioned pipeline JSON bundle (v1) to create a new pipeline or update an existing pipeline; schedules stay paused unless activate_schedule is true (pipelines:manage)",
        true,
        json!([]),
        Some(req_body("ImportPipelineRequest")),
        "201",
        ref_schema("Pipeline"),
    );
    if let Some(responses) = import_pipeline_op
        .get_mut("responses")
        .and_then(Value::as_object_mut)
    {
        responses.insert(
            "200".to_owned(),
            json!({
                "description": "Existing pipeline updated via JSON import",
                "content": { "application/json": { "schema": ref_schema("Pipeline") } }
            }),
        );
        responses.insert(
            "400".to_owned(),
            json!({
                "description": "Unsupported export_version, unknown schema fields, invalid mode/target_pipeline_id, or invalid cron schedule",
                "content": { "application/json": { "schema": ref_schema("ErrorEnvelope") } }
            }),
        );
        responses.insert(
            "422".to_owned(),
            json!({
                "description": "Unapproved policy version, invalid failure thresholds, invalid retry settings, or invalid post-job SQL",
                "content": { "application/json": { "schema": ref_schema("ErrorEnvelope") } }
            }),
        );
    }
    add(
        "/api/pipelines/import",
        json!({ "post": import_pipeline_op }),
    );
    add(
        "/api/pipelines/{id}/export",
        json!({
            "get": op(
                "exportPipeline",
                "pipelines",
                "Export a pipeline's portable configuration as a versioned v1 JSON bundle with human-readable reference names (catalog:read)",
                true,
                json!([id_param.clone()]),
                None,
                "200",
                ref_schema("PipelineExport")
            )
        }),
    );
    let mut clone_pipeline_op = op(
        "clonePipeline",
        "pipelines",
        "Clone an existing pipeline configuration with optional overrides; defaults schedule_enabled to false (pipelines:manage)",
        true,
        json!([id_param.clone()]),
        Some(req_body("ClonePipelineRequest")),
        "201",
        ref_schema("Pipeline"),
    );
    if let Some(responses) = clone_pipeline_op
        .get_mut("responses")
        .and_then(Value::as_object_mut)
    {
        responses.insert(
            "400".to_owned(),
            json!({
                "description": "Invalid 5-field UTC cron schedule expression or enabling schedule without cron",
                "content": { "application/json": { "schema": ref_schema("ErrorEnvelope") } }
            }),
        );
    }
    add(
        "/api/pipelines/{id}/clone",
        json!({ "post": clone_pipeline_op }),
    );
    let mut update_schedule_op = op(
        "updatePipelineSchedule",
        "pipelines",
        "Update a pipeline's 5-field UTC cron schedule and active/paused state (pipelines:manage)",
        true,
        json!([id_param.clone()]),
        Some(req_body("UpdatePipelineScheduleRequest")),
        "200",
        ref_schema("Pipeline"),
    );
    if let Some(responses) = update_schedule_op
        .get_mut("responses")
        .and_then(Value::as_object_mut)
    {
        responses.insert(
            "400".to_owned(),
            json!({
                "description": "Invalid 5-field UTC cron schedule expression or enabling schedule without cron",
                "content": { "application/json": { "schema": ref_schema("ErrorEnvelope") } }
            }),
        );
        responses.insert(
            "422".to_owned(),
            json!({
                "description": "Invalid failure threshold configuration (e.g. warning count >= auto-disable count)",
                "content": { "application/json": { "schema": ref_schema("ErrorEnvelope") } }
            }),
        );
    }
    add(
        "/api/pipelines/{id}/schedule",
        json!({ "patch": update_schedule_op }),
    );
    add(
        "/api/pipelines/{id}",
        json!({
            "get": op("getPipeline", "pipelines", "Get a single pipeline by ID (catalog:read)", true, json!([id_param.clone()]), None, "200", ref_schema("Pipeline")),
            "patch": op("updatePipeline", "pipelines", "Update an idle pipeline (pipelines:manage; 409 Conflict if an active run exists)", true, json!([id_param.clone()]), Some(req_body("UpdatePipelineRequest")), "200", ref_schema("Pipeline")),
            "delete": op("deletePipeline", "pipelines", "Delete an idle pipeline while preserving historical runs, compliance reports, and lineage (pipelines:manage; 409 Conflict if an active run exists)", true, json!([id_param.clone()]), None, "200", ref_schema("DeletePipelineResponse"))
        }),
    );
    add(
        "/api/pipelines/{id}/dry-run",
        json!({ "post": op("dryRunPipeline", "pipelines", "Compute deterministic read plan and cost estimates (pipelines:dry_run)", true, json!([id_param.clone()]), None, "200", ref_schema("DryRunResponse")) }),
    );
    add(
        "/api/pipelines/{id}/sync-summary",
        json!({
            "get": op(
                "getPipelineSyncSummary",
                "pipelines",
                "Return chronological recent run trend points and deduplicated per-table freshness for a pipeline (catalog:read)",
                true,
                json!([
                    id_param.clone(),
                    {
                        "name": "limit",
                        "in": "query",
                        "required": false,
                        "description": "Maximum number of recent runs to include (default 8, maximum 30)",
                        "schema": { "type": "integer", "minimum": 1, "maximum": 30, "default": 8 }
                    }
                ]),
                None,
                "200",
                ref_schema("PipelineSyncSummaryResponse"),
            )
        }),
    );
    add(
        "/api/pipelines/{id}/timeline",
        json!({
            "get": op(
                "getPipelineTimeline",
                "pipelines",
                "Return a normalized, newest-first timeline of pipeline runs, config/schedule edits, auto-pause events, and policy-scoped schema changes (catalog:read)",
                true,
                json!([
                    id_param.clone(),
                    {
                        "name": "event_types",
                        "in": "query",
                        "required": false,
                        "description": "Comma-separated timeline categories to include (`run`, `config_schedule`, `auto_pause`, `schema_change`)",
                        "schema": { "type": "string" }
                    },
                    {
                        "name": "from",
                        "in": "query",
                        "required": false,
                        "description": "Inclusive UTC RFC 3339 lower bound on `occurred_at`",
                        "schema": { "type": "string", "format": "date-time" }
                    },
                    {
                        "name": "to",
                        "in": "query",
                        "required": false,
                        "description": "Inclusive UTC RFC 3339 upper bound on `occurred_at`",
                        "schema": { "type": "string", "format": "date-time" }
                    },
                    {
                        "name": "limit",
                        "in": "query",
                        "required": false,
                        "description": "Maximum number of timeline entries to return (default 25, maximum 100)",
                        "schema": { "type": "integer", "minimum": 1, "maximum": 100, "default": 25 }
                    },
                    {
                        "name": "offset",
                        "in": "query",
                        "required": false,
                        "description": "Zero-based pagination offset (default 0)",
                        "schema": { "type": "integer", "minimum": 0, "default": 0 }
                    }
                ]),
                None,
                "200",
                ref_schema("PipelineTimelineResponse"),
            )
        }),
    );
    add(
        "/api/pipelines/{id}/watermarks",
        json!({
            "get": op(
                "listPipelineWatermarks",
                "pipelines",
                "List committed per-table incremental watermarks for a pipeline (catalog:read)",
                true,
                json!([id_param.clone()]),
                None,
                "200",
                ref_schema("TableWatermarkListResponse"),
            )
        }),
    );
    add(
        "/api/pipelines/{id}/watermarks/{schema}/{table}",
        json!({
            "get": op(
                "getPipelineTableWatermark",
                "pipelines",
                "Fetch the committed incremental watermark for a table in a pipeline (catalog:read)",
                true,
                json!([
                    id_param.clone(),
                    {
                        "name": "schema",
                        "in": "path",
                        "required": true,
                        "description": "Source schema name",
                        "schema": { "type": "string" }
                    },
                    {
                        "name": "table",
                        "in": "path",
                        "required": true,
                        "description": "Source table name",
                        "schema": { "type": "string" }
                    }
                ]),
                None,
                "200",
                ref_schema("TableWatermark"),
            ),
            "put": op(
                "setPipelineTableWatermark",
                "pipelines",
                "Manually set or override a table's committed incremental watermark cursor without forcing a full reload (pipelines:manage)",
                true,
                json!([
                    id_param.clone(),
                    {
                        "name": "schema",
                        "in": "path",
                        "required": true,
                        "description": "Source schema name",
                        "schema": { "type": "string" }
                    },
                    {
                        "name": "table",
                        "in": "path",
                        "required": true,
                        "description": "Source table name",
                        "schema": { "type": "string" }
                    }
                ]),
                Some(req_body("SetTableWatermarkRequest")),
                "200",
                ref_schema("TableWatermark"),
            ),
            "delete": op(
                "resetPipelineTableWatermark",
                "pipelines",
                "Reset a table's committed incremental watermark so the next run performs a full load without re-approving the policy (pipelines:manage)",
                true,
                json!([
                    id_param.clone(),
                    {
                        "name": "schema",
                        "in": "path",
                        "required": true,
                        "description": "Source schema name",
                        "schema": { "type": "string" }
                    },
                    {
                        "name": "table",
                        "in": "path",
                        "required": true,
                        "description": "Source table name",
                        "schema": { "type": "string" }
                    }
                ]),
                None,
                "200",
                ref_schema("ResetTableWatermarkResponse"),
            )
        }),
    );
    add(
        "/api/pipelines/{id}/runs",
        json!({ "post": op("startRun", "runs", "Start a pipeline run and emit deterministic partitions (runs:execute)", true, json!([id_param.clone()]), Some(req_body("StartRunRequest")), "201", ref_schema("Run")) }),
    );
    add(
        "/api/pipelines/{id}/clear",
        json!({
            "post": op(
                "clearPipeline",
                "runs",
                "Queue a clear-only run that truncates destination tables for a pipeline or selected tables without reading source data (runs:execute)",
                true,
                json!([id_param.clone()]),
                Some(json!({
                    "required": false,
                    "content": {
                        "application/json": { "schema": ref_schema("ClearPipelineRequest") }
                    }
                })),
                "201",
                ref_schema("Run"),
            )
        }),
    );
    let mut list_runs_op = op(
        "listRuns",
        "runs",
        "List historical and active pipeline runs sorted newest first with optional filters and pagination metadata",
        true,
        json!([
            {
                "name": "pipeline_id",
                "in": "query",
                "required": false,
                "description": "Filter runs to a specific pipeline UUID",
                "schema": { "type": "string", "format": "uuid" }
            },
            {
                "name": "status",
                "in": "query",
                "required": false,
                "description": "Filter runs by execution status",
                "schema": ref_schema("RunStatus")
            },
            {
                "name": "q",
                "in": "query",
                "required": false,
                "description": "Case-insensitive substring search against run UUID (an optional leading `run-` prefix is stripped)",
                "schema": { "type": "string" }
            },
            {
                "name": "limit",
                "in": "query",
                "required": false,
                "description": "Maximum number of runs to return (default 50, max 500)",
                "schema": { "type": "integer", "minimum": 1, "maximum": 500 }
            },
            {
                "name": "offset",
                "in": "query",
                "required": false,
                "description": "Zero-based starting offset into the newest-first run history (default 0)",
                "schema": { "type": "integer", "minimum": 0 }
            },
            {
                "name": "include_partitions",
                "in": "query",
                "required": false,
                "description": "Whether to hydrate full RunPartition rows on each returned run (default true). Pass false to return empty partitions arrays alongside partitions_total and partitions_completed.",
                "schema": { "type": "boolean", "default": true }
            },
            {
                "name": "from",
                "in": "query",
                "required": false,
                "description": "Inclusive lower bound UTC timestamp on started_at (RFC 3339)",
                "schema": { "type": "string", "format": "date-time" }
            },
            {
                "name": "to",
                "in": "query",
                "required": false,
                "description": "Inclusive upper bound UTC timestamp on started_at (RFC 3339)",
                "schema": { "type": "string", "format": "date-time" }
            }
        ]),
        None,
        "200",
        ref_schema("RunListResponse"),
    );
    if let Some(responses) = list_runs_op
        .get_mut("responses")
        .and_then(Value::as_object_mut)
    {
        responses.insert(
            "400".to_owned(),
            json!({
                "description": "Invalid query parameter or date range (from > to)",
                "content": { "application/json": { "schema": ref_schema("ErrorEnvelope") } }
            }),
        );
        responses.insert(
            "422".to_owned(),
            json!({
                "description": "Malformed query parameter (invalid UUID, RFC 3339 timestamp, boolean, or integer)",
                "content": { "application/json": { "schema": ref_schema("ErrorEnvelope") } }
            }),
        );
    }
    add("/api/runs", json!({ "get": list_runs_op }));
    add(
        "/api/runs/{id}",
        json!({ "get": op("getRun", "runs", "Get run status and partition progress", true, json!([id_param.clone()]), None, "200", ref_schema("Run")) }),
    );
    add(
        "/api/runs/{id}/commit",
        json!({ "post": op("commitRun", "runs", "Commit a completed run and generate immutable compliance report (runs:execute)", true, json!([id_param.clone()]), Some(req_body("CommitRunRequest")), "200", ref_schema("Run")) }),
    );
    add(
        "/api/runs/{id}/post-job",
        json!({ "post": op("startRunPostJob", "runs", "Transition a run into post_job after sink data commit succeeds (runs:execute)", true, json!([id_param.clone()]), Some(req_body("StartPostJobRequest")), "200", ref_schema("Run")) }),
    );
    add(
        "/api/runs/{id}/post-job/results",
        json!({ "post": op("recordRunPostJobResult", "runs", "Record a sanitized post-job SQL script execution result and audit entry (runs:execute)", true, json!([id_param.clone()]), Some(req_body("RecordPostJobResultRequest")), "200", ref_schema("Run")) }),
    );
    add(
        "/api/runs/{id}/abort",
        json!({ "post": op("abortRun", "runs", "Abort an uncommitted run (runs:execute)", true, json!([id_param.clone()]), Some(req_body("AbortRunRequest")), "200", ref_schema("Run")) }),
    );
    add(
        "/api/runs/{id}/retry-failed",
        json!({ "post": op("retryFailedPartitions", "runs", "Retry failed partitions in place on a failed run (runs:execute)", true, json!([id_param.clone()]), Some(req_body("RetryFailedPartitionsRequest")), "200", ref_schema("Run")) }),
    );
    add(
        "/api/runs/{id}/partitions/{partition_id}/reset-checkpoint",
        json!({
            "post": op(
                "resetPartitionCheckpoint",
                "runs",
                "Clear the saved checkpoint cursor on a single non-leased, non-completed partition so its next attempt starts from row 0 (runs:execute)",
                true,
                json!([
                    id_param.clone(),
                    {
                        "name": "partition_id",
                        "in": "path",
                        "required": true,
                        "schema": { "type": "string" },
                        "description": "Partition row UUID or logical partition_id within the run."
                    }
                ]),
                None,
                "200",
                ref_schema("Run")
            )
        }),
    );
    add(
        "/api/runs/{id}/compliance-report",
        json!({ "get": op("getComplianceReport", "runs", "Get the immutable compliance report for a committed run", true, json!([id_param.clone()]), None, "200", ref_schema("ComplianceReport")) }),
    );
    let mut privacy_report_responses = error_responses();
    if let Value::Object(ref mut map) = privacy_report_responses {
        map.insert(
            "200".to_owned(),
            json!({
                "description": "Immutable per-run privacy report with 1-to-6 column protection rankings (JSON by default, CSV when format=csv)",
                "content": {
                    "application/json": { "schema": ref_schema("RunPrivacyReport") },
                    "text/csv": { "schema": { "type": "string" } }
                }
            }),
        );
        map.insert(
            "400".to_owned(),
            json!({
                "description": "Unsupported privacy report format query parameter",
                "content": { "application/json": { "schema": ref_schema("ErrorEnvelope") } }
            }),
        );
    }
    add(
        "/api/runs/{id}/privacy-report",
        json!({
            "get": {
                "operationId": "getRunPrivacyReport",
                "tags": ["runs"],
                "summary": "Get the immutable per-run privacy report with 1-to-6 column rankings (JSON or CSV)",
                "security": [{ "bearerAuth": [] }],
                "parameters": [
                    id_param.clone(),
                    {
                        "name": "format",
                        "in": "query",
                        "required": false,
                        "schema": { "type": "string", "enum": ["json", "csv"] },
                        "description": "Response format (`json` default, or `csv` attachment download)"
                    }
                ],
                "responses": privacy_report_responses
            }
        }),
    );
    add(
        "/api/runs/{id}/lineage",
        json!({ "get": op("getRunLineage", "runs", "Get column lineage edges recorded for a run", true, json!([id_param.clone()]), None, "200", json!({ "type": "array", "items": ref_schema("LineageEdge") })) }),
    );
    add(
        "/api/runs/{id}/logs",
        json!({
            "get": with_400_response(
                op(
                    "listRunLogs",
                    "runs",
                    "List paginated, filtered structured execution logs for a run (catalog:read; runs:diagnostic_logs + audited when mode=diagnostic)",
                    true,
                    json!([
                        id_param.clone(),
                        { "name": "mode", "in": "query", "required": false, "schema": ref_schema("RunLogMode") },
                        { "name": "partition_id", "in": "query", "required": false, "schema": { "type": "string" } },
                        { "name": "attempt", "in": "query", "required": false, "schema": { "type": "integer", "minimum": 1 } },
                        { "name": "level", "in": "query", "required": false, "schema": ref_schema("RunLogLevel") },
                        { "name": "q", "in": "query", "required": false, "schema": { "type": "string" } },
                        { "name": "cursor", "in": "query", "required": false, "schema": { "type": "integer", "minimum": 1 } },
                        { "name": "limit", "in": "query", "required": false, "schema": { "type": "integer", "minimum": 1, "maximum": 500 } }
                    ]),
                    None,
                    "200",
                    ref_schema("RunLogsResponse")
                ),
                "Invalid log mode or log level filter"
            )
        }),
    );
    let mut download_run_logs_responses = error_responses();
    if let Value::Object(ref mut map) = download_run_logs_responses {
        map.insert(
            "200".to_owned(),
            json!({
                "description": "Redacted unioned run logs attachment (capped at 1 MiB)",
                "headers": {
                    "Content-Disposition": {
                        "description": "Attachment filename (`unbak-run-<short_id>.log` or `.jsonl`)",
                        "schema": { "type": "string" }
                    },
                    "X-Run-Logs-Truncated": {
                        "description": "`true` if the per-run ring buffer or 1 MiB download cap truncated older or trailing entries",
                        "schema": { "type": "string", "enum": ["true", "false"] }
                    },
                    "X-Run-Logs-Mode": {
                        "description": "Effective log stream tier (`redacted` or `diagnostic`)",
                        "schema": { "type": "string", "enum": ["redacted", "diagnostic"] }
                    },
                    "X-Run-Logs-Diagnostic-Expired": {
                        "description": "`true` if the 24-hour diagnostic retention window expired and diagnostic logs were purged",
                        "schema": { "type": "string", "enum": ["true", "false"] }
                    }
                },
                "content": {
                    "text/plain": { "schema": { "type": "string" } },
                    "application/x-ndjson": { "schema": { "type": "string" } }
                }
            }),
        );
        map.insert(
            "400".to_owned(),
            json!({
                "description": "Unsupported download format",
                "content": { "application/json": { "schema": ref_schema("ErrorEnvelope") } }
            }),
        );
    }
    add(
        "/api/runs/{id}/logs/download",
        json!({
            "get": {
                "operationId": "downloadRunLogs",
                "tags": ["runs"],
                "summary": "Download unioned execution logs across all partition attempts for a run up to 1 MiB (catalog:read; runs:diagnostic_logs + audited when mode=diagnostic)",
                "security": [{ "bearerAuth": [] }],
                "parameters": [
                    id_param.clone(),
                    {
                        "name": "format",
                        "in": "query",
                        "required": false,
                        "schema": { "type": "string", "enum": ["text", "jsonl"] }
                    },
                    {
                        "name": "mode",
                        "in": "query",
                        "required": false,
                        "schema": ref_schema("RunLogMode")
                    }
                ],
                "responses": download_run_logs_responses
            }
        }),
    );
    add(
        "/api/worker/work/lease",
        json!({ "post": op("leaseWork", "worker", "Atomically lease the next available probe job, discovery job, or run partition in strict priority order (worker:execute)", true, json!([]), Some(req_body("LeaseWorkRequest")), "200", ref_schema("LeasedWork")) }),
    );
    add(
        "/api/worker/lease",
        json!({ "post": op("leasePartition", "worker", "Lease the next available partition via SKIP LOCKED semantics (worker:execute)", true, json!([]), Some(req_body("LeasePartitionRequest")), "200", ref_schema("LeasePartitionResponse")) }),
    );
    add(
        "/api/worker/partitions/{id}/heartbeat",
        json!({ "post": op("heartbeatPartition", "worker", "Extend a partition lease and persist value-free checkpoint (worker:execute)", true, json!([id_param.clone()]), Some(req_body("HeartbeatRequest")), "200", ref_schema("RunPartition")) }),
    );
    add(
        "/api/worker/partitions/{id}/logs",
        json!({ "post": op("pushPartitionLogs", "worker", "Ingest a bounded batch of structured, redacted execution logs for an actively leased partition (worker:execute)", true, json!([id_param.clone()]), Some(req_body("PushPartitionLogsRequest")), "200", ref_schema("PushPartitionLogsResponse")) }),
    );
    add(
        "/api/worker/partitions/{id}/complete",
        json!({ "post": op("completePartition", "worker", "Idempotently complete a leased partition with write manifest and lineage (worker:execute)", true, json!([id_param.clone()]), Some(req_body("CompletePartitionRequest")), "200", ref_schema("RunPartition")) }),
    );
    add(
        "/api/worker/partitions/{id}/fail",
        json!({ "post": op("failPartition", "worker", "Report a partition failure for retry or termination (worker:execute)", true, json!([id_param.clone()]), Some(req_body("FailPartitionRequest")), "200", ref_schema("RunPartition")) }),
    );
    add(
        "/api/worker/discovery/lease",
        json!({ "post": op("leaseDiscoveryJob", "worker", "Lease the next pending or expired discovery job for a worker (worker:execute)", true, json!([]), Some(req_body("LeaseDiscoveryJobRequest")), "200", ref_schema("LeaseDiscoveryJobResponse")) }),
    );
    add(
        "/api/worker/discovery/{job_id}/heartbeat",
        json!({ "post": op("heartbeatDiscoveryJob", "worker", "Renew an active discovery job lease (worker:execute)", true, json!([job_id_param.clone()]), Some(req_body("HeartbeatDiscoveryJobRequest")), "200", ref_schema("DiscoveryJob")) }),
    );
    let mut complete_discovery_op = op(
        "completeDiscoveryJob",
        "worker",
        "Complete a leased discovery job with discovered catalog metadata and masked classification suggestions (worker:execute)",
        true,
        json!([job_id_param.clone()]),
        Some(req_body("CompleteDiscoveryJobRequest")),
        "200",
        ref_schema("CompleteDiscoveryJobResponse"),
    );
    if let Some(responses) = complete_discovery_op
        .get_mut("responses")
        .and_then(Value::as_object_mut)
    {
        responses.insert(
            "413".to_owned(),
            json!({
                "description": "Payload Too Large (discovery result exceeds 64 MiB limit)"
            }),
        );
    }
    add(
        "/api/worker/discovery/{job_id}/complete",
        json!({ "post": complete_discovery_op }),
    );
    add(
        "/api/worker/discovery/{job_id}/fail",
        json!({ "post": op("failDiscoveryJob", "worker", "Mark a leased discovery job failed with a sanitized error diagnostic (worker:execute)", true, json!([job_id_param.clone()]), Some(req_body("FailDiscoveryJobRequest")), "200", ref_schema("DiscoveryJob")) }),
    );
    add(
        "/api/worker/probes/lease",
        json!({ "post": op("leaseProbeJob", "worker", "Lease the next pending or expired connection/sink probe job for a worker with only the KEK-wrapped secret payload (worker:execute)", true, json!([]), Some(req_body("LeaseProbeJobRequest")), "200", ref_schema("LeaseProbeJobResponse")) }),
    );
    add(
        "/api/worker/probes/{job_id}/progress",
        json!({ "post": op("reportProbeProgress", "worker", "Report intermediate stage progress for a leased probe job (worker:execute)", true, json!([job_id_param.clone()]), Some(req_body("ReportProbeProgressRequest")), "200", ref_schema("ProbeJob")) }),
    );
    add(
        "/api/worker/probes/{job_id}/complete",
        json!({ "post": op("completeProbeJob", "worker", "Complete a leased probe job with per-stage verification results (worker:execute)", true, json!([job_id_param.clone()]), Some(req_body("CompleteProbeJobRequest")), "200", ref_schema("ProbeJob")) }),
    );
    add(
        "/api/worker/probes/{job_id}/fail",
        json!({ "post": op("failProbeJob", "worker", "Mark a leased probe job failed with a sanitized error diagnostic (worker:execute)", true, json!([job_id_param]), Some(req_body("FailProbeJobRequest")), "200", ref_schema("ProbeJob")) }),
    );
    add(
        "/api/keys",
        json!({
            "get": op("listKeys", "keys", "List envelope-encrypted secret references (keys:read; never plaintext)", true, json!([]), None, "200", json!({ "type": "array", "items": ref_schema("SecretRef") })),
            "post": op("createKey", "keys", "Create or register an envelope-encrypted secret (keys:manage)", true, json!([]), Some(req_body("CreateSecretRequest")), "201", ref_schema("SecretRef"))
        }),
    );
    add(
        "/api/keys/metadata",
        json!({
            "get": op("getKeyMetadata", "keys", "Get active KEK metadata and configured external secret backend health (keys:read or keys:manage; never exposes credentials)", true, json!([]), None, "200", ref_schema("KeyMetadataResponse"))
        }),
    );
    add(
        "/api/keys/validate-external-ref",
        json!({
            "post": op("validateExternalSecretRef", "keys", "Validate external secret reference syntax and read access before saving (keys:manage; never exposes plaintext)", true, json!([]), Some(req_body("ValidateExternalSecretRefRequest")), "200", ref_schema("ValidateExternalSecretRefResponse"))
        }),
    );
    add(
        "/api/keys/{id}",
        json!({
            "get": op("getKey", "keys", "Get a single envelope-encrypted secret reference by ID (keys:read; never returns plaintext)", true, json!([id_param.clone()]), None, "200", ref_schema("SecretRef")),
            "patch": op("updateKey", "keys", "Update an envelope-encrypted secret's name, KEK, or credential material in place (keys:manage)", true, json!([id_param.clone()]), Some(req_body("UpdateSecretRequest")), "200", ref_schema("SecretRef")),
            "delete": op("deleteKey", "keys", "Delete an unreferenced secret (keys:manage; returns 409 Conflict if referenced)", true, json!([id_param.clone()]), None, "200", ref_schema("DeleteSecretResponse"))
        }),
    );
    add(
        "/api/keys/{id}/rotate",
        json!({ "post": op("rotateKey", "keys", "Rotate an envelope-encrypted secret version/KEK (keys:manage)", true, json!([id_param]), Some(req_body("RotateSecretRequest")), "200", ref_schema("SecretRef")) }),
    );
    add(
        "/api/lake/{sink}/duckdb.sql",
        json!({
            "get": {
                "operationId": "getLakeDuckDbViews",
                "tags": ["lake"],
                "summary": "Generate DuckDB SQL view definitions over Iceberg metadata files",
                "security": [{ "bearerAuth": [] }],
                "parameters": [path_param("sink", "string", "Sink name or UUID")],
                "responses": {
                    "200": {
                        "description": "DuckDB SQL script",
                        "content": { "text/plain": { "schema": { "type": "string" } } }
                    },
                    "401": { "description": "Unauthorized", "content": { "application/json": { "schema": ref_schema("ErrorEnvelope") } } },
                    "404": { "description": "Sink not found", "content": { "application/json": { "schema": ref_schema("ErrorEnvelope") } } },
                    "408": { "description": "Request Timeout (default 30 s HTTP timeout; empty body)" }
                }
            }
        }),
    );
    let audit_filter_params = json!([
        {
            "name": "actor_id",
            "in": "query",
            "required": false,
            "description": "Filter by exact actor user UUID",
            "schema": { "type": "string", "format": "uuid" }
        },
        {
            "name": "actor_role",
            "in": "query",
            "required": false,
            "description": "Filter by actor role (case-insensitive, e.g. admin, approver)",
            "schema": { "type": "string" }
        },
        {
            "name": "action",
            "in": "query",
            "required": false,
            "description": "Filter by action prefix or exact action name (e.g. policy.version.approve or policy.)",
            "schema": { "type": "string" }
        },
        {
            "name": "status",
            "in": "query",
            "required": false,
            "description": "Filter by operation outcome (`succeeded` or `failed`)",
            "schema": { "type": "string", "enum": ["succeeded", "failed"] }
        },
        {
            "name": "resource_kind",
            "in": "query",
            "required": false,
            "description": "Filter by target resource kind (case-insensitive, e.g. policy, run)",
            "schema": { "type": "string" }
        },
        {
            "name": "resource_id",
            "in": "query",
            "required": false,
            "description": "Filter by exact target resource ID (case-insensitive, e.g. policy UUID or table name)",
            "schema": { "type": "string" }
        },
        {
            "name": "from",
            "in": "query",
            "required": false,
            "description": "Inclusive lower bound UTC timestamp (RFC 3339)",
            "schema": { "type": "string", "format": "date-time" }
        },
        {
            "name": "to",
            "in": "query",
            "required": false,
            "description": "Inclusive upper bound UTC timestamp (RFC 3339)",
            "schema": { "type": "string", "format": "date-time" }
        }
    ]);

    let mut list_audit_params = vec![
        json!({
            "name": "limit",
            "in": "query",
            "required": false,
            "description": "Maximum number of entries to return (default 100, max 500)",
            "schema": { "type": "integer", "minimum": 1, "maximum": 500 }
        }),
        json!({
            "name": "offset",
            "in": "query",
            "required": false,
            "description": "Zero-based starting offset into the ordered audit log (default 0)",
            "schema": { "type": "integer", "minimum": 0 }
        }),
        json!({
            "name": "order",
            "in": "query",
            "required": false,
            "description": "Sort order for returned entries (`asc` oldest-first default, or `desc` newest-first)",
            "schema": { "type": "string", "enum": ["asc", "desc"], "default": "asc" }
        }),
    ];
    if let Some(filters) = audit_filter_params.as_array() {
        list_audit_params.extend(filters.iter().cloned());
    }

    let mut list_audit_op = with_rate_limit_response(op(
        "listAudit",
        "audit",
        "List hash-chained and ML-DSA-65 signed audit entries with optional filters (audit:read)",
        true,
        Value::Array(list_audit_params),
        None,
        "200",
        ref_schema("AuditListResponse"),
    ));
    if let Some(responses) = list_audit_op
        .get_mut("responses")
        .and_then(Value::as_object_mut)
    {
        responses.insert(
            "400".to_owned(),
            json!({
                "description": "Invalid query parameter or date range (from > to)",
                "content": { "application/json": { "schema": ref_schema("ErrorEnvelope") } }
            }),
        );
        responses.insert(
            "422".to_owned(),
            json!({
                "description": "Malformed query parameter (invalid UUID, RFC 3339 timestamp, or integer)",
                "content": { "application/json": { "schema": ref_schema("ErrorEnvelope") } }
            }),
        );
    }
    add("/api/audit", json!({ "get": list_audit_op }));

    let mut export_audit_params = vec![
        json!({
            "name": "format",
            "in": "query",
            "required": false,
            "description": "Export file format (csv or json, default csv)",
            "schema": { "type": "string", "enum": ["csv", "json"], "default": "csv" }
        }),
        json!({
            "name": "limit",
            "in": "query",
            "required": false,
            "description": "Maximum number of matching entries to export (default 10000, max 10000; responses are also capped at 16 MiB)",
            "schema": { "type": "integer", "minimum": 1, "maximum": 10000 }
        }),
    ];
    if let Some(filters) = audit_filter_params.as_array() {
        export_audit_params.extend(filters.iter().cloned());
    }
    let export_audit_op = with_rate_limit_response(json!({
        "operationId": "exportAudit",
        "tags": ["audit"],
        "summary": "Download filtered audit entries as CSV or compact JSON (max 10,000 rows / 16 MiB) and record an audit.export event (audit:read)",
        "security": [{ "bearerAuth": [] }],
        "parameters": export_audit_params,
        "responses": {
            "200": {
                "description": "Downloadable CSV or compact JSON audit export attachment (capped at 10,000 rows or 16 MiB)",
                "headers": {
                    "X-Audit-Export-Truncated": {
                        "description": "Set to `true` when additional matching entries were omitted due to row or byte bounds",
                        "schema": { "type": "string", "enum": ["true", "false"] }
                    }
                },
                "content": {
                    "text/csv": { "schema": { "type": "string" } },
                    "application/json": { "schema": { "type": "array", "items": ref_schema("AuditEntry") } }
                }
            },
            "400": {
                "description": "Invalid format or date range (from > to)",
                "content": { "application/json": { "schema": ref_schema("ErrorEnvelope") } }
            },
            "401": {
                "description": "Authentication required",
                "content": { "application/json": { "schema": ref_schema("ErrorEnvelope") } }
            },
            "403": {
                "description": "Insufficient permissions (requires audit:read)",
                "content": { "application/json": { "schema": ref_schema("ErrorEnvelope") } }
            },
            "422": {
                "description": "Malformed query parameter (invalid UUID, RFC 3339 timestamp, or integer)",
                "content": { "application/json": { "schema": ref_schema("ErrorEnvelope") } }
            }
        }
    }));
    add("/api/audit/export", json!({ "get": export_audit_op }));
    let usage_query_params = json!([
        {
            "name": "from",
            "in": "query",
            "required": false,
            "schema": { "type": "string", "format": "date-time" },
            "description": "Inclusive ISO-8601 UTC start timestamp (defaults to 30 days before `to`)"
        },
        {
            "name": "to",
            "in": "query",
            "required": false,
            "schema": { "type": "string", "format": "date-time" },
            "description": "Inclusive ISO-8601 UTC end timestamp (defaults to now)"
        },
        {
            "name": "pipeline_id",
            "in": "query",
            "required": false,
            "schema": { "type": "string", "format": "uuid" },
            "description": "Optional active pipeline UUID filter"
        },
        {
            "name": "connection_id",
            "in": "query",
            "required": false,
            "schema": { "type": "string", "format": "uuid" },
            "description": "Optional source connection UUID filter"
        },
        {
            "name": "sink_id",
            "in": "query",
            "required": false,
            "schema": { "type": "string", "format": "uuid" },
            "description": "Optional target sink UUID filter"
        },
        {
            "name": "include_non_committed",
            "in": "query",
            "required": false,
            "schema": { "type": "boolean" },
            "description": "Whether to include non-committed runs in addition to committed runs (defaults to false)"
        }
    ]);
    add(
        "/api/usage/summary",
        json!({
            "get": op(
                "getUsageSummary",
                "usage",
                "Aggregate workspace row and byte usage on demand across runs and partition manifests (catalog:read)",
                true,
                usage_query_params.clone(),
                None,
                "200",
                ref_schema("UsageSummaryResponse")
            )
        }),
    );
    let export_usage_op = with_rate_limit_response(json!({
        "operationId": "exportUsageReport",
        "tags": ["usage"],
        "summary": "Download workspace usage report as formula-sanitized RFC 4180 CSV (catalog:read; records usage.export audit event)",
        "security": [{ "bearerAuth": [] }],
        "parameters": usage_query_params,
        "responses": {
            "200": {
                "description": "Usage report CSV attachment (bounded to 10,000 rows and 16 MiB)",
                "headers": {
                    "Content-Disposition": {
                        "description": "Attachment filename (`unbak-usage-report.csv`)",
                        "schema": { "type": "string" }
                    },
                    "X-Usage-Export-Truncated": {
                        "description": "Set to `true` when additional matching rows were omitted due to row or byte bounds",
                        "schema": { "type": "string", "enum": ["true", "false"] }
                    }
                },
                "content": {
                    "text/csv": { "schema": { "type": "string" } }
                }
            },
            "401": {
                "description": "Authentication required",
                "content": { "application/json": { "schema": ref_schema("ErrorEnvelope") } }
            },
            "403": {
                "description": "Insufficient permissions (requires catalog:read)",
                "content": { "application/json": { "schema": ref_schema("ErrorEnvelope") } }
            },
            "422": {
                "description": "Invalid query parameter or inverted date range (from > to)",
                "content": { "application/json": { "schema": ref_schema("ErrorEnvelope") } }
            }
        }
    }));
    add("/api/usage/export", json!({ "get": export_usage_op }));
    add(
        "/api/audit/verify",
        json!({
            "get": with_rate_limit_response(op(
                "verifyAudit",
                "audit",
                "Verify SHA-256 hash chain and ML-DSA-65 signatures across the entire audit log (audit:read)",
                true,
                json!([]),
                None,
                "200",
                ref_schema("AuditVerifyResponse")
            ))
        }),
    );
    add(
        "/api/settings/signup",
        json!({
            "get": op("getWorkspaceSignupSettings", "users", "Fetch workspace self-service signup policy (users:manage)", true, json!([]), None, "200", ref_schema("WorkspaceSignupSettings")),
            "put": op("updateWorkspaceSignupSettings", "users", "Update workspace self-service signup policy and allowed email domains (users:manage)", true, json!([]), Some(req_body("UpdateWorkspaceSignupSettingsRequest")), "200", ref_schema("WorkspaceSignupSettings"))
        }),
    );
    add(
        "/api/notifications/smtp",
        json!({
            "get": op(
                "getWorkspaceSmtpSettings",
                "notifications",
                "Get the workspace-level SMTP relay configuration for outbound email alert channels (notifications:manage)",
                true,
                json!([]),
                None,
                "200",
                ref_schema("WorkspaceSmtpSettings")
            ),
            "put": op(
                "updateWorkspaceSmtpSettings",
                "notifications",
                "Configure or update the workspace-level SMTP relay for outbound email alert channels (notifications:manage; keys:manage to attach or change an smtp_credential secret)",
                true,
                json!([]),
                Some(json_content(ref_schema("UpdateWorkspaceSmtpSettingsRequest"))),
                "200",
                ref_schema("WorkspaceSmtpSettings")
            ),
            "delete": op(
                "clearWorkspaceSmtpSettings",
                "notifications",
                "Clear the workspace-level SMTP relay configuration (notifications:manage)",
                true,
                json!([]),
                None,
                "200",
                ref_schema("WorkspaceSmtpSettings")
            )
        }),
    );
    add(
        "/api/notifications/smtp/test",
        json!({
            "post": with_429_response(
                op(
                    "testWorkspaceSmtpSettings",
                    "notifications",
                    "Test a draft or saved workspace SMTP relay configuration via STARTTLS/TLS handshake and optional test email without persisting settings (notifications:manage; keys:manage to attach/change or redirect a bound smtp_credential secret)",
                    true,
                    json!([]),
                    Some(req_body("TestWorkspaceSmtpSettingsRequest")),
                    "200",
                    ref_schema("TestWorkspaceSmtpSettingsResponse")
                ),
                "Too many concurrent outbound test requests in flight; retry shortly"
            )
        }),
    );
    add(
        "/api/notifications/channels",
        json!({
            "get": op(
                "listNotificationChannels",
                "notifications",
                "List configured outbound Slack, HTTPS webhook, and email alert channels (notifications:manage)",
                true,
                json!([]),
                None,
                "200",
                json!({ "type": "array", "items": ref_schema("NotificationChannel") })
            ),
            "post": op(
                "createNotificationChannel",
                "notifications",
                "Create an outbound Slack, signed HTTPS webhook, or email alert channel (notifications:manage)",
                true,
                json!([]),
                Some(json_content(ref_schema("CreateNotificationChannelRequest"))),
                "201",
                ref_schema("NotificationChannel")
            )
        }),
    );
    add(
        "/api/notifications/channels/test",
        json!({
            "post": with_429_response(
                op(
                    "testNotificationChannelDraft",
                    "notifications",
                    "Send a synchronous SSRF-checked test alert to a draft Slack, generic HTTPS, or email channel without persisting the channel or writing to notification_deliveries (notifications:manage; keys:manage to bind or redirect a webhook_signing secret)",
                    true,
                    json!([]),
                    Some(req_body("TestNotificationChannelDraftRequest")),
                    "200",
                    ref_schema("TestNotificationChannelDraftResponse")
                ),
                "Too many concurrent outbound test requests in flight; retry shortly"
            )
        }),
    );
    add(
        "/api/notifications/channels/{id}",
        json!({
            "get": op(
                "getNotificationChannel",
                "notifications",
                "Get a single outbound alert channel by ID (notifications:manage)",
                true,
                json!([{ "name": "id", "in": "path", "required": true, "schema": { "type": "string", "format": "uuid" } }]),
                None,
                "200",
                ref_schema("NotificationChannel")
            ),
            "patch": op(
                "updateNotificationChannel",
                "notifications",
                "Update or toggle an outbound alert channel (notifications:manage)",
                true,
                json!([{ "name": "id", "in": "path", "required": true, "schema": { "type": "string", "format": "uuid" } }]),
                Some(json_content(ref_schema("UpdateNotificationChannelRequest"))),
                "200",
                ref_schema("NotificationChannel")
            ),
            "delete": op(
                "deleteNotificationChannel",
                "notifications",
                "Delete an outbound alert channel (notifications:manage)",
                true,
                json!([{ "name": "id", "in": "path", "required": true, "schema": { "type": "string", "format": "uuid" } }]),
                None,
                "200",
                ref_schema("DeleteNotificationChannelResponse")
            )
        }),
    );
    add(
        "/api/notifications/channels/{id}/test",
        json!({
            "post": with_rate_limit_response(op(
                "testNotificationChannel",
                "notifications",
                "Send a synchronous SSRF-checked test alert to an outbound channel and record the delivery outcome (notifications:manage)",
                true,
                json!([{ "name": "id", "in": "path", "required": true, "schema": { "type": "string", "format": "uuid" } }]),
                None,
                "200",
                ref_schema("NotificationDelivery")
            ))
        }),
    );
    add(
        "/api/notifications/deliveries",
        json!({
            "get": op(
                "listNotificationDeliveries",
                "notifications",
                "List recent outbound notification deliveries ordered newest-first (notifications:manage)",
                true,
                json!([
                    { "name": "channel_id", "in": "query", "required": false, "schema": { "type": "string", "format": "uuid" } },
                    { "name": "limit", "in": "query", "required": false, "schema": { "type": "integer", "minimum": 1, "maximum": 500 } }
                ]),
                None,
                "200",
                json!({ "type": "array", "items": ref_schema("NotificationDelivery") })
            )
        }),
    );
    add(
        "/api/notifications/deliveries/{id}/retry",
        json!({
            "post": with_rate_limit_response(op(
                "retryNotificationDelivery",
                "notifications",
                "Manually replay a stored notification delivery against its target channel with fresh SSRF validation and record a new linked delivery (notifications:manage)",
                true,
                json!([{ "name": "id", "in": "path", "required": true, "schema": { "type": "string", "format": "uuid" } }]),
                None,
                "200",
                ref_schema("NotificationDelivery")
            ))
        }),
    );

    Value::Object(paths)
}

fn insert_properties(
    props: &mut serde_json::Map<String, Value>,
    entries: impl IntoIterator<Item = (&'static str, Value)>,
) {
    for (name, schema) in entries {
        props.insert(name.to_owned(), schema);
    }
}

fn insert_pipeline_schedule_properties(props: &mut serde_json::Map<String, Value>) {
    insert_properties(
        props,
        [
            ("schedule_cron", json!({ "type": ["string", "null"] })),
            ("schedule_timezone", json!({ "type": ["string", "null"] })),
        ],
    );
}

fn insert_pipeline_core_properties(props: &mut serde_json::Map<String, Value>) {
    insert_properties(
        props,
        [
            ("name", json!({ "type": "string" })),
            (
                "connection_id",
                json!({ "type": "string", "format": "uuid" }),
            ),
            ("sink_id", json!({ "type": "string", "format": "uuid" })),
            ("policy_id", json!({ "type": "string", "format": "uuid" })),
            ("policy_version", json!({ "type": "integer", "minimum": 1 })),
            ("target_mode", ref_schema("TargetMode")),
            ("drift_policy", ref_schema("DriftPolicy")),
            (
                "pre_run_freshness_check_enabled",
                json!({ "type": "boolean" }),
            ),
            (
                "pre_run_freshness_limit_secs",
                json!({ "type": "integer", "minimum": 60, "maximum": 86400 }),
            ),
            ("backfill_new_columns", json!({ "type": "boolean" })),
            (
                "destination_namespace_mode",
                ref_schema("DestinationNamespaceMode"),
            ),
            (
                "destination_namespace_format",
                json!({ "type": ["string", "null"] }),
            ),
            (
                "destination_table_prefix",
                json!({ "type": ["string", "null"] }),
            ),
            (
                "include_destination_metadata_columns",
                json!({ "type": "boolean" }),
            ),
            (
                "dead_letter_policy",
                json!({ "anyOf": [ref_schema("DeadLetterPolicy"), { "type": "null" }] }),
            ),
        ],
    );
    insert_pipeline_schedule_properties(props);
}

fn insert_pipeline_failure_threshold_properties(props: &mut serde_json::Map<String, Value>) {
    insert_properties(
        props,
        [
            (
                "failure_warning_count",
                json!({ "type": ["integer", "null"], "minimum": 1 }),
            ),
            (
                "failure_warning_window_hours",
                json!({ "type": "integer", "minimum": 1 }),
            ),
            (
                "failure_auto_disable_count",
                json!({ "type": ["integer", "null"], "minimum": 1 }),
            ),
            (
                "failure_auto_disable_window_hours",
                json!({ "type": "integer", "minimum": 1 }),
            ),
        ],
    );
}

fn insert_pipeline_retry_properties(props: &mut serde_json::Map<String, Value>) {
    insert_properties(
        props,
        [
            (
                "retry_max_attempts",
                json!({ "type": "integer", "minimum": 1, "maximum": 20 }),
            ),
            (
                "retry_initial_delay_secs",
                json!({ "type": "integer", "minimum": 1, "maximum": 3600 }),
            ),
            (
                "retry_max_delay_secs",
                json!({ "type": "integer", "minimum": 1, "maximum": 86400 }),
            ),
            (
                "retry_backoff_multiplier",
                json!({ "type": "number", "minimum": 1.0, "maximum": 10.0 }),
            ),
        ],
    );
}

fn insert_pipeline_execution_limit_properties(props: &mut serde_json::Map<String, Value>) {
    insert_properties(
        props,
        [
            (
                "max_concurrent_partitions",
                json!({ "type": ["integer", "null"], "minimum": 1, "maximum": 1000 }),
            ),
            (
                "run_timeout_secs",
                json!({ "type": ["integer", "null"], "minimum": 60, "maximum": 604800 }),
            ),
            (
                "partition_timeout_secs",
                json!({ "type": ["integer", "null"], "minimum": 30, "maximum": 86400 }),
            ),
            (
                "stall_timeout_secs",
                json!({ "type": ["integer", "null"], "minimum": 30, "maximum": 86400 }),
            ),
            (
                "memory_limit_bytes",
                json!({
                    "type": ["integer", "null"],
                    "minimum": 1_048_576_u64,
                    "maximum": u32::MAX
                }),
            ),
            (
                "worker_zone",
                json!({
                    "type": ["string", "null"],
                    "maxLength": 63,
                    "description": "Optional normalized worker zone tag restricting execution to workers serving this exact zone; null targets unzoned default workers."
                }),
            ),
        ],
    );
}

fn pipeline_mutation_properties() -> Value {
    let mut props = serde_json::Map::new();
    insert_pipeline_core_properties(&mut props);
    props.insert(
        "schedules".to_owned(),
        json!({
            "type": "array",
            "items": ref_schema("PipelineScheduleEntryInput"),
            "maxItems": 10
        }),
    );
    props.insert(
        "post_job_scripts".to_owned(),
        json!({ "type": "array", "items": ref_schema("PostJobScriptInput") }),
    );
    props.insert(
        "tag_ids".to_owned(),
        json!({
            "type": "array",
            "items": { "type": "string", "format": "uuid" },
            "maxItems": 10
        }),
    );
    insert_pipeline_retry_properties(&mut props);
    insert_pipeline_execution_limit_properties(&mut props);
    Value::Object(props)
}

fn build_schemas() -> Value {
    let mut schemas = serde_json::Map::new();
    let mut add = |name: &str, schema: Value| {
        schemas.insert(name.to_owned(), schema);
    };

    add(
        "ErrorEnvelope",
        json!({ "type": "object", "required": ["error"], "properties": { "error": ref_schema("ErrorBody") } }),
    );
    add(
        "ErrorBody",
        json!({ "type": "object", "required": ["code", "message"], "properties": { "code": { "type": "string" }, "message": { "type": "string" } } }),
    );
    add(
        "HealthResponse",
        json!({
            "type": "object",
            "required": ["status", "version", "storage_mode"],
            "properties": {
                "status": { "type": "string" },
                "version": { "type": "string" },
                "storage_mode": { "type": "string" }
            }
        }),
    );
    add(
        "WorkerHealthStatus",
        json!({ "type": "string", "enum": ["online", "stale", "offline"] }),
    );
    add(
        "WorkerFleetStatus",
        json!({ "type": "string", "enum": ["healthy", "degraded", "offline"] }),
    );
    add(
        "WorkerActivityKind",
        json!({ "type": "string", "enum": ["idle", "probe", "discovery", "partition"] }),
    );
    add(
        "WorkerStatus",
        json!({
            "type": "object",
            "required": ["worker_id", "status", "first_seen_at", "last_seen_at", "uptime_secs", "activity_kind"],
            "properties": {
                "worker_id": { "type": "string" },
                "status": ref_schema("WorkerHealthStatus"),
                "first_seen_at": { "type": "string", "format": "date-time" },
                "last_seen_at": { "type": "string", "format": "date-time" },
                "uptime_secs": { "type": "integer", "minimum": 0 },
                "activity_kind": ref_schema("WorkerActivityKind"),
                "active_job_id": { "type": ["string", "null"] },
                "default_memory_limit_bytes": { "type": ["integer", "null"], "minimum": 1 },
                "effective_memory_ceiling_bytes": { "type": ["integer", "null"], "minimum": 1 },
                "zone": { "type": ["string", "null"], "maxLength": 63 }
            }
        }),
    );
    add(
        "SystemStatusResponse",
        json!({
            "type": "object",
            "required": [
                "storage_mode",
                "ephemeral",
                "ignored_database_url",
                "active_workers_count",
                "stale_workers_count",
                "fleet_status"
            ],
            "properties": {
                "storage_mode": { "type": "string" },
                "ephemeral": { "type": "boolean" },
                "ignored_database_url": { "type": "boolean" },
                "active_workers_count": { "type": "integer", "minimum": 0 },
                "stale_workers_count": { "type": "integer", "minimum": 0 },
                "fleet_status": ref_schema("WorkerFleetStatus"),
                "last_worker_seen_at": { "type": ["string", "null"], "format": "date-time" }
            }
        }),
    );
    add(
        "Role",
        json!({ "type": "string", "enum": ["viewer", "data_steward", "approver", "operator", "admin"] }),
    );
    add(
        "Permission",
        json!({
            "type": "string",
            "enum": [
                "catalog:read",
                "connections:manage",
                "docs:write",
                "classifications:review",
                "classifications:rules_manage",
                "samples:view_masked",
                "samples:unmask",
                "policies:author",
                "policies:approve",
                "pipelines:manage",
                "pipelines:dry_run",
                "runs:execute",
                "runs:diagnostic_logs",
                "worker:execute",
                "keys:read",
                "keys:manage",
                "audit:read",
                "users:manage",
                "roles:manage",
                "notifications:manage",
                "system:settings_manage"
            ]
        }),
    );
    add(
        "RuntimeEnvironmentSettingCategory",
        json!({ "type": "string", "enum": ["network", "security", "audit"] }),
    );
    add(
        "RuntimeEnvironmentSettingSource",
        json!({ "type": "string", "enum": ["default", "startup", "override"] }),
    );
    add(
        "RuntimeEnvironmentSettingReloadMode",
        json!({ "type": "string", "enum": ["live", "restart_only"] }),
    );
    add(
        "RuntimeEnvironmentSettingValueType",
        json!({ "type": "string", "enum": ["string", "boolean", "integer", "string_list"] }),
    );
    add(
        "RuntimeEnvironmentSettingEntry",
        json!({
            "type": "object",
            "required": [
                "key",
                "category",
                "description",
                "value_type",
                "effective_value",
                "default_value",
                "startup_value",
                "source",
                "reload_mode",
                "dev_only"
            ],
            "properties": {
                "key": { "type": "string" },
                "category": ref_schema("RuntimeEnvironmentSettingCategory"),
                "description": { "type": "string" },
                "value_type": ref_schema("RuntimeEnvironmentSettingValueType"),
                "effective_value": {},
                "default_value": {},
                "startup_value": {},
                "source": ref_schema("RuntimeEnvironmentSettingSource"),
                "reload_mode": ref_schema("RuntimeEnvironmentSettingReloadMode"),
                "dev_only": { "type": "boolean" },
                "unit": { "type": ["string", "null"] },
                "updated_at": { "type": ["string", "null"], "format": "date-time" },
                "updated_by": { "type": ["string", "null"], "format": "uuid" }
            }
        }),
    );
    add(
        "RuntimeEnvironmentSettingsResponse",
        json!({
            "type": "object",
            "required": ["settings"],
            "properties": {
                "settings": {
                    "type": "array",
                    "items": ref_schema("RuntimeEnvironmentSettingEntry")
                }
            }
        }),
    );
    add(
        "UpdateRuntimeEnvironmentSettingRequest",
        json!({
            "type": "object",
            "required": ["value"],
            "properties": {
                "value": {}
            }
        }),
    );
    add(
        "PermissionInfo",
        json!({
            "type": "object",
            "required": ["permission", "category", "label", "description", "high_risk"],
            "properties": {
                "permission": ref_schema("Permission"),
                "category": { "type": "string" },
                "label": { "type": "string" },
                "description": { "type": "string" },
                "high_risk": { "type": "boolean" }
            }
        }),
    );
    add(
        "PermissionEffect",
        json!({ "type": "string", "enum": ["grant", "deny"] }),
    );
    add(
        "PermissionOverride",
        json!({
            "type": "object",
            "required": ["permission", "effect", "reason"],
            "properties": {
                "permission": ref_schema("Permission"),
                "effect": ref_schema("PermissionEffect"),
                "reason": { "type": "string" }
            }
        }),
    );
    add(
        "RoleRecord",
        json!({
            "type": "object",
            "required": ["id", "name", "display_name", "description", "built_in", "permissions", "user_count", "created_at", "updated_at"],
            "properties": {
                "id": { "type": "string", "format": "uuid" },
                "name": { "type": "string" },
                "display_name": { "type": "string" },
                "description": { "type": "string" },
                "built_in": { "type": "boolean" },
                "permissions": { "type": "array", "items": ref_schema("Permission") },
                "user_count": { "type": "integer", "minimum": 0 },
                "group_count": { "type": "integer", "minimum": 0 },
                "created_at": { "type": "string", "format": "date-time" },
                "updated_at": { "type": "string", "format": "date-time" }
            }
        }),
    );
    add(
        "CreateRoleRequest",
        json!({
            "type": "object",
            "required": ["name", "display_name", "permissions"],
            "properties": {
                "name": { "type": "string" },
                "display_name": { "type": "string" },
                "description": { "type": "string" },
                "permissions": { "type": "array", "items": ref_schema("Permission") }
            }
        }),
    );
    add(
        "UpdateRoleRequest",
        json!({
            "type": "object",
            "properties": {
                "display_name": { "type": ["string", "null"] },
                "description": { "type": ["string", "null"] },
                "permissions": { "type": ["array", "null"], "items": ref_schema("Permission") }
            }
        }),
    );
    add(
        "DeleteRoleResponse",
        json!({
            "type": "object",
            "required": ["role_id", "deleted"],
            "properties": {
                "role_id": { "type": "string", "format": "uuid" },
                "deleted": { "type": "boolean" }
            }
        }),
    );
    add(
        "GroupMembershipSource",
        json!({
            "type": "string",
            "enum": ["local", "oidc"]
        }),
    );
    add(
        "UserGroupSummary",
        json!({
            "type": "object",
            "required": ["id", "slug", "display_name", "roles", "source"],
            "properties": {
                "id": { "type": "string", "format": "uuid" },
                "slug": { "type": "string" },
                "display_name": { "type": "string" },
                "external_claim": { "type": ["string", "null"] },
                "roles": { "type": "array", "items": { "type": "string" } },
                "source": ref_schema("GroupMembershipSource")
            }
        }),
    );
    add(
        "GroupMemberSummary",
        json!({
            "type": "object",
            "required": ["user_id", "username", "display_name", "active", "source", "added_at"],
            "properties": {
                "user_id": { "type": "string", "format": "uuid" },
                "username": { "type": "string" },
                "display_name": { "type": "string" },
                "active": { "type": "boolean" },
                "source": ref_schema("GroupMembershipSource"),
                "added_at": { "type": "string", "format": "date-time" }
            }
        }),
    );
    add(
        "UserGroupRecord",
        json!({
            "type": "object",
            "required": ["id", "slug", "display_name", "description", "roles", "effective_permissions", "members", "member_count", "created_at", "updated_at"],
            "properties": {
                "id": { "type": "string", "format": "uuid" },
                "slug": { "type": "string" },
                "display_name": { "type": "string" },
                "description": { "type": "string" },
                "external_claim": { "type": ["string", "null"] },
                "roles": { "type": "array", "items": { "type": "string" } },
                "effective_permissions": { "type": "array", "items": ref_schema("Permission") },
                "members": { "type": "array", "items": ref_schema("GroupMemberSummary") },
                "member_count": { "type": "integer", "minimum": 0 },
                "created_at": { "type": "string", "format": "date-time" },
                "updated_at": { "type": "string", "format": "date-time" }
            }
        }),
    );
    add(
        "CreateGroupRequest",
        json!({
            "type": "object",
            "required": ["slug", "display_name"],
            "properties": {
                "slug": { "type": "string" },
                "display_name": { "type": "string" },
                "description": { "type": "string" },
                "external_claim": { "type": ["string", "null"] },
                "roles": { "type": "array", "items": { "type": "string" } }
            }
        }),
    );
    add(
        "UpdateGroupRequest",
        json!({
            "type": "object",
            "properties": {
                "display_name": { "type": ["string", "null"] },
                "description": { "type": ["string", "null"] },
                "external_claim": { "type": ["string", "null"] },
                "roles": { "type": ["array", "null"], "items": { "type": "string" } }
            }
        }),
    );
    add(
        "AddGroupMemberRequest",
        json!({
            "type": "object",
            "required": ["user_id"],
            "properties": {
                "user_id": { "type": "string", "format": "uuid" }
            }
        }),
    );
    add(
        "SetGroupRolesRequest",
        json!({
            "type": "object",
            "required": ["roles"],
            "properties": {
                "roles": { "type": "array", "items": { "type": "string" } }
            }
        }),
    );
    add(
        "DeleteGroupResponse",
        json!({
            "type": "object",
            "required": ["group_id", "deleted", "revoked_sessions"],
            "properties": {
                "group_id": { "type": "string", "format": "uuid" },
                "deleted": { "type": "boolean" },
                "revoked_sessions": { "type": "integer", "minimum": 0 }
            }
        }),
    );
    add(
        "WorkspaceStatus",
        json!({
            "type": "string",
            "enum": ["active", "archived"]
        }),
    );
    add(
        "Workspace",
        json!({
            "type": "object",
            "required": ["id", "slug", "display_name", "description", "status", "created_at", "updated_at"],
            "properties": {
                "id": { "type": "string", "format": "uuid" },
                "slug": { "type": "string" },
                "display_name": { "type": "string" },
                "description": { "type": "string" },
                "status": ref_schema("WorkspaceStatus"),
                "created_by": { "type": ["string", "null"], "format": "uuid" },
                "created_at": { "type": "string", "format": "date-time" },
                "updated_at": { "type": "string", "format": "date-time" },
                "archived_at": { "type": ["string", "null"], "format": "date-time" },
                "archived_by": { "type": ["string", "null"], "format": "uuid" }
            }
        }),
    );
    add(
        "WorkspaceSummary",
        json!({
            "type": "object",
            "required": ["id", "slug", "display_name", "description", "status", "roles", "primary_role", "pipeline_count", "connection_count", "member_count", "created_at", "updated_at"],
            "properties": {
                "id": { "type": "string", "format": "uuid" },
                "slug": { "type": "string" },
                "display_name": { "type": "string" },
                "description": { "type": "string" },
                "status": ref_schema("WorkspaceStatus"),
                "roles": { "type": "array", "items": { "type": "string" } },
                "primary_role": { "type": "string" },
                "pipeline_count": { "type": "integer", "minimum": 0 },
                "connection_count": { "type": "integer", "minimum": 0 },
                "member_count": { "type": "integer", "minimum": 0 },
                "created_at": { "type": "string", "format": "date-time" },
                "updated_at": { "type": "string", "format": "date-time" },
                "archived_at": { "type": ["string", "null"], "format": "date-time" }
            }
        }),
    );
    add(
        "WorkspaceMemberBinding",
        json!({
            "type": "object",
            "required": ["user_id", "username", "display_name", "roles", "added_at"],
            "properties": {
                "user_id": { "type": "string", "format": "uuid" },
                "username": { "type": "string" },
                "display_name": { "type": "string" },
                "roles": { "type": "array", "items": { "type": "string" } },
                "added_at": { "type": "string", "format": "date-time" }
            }
        }),
    );
    add(
        "WorkspaceGroupBinding",
        json!({
            "type": "object",
            "required": ["group_id", "group_slug", "group_display_name", "roles", "member_count", "added_at"],
            "properties": {
                "group_id": { "type": "string", "format": "uuid" },
                "group_slug": { "type": "string" },
                "group_display_name": { "type": "string" },
                "roles": { "type": "array", "items": { "type": "string" } },
                "member_count": { "type": "integer", "minimum": 0 },
                "added_at": { "type": "string", "format": "date-time" }
            }
        }),
    );
    add(
        "WorkspaceDetail",
        json!({
            "type": "object",
            "required": ["workspace", "members", "group_bindings"],
            "properties": {
                "workspace": ref_schema("WorkspaceSummary"),
                "members": { "type": "array", "items": ref_schema("WorkspaceMemberBinding") },
                "group_bindings": { "type": "array", "items": ref_schema("WorkspaceGroupBinding") }
            }
        }),
    );
    add(
        "CreateWorkspaceRequest",
        json!({
            "type": "object",
            "required": ["slug", "display_name"],
            "properties": {
                "slug": { "type": "string", "minLength": 2, "maxLength": 64 },
                "display_name": { "type": "string", "minLength": 1, "maxLength": 80 },
                "description": { "type": "string" }
            }
        }),
    );
    add(
        "UpdateWorkspaceRequest",
        json!({
            "type": "object",
            "properties": {
                "display_name": { "type": ["string", "null"] },
                "description": { "type": ["string", "null"] },
                "status": { "oneOf": [ref_schema("WorkspaceStatus"), { "type": "null" }] }
            }
        }),
    );
    add(
        "SetWorkspaceMemberRolesRequest",
        json!({
            "type": "object",
            "required": ["roles"],
            "properties": {
                "roles": { "type": "array", "minItems": 1, "items": { "type": "string" } }
            }
        }),
    );
    add(
        "SetWorkspaceGroupRolesRequest",
        json!({
            "type": "object",
            "required": ["roles"],
            "properties": {
                "roles": { "type": "array", "minItems": 1, "items": { "type": "string" } }
            }
        }),
    );
    add(
        "RemoveWorkspaceBindingResponse",
        json!({
            "type": "object",
            "required": ["workspace_id", "principal_id", "removed"],
            "properties": {
                "workspace_id": { "type": "string", "format": "uuid" },
                "principal_id": { "type": "string", "format": "uuid" },
                "removed": { "type": "boolean" }
            }
        }),
    );
    add(
        "PqcEncryptedEnvelope",
        json!({
            "type": "object",
            "required": ["key_id", "algorithm", "kem_ciphertext_b64", "nonce_b64", "ciphertext_b64", "challenge"],
            "properties": {
                "key_id": { "type": "string" },
                "algorithm": { "type": "string" },
                "kem_ciphertext_b64": { "type": "string" },
                "nonce_b64": { "type": "string" },
                "ciphertext_b64": { "type": "string" },
                "challenge": { "type": "string" }
            }
        }),
    );
    add(
        "PqcChallengeResponse",
        json!({
            "type": "object",
            "required": ["challenge", "key_id", "expires_at"],
            "properties": {
                "challenge": { "type": "string" },
                "key_id": { "type": "string" },
                "expires_at": { "type": "string", "format": "date-time" }
            }
        }),
    );
    add(
        "PqcKeyPurpose",
        json!({ "type": "string", "enum": ["credential_kem", "audit_signing", "token_signing", "hybrid_kek"] }),
    );
    add(
        "PqcKeySummary",
        json!({
            "type": "object",
            "required": ["key_id", "purpose", "algorithm", "standard", "public_key_b64", "fingerprint_sha256", "active", "created_at"],
            "properties": {
                "key_id": { "type": "string" },
                "purpose": ref_schema("PqcKeyPurpose"),
                "algorithm": { "type": "string" },
                "standard": { "type": "string" },
                "public_key_b64": { "type": "string" },
                "fingerprint_sha256": { "type": "string" },
                "active": { "type": "boolean" },
                "created_at": { "type": "string", "format": "date-time" },
                "rotated_at": { "type": ["string", "null"], "format": "date-time" }
            }
        }),
    );
    add(
        "PqcPublicKeysResponse",
        json!({
            "type": "object",
            "required": ["credential_kem", "audit_signing", "token_signing", "retired_signing_keys"],
            "properties": {
                "credential_kem": ref_schema("PqcKeySummary"),
                "audit_signing": ref_schema("PqcKeySummary"),
                "token_signing": ref_schema("PqcKeySummary"),
                "retired_signing_keys": { "type": "array", "items": ref_schema("PqcKeySummary") }
            }
        }),
    );
    add(
        "RotatePqcKeysRequest",
        json!({
            "type": "object",
            "required": ["reason"],
            "properties": {
                "reason": { "type": "string" },
                "rotate_kem": { "type": "boolean" },
                "rotate_signing": { "type": "boolean" }
            }
        }),
    );
    add(
        "AuditVerifyResponse",
        json!({
            "type": "object",
            "required": ["chain_valid", "pqc_signatures_valid", "entries_checked", "signed_entries", "algorithm"],
            "properties": {
                "chain_valid": { "type": "boolean" },
                "pqc_signatures_valid": { "type": "boolean" },
                "entries_checked": { "type": "integer", "minimum": 0 },
                "signed_entries": { "type": "integer", "minimum": 0 },
                "algorithm": { "type": "string" },
                "error": { "type": ["string", "null"] }
            }
        }),
    );
    add(
        "AuthSource",
        json!({
            "type": "string",
            "enum": ["local", "oidc"]
        }),
    );
    add(
        "ProvisioningSource",
        json!({
            "type": "string",
            "enum": ["local", "oidc", "scim"],
            "description": "Origin of the user account lifecycle (local admin console, OIDC JIT, or SCIM 2.0 directory sync)."
        }),
    );
    add(
        "UserProfile",
        json!({
            "type": "object",
            "required": ["id", "username", "display_name", "roles", "permissions", "permission_overrides", "active", "active_sessions", "auth_source", "provisioning_source", "created_at"],
            "properties": {
                "id": { "type": "string", "format": "uuid" },
                "username": { "type": "string" },
                "display_name": { "type": "string" },
                "email": { "type": ["string", "null"], "format": "email" },
                "roles": { "type": "array", "items": { "type": "string" } },
                "groups": { "type": "array", "items": ref_schema("UserGroupSummary") },
                "permissions": { "type": "array", "items": ref_schema("Permission") },
                "permission_overrides": { "type": "array", "items": ref_schema("PermissionOverride") },
                "active": { "type": "boolean" },
                "active_sessions": { "type": "integer", "minimum": 0 },
                "auth_source": ref_schema("AuthSource"),
                "sso_issuer": { "type": ["string", "null"] },
                "provisioning_source": ref_schema("ProvisioningSource"),
                "scim_external_id": { "type": ["string", "null"] },
                "active_workspace_id": { "type": ["string", "null"], "format": "uuid" },
                "is_platform_admin": { "type": "boolean" },
                "created_at": { "type": "string", "format": "date-time" }
            }
        }),
    );
    add(
        "CreateScimTokenRequest",
        json!({
            "type": "object",
            "required": ["name"],
            "properties": {
                "name": { "type": "string", "minLength": 1, "maxLength": 120 },
                "expires_in_days": { "type": ["integer", "null"], "minimum": 1, "maximum": 3650 }
            }
        }),
    );
    add(
        "ScimTokenSummary",
        json!({
            "type": "object",
            "required": ["id", "name", "token_prefix", "created_at", "active"],
            "properties": {
                "id": { "type": "string", "format": "uuid" },
                "name": { "type": "string" },
                "token_prefix": { "type": "string" },
                "created_at": { "type": "string", "format": "date-time" },
                "expires_at": { "type": ["string", "null"], "format": "date-time" },
                "last_used_at": { "type": ["string", "null"], "format": "date-time" },
                "revoked_at": { "type": ["string", "null"], "format": "date-time" },
                "active": { "type": "boolean" }
            }
        }),
    );
    add(
        "CreateScimTokenResponse",
        json!({
            "type": "object",
            "required": ["token", "bearer_token", "token_type"],
            "properties": {
                "token": ref_schema("ScimTokenSummary"),
                "bearer_token": { "type": "string" },
                "token_type": { "type": "string" }
            }
        }),
    );
    add(
        "ScimGroupSummary",
        json!({
            "type": "object",
            "required": ["id", "display_name", "member_count", "created_at", "updated_at"],
            "properties": {
                "id": { "type": "string", "format": "uuid" },
                "display_name": { "type": "string" },
                "external_id": { "type": ["string", "null"] },
                "member_count": { "type": "integer", "minimum": 0 },
                "mapped_role": { "type": ["string", "null"] },
                "created_at": { "type": "string", "format": "date-time" },
                "updated_at": { "type": "string", "format": "date-time" }
            }
        }),
    );
    add(
        "UpdateScimGroupMappingRequest",
        json!({
            "type": "object",
            "properties": {
                "mapped_role": { "type": ["string", "null"] }
            }
        }),
    );
    add(
        "ScimActivityEntry",
        json!({
            "type": "object",
            "required": ["seq", "timestamp", "action", "event_label", "target", "outcome", "actor"],
            "properties": {
                "seq": { "type": "integer", "minimum": 0 },
                "timestamp": { "type": "string", "format": "date-time" },
                "action": { "type": "string" },
                "event_label": { "type": "string" },
                "target": { "type": "string" },
                "outcome": { "type": "string" },
                "actor": { "type": "string" }
            }
        }),
    );
    add(
        "CreateUserRequest",
        json!({
            "type": "object",
            "required": ["username", "display_name", "roles"],
            "properties": {
                "username": { "type": "string" },
                "display_name": { "type": "string" },
                "email": { "type": ["string", "null"], "format": "email" },
                "password": { "type": ["string", "null"], "format": "password" },
                "pqc_encrypted_password": { "oneOf": [ref_schema("PqcEncryptedEnvelope"), { "type": "null" }] },
                "roles": { "type": "array", "items": { "type": "string" } },
                "permission_overrides": { "type": "array", "items": ref_schema("PermissionOverride") }
            }
        }),
    );
    add(
        "UpdateUserRequest",
        json!({
            "type": "object",
            "properties": {
                "display_name": { "type": ["string", "null"] },
                "email": { "type": ["string", "null"] },
                "active": { "type": ["boolean", "null"] },
                "roles": { "type": ["array", "null"], "items": { "type": "string" } },
                "permission_overrides": { "type": ["array", "null"], "items": ref_schema("PermissionOverride") }
            }
        }),
    );
    add(
        "InvitationStatus",
        json!({
            "type": "string",
            "enum": ["pending", "redeemed", "revoked", "expired"]
        }),
    );
    add(
        "InvitationDeliveryStatus",
        json!({
            "type": "string",
            "enum": ["email_sent", "manual_link", "email_failed"]
        }),
    );
    add(
        "UserInvitation",
        json!({
            "type": "object",
            "required": ["id", "email", "username", "display_name", "roles", "permission_overrides", "status", "delivery_status", "invited_by_user_id", "invited_by_username", "created_at", "expires_at"],
            "properties": {
                "id": { "type": "string", "format": "uuid" },
                "email": { "type": "string", "format": "email" },
                "username": { "type": "string" },
                "display_name": { "type": "string" },
                "roles": { "type": "array", "items": { "type": "string" } },
                "permission_overrides": { "type": "array", "items": ref_schema("PermissionOverride") },
                "status": ref_schema("InvitationStatus"),
                "delivery_status": ref_schema("InvitationDeliveryStatus"),
                "delivery_error": { "type": ["string", "null"] },
                "invited_by_user_id": { "type": "string", "format": "uuid" },
                "invited_by_username": { "type": "string" },
                "created_at": { "type": "string", "format": "date-time" },
                "expires_at": { "type": "string", "format": "date-time" },
                "last_sent_at": { "type": ["string", "null"], "format": "date-time" },
                "redeemed_at": { "type": ["string", "null"], "format": "date-time" },
                "revoked_at": { "type": ["string", "null"], "format": "date-time" }
            }
        }),
    );
    add(
        "CreateUserInvitationRequest",
        json!({
            "type": "object",
            "additionalProperties": false,
            "required": ["email", "username", "display_name", "roles"],
            "properties": {
                "email": { "type": "string", "format": "email" },
                "username": { "type": "string" },
                "display_name": { "type": "string" },
                "roles": { "type": "array", "items": { "type": "string" } },
                "permission_overrides": { "type": "array", "items": ref_schema("PermissionOverride") },
                "expires_in_hours": { "type": ["integer", "null"], "minimum": 1, "maximum": 168 }
            }
        }),
    );
    add(
        "CreateUserInvitationResponse",
        json!({
            "type": "object",
            "required": ["invitation", "invite_path", "smtp_configured"],
            "properties": {
                "invitation": ref_schema("UserInvitation"),
                "invite_path": { "type": "string" },
                "invite_url": { "type": ["string", "null"] },
                "smtp_configured": { "type": "boolean" }
            }
        }),
    );
    add(
        "ListUserInvitationsResponse",
        json!({
            "type": "object",
            "required": ["invitations", "smtp_configured", "default_expiry_hours"],
            "properties": {
                "invitations": { "type": "array", "items": ref_schema("UserInvitation") },
                "smtp_configured": { "type": "boolean" },
                "default_expiry_hours": { "type": "integer", "minimum": 1 }
            }
        }),
    );
    add(
        "RevokeUserInvitationResponse",
        json!({
            "type": "object",
            "required": ["invitation"],
            "properties": {
                "invitation": ref_schema("UserInvitation")
            }
        }),
    );
    add(
        "ValidateInvitationResponse",
        json!({
            "type": "object",
            "required": ["valid", "invitation_id", "email", "username", "display_name", "roles", "expires_at", "invited_by_username"],
            "properties": {
                "valid": { "type": "boolean" },
                "invitation_id": { "type": "string", "format": "uuid" },
                "email": { "type": "string", "format": "email" },
                "username": { "type": "string" },
                "display_name": { "type": "string" },
                "roles": { "type": "array", "items": { "type": "string" } },
                "expires_at": { "type": "string", "format": "date-time" },
                "invited_by_username": { "type": "string" }
            }
        }),
    );
    add(
        "AcceptInvitationRequest",
        json!({
            "type": "object",
            "additionalProperties": false,
            "properties": {
                "password": { "type": ["string", "null"], "format": "password" },
                "pqc_encrypted_password": { "oneOf": [ref_schema("PqcEncryptedEnvelope"), { "type": "null" }] }
            }
        }),
    );
    add(
        "SignupStatusResponse",
        json!({
            "type": "object",
            "required": ["enabled"],
            "properties": {
                "enabled": { "type": "boolean" }
            }
        }),
    );
    add(
        "SignupRequest",
        json!({
            "type": "object",
            "additionalProperties": false,
            "required": ["display_name", "email", "username"],
            "properties": {
                "display_name": { "type": "string" },
                "email": { "type": "string", "format": "email" },
                "username": { "type": "string" },
                "password": { "type": ["string", "null"], "writeOnly": true },
                "pqc_encrypted_password": { "oneOf": [ref_schema("PqcEncryptedEnvelope"), { "type": "null" }] }
            }
        }),
    );
    add(
        "WorkspaceSignupSettings",
        json!({
            "type": "object",
            "required": ["enabled", "allowed_domains", "default_role", "overridden_by_sso"],
            "properties": {
                "enabled": { "type": "boolean" },
                "allowed_domains": { "type": "array", "items": { "type": "string" } },
                "default_role": { "type": "string" },
                "updated_at": { "type": ["string", "null"], "format": "date-time" },
                "overridden_by_sso": { "type": "boolean", "readOnly": true }
            }
        }),
    );
    add(
        "UpdateWorkspaceSignupSettingsRequest",
        json!({
            "type": "object",
            "additionalProperties": false,
            "required": ["enabled", "default_role"],
            "properties": {
                "enabled": { "type": "boolean" },
                "allowed_domains": { "type": "array", "items": { "type": "string" } },
                "default_role": { "type": "string" }
            }
        }),
    );
    add(
        "PasswordResetStatusResponse",
        json!({
            "type": "object",
            "required": ["smtp_configured"],
            "properties": {
                "smtp_configured": { "type": "boolean" }
            }
        }),
    );
    add(
        "RequestPasswordResetRequest",
        json!({
            "type": "object",
            "additionalProperties": false,
            "required": ["identifier"],
            "properties": {
                "identifier": { "type": "string" }
            }
        }),
    );
    add(
        "RequestPasswordResetResponse",
        json!({
            "type": "object",
            "required": ["accepted", "smtp_configured", "message"],
            "properties": {
                "accepted": { "type": "boolean" },
                "smtp_configured": { "type": "boolean" },
                "message": { "type": "string" }
            }
        }),
    );
    add(
        "ValidatePasswordResetResponse",
        json!({
            "type": "object",
            "required": ["valid", "reset_id", "username", "display_name", "expires_at"],
            "properties": {
                "valid": { "type": "boolean" },
                "reset_id": { "type": "string", "format": "uuid" },
                "username": { "type": "string" },
                "display_name": { "type": "string" },
                "expires_at": { "type": "string", "format": "date-time" }
            }
        }),
    );
    add(
        "ConfirmPasswordResetRequest",
        json!({
            "type": "object",
            "additionalProperties": false,
            "properties": {
                "password": { "type": ["string", "null"], "format": "password" },
                "pqc_encrypted_password": { "oneOf": [ref_schema("PqcEncryptedEnvelope"), { "type": "null" }] }
            }
        }),
    );
    add(
        "ConfirmPasswordResetResponse",
        json!({
            "type": "object",
            "required": ["reset", "username", "revoked_sessions"],
            "properties": {
                "reset": { "type": "boolean" },
                "username": { "type": "string" },
                "revoked_sessions": { "type": "integer", "minimum": 0 }
            }
        }),
    );
    add(
        "ResetPasswordRequest",
        json!({
            "type": "object",
            "properties": {
                "password": { "type": ["string", "null"], "format": "password" },
                "pqc_encrypted_password": { "oneOf": [ref_schema("PqcEncryptedEnvelope"), { "type": "null" }] }
            }
        }),
    );
    add(
        "RevokeSessionsResponse",
        json!({
            "type": "object",
            "required": ["user_id", "revoked_count"],
            "properties": {
                "user_id": { "type": "string", "format": "uuid" },
                "revoked_count": { "type": "integer", "minimum": 0 }
            }
        }),
    );
    add(
        "DeleteUserResponse",
        json!({
            "type": "object",
            "required": ["user_id", "deleted"],
            "properties": {
                "user_id": { "type": "string", "format": "uuid" },
                "deleted": { "type": "boolean" }
            }
        }),
    );
    add(
        "LoginRequest",
        json!({
            "type": "object",
            "required": ["username"],
            "properties": {
                "username": { "type": "string" },
                "password": { "type": ["string", "null"], "format": "password" },
                "pqc_encrypted_password": { "oneOf": [ref_schema("PqcEncryptedEnvelope"), { "type": "null" }] }
            }
        }),
    );
    add(
        "LoginResponse",
        json!({
            "type": "object",
            "required": ["access_token", "token_type", "expires_at", "pqc_transport", "token_signature_algorithm", "user"],
            "properties": {
                "access_token": { "type": "string" },
                "token_type": { "type": "string" },
                "expires_at": { "type": "string", "format": "date-time" },
                "pqc_transport": { "type": "string" },
                "token_signature_algorithm": { "type": "string" },
                "user": ref_schema("UserProfile")
            }
        }),
    );
    add(
        "OidcStatusResponse",
        json!({
            "type": "object",
            "required": ["enabled", "require_sso_auth"],
            "properties": {
                "enabled": { "type": "boolean" },
                "provider_label": { "type": ["string", "null"] },
                "require_sso_auth": { "type": "boolean" }
            }
        }),
    );
    add(
        "OidcAdminConfigResponse",
        json!({
            "type": "object",
            "required": ["enabled", "scopes", "role_mapping", "require_sso_auth", "cookie_secure", "session_ttl_hours"],
            "properties": {
                "enabled": { "type": "boolean" },
                "provider_label": { "type": ["string", "null"] },
                "issuer_url": { "type": ["string", "null"] },
                "client_id": { "type": ["string", "null"] },
                "redirect_url": { "type": ["string", "null"] },
                "scopes": { "type": "array", "items": { "type": "string" } },
                "groups_claim": { "type": ["string", "null"] },
                "role_mapping": {
                    "type": "object",
                    "additionalProperties": {
                        "type": "array",
                        "items": { "type": "string" }
                    }
                },
                "require_sso_auth": { "type": "boolean" },
                "cookie_secure": { "type": "boolean" },
                "session_ttl_hours": { "type": "integer", "minimum": 0 }
            }
        }),
    );
    add(
        "OidcExchangeRequest",
        json!({
            "type": "object",
            "required": ["code"],
            "properties": {
                "code": { "type": "string", "minLength": 1 }
            }
        }),
    );
    add(
        "ApiTokenStatus",
        json!({
            "type": "string",
            "enum": ["active", "revoked", "expired"]
        }),
    );
    add(
        "CreateApiTokenRequest",
        json!({
            "type": "object",
            "required": ["name", "expires_in_days"],
            "properties": {
                "name": { "type": "string", "minLength": 1, "maxLength": 80 },
                "expires_in_days": { "type": "integer", "enum": [7, 30, 90, 180, 365] },
                "scopes": {
                    "type": ["array", "null"],
                    "minItems": 1,
                    "items": ref_schema("Permission")
                },
                "workspace_id": { "type": ["string", "null"], "format": "uuid" }
            }
        }),
    );
    add(
        "ApiTokenSummary",
        json!({
            "type": "object",
            "required": ["id", "name", "created_at", "expires_at", "status"],
            "properties": {
                "id": { "type": "string", "format": "uuid" },
                "name": { "type": "string" },
                "pqc_key_id": { "type": ["string", "null"] },
                "scopes": {
                    "type": ["array", "null"],
                    "items": ref_schema("Permission")
                },
                "workspace_id": { "type": ["string", "null"], "format": "uuid" },
                "created_at": { "type": "string", "format": "date-time" },
                "last_used_at": { "type": ["string", "null"], "format": "date-time" },
                "expires_at": { "type": "string", "format": "date-time" },
                "revoked_at": { "type": ["string", "null"], "format": "date-time" },
                "status": ref_schema("ApiTokenStatus")
            }
        }),
    );
    add(
        "CreateApiTokenResponse",
        json!({
            "type": "object",
            "required": ["token", "access_token", "token_type", "token_signature_algorithm"],
            "properties": {
                "token": ref_schema("ApiTokenSummary"),
                "access_token": { "type": "string" },
                "token_type": { "type": "string" },
                "token_signature_algorithm": { "type": "string" }
            }
        }),
    );
    add(
        "RevokeApiTokenResponse",
        json!({
            "type": "object",
            "required": ["id", "name", "revoked_at", "status"],
            "properties": {
                "id": { "type": "string", "format": "uuid" },
                "name": { "type": "string" },
                "revoked_at": { "type": "string", "format": "date-time" },
                "status": ref_schema("ApiTokenStatus")
            }
        }),
    );
    add(
        "OAuthApplicationStatus",
        json!({
            "type": "string",
            "enum": ["active", "revoked"]
        }),
    );
    add(
        "OAuthApplicationSummary",
        json!({
            "type": "object",
            "required": [
                "id",
                "name",
                "client_id",
                "scopes",
                "token_ttl_minutes",
                "status",
                "created_by",
                "created_by_username",
                "created_at",
                "updated_at"
            ],
            "properties": {
                "id": { "type": "string", "format": "uuid" },
                "name": { "type": "string" },
                "description": { "type": ["string", "null"] },
                "client_id": { "type": "string" },
                "scopes": {
                    "type": "array",
                    "items": ref_schema("Permission")
                },
                "token_ttl_minutes": { "type": "integer", "minimum": 5, "maximum": 60 },
                "status": ref_schema("OAuthApplicationStatus"),
                "created_by": { "type": "string", "format": "uuid" },
                "created_by_username": { "type": "string" },
                "created_at": { "type": "string", "format": "date-time" },
                "updated_at": { "type": "string", "format": "date-time" },
                "last_used_at": { "type": ["string", "null"], "format": "date-time" },
                "previous_secret_expires_at": { "type": ["string", "null"], "format": "date-time" },
                "revoked_at": { "type": ["string", "null"], "format": "date-time" },
                "revoked_by": { "type": ["string", "null"], "format": "uuid" }
            }
        }),
    );
    add(
        "CreateOAuthApplicationRequest",
        json!({
            "type": "object",
            "required": ["name", "scopes"],
            "properties": {
                "name": { "type": "string", "minLength": 1, "maxLength": 80 },
                "description": { "type": ["string", "null"], "maxLength": 256 },
                "scopes": {
                    "type": "array",
                    "minItems": 1,
                    "items": ref_schema("Permission")
                },
                "token_ttl_minutes": { "type": ["integer", "null"], "minimum": 5, "maximum": 60, "default": 15 }
            }
        }),
    );
    add(
        "CreateOAuthApplicationResponse",
        json!({
            "type": "object",
            "required": ["application", "client_id", "client_secret"],
            "properties": {
                "application": ref_schema("OAuthApplicationSummary"),
                "client_id": { "type": "string" },
                "client_secret": { "type": "string" }
            }
        }),
    );
    add(
        "UpdateOAuthApplicationRequest",
        json!({
            "type": "object",
            "properties": {
                "name": { "type": ["string", "null"], "minLength": 1, "maxLength": 80 },
                "description": { "type": ["string", "null"], "maxLength": 256 },
                "scopes": {
                    "type": ["array", "null"],
                    "minItems": 1,
                    "items": ref_schema("Permission")
                },
                "token_ttl_minutes": { "type": ["integer", "null"], "minimum": 5, "maximum": 60 }
            }
        }),
    );
    add(
        "RotateOAuthApplicationSecretRequest",
        json!({
            "type": "object",
            "properties": {
                "overlap_minutes": { "type": "integer", "minimum": 0, "maximum": 60, "default": 0 }
            }
        }),
    );
    add(
        "RotateOAuthApplicationSecretResponse",
        json!({
            "type": "object",
            "required": ["application", "client_id", "client_secret"],
            "properties": {
                "application": ref_schema("OAuthApplicationSummary"),
                "client_id": { "type": "string" },
                "client_secret": { "type": "string" },
                "previous_secret_expires_at": { "type": ["string", "null"], "format": "date-time" }
            }
        }),
    );
    add(
        "RevokeOAuthApplicationResponse",
        json!({
            "type": "object",
            "required": ["id", "name", "client_id", "revoked_at", "status", "revoked_tokens"],
            "properties": {
                "id": { "type": "string", "format": "uuid" },
                "name": { "type": "string" },
                "client_id": { "type": "string" },
                "revoked_at": { "type": "string", "format": "date-time" },
                "status": ref_schema("OAuthApplicationStatus"),
                "revoked_tokens": { "type": "integer", "minimum": 0 }
            }
        }),
    );
    add(
        "OAuthTokenRequest",
        json!({
            "type": "object",
            "required": ["grant_type", "client_id", "client_secret"],
            "properties": {
                "grant_type": { "type": "string", "enum": ["client_credentials"] },
                "client_id": { "type": "string" },
                "client_secret": { "type": "string", "format": "password" },
                "scope": { "type": ["string", "null"] }
            }
        }),
    );
    add(
        "OAuthTokenResponse",
        json!({
            "type": "object",
            "required": ["access_token", "token_type", "expires_in", "scope"],
            "properties": {
                "access_token": { "type": "string" },
                "token_type": { "type": "string" },
                "expires_in": { "type": "integer", "minimum": 300, "maximum": 3600 },
                "scope": { "type": "string" }
            }
        }),
    );
    add(
        "ChangePasswordRequest",
        json!({
            "type": "object",
            "properties": {
                "current_password": { "type": ["string", "null"], "format": "password" },
                "pqc_encrypted_current_password": { "oneOf": [ref_schema("PqcEncryptedEnvelope"), { "type": "null" }] },
                "new_password": { "type": ["string", "null"], "format": "password" },
                "pqc_encrypted_new_password": { "oneOf": [ref_schema("PqcEncryptedEnvelope"), { "type": "null" }] },
                "revoke_api_tokens": { "type": "boolean", "default": false }
            }
        }),
    );
    add(
        "ChangePasswordResponse",
        json!({
            "type": "object",
            "required": ["access_token", "token_type", "expires_at", "pqc_transport", "token_signature_algorithm", "revoked_sessions", "revoked_api_tokens", "user"],
            "properties": {
                "access_token": { "type": "string" },
                "token_type": { "type": "string" },
                "expires_at": { "type": "string", "format": "date-time" },
                "pqc_transport": { "type": "string" },
                "token_signature_algorithm": { "type": "string" },
                "revoked_sessions": { "type": "integer", "minimum": 0 },
                "revoked_api_tokens": { "type": "integer", "minimum": 0 },
                "user": ref_schema("UserProfile")
            }
        }),
    );
    add(
        "LogoutResponse",
        json!({
            "type": "object",
            "required": ["logged_out"],
            "properties": {
                "logged_out": { "type": "boolean" }
            }
        }),
    );
    add(
        "ActiveSessionSummary",
        json!({
            "type": "object",
            "required": ["id", "device", "client_ip", "created_at", "last_seen_at", "expires_at", "is_current"],
            "properties": {
                "id": { "type": "string", "format": "uuid" },
                "device": { "type": "string", "description": "Sanitized browser/device summary derived from the User-Agent header" },
                "client_ip": { "type": ["string", "null"], "description": "Sanitized client IP address recorded at sign-in, if available" },
                "created_at": { "type": "string", "format": "date-time" },
                "last_seen_at": { "type": "string", "format": "date-time" },
                "expires_at": { "type": "string", "format": "date-time" },
                "is_current": { "type": "boolean", "description": "True when this session corresponds to the caller's current bearer token" }
            }
        }),
    );
    add(
        "RevokeSessionResponse",
        json!({
            "type": "object",
            "required": ["id", "revoked"],
            "properties": {
                "id": { "type": "string", "format": "uuid" },
                "revoked": { "type": "boolean" }
            }
        }),
    );
    add(
        "LogoutOtherSessionsResponse",
        json!({
            "type": "object",
            "required": ["revoked_count"],
            "properties": {
                "revoked_count": { "type": "integer", "minimum": 0 }
            }
        }),
    );
    add(
        "SecretUsageRef",
        json!({
            "type": "object",
            "required": ["resource_kind", "resource_id", "resource_name"],
            "properties": {
                "resource_kind": { "type": "string" },
                "resource_id": { "type": "string", "format": "uuid" },
                "resource_name": { "type": "string" }
            }
        }),
    );
    add(
        "SecretStorageBackend",
        json!({
            "type": "string",
            "enum": [
                "internal_envelope",
                "aws_secrets_manager",
                "gcp_secret_manager",
                "azure_key_vault",
                "hashicorp_vault"
            ]
        }),
    );
    add(
        "ExternalBackendHealth",
        json!({
            "type": "object",
            "required": ["backend", "label", "configured", "healthy"],
            "properties": {
                "backend": ref_schema("SecretStorageBackend"),
                "label": { "type": "string" },
                "configured": { "type": "boolean" },
                "healthy": { "type": "boolean" },
                "message": { "type": ["string", "null"] }
            }
        }),
    );
    add(
        "ValidatePredicateRequest",
        json!({
            "type": "object",
            "additionalProperties": false,
            "required": ["predicate"],
            "properties": {
                "predicate": { "type": "string" },
                "columns": { "type": "array", "items": { "type": "string" } },
                "table_name": { "type": ["string", "null"] }
            }
        }),
    );
    add(
        "ValidatePredicateResponse",
        json!({
            "type": "object",
            "required": ["valid", "referenced_columns"],
            "properties": {
                "valid": { "type": "boolean" },
                "error": { "type": ["string", "null"] },
                "referenced_columns": { "type": "array", "items": { "type": "string" } }
            }
        }),
    );
    add(
        "ValidateExternalSecretRefRequest",
        json!({
            "type": "object",
            "additionalProperties": false,
            "required": ["storage_backend", "external_ref"],
            "properties": {
                "storage_backend": ref_schema("SecretStorageBackend"),
                "external_ref": { "type": "string" }
            }
        }),
    );
    add(
        "ValidateExternalSecretRefResponse",
        json!({
            "type": "object",
            "required": ["valid", "syntax_valid", "readable", "storage_backend", "message"],
            "properties": {
                "valid": { "type": "boolean" },
                "syntax_valid": { "type": "boolean" },
                "readable": { "type": "boolean" },
                "storage_backend": ref_schema("SecretStorageBackend"),
                "message": { "type": "string" },
                "hint": { "type": ["string", "null"] }
            }
        }),
    );
    add(
        "SecretRef",
        json!({
            "type": "object",
            "required": ["id", "name", "purpose", "kek_id", "algorithm", "storage_backend", "version", "created_at", "used_by"],
            "properties": {
                "id": { "type": "string", "format": "uuid" },
                "name": { "type": "string" },
                "purpose": { "type": "string" },
                "kek_id": { "type": "string" },
                "algorithm": { "type": "string" },
                "storage_backend": ref_schema("SecretStorageBackend"),
                "external_ref": { "type": ["string", "null"] },
                "version": { "type": "integer", "minimum": 1 },
                "created_by": { "type": ["string", "null"], "format": "uuid" },
                "created_at": { "type": "string", "format": "date-time" },
                "rotated_at": { "type": ["string", "null"], "format": "date-time" },
                "used_by": { "type": "array", "items": ref_schema("SecretUsageRef") }
            }
        }),
    );
    add(
        "KeyMetadataResponse",
        json!({
            "type": "object",
            "required": ["active_kek_id", "external_backends"],
            "properties": {
                "active_kek_id": { "type": "string" },
                "external_backends": { "type": "array", "items": ref_schema("ExternalBackendHealth") }
            }
        }),
    );
    add(
        "CreateSecretRequest",
        json!({
            "type": "object",
            "required": ["name", "purpose"],
            "properties": {
                "name": { "type": "string" },
                "purpose": { "type": "string" },
                "kek_id": { "type": ["string", "null"] },
                "storage_backend": ref_schema("SecretStorageBackend"),
                "external_ref": { "type": ["string", "null"] },
                "ciphertext_hex": { "type": ["string", "null"] },
                "wrapped_dek_hex": { "type": ["string", "null"] },
                "pqc_encrypted_secret": { "oneOf": [ref_schema("PqcEncryptedEnvelope"), { "type": "null" }] }
            }
        }),
    );
    add(
        "UpdateSecretRequest",
        json!({
            "type": "object",
            "required": ["reason"],
            "properties": {
                "name": { "type": ["string", "null"] },
                "kek_id": { "type": ["string", "null"] },
                "storage_backend": { "oneOf": [ref_schema("SecretStorageBackend"), { "type": "null" }] },
                "external_ref": { "type": ["string", "null"] },
                "pqc_encrypted_secret": { "oneOf": [ref_schema("PqcEncryptedEnvelope"), { "type": "null" }] },
                "reason": { "type": "string" }
            }
        }),
    );
    add(
        "DeleteSecretResponse",
        json!({
            "type": "object",
            "required": ["secret_id", "deleted"],
            "properties": {
                "secret_id": { "type": "string", "format": "uuid" },
                "deleted": { "type": "boolean" }
            }
        }),
    );
    add(
        "RotateSecretRequest",
        json!({
            "type": "object",
            "required": ["kek_id", "reason"],
            "properties": {
                "kek_id": { "type": "string" },
                "reason": { "type": "string" }
            }
        }),
    );
    add(
        "Connection",
        json!({
            "type": "object",
            "required": ["id", "name", "kind", "config", "created_at"],
            "properties": {
                "id": { "type": "string", "format": "uuid" },
                "name": { "type": "string" },
                "kind": { "type": "string" },
                "config": {},
                "secret_id": { "type": ["string", "null"], "format": "uuid" },
                "ssh_tunnel_secret_id": { "type": ["string", "null"], "format": "uuid" },
                "created_by": { "type": ["string", "null"], "format": "uuid" },
                "created_at": { "type": "string", "format": "date-time" },
                "latest_snapshot_id": { "type": ["string", "null"], "format": "uuid" },
                "is_sample": { "type": "boolean" },
                "worker_zone": { "type": ["string", "null"], "maxLength": 63 }
            }
        }),
    );
    add(
        "ConnectionOverview",
        json!({
            "type": "object",
            "required": [
                "connection",
                "snapshots",
                "total_snapshot_count",
                "has_more_snapshots",
                "discovery_jobs"
            ],
            "properties": {
                "connection": ref_schema("Connection"),
                "snapshots": { "type": "array", "items": ref_schema("SourceSnapshot") },
                "total_snapshot_count": { "type": "integer", "minimum": 0 },
                "has_more_snapshots": { "type": "boolean" },
                "discovery_jobs": { "type": "array", "items": ref_schema("DiscoveryJob") }
            }
        }),
    );
    add(
        "GovernanceReadiness",
        json!({
            "type": "object",
            "required": ["has_connections", "has_snapshots", "has_approver"],
            "properties": {
                "has_connections": { "type": "boolean" },
                "has_snapshots": { "type": "boolean" },
                "has_approver": { "type": "boolean" }
            }
        }),
    );
    add(
        "SeedSampleDatasetResponse",
        json!({
            "type": "object",
            "required": ["created", "connection", "sink", "snapshot", "tables_count", "suggestions_count"],
            "properties": {
                "created": { "type": "boolean" },
                "connection": ref_schema("Connection"),
                "sink": ref_schema("SinkRecord"),
                "snapshot": ref_schema("SourceSnapshot"),
                "tables_count": { "type": "integer", "minimum": 0 },
                "suggestions_count": { "type": "integer", "minimum": 0 }
            }
        }),
    );
    add(
        "DeleteSampleDatasetResponse",
        json!({
            "type": "object",
            "required": [
                "deleted",
                "connections_deleted",
                "sinks_deleted",
                "snapshots_deleted",
                "suggestions_deleted",
                "policies_deleted",
                "pipelines_deleted"
            ],
            "properties": {
                "deleted": { "type": "boolean" },
                "connections_deleted": { "type": "integer", "minimum": 0 },
                "sinks_deleted": { "type": "integer", "minimum": 0 },
                "snapshots_deleted": { "type": "integer", "minimum": 0 },
                "suggestions_deleted": { "type": "integer", "minimum": 0 },
                "policies_deleted": { "type": "integer", "minimum": 0 },
                "pipelines_deleted": { "type": "integer", "minimum": 0 }
            }
        }),
    );
    add(
        "CreateConnectionRequest",
        json!({
            "type": "object",
            "required": ["name", "kind"],
            "properties": {
                "name": { "type": "string" },
                "kind": { "type": "string" },
                "config": {},
                "secret_id": { "type": ["string", "null"], "format": "uuid" },
                "ssh_tunnel_secret_id": { "type": ["string", "null"], "format": "uuid" },
                "worker_zone": { "type": ["string", "null"], "maxLength": 63 }
            }
        }),
    );
    add(
        "UpdateConnectionRequest",
        json!({
            "type": "object",
            "properties": {
                "name": { "type": ["string", "null"] },
                "kind": { "type": ["string", "null"] },
                "config": {},
                "secret_id": { "type": ["string", "null"], "format": "uuid" },
                "ssh_tunnel_secret_id": { "type": ["string", "null"], "format": "uuid" },
                "worker_zone": { "type": ["string", "null"], "maxLength": 63 }
            }
        }),
    );
    add(
        "DeleteConnectionResponse",
        json!({
            "type": "object",
            "required": ["connection_id", "deleted"],
            "properties": {
                "connection_id": { "type": "string", "format": "uuid" },
                "deleted": { "type": "boolean" }
            }
        }),
    );
    add(
        "SinkRecord",
        json!({
            "type": "object",
            "required": ["id", "name", "kind", "config", "created_at"],
            "properties": {
                "id": { "type": "string", "format": "uuid" },
                "name": { "type": "string" },
                "kind": { "type": "string" },
                "object_store_url": { "type": ["string", "null"] },
                "config": {},
                "secret_id": { "type": ["string", "null"], "format": "uuid" },
                "ssh_tunnel_secret_id": { "type": ["string", "null"], "format": "uuid" },
                "created_by": { "type": ["string", "null"], "format": "uuid" },
                "created_at": { "type": "string", "format": "date-time" },
                "is_sample": { "type": "boolean" },
                "worker_zone": { "type": ["string", "null"], "maxLength": 63 }
            }
        }),
    );
    add(
        "CreateSinkRequest",
        json!({
            "type": "object",
            "required": ["name", "kind"],
            "properties": {
                "name": { "type": "string" },
                "kind": { "type": "string" },
                "object_store_url": { "type": ["string", "null"] },
                "config": {},
                "secret_id": { "type": ["string", "null"], "format": "uuid" },
                "ssh_tunnel_secret_id": { "type": ["string", "null"], "format": "uuid" },
                "worker_zone": { "type": ["string", "null"], "maxLength": 63 }
            }
        }),
    );
    add(
        "UpdateSinkRequest",
        json!({
            "type": "object",
            "properties": {
                "name": { "type": ["string", "null"] },
                "kind": { "type": ["string", "null"] },
                "object_store_url": { "type": ["string", "null"] },
                "config": {},
                "secret_id": { "type": ["string", "null"], "format": "uuid" },
                "ssh_tunnel_secret_id": { "type": ["string", "null"], "format": "uuid" },
                "worker_zone": { "type": ["string", "null"], "maxLength": 63 }
            }
        }),
    );
    add(
        "DeleteSinkResponse",
        json!({
            "type": "object",
            "required": ["sink_id", "deleted"],
            "properties": {
                "sink_id": { "type": "string", "format": "uuid" },
                "deleted": { "type": "boolean" }
            }
        }),
    );
    add(
        "TestConnectionRequest",
        json!({
            "type": "object",
            "required": ["kind"],
            "properties": {
                "name": { "type": ["string", "null"] },
                "kind": { "type": "string" },
                "config": {},
                "secret_id": { "type": ["string", "null"], "format": "uuid" },
                "ssh_tunnel_secret_id": { "type": ["string", "null"], "format": "uuid" },
                "worker_zone": { "type": ["string", "null"], "maxLength": 63 }
            }
        }),
    );
    add(
        "TestSinkRequest",
        json!({
            "type": "object",
            "required": ["kind"],
            "properties": {
                "name": { "type": ["string", "null"] },
                "kind": { "type": "string" },
                "object_store_url": { "type": ["string", "null"] },
                "config": {},
                "secret_id": { "type": ["string", "null"], "format": "uuid" },
                "ssh_tunnel_secret_id": { "type": ["string", "null"], "format": "uuid" },
                "worker_zone": { "type": ["string", "null"], "maxLength": 63 }
            }
        }),
    );
    add(
        "ProbeStepStatus",
        json!({
            "type": "string",
            "enum": ["pass", "warning", "skipped", "fatal"]
        }),
    );
    add(
        "ProbeStepResult",
        json!({
            "type": "object",
            "required": ["name", "status", "message"],
            "properties": {
                "name": { "type": "string" },
                "status": ref_schema("ProbeStepStatus"),
                "message": { "type": "string" },
                "hint": { "type": ["string", "null"] },
                "latency_ms": { "type": ["integer", "null"], "minimum": 0 }
            }
        }),
    );
    add(
        "ConnectionTestResponse",
        json!({
            "type": "object",
            "required": ["ok", "status", "total_latency_ms", "steps"],
            "properties": {
                "ok": { "type": "boolean" },
                "status": ref_schema("ProbeStepStatus"),
                "total_latency_ms": { "type": "integer", "minimum": 0 },
                "steps": { "type": "array", "items": ref_schema("ProbeStepResult") },
                "job_id": { "type": ["string", "null"], "format": "uuid" },
                "worker_id": { "type": ["string", "null"] }
            }
        }),
    );
    add(
        "ProbeJobTargetKind",
        json!({
            "type": "string",
            "enum": ["connection", "sink"]
        }),
    );
    add(
        "ProbeJobStatus",
        json!({
            "type": "string",
            "enum": ["pending", "leased", "completed", "failed"]
        }),
    );
    add(
        "ProbeJobTargetSpec",
        json!({
            "type": "object",
            "required": ["target_kind", "connector_kind", "config"],
            "properties": {
                "target_kind": ref_schema("ProbeJobTargetKind"),
                "target_id": { "type": ["string", "null"], "format": "uuid" },
                "connector_kind": { "type": "string" },
                "config": { "type": "object", "additionalProperties": true },
                "object_store_url": { "type": ["string", "null"] },
                "secret_id": { "type": ["string", "null"], "format": "uuid" },
                "ssh_tunnel_secret_id": { "type": ["string", "null"], "format": "uuid" },
                "worker_zone": { "type": ["string", "null"], "maxLength": 63 }
            }
        }),
    );
    add(
        "ProbeJob",
        json!({
            "type": "object",
            "required": ["id", "target_kind", "connector_kind", "status", "steps", "created_at"],
            "properties": {
                "id": { "type": "string", "format": "uuid" },
                "target_kind": ref_schema("ProbeJobTargetKind"),
                "target_id": { "type": ["string", "null"], "format": "uuid" },
                "connector_kind": { "type": "string" },
                "status": ref_schema("ProbeJobStatus"),
                "requested_by": { "type": ["string", "null"], "format": "uuid" },
                "lease_owner": { "type": ["string", "null"] },
                "lease_expires_at": { "type": ["string", "null"], "format": "date-time" },
                "steps": { "type": "array", "items": ref_schema("ProbeStepResult") },
                "result": { "oneOf": [ref_schema("ConnectionTestResponse"), { "type": "null" }] },
                "error_detail": { "type": ["string", "null"] },
                "created_at": { "type": "string", "format": "date-time" },
                "started_at": { "type": ["string", "null"], "format": "date-time" },
                "finished_at": { "type": ["string", "null"], "format": "date-time" },
                "worker_zone": { "type": ["string", "null"], "maxLength": 63 }
            }
        }),
    );
    add(
        "LeaseProbeJobRequest",
        json!({
            "type": "object",
            "required": ["worker_id"],
            "properties": {
                "worker_id": { "type": "string" },
                "lease_ttl_secs": { "type": ["integer", "null"], "minimum": 5, "maximum": 120 },
                "zone": { "type": ["string", "null"], "maxLength": 63 }
            }
        }),
    );
    add(
        "LeasedProbeJob",
        json!({
            "type": "object",
            "required": ["job", "target"],
            "properties": {
                "job": ref_schema("ProbeJob"),
                "target": ref_schema("ProbeJobTargetSpec"),
                "wrapped_secret": { "type": ["object", "null"], "additionalProperties": true },
                "wrapped_ssh_tunnel_secret": { "type": ["object", "null"], "additionalProperties": true },
                "wrapped_tls_secret": { "type": ["object", "null"], "additionalProperties": true }
            }
        }),
    );
    add(
        "LeaseProbeJobResponse",
        json!({
            "type": "object",
            "properties": {
                "lease": { "oneOf": [ref_schema("LeasedProbeJob"), { "type": "null" }] }
            }
        }),
    );
    add(
        "ReportProbeProgressRequest",
        json!({
            "type": "object",
            "required": ["worker_id", "steps"],
            "properties": {
                "worker_id": { "type": "string" },
                "steps": { "type": "array", "items": ref_schema("ProbeStepResult") }
            }
        }),
    );
    add(
        "CompleteProbeJobRequest",
        json!({
            "type": "object",
            "required": ["worker_id", "steps", "total_latency_ms"],
            "properties": {
                "worker_id": { "type": "string" },
                "steps": { "type": "array", "items": ref_schema("ProbeStepResult") },
                "total_latency_ms": { "type": "integer", "minimum": 0 }
            }
        }),
    );
    add(
        "FailProbeJobRequest",
        json!({
            "type": "object",
            "required": ["worker_id", "error_detail"],
            "properties": {
                "worker_id": { "type": "string" },
                "error_detail": { "type": "string" },
                "steps": { "type": "array", "items": ref_schema("ProbeStepResult") },
                "total_latency_ms": { "type": "integer", "minimum": 0 }
            }
        }),
    );
    add(
        "SourceSnapshot",
        json!({
            "type": "object",
            "required": ["id", "connection_id", "snapshot_key", "discovered_at"],
            "properties": {
                "id": { "type": "string", "format": "uuid" },
                "connection_id": { "type": "string", "format": "uuid" },
                "snapshot_key": { "type": "string" },
                "database_name": { "type": ["string", "null"] },
                "backup_lsn": { "type": ["string", "null"] },
                "content_hash": { "type": ["string", "null"] },
                "discovered_at": { "type": "string", "format": "date-time" },
                "is_sample": { "type": "boolean" }
            }
        }),
    );
    add(
        "CatalogColumnDto",
        json!({
            "type": "object",
            "required": ["id", "ordinal", "name", "native_type", "logical_type", "nullable", "is_primary_key"],
            "properties": {
                "id": { "type": "string", "format": "uuid" },
                "ordinal": { "type": "integer", "minimum": 0 },
                "name": { "type": "string" },
                "native_type": { "type": "string" },
                "logical_type": { "type": "string" },
                "nullable": { "type": "boolean" },
                "is_primary_key": { "type": "boolean" },
                "unsupported_reason": { "type": ["string", "null"] },
                "classification_label": { "type": ["string", "null"] },
                "description": { "type": ["string", "null"] }
            }
        }),
    );
    add(
        "CatalogFkDto",
        json!({
            "type": "object",
            "required": ["constraint_name", "columns", "referenced_schema", "referenced_table", "referenced_columns"],
            "properties": {
                "constraint_name": { "type": "string" },
                "columns": { "type": "array", "items": { "type": "string" } },
                "referenced_schema": { "type": "string" },
                "referenced_table": { "type": "string" },
                "referenced_columns": { "type": "array", "items": { "type": "string" } }
            }
        }),
    );
    add(
        "CatalogTableDto",
        json!({
            "type": "object",
            "required": ["id", "schema_name", "table_name", "primary_key", "columns", "foreign_keys"],
            "properties": {
                "id": { "type": "string", "format": "uuid" },
                "schema_name": { "type": "string" },
                "table_name": { "type": "string" },
                "primary_key": { "type": "array", "items": { "type": "string" } },
                "estimated_rows": { "type": ["integer", "null"] },
                "estimated_bytes": { "type": ["integer", "null"] },
                "description": { "type": ["string", "null"] },
                "columns": { "type": "array", "items": ref_schema("CatalogColumnDto") },
                "foreign_keys": { "type": "array", "items": ref_schema("CatalogFkDto") }
            }
        }),
    );
    add(
        "JsonValueKind",
        json!({
            "type": "string",
            "enum": ["object", "array", "string", "number", "boolean", "null"]
        }),
    );
    add(
        "JsonSchemaNodeDto",
        json!({
            "type": "object",
            "required": ["path", "key", "depth", "value_types", "present_count", "frequency", "is_leaf"],
            "properties": {
                "path": { "type": "string" },
                "key": { "type": "string" },
                "parent_path": { "type": ["string", "null"] },
                "depth": { "type": "integer", "minimum": 0 },
                "value_types": { "type": "array", "items": ref_schema("JsonValueKind") },
                "present_count": { "type": "integer", "minimum": 0 },
                "frequency": { "type": "number", "minimum": 0.0, "maximum": 1.0 },
                "is_leaf": { "type": "boolean" },
                "masked_samples": { "type": "array", "items": { "type": "string" } },
                "sensitivity_hint": { "type": ["string", "null"] }
            }
        }),
    );
    add(
        "JsonColumnSchemaDto",
        json!({
            "type": "object",
            "required": ["table_ref", "column_name", "sampled_rows", "parse_error_rows", "truncated", "nodes"],
            "properties": {
                "table_ref": { "type": "string" },
                "column_name": { "type": "string" },
                "sampled_rows": { "type": "integer", "minimum": 0 },
                "parse_error_rows": { "type": "integer", "minimum": 0 },
                "truncated": { "type": "boolean" },
                "nodes": { "type": "array", "items": ref_schema("JsonSchemaNodeDto") },
                "sample_documents": { "type": "array", "items": {} }
            }
        }),
    );
    add(
        "CatalogResponse",
        json!({
            "type": "object",
            "required": ["snapshot", "tables"],
            "properties": {
                "snapshot": ref_schema("SourceSnapshot"),
                "tables": { "type": "array", "items": ref_schema("CatalogTableDto") },
                "json_schemas": { "type": "array", "items": ref_schema("JsonColumnSchemaDto") }
            }
        }),
    );
    add(
        "DocObjectKind",
        json!({ "type": "string", "enum": ["table", "column", "glossary"] }),
    );
    add(
        "DocEntry",
        json!({
            "type": "object",
            "required": ["id", "object_kind", "object_ref", "description", "tags", "updated_at"],
            "properties": {
                "id": { "type": "string", "format": "uuid" },
                "object_kind": ref_schema("DocObjectKind"),
                "object_ref": { "type": "string" },
                "description": { "type": "string" },
                "owner": { "type": ["string", "null"] },
                "tags": { "type": "array", "items": { "type": "string" } },
                "updated_by": { "type": ["string", "null"], "format": "uuid" },
                "updated_at": { "type": "string", "format": "date-time" }
            }
        }),
    );
    add(
        "UpsertDocRequest",
        json!({
            "type": "object",
            "required": ["object_kind", "object_ref", "description"],
            "properties": {
                "object_kind": ref_schema("DocObjectKind"),
                "object_ref": { "type": "string" },
                "description": { "type": "string" },
                "owner": { "type": ["string", "null"] },
                "tags": { "type": "array", "items": { "type": "string" } }
            }
        }),
    );
    let classification_labels: Vec<&'static str> = ClassificationLabel::ALL
        .iter()
        .map(|label| label.as_str())
        .collect();
    add(
        "ClassificationLabel",
        json!({ "type": "string", "enum": classification_labels }),
    );
    add(
        "SuggestionStatus",
        json!({ "type": "string", "enum": ["pending", "accepted", "rejected", "overridden"] }),
    );
    add(
        "ClassificationRecord",
        json!({
            "type": "object",
            "required": ["id", "column_id", "label", "version", "reviewed_by", "created_at"],
            "properties": {
                "id": { "type": "string", "format": "uuid" },
                "column_id": { "type": "string", "format": "uuid" },
                "suggestion_id": { "type": ["string", "null"], "format": "uuid" },
                "label": ref_schema("ClassificationLabel"),
                "version": { "type": "integer", "minimum": 1 },
                "reviewed_by": { "type": "string", "format": "uuid" },
                "rationale": { "type": ["string", "null"] },
                "created_at": { "type": "string", "format": "date-time" }
            }
        }),
    );
    add(
        "ClassificationSuggestion",
        json!({
            "type": "object",
            "required": ["id", "snapshot_id", "column_id", "table_ref", "column_name", "suggested_label", "recommended_action", "detector", "score", "evidence_hash", "masked_samples", "status"],
            "properties": {
                "id": { "type": "string", "format": "uuid" },
                "snapshot_id": { "type": "string", "format": "uuid" },
                "column_id": { "type": "string", "format": "uuid" },
                "table_ref": { "type": "string" },
                "column_name": { "type": "string" },
                "suggested_label": ref_schema("ClassificationLabel"),
                "recommended_action": { "type": "string" },
                "detector": { "type": "string" },
                "score": { "type": "number" },
                "match_rate": { "type": ["number", "null"] },
                "evidence_hash": { "type": "string" },
                "masked_samples": { "type": "array", "items": { "type": "string" } },
                "status": ref_schema("SuggestionStatus"),
                "approved_classification": { "anyOf": [ref_schema("ClassificationRecord"), { "type": "null" }] }
            }
        }),
    );
    add(
        "ReviewDecision",
        json!({ "type": "string", "enum": ["accept", "reject", "override"] }),
    );
    add(
        "ReviewClassificationRequest",
        json!({
            "type": "object",
            "required": ["decision"],
            "properties": {
                "decision": ref_schema("ReviewDecision"),
                "label": { "anyOf": [ref_schema("ClassificationLabel"), { "type": "null" }] },
                "rationale": { "type": ["string", "null"] }
            }
        }),
    );
    add(
        "ColumnTypeClass",
        json!({
            "type": "string",
            "enum": ["any", "string", "date_or_timestamp", "integer", "binary", "uuid"]
        }),
    );
    add(
        "ColumnRule",
        json!({
            "type": "object",
            "required": ["id", "description", "label", "name_pattern", "base_score"],
            "properties": {
                "id": { "type": "string" },
                "description": { "type": "string" },
                "label": ref_schema("ClassificationLabel"),
                "name_pattern": { "type": "string" },
                "preferred_types": { "type": "array", "items": ref_schema("ColumnTypeClass") },
                "required_types": { "type": "array", "items": ref_schema("ColumnTypeClass") },
                "base_score": { "type": "number", "minimum": 0.0, "maximum": 1.0 },
                "type_match_bonus": { "type": "number", "minimum": 0.0, "maximum": 0.5 },
                "recommended_preset_id": { "type": ["string", "null"], "format": "uuid" }
            }
        }),
    );
    add(
        "RulePack",
        json!({
            "type": "object",
            "required": ["name", "version", "description", "rules"],
            "properties": {
                "name": { "type": "string" },
                "version": { "type": "string" },
                "description": { "type": "string" },
                "rules": { "type": "array", "items": ref_schema("ColumnRule") }
            }
        }),
    );
    add(
        "ClassificationRulePackRecord",
        json!({
            "type": "object",
            "required": [
                "id",
                "name",
                "version",
                "description",
                "rules",
                "enabled",
                "built_in",
                "created_at",
                "updated_at"
            ],
            "properties": {
                "id": { "type": "string", "format": "uuid" },
                "name": { "type": "string" },
                "version": { "type": "string" },
                "description": { "type": "string" },
                "rules": { "type": "array", "items": ref_schema("ColumnRule") },
                "enabled": { "type": "boolean" },
                "built_in": { "type": "boolean" },
                "created_by": { "type": ["string", "null"], "format": "uuid" },
                "updated_by": { "type": ["string", "null"], "format": "uuid" },
                "created_at": { "type": "string", "format": "date-time" },
                "updated_at": { "type": "string", "format": "date-time" }
            }
        }),
    );
    add(
        "CreateClassificationRulePackRequest",
        json!({
            "type": "object",
            "required": ["name", "version", "rules"],
            "properties": {
                "name": { "type": "string" },
                "version": { "type": "string" },
                "description": { "type": "string" },
                "rules": { "type": "array", "items": ref_schema("ColumnRule") },
                "enabled": { "type": ["boolean", "null"] }
            }
        }),
    );
    add(
        "UpdateClassificationRulePackRequest",
        json!({
            "type": "object",
            "properties": {
                "name": { "type": ["string", "null"] },
                "version": { "type": ["string", "null"] },
                "description": { "type": ["string", "null"] },
                "rules": { "anyOf": [{ "type": "array", "items": ref_schema("ColumnRule") }, { "type": "null" }] },
                "enabled": { "type": ["boolean", "null"] }
            }
        }),
    );
    add(
        "DeleteClassificationRulePackResponse",
        json!({
            "type": "object",
            "required": ["id", "deleted"],
            "properties": {
                "id": { "type": "string", "format": "uuid" },
                "deleted": { "type": "boolean" }
            }
        }),
    );
    add(
        "UnmaskSampleRequest",
        json!({
            "type": "object",
            "required": ["reason"],
            "properties": { "reason": { "type": "string" } }
        }),
    );
    add(
        "UnmaskSampleResponse",
        json!({
            "type": "object",
            "required": ["sample_id", "audit_entry_id", "unmasked_samples", "accessed_at"],
            "properties": {
                "sample_id": { "type": "string", "format": "uuid" },
                "audit_entry_id": { "type": "string", "format": "uuid" },
                "unmasked_samples": { "type": "array", "items": { "type": "string" } },
                "accessed_at": { "type": "string", "format": "date-time" }
            }
        }),
    );
    add(
        "PolicyEnvironment",
        json!({ "type": "string", "enum": ["prod-analytics", "lower-env"] }),
    );
    add(
        "TargetMode",
        json!({ "type": "string", "enum": ["raw", "lake"] }),
    );
    add(
        "ColumnAction",
        json!({ "type": "string", "enum": ["keep", "drop", "null", "redact", "tokenize", "integer_key", "fake", "date_shift", "generalize", "cast", "json_mask", "xml_mask", "html_mask", "csv_mask", "character_scramble", "character_substitution", "regex_mask", "find_and_replace", "noise", "constant", "categorical", "custom_categorical", "sequential_integer", "random_number", "random_boolean", "random_timestamp", "template", "algebraic", "cross_table_sum", "continuous", "event_timestamps", "geo", "array_map"] }),
    );
    add(
        "GeoRole",
        json!({ "type": "string", "enum": ["latitude", "longitude"] }),
    );
    add(
        "NoiseMode",
        json!({ "type": "string", "enum": ["additive", "multiplicative"] }),
    );
    add(
        "ParseErrorFallback",
        json!({ "type": "string", "enum": ["null", "redact", "fail_run", "keep"] }),
    );
    add(
        "NoMatchFallback",
        json!({ "type": "string", "enum": ["null", "redact", "fail_run", "keep"] }),
    );
    add(
        "PathRuleParam",
        json!({
            "type": "object",
            "required": ["path", "action"],
            "additionalProperties": false,
            "properties": {
                "path": { "type": "string", "minLength": 1 },
                "action": ref_schema("ColumnAction"),
                "key_name": { "type": ["string", "null"] },
                "transform_params": { "oneOf": [ref_schema("TransformParams"), { "type": "null" }] }
            }
        }),
    );
    add(
        "CsvIndexRuleParam",
        json!({
            "type": "object",
            "required": ["index", "action"],
            "additionalProperties": false,
            "properties": {
                "index": { "type": "integer", "minimum": 0, "maximum": 1023 },
                "action": ref_schema("ColumnAction"),
                "key_name": { "type": ["string", "null"] },
                "transform_params": { "oneOf": [ref_schema("TransformParams"), { "type": "null" }] }
            }
        }),
    );
    add(
        "ArrayElementRuleParam",
        json!({
            "type": "object",
            "required": ["action"],
            "additionalProperties": false,
            "properties": {
                "action": ref_schema("ColumnAction"),
                "key_name": { "type": ["string", "null"] },
                "transform_params": { "oneOf": [ref_schema("TransformParams"), { "type": "null" }] }
            }
        }),
    );
    add(
        "CsvDefaultRuleParam",
        json!({
            "type": "object",
            "required": ["action"],
            "additionalProperties": false,
            "properties": {
                "action": ref_schema("ColumnAction"),
                "key_name": { "type": ["string", "null"] },
                "transform_params": { "oneOf": [ref_schema("TransformParams"), { "type": "null" }] }
            }
        }),
    );
    add(
        "RegexCaptureGroupParam",
        json!({
            "type": "object",
            "required": ["action"],
            "additionalProperties": false,
            "properties": {
                "action": ref_schema("ColumnAction"),
                "key_name": { "type": ["string", "null"] },
                "transform_params": { "oneOf": [ref_schema("TransformParams"), { "type": "null" }] }
            }
        }),
    );
    add(
        "RegexRuleParam",
        json!({
            "type": "object",
            "required": ["pattern", "groups"],
            "additionalProperties": false,
            "properties": {
                "pattern": { "type": "string", "minLength": 1, "maxLength": 1024 },
                "groups": {
                    "type": "array",
                    "maxItems": 32,
                    "items": ref_schema("RegexCaptureGroupParam")
                }
            }
        }),
    );
    add(
        "FakeKind",
        json!({
            "type": "string",
            "enum": [
                "first_name",
                "last_name",
                "full_name",
                "email",
                "unique_email",
                "phone",
                "address",
                "mrn",
                "city",
                "company",
                "ssn",
                "credit_card",
                "ip_address",
                "url",
                "hostname",
                "mac_address",
                "uuid",
                "state",
                "zip",
                "country",
                "iban",
                "sin"
            ]
        }),
    );
    add(
        "CustomCategoryValue",
        json!({
            "type": "object",
            "required": ["value"],
            "additionalProperties": false,
            "properties": {
                "value": { "type": "string" },
                "weight": { "type": ["integer", "null"], "minimum": 1 }
            }
        }),
    );
    add(
        "GeneralizeMode",
        json!({
            "oneOf": [
                {
                    "type": "string",
                    "enum": [
                        "zip3_safe_harbor",
                        "year_only",
                        "month_only",
                        "day_only",
                        "hour_only",
                        "minute_only",
                        "second_only"
                    ]
                },
                {
                    "type": "object",
                    "required": ["bucket"],
                    "properties": {
                        "bucket": { "type": "integer", "format": "int64", "minimum": 2 }
                    },
                    "additionalProperties": false
                }
            ]
        }),
    );
    add(
        "LogicalTypeParam",
        json!({
            "oneOf": [
                {
                    "type": "string",
                    "enum": [
                        "boolean",
                        "int8",
                        "int16",
                        "int32",
                        "int64",
                        "u_int8",
                        "float32",
                        "float64",
                        "utf8",
                        "large_utf8",
                        "binary",
                        "large_binary",
                        "date32",
                        "time64_nanosecond",
                        "timestamp_microsecond",
                        "timestamp_nanosecond",
                        "uuid"
                    ]
                },
                {
                    "type": "object",
                    "required": ["decimal"],
                    "properties": {
                        "decimal": {
                            "type": "object",
                            "required": ["precision", "scale"],
                            "properties": {
                                "precision": { "type": "integer", "minimum": 1, "maximum": 38 },
                                "scale": { "type": "integer", "minimum": 0, "maximum": 38 }
                            },
                            "additionalProperties": false
                        }
                    },
                    "additionalProperties": false
                },
                {
                    "type": "object",
                    "required": ["fixed_size_binary"],
                    "properties": {
                        "fixed_size_binary": { "type": "integer", "format": "int32", "minimum": 1 }
                    },
                    "additionalProperties": false
                }
            ]
        }),
    );
    add(
        "NullReferenceBehavior",
        json!({ "type": "string", "enum": ["empty", "propagate_null"] }),
    );
    let mut transform_params_schema = json!({
        "type": "object",
        "additionalProperties": false,
        "properties": {
            "mask_char": { "type": ["string", "null"] },
            "keep_last": { "type": ["integer", "null"], "minimum": 0, "maximum": 8 },
            "format_preserving": { "type": ["boolean", "null"] },
            "kind": { "oneOf": [ref_schema("FakeKind"), { "type": "null" }] },
            "link_group": { "type": ["string", "null"], "minLength": 1, "maxLength": 64 },
            "max_days": { "type": ["integer", "null"], "minimum": 1, "maximum": 65535 },
            "generalize_over_89": { "type": ["boolean", "null"] },
            "mode": { "oneOf": [ref_schema("GeneralizeMode"), { "type": "null" }] },
            "target_type": { "oneOf": [ref_schema("LogicalTypeParam"), { "type": "null" }] },
            "path_rules": {
                "oneOf": [
                    {
                        "type": "array",
                        "minItems": 1,
                        "maxItems": 64,
                        "items": ref_schema("PathRuleParam")
                    },
                    { "type": "null" }
                ]
            },
            "on_parse_error": { "oneOf": [ref_schema("ParseErrorFallback"), { "type": "null" }] },
            "preserve_case": { "type": ["boolean", "null"] },
            "consistent": { "type": ["boolean", "null"] },
            "consistent_with": { "type": ["string", "null"], "minLength": 1 },
            "regex_rules": {
                "oneOf": [
                    {
                        "type": "array",
                        "minItems": 1,
                        "maxItems": 32,
                        "items": ref_schema("RegexRuleParam")
                    },
                    { "type": "null" }
                ]
            },
            "replace_all": { "type": ["boolean", "null"] },
            "on_no_match": { "oneOf": [ref_schema("NoMatchFallback"), { "type": "null" }] },
            "noise_mode": { "oneOf": [ref_schema("NoiseMode"), { "type": "null" }] },
            "scale": { "type": ["number", "null"], "exclusiveMinimum": 0 },
            "min": { "type": ["number", "null"] },
            "max": { "type": ["number", "null"] },
            "start_timestamp": { "type": ["string", "null"], "minLength": 1 },
            "end_timestamp": { "type": ["string", "null"], "minLength": 1 },
            "value": { "type": ["string", "null"] },
            "preserve_nulls": { "type": ["boolean", "null"] },
            "values": {
                "oneOf": [
                    {
                        "type": "array",
                        "minItems": 1,
                        "maxItems": 1024,
                        "items": ref_schema("CustomCategoryValue")
                    },
                    { "type": "null" }
                ]
            },
            "max_categories": { "type": ["integer", "null"], "minimum": 1, "maximum": 100000 },
            "start": { "type": ["integer", "null"], "format": "int64" },
            "step": { "type": ["integer", "null"], "format": "int64", "minimum": 1 },
            "partition_by": {
                "oneOf": [
                    {
                        "type": "array",
                        "items": { "type": "string", "minLength": 1 }
                    },
                    { "type": "null" }
                ]
            },
            "max_partitions": { "type": ["integer", "null"], "minimum": 1, "maximum": 10000 },
            "template": { "type": ["string", "null"], "maxLength": 4096 },
            "on_null_reference": { "oneOf": [ref_schema("NullReferenceBehavior"), { "type": "null" }] }
        }
    });
    if let Some(props) = transform_params_schema
        .get_mut("properties")
        .and_then(Value::as_object_mut)
    {
        props.insert(
            "min_int".to_owned(),
            json!({ "type": ["integer", "null"], "format": "int64" }),
        );
        props.insert(
            "max_int".to_owned(),
            json!({ "type": ["integer", "null"], "format": "int64" }),
        );
        props.insert(
            "percent_true".to_owned(),
            json!({ "type": ["number", "null"], "minimum": 0, "maximum": 100 }),
        );
        props.insert(
            "email_domain".to_owned(),
            json!({ "type": ["string", "null"], "minLength": 1, "maxLength": 253 }),
        );
        props.insert(
            "find".to_owned(),
            json!({ "type": ["string", "null"], "minLength": 1, "maxLength": 4096 }),
        );
        props.insert(
            "replace".to_owned(),
            json!({ "type": ["string", "null"], "maxLength": 4096 }),
        );
        props.insert(
            "use_regex".to_owned(),
            json!({ "type": ["boolean", "null"] }),
        );
        props.insert(
            "expression".to_owned(),
            json!({ "type": ["string", "null"], "maxLength": 4096 }),
        );
        props.insert(
            "algebraic_on_null".to_owned(),
            json!({ "oneOf": [ref_schema("AlgebraicNullPolicy"), { "type": "null" }] }),
        );
        props.insert(
            "on_divide_by_zero".to_owned(),
            json!({ "oneOf": [ref_schema("DivisionByZeroBehavior"), { "type": "null" }] }),
        );
        props.insert(
            "child_table".to_owned(),
            json!({ "type": ["string", "null"], "minLength": 1 }),
        );
        props.insert(
            "child_column".to_owned(),
            json!({ "type": ["string", "null"], "minLength": 1 }),
        );
        props.insert(
            "child_key_columns".to_owned(),
            json!({
                "oneOf": [
                    {
                        "type": "array",
                        "minItems": 1,
                        "items": { "type": "string", "minLength": 1 }
                    },
                    { "type": "null" }
                ]
            }),
        );
        props.insert(
            "parent_key_columns".to_owned(),
            json!({
                "oneOf": [
                    {
                        "type": "array",
                        "minItems": 1,
                        "items": { "type": "string", "minLength": 1 }
                    },
                    { "type": "null" }
                ]
            }),
        );
        props.insert(
            "foreign_key_name".to_owned(),
            json!({ "type": ["string", "null"], "minLength": 1 }),
        );
        props.insert(
            "on_empty_group".to_owned(),
            json!({ "oneOf": [ref_schema("EmptyGroupFallback"), { "type": "null" }] }),
        );
        props.insert(
            "delimiter".to_owned(),
            json!({ "type": ["string", "null"], "minLength": 1, "maxLength": 1 }),
        );
        props.insert(
            "quote_char".to_owned(),
            json!({ "type": ["string", "null"], "maxLength": 1 }),
        );
        props.insert(
            "preserve_quotes".to_owned(),
            json!({ "type": ["boolean", "null"] }),
        );
        props.insert(
            "index_rules".to_owned(),
            json!({
                "oneOf": [
                    {
                        "type": "array",
                        "maxItems": 64,
                        "items": ref_schema("CsvIndexRuleParam")
                    },
                    { "type": "null" }
                ]
            }),
        );
        props.insert(
            "default_rule".to_owned(),
            json!({ "oneOf": [ref_schema("CsvDefaultRuleParam"), { "type": "null" }] }),
        );
    }
    if let Some(props) = transform_params_schema
        .get_mut("properties")
        .and_then(Value::as_object_mut)
    {
        props.insert(
            "sequence_group".to_owned(),
            json!({ "type": ["string", "null"], "minLength": 1, "maxLength": 64 }),
        );
        props.insert(
            "sequence_order".to_owned(),
            json!({ "type": ["integer", "null"], "minimum": 1, "maximum": 65535 }),
        );
        props.insert(
            "role".to_owned(),
            json!({ "anyOf": [ref_schema("GeoRole"), { "type": "null" }] }),
        );
        props.insert(
            "geo_group".to_owned(),
            json!({ "type": ["string", "null"], "minLength": 1, "maxLength": 64 }),
        );
        props.insert(
            "grid_size_km".to_owned(),
            json!({ "type": ["number", "null"], "minimum": 0.01, "maximum": 1000.0 }),
        );
        props.insert(
            "min_cell_count".to_owned(),
            json!({ "type": ["integer", "null"], "minimum": 1, "maximum": 100000 }),
        );
    }
    if let Some(props) = transform_params_schema
        .get_mut("properties")
        .and_then(Value::as_object_mut)
    {
        props.insert(
            "differential_privacy".to_owned(),
            json!({ "type": ["boolean", "null"] }),
        );
        props.insert(
            "dp_epsilon".to_owned(),
            json!({ "type": ["number", "null"], "minimum": 0.1, "maximum": 10.0 }),
        );
        props.insert(
            "dp_min_category_count".to_owned(),
            json!({ "type": ["integer", "null"], "minimum": 2, "maximum": 10000 }),
        );
        props.insert(
            "epsilon".to_owned(),
            json!({ "type": ["number", "null"], "minimum": 0.1, "maximum": 10.0 }),
        );
        props.insert(
            "min_partition_size".to_owned(),
            json!({ "type": ["integer", "null"], "minimum": 2, "maximum": 10000 }),
        );
        props.insert(
            "element_rule".to_owned(),
            json!({ "oneOf": [ref_schema("ArrayElementRuleParam"), { "type": "null" }] }),
        );
        props.insert(
            "preserve_null_elements".to_owned(),
            json!({ "type": ["boolean", "null"] }),
        );
        props.insert(
            "on_element_error".to_owned(),
            json!({ "anyOf": [ref_schema("ParseErrorFallback"), { "type": "null" }] }),
        );
    }
    add("TransformParams", transform_params_schema);
    add(
        "AlgebraicNullPolicy",
        json!({ "type": "string", "enum": ["propagate_null", "zero"] }),
    );
    add(
        "DivisionByZeroBehavior",
        json!({ "type": "string", "enum": ["null", "error"] }),
    );
    add(
        "EmptyGroupFallback",
        json!({ "type": "string", "enum": ["zero", "null"] }),
    );
    add(
        "TransformPresetRecord",
        json!({
            "type": "object",
            "required": [
                "id",
                "name",
                "description",
                "action",
                "built_in",
                "created_at",
                "updated_at"
            ],
            "properties": {
                "id": { "type": "string", "format": "uuid" },
                "name": { "type": "string" },
                "description": { "type": "string" },
                "action": ref_schema("ColumnAction"),
                "key_name": { "type": ["string", "null"] },
                "transform_params": { "oneOf": [ref_schema("TransformParams"), { "type": "null" }] },
                "built_in": { "type": "boolean" },
                "created_by": { "type": ["string", "null"], "format": "uuid" },
                "updated_by": { "type": ["string", "null"], "format": "uuid" },
                "created_at": { "type": "string", "format": "date-time" },
                "updated_at": { "type": "string", "format": "date-time" }
            }
        }),
    );
    add(
        "CreateTransformPresetRequest",
        json!({
            "type": "object",
            "required": ["name", "action"],
            "properties": {
                "name": { "type": "string" },
                "description": { "type": "string" },
                "action": ref_schema("ColumnAction"),
                "key_name": { "type": ["string", "null"] },
                "transform_params": { "oneOf": [ref_schema("TransformParams"), { "type": "null" }] }
            }
        }),
    );
    add(
        "UpdateTransformPresetRequest",
        json!({
            "type": "object",
            "properties": {
                "name": { "type": ["string", "null"] },
                "description": { "type": ["string", "null"] },
                "action": { "oneOf": [ref_schema("ColumnAction"), { "type": "null" }] },
                "key_name": { "type": ["string", "null"] },
                "transform_params": { "oneOf": [ref_schema("TransformParams"), { "type": "null" }] }
            }
        }),
    );
    add(
        "DeleteTransformPresetResponse",
        json!({
            "type": "object",
            "required": ["id", "deleted"],
            "properties": {
                "id": { "type": "string", "format": "uuid" },
                "deleted": { "type": "boolean" }
            }
        }),
    );
    add(
        "TransformPresetOccurrence",
        json!({
            "type": "object",
            "required": [
                "policy_id",
                "policy_name",
                "policy_version",
                "policy_version_state",
                "schema",
                "table",
                "column",
                "is_row_override",
                "is_override",
                "action"
            ],
            "properties": {
                "policy_id": { "type": "string", "format": "uuid" },
                "policy_name": { "type": "string" },
                "policy_version": { "type": "integer", "minimum": 1 },
                "policy_version_state": ref_schema("PolicyVersionState"),
                "schema": { "type": "string" },
                "table": { "type": "string" },
                "column": { "type": "string" },
                "is_row_override": { "type": "boolean" },
                "row_rule_when": { "type": ["string", "null"] },
                "is_override": { "type": "boolean" },
                "action": ref_schema("ColumnAction"),
                "key_name": { "type": ["string", "null"] },
                "transform_params": { "oneOf": [ref_schema("TransformParams"), { "type": "null" }] }
            }
        }),
    );
    add(
        "TransformPresetUsage",
        json!({
            "type": "object",
            "required": [
                "preset_id",
                "baseline_count",
                "override_count",
                "affected_policy_count",
                "occurrences"
            ],
            "properties": {
                "preset_id": { "type": "string", "format": "uuid" },
                "baseline_count": { "type": "integer", "minimum": 0 },
                "override_count": { "type": "integer", "minimum": 0 },
                "affected_policy_count": { "type": "integer", "minimum": 0 },
                "occurrences": { "type": "array", "items": ref_schema("TransformPresetOccurrence") }
            }
        }),
    );
    add(
        "PropagateTransformPresetRequest",
        json!({
            "type": "object",
            "required": ["policy_ids"],
            "properties": {
                "policy_ids": { "type": "array", "items": { "type": "string", "format": "uuid" } },
                "include_overrides": { "type": "boolean" }
            }
        }),
    );
    add(
        "PropagatePolicyDraftOutcome",
        json!({
            "type": "string",
            "enum": ["created_draft", "updated_draft", "skipped"]
        }),
    );
    add(
        "PropagatePolicyDraftResult",
        json!({
            "type": "object",
            "required": ["policy_id", "policy_name", "outcome", "updated_columns"],
            "properties": {
                "policy_id": { "type": "string", "format": "uuid" },
                "policy_name": { "type": "string" },
                "outcome": ref_schema("PropagatePolicyDraftOutcome"),
                "version": { "type": ["integer", "null"], "minimum": 1 },
                "version_id": { "type": ["string", "null"], "format": "uuid" },
                "updated_columns": { "type": "integer", "minimum": 0 }
            }
        }),
    );
    add(
        "PropagateTransformPresetResponse",
        json!({
            "type": "object",
            "required": [
                "preset_id",
                "preset_name",
                "include_overrides",
                "drafts_created",
                "drafts_updated",
                "total_columns_updated",
                "policies"
            ],
            "properties": {
                "preset_id": { "type": "string", "format": "uuid" },
                "preset_name": { "type": "string" },
                "include_overrides": { "type": "boolean" },
                "drafts_created": { "type": "integer", "minimum": 0 },
                "drafts_updated": { "type": "integer", "minimum": 0 },
                "total_columns_updated": { "type": "integer", "minimum": 0 },
                "policies": { "type": "array", "items": ref_schema("PropagatePolicyDraftResult") }
            }
        }),
    );
    add(
        "ExportedTransformPreset",
        json!({
            "type": "object",
            "required": ["name", "action"],
            "properties": {
                "name": { "type": "string" },
                "description": { "type": "string" },
                "action": ref_schema("ColumnAction"),
                "key_name": { "type": ["string", "null"] },
                "transform_params": { "oneOf": [ref_schema("TransformParams"), { "type": "null" }] }
            }
        }),
    );
    add(
        "TransformPresetExportBundle",
        json!({
            "type": "object",
            "required": ["schema_version", "exported_at", "presets"],
            "properties": {
                "schema_version": { "type": "integer", "minimum": 1 },
                "exported_at": { "type": "string", "format": "date-time" },
                "presets": { "type": "array", "items": ref_schema("ExportedTransformPreset") }
            }
        }),
    );
    add(
        "PresetImportConflictMode",
        json!({
            "type": "string",
            "enum": ["skip", "rename"]
        }),
    );
    add(
        "ImportTransformPresetsRequest",
        json!({
            "type": "object",
            "required": ["schema_version", "presets"],
            "properties": {
                "schema_version": { "type": "integer", "minimum": 1 },
                "on_conflict": ref_schema("PresetImportConflictMode"),
                "presets": { "type": "array", "items": ref_schema("ExportedTransformPreset") }
            }
        }),
    );
    add(
        "ImportTransformPresetStatus",
        json!({
            "type": "string",
            "enum": ["created", "renamed", "skipped", "error"]
        }),
    );
    add(
        "ImportTransformPresetItemResult",
        json!({
            "type": "object",
            "required": ["index", "original_name", "status"],
            "properties": {
                "index": { "type": "integer", "minimum": 0 },
                "original_name": { "type": "string" },
                "final_name": { "type": ["string", "null"] },
                "status": ref_schema("ImportTransformPresetStatus"),
                "preset_id": { "type": ["string", "null"], "format": "uuid" },
                "error": { "type": ["string", "null"] }
            }
        }),
    );
    add(
        "ImportTransformPresetsResponse",
        json!({
            "type": "object",
            "required": [
                "imported",
                "results",
                "created_count",
                "renamed_count",
                "skipped_count",
                "error_count"
            ],
            "properties": {
                "imported": { "type": "array", "items": ref_schema("TransformPresetRecord") },
                "results": { "type": "array", "items": ref_schema("ImportTransformPresetItemResult") },
                "created_count": { "type": "integer", "minimum": 0 },
                "renamed_count": { "type": "integer", "minimum": 0 },
                "skipped_count": { "type": "integer", "minimum": 0 },
                "error_count": { "type": "integer", "minimum": 0 }
            }
        }),
    );
    add(
        "PolicyColumnRule",
        json!({
            "type": "object",
            "required": ["column", "action"],
            "properties": {
                "column": { "type": "string" },
                "output_name": {
                    "type": ["string", "null"],
                    "maxLength": unbak_policy::MAX_OUTPUT_COLUMN_NAME_LEN
                },
                "classification": { "anyOf": [ref_schema("ClassificationLabel"), { "type": "null" }] },
                "action": ref_schema("ColumnAction"),
                "entity_type": { "type": ["string", "null"] },
                "key_name": { "type": ["string", "null"] },
                "transform_params": { "oneOf": [ref_schema("TransformParams"), { "type": "null" }] },
                "preset_id": { "type": ["string", "null"], "format": "uuid" },
                "comment": {
                    "type": ["string", "null"],
                    "maxLength": crate::store::MAX_POLICY_COLUMN_COMMENT_LEN
                },
                "fk_override": { "type": "boolean" },
                "locked_for_children": { "type": "boolean" }
            }
        }),
    );
    add(
        "RowColumnOverrideSpec",
        json!({
            "type": "object",
            "required": ["action"],
            "additionalProperties": false,
            "properties": {
                "action": ref_schema("ColumnAction"),
                "key_name": { "type": ["string", "null"] },
                "transform_params": { "oneOf": [ref_schema("TransformParams"), { "type": "null" }] },
                "preset_id": { "type": ["string", "null"], "format": "uuid" }
            }
        }),
    );
    add(
        "RowColumnOverride",
        json!({
            "oneOf": [
                ref_schema("ColumnAction"),
                ref_schema("RowColumnOverrideSpec")
            ]
        }),
    );
    add(
        "PolicyRowRule",
        json!({
            "type": "object",
            "properties": {
                "exclude_when": { "type": ["string", "null"] },
                "when": { "type": ["string", "null"] },
                "column_overrides": {
                    "type": "object",
                    "additionalProperties": ref_schema("RowColumnOverride")
                }
            }
        }),
    );
    add(
        "TableMode",
        json!({ "type": "string", "enum": ["de_identify", "full_refresh_append", "truncate", "preserve_destination", "incremental"] }),
    );
    add(
        "IncrementalWriteStrategy",
        json!({ "type": "string", "enum": ["upsert", "append_only"] }),
    );
    add(
        "IncrementalReplicationMethod",
        json!({ "type": "string", "enum": ["watermark", "wal_cdc"] }),
    );
    add(
        "WalDeleteMode",
        json!({ "type": "string", "enum": ["tombstone", "hard_delete"] }),
    );
    add(
        "PolicyIncrementalConfig",
        json!({
            "type": "object",
            "properties": {
                "replication_method": ref_schema("IncrementalReplicationMethod"),
                "watermark_column": { "type": "string" },
                "write_strategy": ref_schema("IncrementalWriteStrategy"),
                "delete_mode": ref_schema("WalDeleteMode"),
                "lookback_seconds": { "type": ["integer", "null"], "minimum": 0 }
            }
        }),
    );
    add(
        "LookupTableMode",
        json!({ "type": "string", "enum": ["full", "referenced_only"] }),
    );
    add(
        "OutOfSubsetTableMode",
        json!({ "type": "string", "enum": ["full", "truncate"] }),
    );
    add(
        "PolicyCycleBreakEdge",
        json!({
            "type": "object",
            "required": ["from_schema", "from_table", "constraint_name"],
            "properties": {
                "from_schema": { "type": "string" },
                "from_table": { "type": "string" },
                "constraint_name": { "type": "string" }
            }
        }),
    );
    add(
        "PolicyVirtualForeignKey",
        json!({
            "type": "object",
            "required": [
                "name",
                "child_schema",
                "child_table",
                "child_columns",
                "parent_schema",
                "parent_table",
                "parent_columns"
            ],
            "properties": {
                "name": { "type": "string" },
                "child_schema": { "type": "string" },
                "child_table": { "type": "string" },
                "child_columns": { "type": "array", "items": { "type": "string" } },
                "parent_schema": { "type": "string" },
                "parent_table": { "type": "string" },
                "parent_columns": { "type": "array", "items": { "type": "string" } }
            }
        }),
    );
    add(
        "PolicySubsetTarget",
        json!({
            "type": "object",
            "required": ["target_schema", "target_table", "sample_percent"],
            "properties": {
                "target_schema": { "type": "string" },
                "target_table": { "type": "string" },
                "sample_percent": { "type": "number", "minimum": 0.01, "maximum": 100 },
                "root_predicate": { "type": ["string", "null"] }
            }
        }),
    );
    add(
        "PolicySubsettingConfig",
        json!({
            "type": "object",
            "required": ["targets", "seed_ref"],
            "properties": {
                "targets": {
                    "type": "array",
                    "minItems": 1,
                    "items": ref_schema("PolicySubsetTarget")
                },
                "seed_ref": { "type": "string" },
                "lookup_mode": ref_schema("LookupTableMode"),
                "out_of_subset_mode": ref_schema("OutOfSubsetTableMode"),
                "cycle_break_edges": { "type": "array", "items": ref_schema("PolicyCycleBreakEdge") },
                "virtual_foreign_keys": { "type": "array", "items": ref_schema("PolicyVirtualForeignKey") }
            }
        }),
    );
    add(
        "PolicyTableRule",
        json!({
            "type": "object",
            "required": ["schema_name", "table_name", "columns"],
            "properties": {
                "schema_name": { "type": "string" },
                "table_name": { "type": "string" },
                "mode": ref_schema("TableMode"),
                "incremental": { "anyOf": [ref_schema("PolicyIncrementalConfig"), { "type": "null" }] },
                "entity_type": { "type": ["string", "null"] },
                "entity_key_column": { "type": ["string", "null"] },
                "columns": { "type": "array", "items": ref_schema("PolicyColumnRule") },
                "rows": { "type": "array", "items": ref_schema("PolicyRowRule") },
                "where_filter": { "type": ["string", "null"] }
            }
        }),
    );
    add(
        "PolicyDefinition",
        json!({
            "type": "object",
            "required": ["tables"],
            "properties": {
                "tables": { "type": "array", "items": ref_schema("PolicyTableRule") },
                "subsetting": { "anyOf": [ref_schema("PolicySubsettingConfig"), { "type": "null" }] },
                "virtual_foreign_keys": { "type": "array", "items": ref_schema("PolicyVirtualForeignKey") }
            }
        }),
    );
    add(
        "PolicyVersionState",
        json!({ "type": "string", "enum": ["draft", "in_review", "approved", "retired", "rejected"] }),
    );
    add(
        "Policy",
        json!({
            "type": "object",
            "required": ["id", "name", "description", "connection_id", "sink_id", "environment", "target_mode", "created_by", "created_at", "latest_version"],
            "properties": {
                "id": { "type": "string", "format": "uuid" },
                "name": { "type": "string" },
                "description": { "type": "string" },
                "connection_id": { "type": "string", "format": "uuid" },
                "sink_id": { "type": "string", "format": "uuid" },
                "environment": ref_schema("PolicyEnvironment"),
                "target_mode": ref_schema("TargetMode"),
                "created_by": { "type": "string", "format": "uuid" },
                "created_at": { "type": "string", "format": "date-time" },
                "latest_version": { "type": "integer", "minimum": 0 },
                "latest_version_state": { "anyOf": [ref_schema("PolicyVersionState"), { "type": "null" }] },
                "latest_approved_version": { "anyOf": [{ "type": "integer", "minimum": 1 }, { "type": "null" }] },
                "archived_at": { "type": ["string", "null"], "format": "date-time" },
                "archived_by": { "type": ["string", "null"], "format": "uuid" },
                "parent_policy_id": { "type": ["string", "null"], "format": "uuid" },
                "inherited_parent_version": { "type": ["integer", "null"], "minimum": 1 },
                "parent_policy_name": { "type": ["string", "null"] },
                "parent_latest_approved_version": { "type": ["integer", "null"], "minimum": 1 },
                "parent_update_available": { "type": ["boolean", "null"] }
            }
        }),
    );
    add(
        "CreatePolicyRequest",
        json!({
            "type": "object",
            "required": ["name", "connection_id", "sink_id", "environment", "target_mode"],
            "properties": {
                "name": { "type": "string" },
                "description": { "type": "string" },
                "connection_id": { "type": "string", "format": "uuid" },
                "sink_id": { "type": "string", "format": "uuid" },
                "environment": ref_schema("PolicyEnvironment"),
                "target_mode": ref_schema("TargetMode")
            }
        }),
    );
    add(
        "UpdatePolicyRequest",
        json!({
            "type": "object",
            "properties": {
                "name": { "type": ["string", "null"] },
                "description": { "type": ["string", "null"] },
                "connection_id": { "type": ["string", "null"], "format": "uuid" },
                "sink_id": { "type": ["string", "null"], "format": "uuid" },
                "environment": { "anyOf": [ref_schema("PolicyEnvironment"), { "type": "null" }] },
                "target_mode": { "anyOf": [ref_schema("TargetMode"), { "type": "null" }] }
            }
        }),
    );
    add(
        "PolicyInheritanceMode",
        json!({
            "type": "string",
            "enum": ["detached", "linked_child"]
        }),
    );
    add(
        "ClonePolicyRequest",
        json!({
            "type": "object",
            "required": ["name"],
            "properties": {
                "name": { "type": "string" },
                "description": { "type": ["string", "null"] },
                "environment": { "anyOf": [ref_schema("PolicyEnvironment"), { "type": "null" }] },
                "sink_id": { "type": ["string", "null"], "format": "uuid" },
                "target_mode": { "anyOf": [ref_schema("TargetMode"), { "type": "null" }] },
                "copy_rules": { "type": "boolean" },
                "source_version": { "type": ["integer", "null"], "minimum": 1 },
                "inheritance_mode": ref_schema("PolicyInheritanceMode")
            }
        }),
    );
    add(
        "PolicyTableOverride",
        json!({
            "type": "object",
            "required": ["schema_name", "table_name"],
            "properties": {
                "schema_name": { "type": "string" },
                "table_name": { "type": "string" },
                "excluded": { "type": "boolean" },
                "mode": { "anyOf": [ref_schema("TableMode"), { "type": "null" }] },
                "incremental": { "anyOf": [ref_schema("PolicyIncrementalConfig"), { "type": "null" }] },
                "entity_type": { "type": ["string", "null"] },
                "entity_key_column": { "type": ["string", "null"] }
            }
        }),
    );
    add(
        "PolicyColumnOverride",
        json!({
            "type": "object",
            "required": ["schema_name", "table_name", "column"],
            "properties": {
                "schema_name": { "type": "string" },
                "table_name": { "type": "string" },
                "column": { "type": "string" },
                "rule": { "anyOf": [ref_schema("PolicyColumnRule"), { "type": "null" }] }
            }
        }),
    );
    add(
        "PolicyRowOverride",
        json!({
            "type": "object",
            "required": ["schema_name", "table_name", "rows"],
            "properties": {
                "schema_name": { "type": "string" },
                "table_name": { "type": "string" },
                "rows": { "type": "array", "items": ref_schema("PolicyRowRule") }
            }
        }),
    );
    add(
        "PolicySubsettingOverride",
        json!({
            "type": "object",
            "properties": {
                "config": { "anyOf": [ref_schema("PolicySubsettingConfig"), { "type": "null" }] }
            }
        }),
    );
    add(
        "PolicyOverridePatch",
        json!({
            "type": "object",
            "properties": {
                "table_overrides": { "type": "array", "items": ref_schema("PolicyTableOverride") },
                "column_overrides": { "type": "array", "items": ref_schema("PolicyColumnOverride") },
                "row_overrides": { "type": "array", "items": ref_schema("PolicyRowOverride") },
                "subsetting_override": { "anyOf": [ref_schema("PolicySubsettingOverride"), { "type": "null" }] },
                "virtual_foreign_keys_override": {
                    "anyOf": [
                        { "type": "array", "items": ref_schema("PolicyVirtualForeignKey") },
                        { "type": "null" }
                    ]
                }
            }
        }),
    );
    add(
        "PolicyInheritanceConflictKind",
        json!({
            "type": "string",
            "enum": [
                "locked_by_parent",
                "parent_removed_table",
                "parent_removed_column",
                "parent_modified_overridden_column",
                "lower_env_guardrail_adjusted"
            ]
        }),
    );
    add(
        "PolicyInheritanceConflict",
        json!({
            "type": "object",
            "required": ["kind", "message"],
            "properties": {
                "kind": ref_schema("PolicyInheritanceConflictKind"),
                "schema_name": { "type": ["string", "null"] },
                "table_name": { "type": ["string", "null"] },
                "column": { "type": ["string", "null"] },
                "message": { "type": "string" }
            }
        }),
    );
    add(
        "PolicyColumnOriginKind",
        json!({
            "type": "string",
            "enum": ["inherited", "inherited_new", "overridden", "locked_by_parent", "child_only"]
        }),
    );
    add(
        "PolicyColumnOrigin",
        json!({
            "type": "object",
            "required": ["schema_name", "table_name", "column", "origin"],
            "properties": {
                "schema_name": { "type": "string" },
                "table_name": { "type": "string" },
                "column": { "type": "string" },
                "origin": ref_schema("PolicyColumnOriginKind"),
                "parent_rule": { "anyOf": [ref_schema("PolicyColumnRule"), { "type": "null" }] },
                "introduced_in_parent_version": { "type": ["integer", "null"], "minimum": 1 }
            }
        }),
    );
    add(
        "SyncPolicyWithParentRequest",
        json!({
            "type": "object",
            "properties": {
                "parent_version": { "type": ["integer", "null"], "minimum": 1 }
            }
        }),
    );
    add(
        "SyncPolicyWithParentResponse",
        json!({
            "type": "object",
            "required": [
                "policy",
                "version",
                "to_parent_version",
                "added_parent_rules",
                "updated_parent_rules",
                "kept_overrides",
                "conflicts"
            ],
            "properties": {
                "policy": ref_schema("Policy"),
                "version": ref_schema("PolicyVersion"),
                "from_parent_version": { "type": ["integer", "null"], "minimum": 1 },
                "to_parent_version": { "type": "integer", "minimum": 1 },
                "added_parent_rules": { "type": "integer", "minimum": 0 },
                "updated_parent_rules": { "type": "integer", "minimum": 0 },
                "kept_overrides": { "type": "integer", "minimum": 0 },
                "conflicts": { "type": "array", "items": ref_schema("PolicyInheritanceConflict") }
            }
        }),
    );
    add(
        "PolicyInheritanceStatusResponse",
        json!({
            "type": "object",
            "required": [
                "policy_id",
                "parent_update_available",
                "pending_new_parent_rules",
                "pending_updated_parent_rules",
                "local_override_count",
                "column_origins"
            ],
            "properties": {
                "policy_id": { "type": "string", "format": "uuid" },
                "parent_policy_id": { "type": ["string", "null"], "format": "uuid" },
                "parent_policy_name": { "type": ["string", "null"] },
                "inherited_parent_version": { "type": ["integer", "null"], "minimum": 1 },
                "parent_latest_approved_version": { "type": ["integer", "null"], "minimum": 1 },
                "parent_update_available": { "type": "boolean" },
                "pending_new_parent_rules": { "type": "integer", "minimum": 0 },
                "pending_updated_parent_rules": { "type": "integer", "minimum": 0 },
                "local_override_count": { "type": "integer", "minimum": 0 },
                "parent_definition": { "anyOf": [ref_schema("PolicyDefinition"), { "type": "null" }] },
                "column_origins": { "type": "array", "items": ref_schema("PolicyColumnOrigin") }
            }
        }),
    );
    add(
        "PolicyVersion",
        json!({
            "type": "object",
            "required": ["id", "policy_id", "version", "state", "author_id", "definition", "definition_hash", "created_at"],
            "properties": {
                "id": { "type": "string", "format": "uuid" },
                "policy_id": { "type": "string", "format": "uuid" },
                "version": { "type": "integer", "minimum": 1 },
                "state": ref_schema("PolicyVersionState"),
                "author_id": { "type": "string", "format": "uuid" },
                "author_display_name": { "type": ["string", "null"] },
                "author_username": { "type": ["string", "null"] },
                "definition": ref_schema("PolicyDefinition"),
                "definition_hash": { "type": "string" },
                "inherited_parent_version": { "type": ["integer", "null"], "minimum": 1 },
                "override_patch": { "anyOf": [ref_schema("PolicyOverridePatch"), { "type": "null" }] },
                "created_at": { "type": "string", "format": "date-time" },
                "submitted_at": { "type": ["string", "null"], "format": "date-time" },
                "finalized_at": { "type": ["string", "null"], "format": "date-time" }
            }
        }),
    );
    add(
        "PolicyVersionSummary",
        json!({
            "type": "object",
            "required": ["id", "policy_id", "version", "state", "author_id", "definition_hash", "created_at"],
            "properties": {
                "id": { "type": "string", "format": "uuid" },
                "policy_id": { "type": "string", "format": "uuid" },
                "version": { "type": "integer", "minimum": 1 },
                "state": ref_schema("PolicyVersionState"),
                "author_id": { "type": "string", "format": "uuid" },
                "author_display_name": { "type": ["string", "null"] },
                "author_username": { "type": ["string", "null"] },
                "definition": ref_schema("PolicyDefinition"),
                "definition_hash": { "type": "string" },
                "inherited_parent_version": { "type": ["integer", "null"], "minimum": 1 },
                "override_patch": { "anyOf": [ref_schema("PolicyOverridePatch"), { "type": "null" }] },
                "created_at": { "type": "string", "format": "date-time" },
                "submitted_at": { "type": ["string", "null"], "format": "date-time" },
                "finalized_at": { "type": ["string", "null"], "format": "date-time" }
            }
        }),
    );
    add(
        "CreatePolicyVersionRequest",
        json!({
            "type": "object",
            "required": ["definition"],
            "properties": {
                "definition": ref_schema("PolicyDefinition"),
                "override_patch": { "anyOf": [ref_schema("PolicyOverridePatch"), { "type": "null" }] }
            }
        }),
    );
    add(
        "ApprovalDecision",
        json!({ "type": "string", "enum": ["approved", "rejected"] }),
    );
    add(
        "ApprovalDecisionRequest",
        json!({ "type": "object", "properties": { "comment": { "type": "string" } } }),
    );
    add(
        "ApprovalRecord",
        json!({
            "type": "object",
            "required": ["id", "policy_version_id", "approver_id", "decision", "comment", "created_at"],
            "properties": {
                "id": { "type": "string", "format": "uuid" },
                "policy_version_id": { "type": "string", "format": "uuid" },
                "approver_id": { "type": "string", "format": "uuid" },
                "approver_display_name": { "type": ["string", "null"] },
                "approver_username": { "type": ["string", "null"] },
                "decision": ref_schema("ApprovalDecision"),
                "comment": { "type": "string" },
                "created_at": { "type": "string", "format": "date-time" }
            }
        }),
    );
    add(
        "PolicyDecisionResponse",
        json!({
            "type": "object",
            "required": ["policy_version", "approval"],
            "properties": {
                "policy_version": ref_schema("PolicyVersion"),
                "approval": ref_schema("ApprovalRecord")
            }
        }),
    );
    add(
        "PolicyExport",
        json!({
            "type": "object",
            "required": ["export_version", "policy", "version", "approvals"],
            "properties": {
                "export_version": { "type": "string" },
                "policy": ref_schema("Policy"),
                "version": ref_schema("PolicyVersion"),
                "approvals": { "type": "array", "items": ref_schema("ApprovalRecord") }
            }
        }),
    );
    add(
        "PolicyTableRef",
        json!({
            "type": "object",
            "required": ["schema_name", "table_name"],
            "properties": {
                "schema_name": { "type": "string" },
                "table_name": { "type": "string" }
            }
        }),
    );
    add(
        "SinkPolicyTablesEntry",
        json!({
            "type": "object",
            "required": ["policy_id", "policy_version", "state", "tables"],
            "properties": {
                "policy_id": { "type": "string", "format": "uuid" },
                "policy_version": { "type": "integer", "format": "uint32", "minimum": 0 },
                "state": ref_schema("PolicyVersionState"),
                "tables": { "type": "array", "items": ref_schema("PolicyTableRef") }
            }
        }),
    );
    add(
        "PolicyExportSummary",
        json!({
            "type": "object",
            "required": ["export_version", "version", "approvals"],
            "properties": {
                "export_version": { "type": "string" },
                "policy": ref_schema("Policy"),
                "version": ref_schema("PolicyVersionSummary"),
                "approvals": { "type": "array", "items": ref_schema("ApprovalRecord") },
                "table_count": { "type": "integer", "minimum": 0 }
            }
        }),
    );
    add(
        "ApprovalQueueEntry",
        json!({
            "type": "object",
            "required": ["policy", "current"],
            "properties": {
                "policy": ref_schema("Policy"),
                "current": ref_schema("PolicyExportSummary"),
                "previous": { "anyOf": [ref_schema("PolicyExportSummary"), { "type": "null" }] }
            }
        }),
    );
    add(
        "PreviewSampleSource",
        json!({
            "type": "string",
            "enum": ["catalog_masked", "catalog_unmasked", "synthetic"]
        }),
    );
    add(
        "PolicyPreviewRequest",
        json!({
            "type": "object",
            "required": ["table_rule"],
            "properties": {
                "snapshot_id": { "type": ["string", "null"], "format": "uuid" },
                "table_rule": ref_schema("PolicyTableRule"),
                "column": { "type": ["string", "null"] },
                "row_rule_index": { "type": ["integer", "null"], "minimum": 0 },
                "row_filter": { "type": ["string", "null"], "maxLength": 1024 },
                "use_unmasked": { "type": "boolean" },
                "reason": { "type": ["string", "null"] }
            }
        }),
    );
    add(
        "PreviewSamplePair",
        json!({
            "type": "object",
            "required": ["input", "output"],
            "properties": {
                "input": { "type": "string" },
                "output": { "type": ["string", "null"] }
            }
        }),
    );
    add(
        "PreviewRowCell",
        json!({
            "type": "object",
            "required": ["input", "output", "overridden", "dropped"],
            "properties": {
                "input": { "type": ["string", "null"] },
                "output": { "type": ["string", "null"] },
                "overridden": { "type": "boolean" },
                "dropped": { "type": "boolean" }
            }
        }),
    );
    add(
        "PreviewRow",
        json!({
            "type": "object",
            "required": ["row_index", "excluded", "cells"],
            "properties": {
                "row_index": { "type": "integer", "minimum": 0 },
                "excluded": { "type": "boolean" },
                "cells": {
                    "type": "object",
                    "additionalProperties": ref_schema("PreviewRowCell")
                }
            }
        }),
    );
    add(
        "CategoricalPartitionPreviewSummary",
        json!({
            "type": "object",
            "required": [
                "observed_partitions",
                "max_partitions",
                "largest_group_size",
                "smallest_group_size"
            ],
            "properties": {
                "observed_partitions": { "type": "integer", "minimum": 0 },
                "max_partitions": { "type": "integer", "minimum": 1, "maximum": 10000 },
                "largest_group_size": { "type": "integer", "minimum": 0 },
                "smallest_group_size": { "type": "integer", "minimum": 0 }
            }
        }),
    );
    add(
        "ContinuousCorrelationSummary",
        json!({
            "type": "object",
            "required": ["column_a", "column_b", "correlation"],
            "properties": {
                "column_a": { "type": "string" },
                "column_b": { "type": "string" },
                "correlation": { "type": "number", "minimum": -1.0, "maximum": 1.0 }
            }
        }),
    );
    add(
        "ContinuousDistributionPreviewSummary",
        json!({
            "type": "object",
            "required": [
                "observed_partitions",
                "max_partitions",
                "suppressed_partitions",
                "differential_privacy"
            ],
            "properties": {
                "observed_partitions": { "type": "integer", "minimum": 0 },
                "max_partitions": { "type": "integer", "minimum": 1, "maximum": 10000 },
                "suppressed_partitions": { "type": "integer", "minimum": 0 },
                "mean": { "type": ["number", "null"] },
                "std_dev": { "type": ["number", "null"], "minimum": 0 },
                "differential_privacy": { "type": "boolean" },
                "epsilon": { "type": ["number", "null"], "minimum": 0.1, "maximum": 10.0 },
                "correlations": {
                    "type": "array",
                    "items": ref_schema("ContinuousCorrelationSummary")
                }
            }
        }),
    );
    add(
        "CategoricalDpPreviewSummary",
        json!({
            "type": "object",
            "required": [
                "surviving_categories",
                "min_category_count",
                "effective_threshold",
                "unsuitable"
            ],
            "properties": {
                "surviving_categories": { "type": "integer", "minimum": 0 },
                "min_category_count": { "type": "integer", "minimum": 2, "maximum": 10000 },
                "effective_threshold": { "type": "integer", "minimum": 1 },
                "unsuitable": { "type": "boolean" }
            }
        }),
    );
    add(
        "ColumnPreviewResult",
        json!({
            "type": "object",
            "required": [
                "column",
                "action",
                "classification",
                "logical_type",
                "key_name",
                "sample_source",
                "samples",
                "dropped",
                "warnings"
            ],
            "properties": {
                "column": { "type": "string" },
                "action": ref_schema("ColumnAction"),
                "classification": { "anyOf": [ref_schema("ClassificationLabel"), { "type": "null" }] },
                "logical_type": { "type": "string" },
                "key_name": { "type": ["string", "null"] },
                "sample_source": ref_schema("PreviewSampleSource"),
                "samples": { "type": "array", "items": ref_schema("PreviewSamplePair") },
                "dropped": { "type": "boolean" },
                "warnings": { "type": "array", "items": { "type": "string" } },
                "partition_summary": { "anyOf": [ref_schema("CategoricalPartitionPreviewSummary"), { "type": "null" }] },
                "continuous_summary": { "anyOf": [ref_schema("ContinuousDistributionPreviewSummary"), { "type": "null" }] },
                "dp_summary": { "anyOf": [ref_schema("CategoricalDpPreviewSummary"), { "type": "null" }] }
            }
        }),
    );
    add(
        "GeoPreviewRow",
        json!({
            "type": "object",
            "required": [
                "geo_group",
                "lat_column",
                "lon_column",
                "original_lat",
                "original_lon",
                "masked_lat",
                "masked_lon",
                "source_cell_count",
                "target_cell_count",
                "is_fallback",
                "cell_status"
            ],
            "properties": {
                "geo_group": { "type": "string" },
                "lat_column": { "type": "string" },
                "lon_column": { "type": "string" },
                "original_lat": { "type": ["string", "null"] },
                "original_lon": { "type": ["string", "null"] },
                "masked_lat": { "type": ["string", "null"] },
                "masked_lon": { "type": ["string", "null"] },
                "source_cell_count": { "type": "integer", "minimum": 0 },
                "target_cell_count": { "type": "integer", "minimum": 0 },
                "is_fallback": { "type": "boolean" },
                "cell_status": { "type": "string" }
            }
        }),
    );
    add(
        "PolicyPreviewResponse",
        json!({
            "type": "object",
            "required": [
                "policy_id",
                "snapshot_id",
                "schema_name",
                "table_name",
                "sample_source",
                "total_cached_rows",
                "matched_rows",
                "rows",
                "columns",
                "audit_entry_id"
            ],
            "properties": {
                "policy_id": { "type": "string", "format": "uuid" },
                "snapshot_id": { "type": ["string", "null"], "format": "uuid" },
                "schema_name": { "type": "string" },
                "table_name": { "type": "string" },
                "sample_source": ref_schema("PreviewSampleSource"),
                "total_cached_rows": { "type": "integer", "minimum": 0 },
                "matched_rows": { "type": "integer", "minimum": 0 },
                "rows": { "type": "array", "items": ref_schema("PreviewRow") },
                "columns": { "type": "array", "items": ref_schema("ColumnPreviewResult") },
                "geo_previews": { "type": "array", "items": ref_schema("GeoPreviewRow") },
                "audit_entry_id": { "type": ["string", "null"], "format": "uuid" }
            }
        }),
    );
    add(
        "PolicyPrivacySummaryRequest",
        json!({
            "type": "object",
            "properties": {
                "definition": { "anyOf": [ref_schema("PolicyDefinition"), { "type": "null" }] },
                "snapshot_id": { "type": ["string", "null"], "format": "uuid" },
                "version": { "type": ["integer", "null"], "minimum": 1 }
            }
        }),
    );
    add(
        "SubsetEstimateProvenance",
        json!({ "type": "string", "enum": ["catalog_heuristic", "run_calibrated"] }),
    );
    add(
        "SubsetEstimateRole",
        json!({ "type": "string", "enum": ["root", "downstream", "upstream_lookup", "full", "truncate", "preserve_destination", "incremental"] }),
    );
    add(
        "TableWatermark",
        json!({
            "type": "object",
            "required": [
                "pipeline_id",
                "schema_name",
                "table_name",
                "watermark_column",
                "watermark_value",
                "watermark_type",
                "last_delta_rows",
                "updated_at"
            ],
            "properties": {
                "pipeline_id": { "type": "string", "format": "uuid" },
                "schema_name": { "type": "string" },
                "table_name": { "type": "string" },
                "watermark_column": { "type": "string" },
                "watermark_value": { "type": "string" },
                "watermark_type": { "type": "string" },
                "last_run_id": { "type": ["string", "null"], "format": "uuid" },
                "last_delta_rows": { "type": "integer", "minimum": 0 },
                "updated_at": { "type": "string", "format": "date-time" },
                "reset_at": { "type": ["string", "null"], "format": "date-time" },
                "reset_by": { "type": ["string", "null"] },
                "replication_method": { "anyOf": [ref_schema("IncrementalReplicationMethod"), { "type": "null" }] },
                "committed_lsn": { "type": ["string", "null"] },
                "slot_lag_bytes": { "type": ["integer", "null"], "minimum": 0 },
                "replication_slot": { "type": ["string", "null"] },
                "publication_name": { "type": ["string", "null"] }
            }
        }),
    );
    add(
        "TableWatermarkListResponse",
        json!({
            "type": "object",
            "required": ["pipeline_id", "items"],
            "properties": {
                "pipeline_id": { "type": "string", "format": "uuid" },
                "items": { "type": "array", "items": ref_schema("TableWatermark") }
            }
        }),
    );
    add(
        "ResetTableWatermarkResponse",
        json!({
            "type": "object",
            "required": ["pipeline_id", "schema_name", "table_name", "cleared", "reset_at"],
            "properties": {
                "pipeline_id": { "type": "string", "format": "uuid" },
                "schema_name": { "type": "string" },
                "table_name": { "type": "string" },
                "cleared": { "type": "boolean" },
                "reset_at": { "type": "string", "format": "date-time" }
            }
        }),
    );
    add(
        "SetTableWatermarkRequest",
        json!({
            "type": "object",
            "additionalProperties": false,
            "required": ["watermark_value"],
            "properties": {
                "watermark_value": {
                    "type": "string",
                    "minLength": 1,
                    "description": "New source watermark cursor value in integer, ISO-8601 date, or RFC 3339 timestamp format"
                },
                "reason": {
                    "type": ["string", "null"],
                    "maxLength": 500,
                    "description": "Optional operator-supplied reason recorded in the audit log"
                }
            }
        }),
    );
    add(
        "PolicySubsetEstimateRequest",
        json!({
            "type": "object",
            "additionalProperties": false,
            "properties": {
                "definition": { "anyOf": [ref_schema("PolicyDefinition"), { "type": "null" }] },
                "subsetting": { "anyOf": [ref_schema("PolicySubsettingConfig"), { "type": "null" }] },
                "snapshot_id": { "type": ["string", "null"], "format": "uuid" },
                "version": { "type": ["integer", "null"], "minimum": 1 }
            }
        }),
    );
    add(
        "TableSubsetEstimate",
        json!({
            "type": "object",
            "required": [
                "schema_name",
                "table_name",
                "table_ref",
                "wave_index",
                "mode",
                "role",
                "source_rows",
                "source_bytes",
                "estimated_output_rows",
                "estimated_output_bytes",
                "row_retention_pct",
                "calibrated"
            ],
            "properties": {
                "schema_name": { "type": "string" },
                "table_name": { "type": "string" },
                "table_ref": { "type": "string" },
                "wave_index": { "type": "integer", "minimum": 0 },
                "mode": ref_schema("TableMode"),
                "role": ref_schema("SubsetEstimateRole"),
                "source_rows": { "type": ["integer", "null"], "minimum": 0 },
                "source_bytes": { "type": ["integer", "null"], "minimum": 0 },
                "estimated_output_rows": { "type": ["integer", "null"], "minimum": 0 },
                "estimated_output_bytes": { "type": ["integer", "null"], "minimum": 0 },
                "row_retention_pct": { "type": "number", "minimum": 0, "maximum": 100 },
                "calibrated": { "type": "boolean" }
            }
        }),
    );
    add(
        "PolicySubsetEstimateResponse",
        json!({
            "type": "object",
            "required": [
                "policy_id",
                "snapshot_id",
                "provenance",
                "calibrated_run_id",
                "subsetting_enabled",
                "total_source_rows",
                "total_estimated_output_rows",
                "total_source_bytes",
                "total_estimated_output_bytes",
                "row_reduction_pct",
                "byte_reduction_pct",
                "tables_with_missing_stats",
                "wave_count",
                "tables",
                "caveats"
            ],
            "properties": {
                "policy_id": { "type": "string", "format": "uuid" },
                "snapshot_id": { "type": ["string", "null"], "format": "uuid" },
                "provenance": ref_schema("SubsetEstimateProvenance"),
                "calibrated_run_id": { "type": ["string", "null"], "format": "uuid" },
                "subsetting_enabled": { "type": "boolean" },
                "total_source_rows": { "type": ["integer", "null"], "minimum": 0 },
                "total_estimated_output_rows": { "type": ["integer", "null"], "minimum": 0 },
                "total_source_bytes": { "type": ["integer", "null"], "minimum": 0 },
                "total_estimated_output_bytes": { "type": ["integer", "null"], "minimum": 0 },
                "row_reduction_pct": { "type": ["number", "null"], "minimum": 0, "maximum": 100 },
                "byte_reduction_pct": { "type": ["number", "null"], "minimum": 0, "maximum": 100 },
                "tables_with_missing_stats": { "type": "integer", "minimum": 0 },
                "wave_count": { "type": "integer", "minimum": 0 },
                "tables": { "type": "array", "items": ref_schema("TableSubsetEstimate") },
                "caveats": { "type": "array", "items": { "type": "string" } }
            }
        }),
    );
    add(
        "TablePrivacySummary",
        json!({
            "type": "object",
            "required": [
                "schema_name",
                "table_name",
                "table_ref",
                "included",
                "total_columns",
                "at_risk_columns",
                "protected_columns",
                "not_sensitive_columns",
                "at_risk_column_names"
            ],
            "properties": {
                "schema_name": { "type": "string" },
                "table_name": { "type": "string" },
                "table_ref": { "type": "string" },
                "included": { "type": "boolean" },
                "total_columns": { "type": "integer", "minimum": 0 },
                "at_risk_columns": { "type": "integer", "minimum": 0 },
                "protected_columns": { "type": "integer", "minimum": 0 },
                "not_sensitive_columns": { "type": "integer", "minimum": 0 },
                "at_risk_column_names": { "type": "array", "items": { "type": "string" } }
            }
        }),
    );
    add(
        "RecommendedColumnRule",
        json!({
            "type": "object",
            "required": [
                "schema_name",
                "table_name",
                "table_ref",
                "column_name",
                "logical_type",
                "label",
                "label_source",
                "current_action",
                "v1_action",
                "recommended_action",
                "detector",
                "confidence_score",
                "rationale"
            ],
            "properties": {
                "schema_name": { "type": "string" },
                "table_name": { "type": "string" },
                "table_ref": { "type": "string" },
                "column_name": { "type": "string" },
                "logical_type": { "type": "string" },
                "label": ref_schema("ClassificationLabel"),
                "label_source": { "type": "string", "enum": ["approved", "suggested", "policy"] },
                "current_action": { "anyOf": [ref_schema("ColumnAction"), { "type": "null" }] },
                "v1_action": { "type": "string" },
                "recommended_action": ref_schema("ColumnAction"),
                "recommended_key_name": { "type": ["string", "null"] },
                "recommended_transform_params": { "anyOf": [ref_schema("TransformParams"), { "type": "null" }] },
                "recommended_preset_id": { "type": ["string", "null"], "format": "uuid" },
                "recommended_preset_name": { "type": ["string", "null"] },
                "detector": { "type": ["string", "null"] },
                "confidence_score": { "type": ["number", "null"] },
                "rationale": { "type": "string" }
            }
        }),
    );
    add(
        "SensitivityRecommendationGroup",
        json!({
            "type": "object",
            "required": [
                "label",
                "v1_action",
                "recommended_action",
                "column_count",
                "items"
            ],
            "properties": {
                "label": ref_schema("ClassificationLabel"),
                "v1_action": { "type": "string" },
                "recommended_action": ref_schema("ColumnAction"),
                "column_count": { "type": "integer", "minimum": 0 },
                "items": { "type": "array", "items": ref_schema("RecommendedColumnRule") }
            }
        }),
    );
    add(
        "PrivacyStatus",
        json!({
            "type": "string",
            "enum": ["at_risk", "protected", "not_sensitive"]
        }),
    );
    add(
        "FkInheritanceStatus",
        json!({
            "type": "string",
            "enum": ["inherited", "overridden", "conflict"]
        }),
    );
    add(
        "ColumnFkInheritanceDto",
        json!({
            "type": "object",
            "required": [
                "status",
                "source_schema",
                "source_table",
                "source_table_ref",
                "source_column",
                "constraint_name",
                "is_virtual",
                "inherited_action"
            ],
            "properties": {
                "status": ref_schema("FkInheritanceStatus"),
                "source_schema": { "type": "string" },
                "source_table": { "type": "string" },
                "source_table_ref": { "type": "string" },
                "source_column": { "type": "string" },
                "constraint_name": { "type": "string" },
                "is_virtual": { "type": "boolean" },
                "inherited_action": ref_schema("ColumnAction"),
                "inherited_key_name": { "type": ["string", "null"] },
                "inherited_transform_params": { "oneOf": [ref_schema("TransformParams"), { "type": "null" }] },
                "conflict_reason": { "type": ["string", "null"] }
            }
        }),
    );
    add(
        "ColumnPrivacyStatus",
        json!({
            "type": "object",
            "required": [
                "schema_name",
                "table_name",
                "table_ref",
                "column_name",
                "logical_type",
                "table_included",
                "status",
                "label",
                "label_source",
                "current_action",
                "recommended_action",
                "detector",
                "confidence_score"
            ],
            "properties": {
                "schema_name": { "type": "string" },
                "table_name": { "type": "string" },
                "table_ref": { "type": "string" },
                "column_name": { "type": "string" },
                "logical_type": { "type": "string" },
                "table_included": { "type": "boolean" },
                "status": ref_schema("PrivacyStatus"),
                "label": { "anyOf": [ref_schema("ClassificationLabel"), { "type": "null" }] },
                "label_source": { "type": "string", "enum": ["approved", "suggested", "policy", "none"] },
                "current_action": { "anyOf": [ref_schema("ColumnAction"), { "type": "null" }] },
                "recommended_action": { "anyOf": [ref_schema("ColumnAction"), { "type": "null" }] },
                "detector": { "type": ["string", "null"] },
                "confidence_score": { "type": ["number", "null"] },
                "policy_comment": { "type": ["string", "null"] },
                "fk_inheritance": { "anyOf": [ref_schema("ColumnFkInheritanceDto"), { "type": "null" }] }
            }
        }),
    );
    add(
        "SimilarColumnMember",
        json!({
            "type": "object",
            "required": [
                "schema_name",
                "table_name",
                "table_ref",
                "column_name",
                "logical_type",
                "table_included",
                "label",
                "current_action",
                "detector",
                "similarity_score",
                "match_reasons"
            ],
            "properties": {
                "schema_name": { "type": "string" },
                "table_name": { "type": "string" },
                "table_ref": { "type": "string" },
                "column_name": { "type": "string" },
                "logical_type": { "type": "string" },
                "table_included": { "type": "boolean" },
                "label": { "anyOf": [ref_schema("ClassificationLabel"), { "type": "null" }] },
                "current_action": { "anyOf": [ref_schema("ColumnAction"), { "type": "null" }] },
                "detector": { "type": ["string", "null"] },
                "similarity_score": { "type": "number", "minimum": 0, "maximum": 1 },
                "match_reasons": { "type": "array", "items": { "type": "string" } }
            }
        }),
    );
    add(
        "SimilarColumnGroup",
        json!({
            "type": "object",
            "required": [
                "group_id",
                "match_reason",
                "members"
            ],
            "properties": {
                "group_id": { "type": "string" },
                "match_reason": { "type": "string" },
                "members": { "type": "array", "items": ref_schema("SimilarColumnMember") }
            }
        }),
    );
    add(
        "PolicyPrivacySummaryResponse",
        json!({
            "type": "object",
            "required": [
                "policy_id",
                "snapshot_id",
                "environment",
                "total_columns",
                "at_risk_columns",
                "protected_columns",
                "not_sensitive_columns",
                "at_risk_pct",
                "protected_pct",
                "not_sensitive_pct",
                "tables",
                "columns",
                "recommendation_groups",
                "total_recommendations",
                "similar_column_groups"
            ],
            "properties": {
                "policy_id": { "type": "string", "format": "uuid" },
                "snapshot_id": { "type": ["string", "null"], "format": "uuid" },
                "environment": ref_schema("PolicyEnvironment"),
                "total_columns": { "type": "integer", "minimum": 0 },
                "at_risk_columns": { "type": "integer", "minimum": 0 },
                "protected_columns": { "type": "integer", "minimum": 0 },
                "not_sensitive_columns": { "type": "integer", "minimum": 0 },
                "at_risk_pct": { "type": "number" },
                "protected_pct": { "type": "number" },
                "not_sensitive_pct": { "type": "number" },
                "tables": { "type": "array", "items": ref_schema("TablePrivacySummary") },
                "columns": { "type": "array", "items": ref_schema("ColumnPrivacyStatus") },
                "recommendation_groups": { "type": "array", "items": ref_schema("SensitivityRecommendationGroup") },
                "total_recommendations": { "type": "integer", "minimum": 0 },
                "similar_column_groups": { "type": "array", "items": ref_schema("SimilarColumnGroup") }
            }
        }),
    );
    add(
        "SchemaChangeKind",
        json!({
            "type": "string",
            "enum": [
                "table_added",
                "table_removed",
                "column_added",
                "column_removed",
                "type_changed",
                "nullability_changed",
                "primary_key_changed"
            ]
        }),
    );
    add(
        "SchemaChangeSeverity",
        json!({ "type": "string", "enum": ["breaking", "non_breaking"] }),
    );
    add(
        "SchemaChangeStatus",
        json!({ "type": "string", "enum": ["unresolved", "acknowledged", "resolved"] }),
    );
    add(
        "AffectedPolicyRef",
        json!({
            "type": "object",
            "required": ["policy_id", "policy_name", "policy_version"],
            "properties": {
                "policy_id": { "type": "string", "format": "uuid" },
                "policy_name": { "type": "string" },
                "policy_version": { "type": "integer", "minimum": 1 }
            }
        }),
    );
    add(
        "SchemaChange",
        json!({
            "type": "object",
            "required": [
                "id",
                "connection_id",
                "previous_snapshot_id",
                "snapshot_id",
                "schema_name",
                "table_name",
                "change_kind",
                "severity",
                "status",
                "details",
                "affected_policy_ids",
                "affected_policies",
                "detected_at"
            ],
            "properties": {
                "id": { "type": "string", "format": "uuid" },
                "connection_id": { "type": "string", "format": "uuid" },
                "previous_snapshot_id": { "type": "string", "format": "uuid" },
                "snapshot_id": { "type": "string", "format": "uuid" },
                "schema_name": { "type": "string" },
                "table_name": { "type": "string" },
                "column_name": { "type": ["string", "null"] },
                "change_kind": ref_schema("SchemaChangeKind"),
                "severity": ref_schema("SchemaChangeSeverity"),
                "status": ref_schema("SchemaChangeStatus"),
                "previous_native_type": { "type": ["string", "null"] },
                "new_native_type": { "type": ["string", "null"] },
                "previous_logical_type": { "type": ["string", "null"] },
                "new_logical_type": { "type": ["string", "null"] },
                "previous_nullable": { "type": ["boolean", "null"] },
                "new_nullable": { "type": ["boolean", "null"] },
                "previous_is_primary_key": { "type": ["boolean", "null"] },
                "new_is_primary_key": { "type": ["boolean", "null"] },
                "details": { "type": "string" },
                "affected_policy_ids": { "type": "array", "items": { "type": "string", "format": "uuid" } },
                "affected_policies": { "type": "array", "items": ref_schema("AffectedPolicyRef") },
                "detected_at": { "type": "string", "format": "date-time" },
                "resolved_by": { "type": ["string", "null"], "format": "uuid" },
                "resolved_at": { "type": ["string", "null"], "format": "date-time" },
                "resolution_note": { "type": ["string", "null"] }
            }
        }),
    );
    add(
        "SchemaChangesSummary",
        json!({
            "type": "object",
            "required": ["unresolved_count", "unresolved_breaking_count"],
            "properties": {
                "unresolved_count": { "type": "integer", "minimum": 0 },
                "unresolved_breaking_count": { "type": "integer", "minimum": 0 }
            }
        }),
    );
    add(
        "ResolveSchemaChangeRequest",
        json!({
            "type": "object",
            "required": ["status"],
            "properties": {
                "status": ref_schema("SchemaChangeStatus"),
                "note": { "type": ["string", "null"] }
            }
        }),
    );
    add(
        "ApplyDriftColumnOverride",
        json!({
            "type": "object",
            "required": ["schema_name", "table_name", "column_name", "action"],
            "properties": {
                "schema_name": { "type": "string" },
                "table_name": { "type": "string" },
                "column_name": { "type": "string" },
                "action": ref_schema("ColumnAction"),
                "classification": { "anyOf": [ref_schema("ClassificationLabel"), { "type": "null" }] },
                "key_name": { "type": ["string", "null"] },
                "transform_params": { "anyOf": [ref_schema("TransformParams"), { "type": "null" }] }
            }
        }),
    );
    add(
        "PreviewSchemaChangesForDraftRequest",
        json!({
            "type": "object",
            "required": ["policy_id", "schema_change_ids"],
            "properties": {
                "policy_id": { "type": "string", "format": "uuid" },
                "schema_change_ids": {
                    "type": "array",
                    "minItems": 1,
                    "items": { "type": "string", "format": "uuid" }
                }
            }
        }),
    );
    add(
        "DriftPreviewRow",
        json!({
            "type": "object",
            "required": [
                "schema_change_id",
                "schema_name",
                "table_name",
                "column_name",
                "type_hint",
                "change_kind",
                "classification",
                "default_action",
                "forbidden_actions",
                "existing_rule",
                "editable"
            ],
            "properties": {
                "schema_change_id": { "type": "string", "format": "uuid" },
                "schema_name": { "type": "string" },
                "table_name": { "type": "string" },
                "column_name": { "type": ["string", "null"] },
                "type_hint": { "type": ["string", "null"] },
                "change_kind": ref_schema("SchemaChangeKind"),
                "classification": { "anyOf": [ref_schema("ClassificationLabel"), { "type": "null" }] },
                "default_action": { "anyOf": [ref_schema("ColumnAction"), { "type": "null" }] },
                "forbidden_actions": {
                    "type": "array",
                    "items": ref_schema("ColumnAction")
                },
                "existing_rule": { "anyOf": [ref_schema("PolicyColumnRule"), { "type": "null" }] },
                "editable": { "type": "boolean" }
            }
        }),
    );
    add(
        "PreviewSchemaChangesForDraftResponse",
        json!({
            "type": "object",
            "required": ["policy_id", "policy_name", "environment", "base_version", "rows"],
            "properties": {
                "policy_id": { "type": "string", "format": "uuid" },
                "policy_name": { "type": "string" },
                "environment": ref_schema("PolicyEnvironment"),
                "base_version": { "type": ["integer", "null"], "minimum": 1 },
                "rows": {
                    "type": "array",
                    "items": ref_schema("DriftPreviewRow")
                }
            }
        }),
    );
    add(
        "ApplySchemaChangesToDraftRequest",
        json!({
            "type": "object",
            "required": ["policy_id", "schema_change_ids"],
            "properties": {
                "policy_id": { "type": "string", "format": "uuid" },
                "schema_change_ids": {
                    "type": "array",
                    "minItems": 1,
                    "items": { "type": "string", "format": "uuid" }
                },
                "column_overrides": {
                    "type": "array",
                    "items": ref_schema("ApplyDriftColumnOverride")
                }
            }
        }),
    );
    add(
        "ApplySchemaChangesToDraftResponse",
        json!({
            "type": "object",
            "required": ["policy_id", "policy_name", "base_version", "draft_version", "applied_schema_change_ids"],
            "properties": {
                "policy_id": { "type": "string", "format": "uuid" },
                "policy_name": { "type": "string" },
                "base_version": { "type": ["integer", "null"], "minimum": 1 },
                "draft_version": ref_schema("PolicyVersion"),
                "applied_schema_change_ids": {
                    "type": "array",
                    "items": { "type": "string", "format": "uuid" }
                }
            }
        }),
    );
    add(
        "DriftPolicy",
        json!({ "type": "string", "enum": ["warn", "block_breaking", "block_all"] }),
    );
    add(
        "PostJobFailurePolicy",
        json!({ "type": "string", "enum": ["fail_run", "warn_continue"] }),
    );
    add(
        "PostJobScript",
        json!({
            "type": "object",
            "required": ["id", "name", "sql", "enabled", "timeout_secs", "on_failure"],
            "properties": {
                "id": { "type": "string", "format": "uuid" },
                "name": { "type": "string" },
                "sql": { "type": "string" },
                "enabled": { "type": "boolean" },
                "timeout_secs": { "type": "integer", "minimum": 1, "maximum": 3600 },
                "on_failure": ref_schema("PostJobFailurePolicy")
            }
        }),
    );
    add(
        "PostJobScriptInput",
        json!({
            "type": "object",
            "additionalProperties": false,
            "required": ["name", "sql"],
            "properties": {
                "id": { "type": ["string", "null"], "format": "uuid" },
                "name": { "type": "string" },
                "sql": { "type": "string" },
                "enabled": { "type": "boolean" },
                "timeout_secs": { "type": "integer", "minimum": 1, "maximum": 3600 },
                "on_failure": ref_schema("PostJobFailurePolicy")
            }
        }),
    );
    add(
        "PostJobScriptStatus",
        json!({ "type": "string", "enum": ["pending", "running", "succeeded", "warned", "failed", "skipped"] }),
    );
    add(
        "PostJobScriptExecution",
        json!({
            "type": "object",
            "required": ["script_id", "script_name", "destination_kind", "status", "on_failure", "duration_ms"],
            "properties": {
                "script_id": { "type": "string", "format": "uuid" },
                "script_name": { "type": "string" },
                "destination_kind": { "type": "string" },
                "status": ref_schema("PostJobScriptStatus"),
                "on_failure": ref_schema("PostJobFailurePolicy"),
                "duration_ms": { "type": "integer", "minimum": 0 },
                "output_summary": { "type": ["string", "null"] },
                "error_summary": { "type": ["string", "null"] },
                "started_at": { "type": ["string", "null"], "format": "date-time" },
                "finished_at": { "type": ["string", "null"], "format": "date-time" }
            }
        }),
    );
    let mut pipeline_props = serde_json::Map::new();
    insert_pipeline_core_properties(&mut pipeline_props);
    insert_pipeline_failure_threshold_properties(&mut pipeline_props);
    insert_pipeline_retry_properties(&mut pipeline_props);
    insert_pipeline_execution_limit_properties(&mut pipeline_props);
    insert_properties(
        &mut pipeline_props,
        [
            (
                "pending_freshness_discovery_job_id",
                json!({ "type": ["string", "null"], "format": "uuid" }),
            ),
            (
                "pending_freshness_scheduled_for",
                json!({ "type": ["string", "null"], "format": "date-time" }),
            ),
            (
                "pending_freshness_snapshot_at",
                json!({ "type": ["string", "null"], "format": "date-time" }),
            ),
            (
                "parent_pipeline_id",
                json!({ "type": ["string", "null"], "format": "uuid" }),
            ),
            (
                "parent_policy_update_available",
                json!({ "type": ["boolean", "null"] }),
            ),
        ],
    );
    insert_properties(
        &mut pipeline_props,
        [
            ("id", json!({ "type": "string", "format": "uuid" })),
            ("schedule_enabled", json!({ "type": "boolean" })),
            (
                "next_run_at",
                json!({ "type": ["string", "null"], "format": "date-time" }),
            ),
            (
                "last_scheduled_at",
                json!({ "type": ["string", "null"], "format": "date-time" }),
            ),
            (
                "consecutive_failures",
                json!({ "type": "integer", "minimum": 0 }),
            ),
            (
                "first_failure_at",
                json!({ "type": ["string", "null"], "format": "date-time" }),
            ),
            (
                "failure_warning_sent_at",
                json!({ "type": ["string", "null"], "format": "date-time" }),
            ),
            (
                "auto_disabled_at",
                json!({ "type": ["string", "null"], "format": "date-time" }),
            ),
            ("auto_disable_reason", json!({ "type": ["string", "null"] })),
            (
                "schedules",
                json!({
                    "type": "array",
                    "items": ref_schema("PipelineScheduleEntry"),
                    "maxItems": 10
                }),
            ),
            (
                "post_job_scripts",
                json!({ "type": "array", "items": ref_schema("PostJobScript") }),
            ),
            (
                "tags",
                json!({ "type": "array", "items": ref_schema("PipelineTag") }),
            ),
            ("created_by", json!({ "type": "string", "format": "uuid" })),
            (
                "created_at",
                json!({ "type": "string", "format": "date-time" }),
            ),
        ],
    );
    add(
        "DestinationNamespaceMode",
        json!({
            "type": "string",
            "enum": ["destination_defined", "source_defined", "custom"]
        }),
    );
    add(
        "RunDestinationTarget",
        json!({
            "type": "object",
            "required": [
                "source_schema",
                "source_table",
                "destination_namespace",
                "destination_table"
            ],
            "properties": {
                "source_schema": { "type": "string" },
                "source_table": { "type": "string" },
                "destination_namespace": { "type": "string" },
                "destination_table": { "type": "string" }
            }
        }),
    );
    add(
        "PipelineTagColor",
        json!({
            "type": "string",
            "enum": ["blue", "purple", "emerald", "amber", "rose", "slate"]
        }),
    );
    add(
        "PipelineTag",
        json!({
            "type": "object",
            "required": ["id", "name", "color", "created_by", "created_at"],
            "properties": {
                "id": { "type": "string", "format": "uuid" },
                "name": { "type": "string", "minLength": 1, "maxLength": 40 },
                "color": ref_schema("PipelineTagColor"),
                "created_by": { "type": "string", "format": "uuid" },
                "created_at": { "type": "string", "format": "date-time" }
            }
        }),
    );
    add(
        "CreatePipelineTagRequest",
        json!({
            "type": "object",
            "additionalProperties": false,
            "required": ["name", "color"],
            "properties": {
                "name": { "type": "string", "minLength": 1, "maxLength": 40 },
                "color": ref_schema("PipelineTagColor")
            }
        }),
    );
    add(
        "UpdatePipelineTagRequest",
        json!({
            "type": "object",
            "additionalProperties": false,
            "properties": {
                "name": { "type": "string", "minLength": 1, "maxLength": 40 },
                "color": ref_schema("PipelineTagColor")
            }
        }),
    );
    add(
        "DeletePipelineTagResponse",
        json!({
            "type": "object",
            "required": ["tag_id", "deleted"],
            "properties": {
                "tag_id": { "type": "string", "format": "uuid" },
                "deleted": { "type": "boolean" }
            }
        }),
    );
    add(
        "PipelineScheduleEntry",
        json!({
            "type": "object",
            "required": ["id", "cron", "enabled"],
            "properties": {
                "id": { "type": "string", "format": "uuid" },
                "label": { "type": ["string", "null"], "maxLength": 120 },
                "cron": { "type": "string" },
                "timezone": { "type": ["string", "null"] },
                "enabled": { "type": "boolean" },
                "next_run_at": { "type": ["string", "null"], "format": "date-time" },
                "last_scheduled_at": { "type": ["string", "null"], "format": "date-time" }
            }
        }),
    );
    add(
        "PipelineScheduleEntryInput",
        json!({
            "type": "object",
            "required": ["cron"],
            "properties": {
                "id": { "type": ["string", "null"], "format": "uuid" },
                "label": { "type": ["string", "null"], "maxLength": 120 },
                "cron": { "type": "string" },
                "timezone": { "type": ["string", "null"] },
                "enabled": { "type": "boolean" }
            }
        }),
    );
    add(
        "Pipeline",
        json!({
            "type": "object",
            "required": [
                "id",
                "name",
                "connection_id",
                "sink_id",
                "policy_id",
                "policy_version",
                "target_mode",
                "drift_policy",
                "pre_run_freshness_check_enabled",
                "pre_run_freshness_limit_secs",
                "schedule_enabled",
                "consecutive_failures",
                "failure_warning_window_hours",
                "failure_auto_disable_window_hours",
                "post_job_scripts",
                "retry_max_attempts",
                "retry_initial_delay_secs",
                "retry_max_delay_secs",
                "retry_backoff_multiplier",
                "destination_namespace_mode",
                "tags",
                "created_by",
                "created_at"
            ],
            "properties": Value::Object(pipeline_props)
        }),
    );
    add(
        "CreatePipelineRequest",
        json!({
            "type": "object",
            "required": ["name", "connection_id", "sink_id", "policy_id", "policy_version", "target_mode"],
            "properties": pipeline_mutation_properties()
        }),
    );
    add(
        "UpdatePipelineRequest",
        json!({
            "type": "object",
            "properties": pipeline_mutation_properties()
        }),
    );
    add(
        "DeletePipelineResponse",
        json!({
            "type": "object",
            "required": ["pipeline_id", "deleted"],
            "properties": {
                "pipeline_id": { "type": "string", "format": "uuid" },
                "deleted": { "type": "boolean" }
            }
        }),
    );
    add(
        "PipelineExportTagRef",
        json!({
            "type": "object",
            "additionalProperties": false,
            "required": ["id", "name", "color"],
            "properties": {
                "id": { "type": "string", "format": "uuid" },
                "name": { "type": "string" },
                "color": ref_schema("PipelineTagColor")
            }
        }),
    );
    add(
        "PipelineExportReferences",
        json!({
            "type": "object",
            "additionalProperties": false,
            "properties": {
                "connection_name": { "type": ["string", "null"] },
                "sink_name": { "type": ["string", "null"] },
                "policy_name": { "type": ["string", "null"] },
                "tags": { "type": "array", "items": ref_schema("PipelineExportTagRef") }
            }
        }),
    );
    let mut pipeline_export_config_props = serde_json::Map::new();
    insert_pipeline_core_properties(&mut pipeline_export_config_props);
    insert_pipeline_failure_threshold_properties(&mut pipeline_export_config_props);
    insert_pipeline_retry_properties(&mut pipeline_export_config_props);
    insert_pipeline_execution_limit_properties(&mut pipeline_export_config_props);
    insert_properties(
        &mut pipeline_export_config_props,
        [
            ("schedule_enabled", json!({ "type": "boolean" })),
            (
                "schedules",
                json!({
                    "type": ["array", "null"],
                    "items": ref_schema("PipelineScheduleEntryInput"),
                    "maxItems": 10
                }),
            ),
            (
                "post_job_scripts",
                json!({ "type": "array", "items": ref_schema("PostJobScriptInput") }),
            ),
            (
                "tag_ids",
                json!({
                    "type": "array",
                    "items": { "type": "string", "format": "uuid" },
                    "maxItems": 10
                }),
            ),
        ],
    );
    add(
        "PipelineExportConfig",
        json!({
            "type": "object",
            "additionalProperties": false,
            "required": [
                "name",
                "connection_id",
                "sink_id",
                "policy_id",
                "policy_version",
                "target_mode",
                "drift_policy"
            ],
            "properties": Value::Object(pipeline_export_config_props)
        }),
    );
    add(
        "PipelineExport",
        json!({
            "type": "object",
            "additionalProperties": false,
            "required": ["export_version", "pipeline"],
            "properties": {
                "export_version": { "type": "string", "enum": ["1"] },
                "pipeline": ref_schema("PipelineExportConfig"),
                "references": ref_schema("PipelineExportReferences")
            }
        }),
    );
    add(
        "PipelineImportMode",
        json!({ "type": "string", "enum": ["create", "update"] }),
    );
    add(
        "ImportPipelineOverrides",
        json!({
            "type": "object",
            "additionalProperties": false,
            "properties": {
                "name": { "type": ["string", "null"] },
                "connection_id": { "type": ["string", "null"], "format": "uuid" },
                "sink_id": { "type": ["string", "null"], "format": "uuid" },
                "policy_id": { "type": ["string", "null"], "format": "uuid" },
                "policy_version": { "type": ["integer", "null"], "minimum": 1 },
                "tag_ids": {
                    "type": ["array", "null"],
                    "items": { "type": "string", "format": "uuid" },
                    "maxItems": 10
                }
            }
        }),
    );
    add(
        "ImportPipelineRequest",
        json!({
            "type": "object",
            "additionalProperties": false,
            "required": ["export"],
            "properties": {
                "mode": ref_schema("PipelineImportMode"),
                "target_pipeline_id": { "type": ["string", "null"], "format": "uuid" },
                "export": ref_schema("PipelineExport"),
                "overrides": { "anyOf": [ref_schema("ImportPipelineOverrides"), { "type": "null" }] },
                "activate_schedule": { "type": "boolean" }
            }
        }),
    );
    let mut update_pipeline_schedule_props = serde_json::Map::new();
    insert_pipeline_schedule_properties(&mut update_pipeline_schedule_props);
    update_pipeline_schedule_props
        .insert("schedule_enabled".to_owned(), json!({ "type": "boolean" }));
    update_pipeline_schedule_props.insert(
        "schedules".to_owned(),
        json!({
            "type": "array",
            "items": ref_schema("PipelineScheduleEntryInput"),
            "maxItems": 10
        }),
    );
    insert_pipeline_failure_threshold_properties(&mut update_pipeline_schedule_props);
    insert_pipeline_retry_properties(&mut update_pipeline_schedule_props);
    insert_pipeline_execution_limit_properties(&mut update_pipeline_schedule_props);
    add(
        "UpdatePipelineScheduleRequest",
        json!({
            "type": "object",
            "properties": Value::Object(update_pipeline_schedule_props)
        }),
    );
    add(
        "PipelineScheduleStatus",
        json!({ "type": "string", "enum": ["active", "paused", "manual"] }),
    );
    add(
        "PipelineHealthStatus",
        json!({ "type": "string", "enum": ["failing", "running", "healthy", "paused", "never_run"] }),
    );
    add(
        "PipelineHealthCounts",
        json!({
            "type": "object",
            "additionalProperties": false,
            "required": ["total", "failing", "running", "healthy", "paused", "never_run"],
            "properties": {
                "total": { "type": "integer", "minimum": 0 },
                "failing": { "type": "integer", "minimum": 0 },
                "running": { "type": "integer", "minimum": 0 },
                "healthy": { "type": "integer", "minimum": 0 },
                "paused": { "type": "integer", "minimum": 0 },
                "never_run": { "type": "integer", "minimum": 0 }
            }
        }),
    );
    add(
        "PipelineHealthRunOutcome",
        json!({
            "type": "object",
            "additionalProperties": false,
            "required": ["run_id", "status", "started_at", "finished_at"],
            "properties": {
                "run_id": { "type": "string", "format": "uuid" },
                "status": ref_schema("RunStatus"),
                "started_at": { "type": "string", "format": "date-time" },
                "finished_at": { "type": ["string", "null"], "format": "date-time" }
            }
        }),
    );
    add(
        "PipelineHealthItem",
        json!({
            "type": "object",
            "additionalProperties": false,
            "required": [
                "pipeline_id",
                "health_status",
                "recent_runs",
                "latest_run_at",
                "latest_run_status",
                "consecutive_failures"
            ],
            "properties": {
                "pipeline_id": { "type": "string", "format": "uuid" },
                "health_status": ref_schema("PipelineHealthStatus"),
                "recent_runs": { "type": "array", "items": ref_schema("PipelineHealthRunOutcome") },
                "latest_run_at": { "type": ["string", "null"], "format": "date-time" },
                "latest_run_status": { "anyOf": [ref_schema("RunStatus"), { "type": "null" }] },
                "consecutive_failures": { "type": "integer", "minimum": 0 }
            }
        }),
    );
    add(
        "WorkspacePipelineHealthSummaryResponse",
        json!({
            "type": "object",
            "additionalProperties": false,
            "required": ["counts", "pipelines"],
            "properties": {
                "counts": ref_schema("PipelineHealthCounts"),
                "pipelines": { "type": "array", "items": ref_schema("PipelineHealthItem") }
            }
        }),
    );
    add(
        "PipelineUsageRollup",
        json!({
            "type": "object",
            "additionalProperties": false,
            "required": [
                "pipeline_id",
                "pipeline_name",
                "deleted",
                "read_mode",
                "run_count",
                "rows_in",
                "rows_out",
                "bytes_written",
                "last_run_at"
            ],
            "properties": {
                "pipeline_id": { "type": ["string", "null"], "format": "uuid" },
                "pipeline_name": { "type": "string" },
                "deleted": { "type": "boolean" },
                "connection_id": { "type": ["string", "null"], "format": "uuid" },
                "sink_id": { "type": ["string", "null"], "format": "uuid" },
                "read_mode": ref_schema("PlannedReadMode"),
                "run_count": { "type": "integer", "format": "uint64", "minimum": 0 },
                "rows_in": { "type": "integer", "format": "uint64", "minimum": 0 },
                "rows_out": { "type": "integer", "format": "uint64", "minimum": 0 },
                "bytes_written": { "type": "integer", "format": "uint64", "minimum": 0 },
                "last_run_at": { "type": ["string", "null"], "format": "date-time" }
            }
        }),
    );
    add(
        "TableUsageRollup",
        json!({
            "type": "object",
            "additionalProperties": false,
            "required": [
                "table_schema",
                "table_name",
                "read_mode",
                "run_count",
                "rows_in",
                "rows_out",
                "bytes_written",
                "last_run_at"
            ],
            "properties": {
                "table_schema": { "type": "string" },
                "table_name": { "type": "string" },
                "read_mode": ref_schema("PlannedReadMode"),
                "run_count": { "type": "integer", "format": "uint64", "minimum": 0 },
                "rows_in": { "type": "integer", "format": "uint64", "minimum": 0 },
                "rows_out": { "type": "integer", "format": "uint64", "minimum": 0 },
                "bytes_written": { "type": "integer", "format": "uint64", "minimum": 0 },
                "last_run_at": { "type": ["string", "null"], "format": "date-time" }
            }
        }),
    );
    add(
        "UsageSummaryResponse",
        json!({
            "type": "object",
            "additionalProperties": false,
            "required": [
                "from",
                "to",
                "include_non_committed",
                "total_runs",
                "rows_in",
                "rows_out",
                "bytes_written",
                "pipelines",
                "tables"
            ],
            "properties": {
                "from": { "type": "string", "format": "date-time" },
                "to": { "type": "string", "format": "date-time" },
                "include_non_committed": { "type": "boolean" },
                "total_runs": { "type": "integer", "format": "uint64", "minimum": 0 },
                "rows_in": { "type": "integer", "format": "uint64", "minimum": 0 },
                "rows_out": { "type": "integer", "format": "uint64", "minimum": 0 },
                "bytes_written": { "type": "integer", "format": "uint64", "minimum": 0 },
                "pipelines": { "type": "array", "items": ref_schema("PipelineUsageRollup") },
                "tables": { "type": "array", "items": ref_schema("TableUsageRollup") }
            }
        }),
    );
    let mut clone_pipeline_props = serde_json::Map::new();
    insert_pipeline_core_properties(&mut clone_pipeline_props);
    clone_pipeline_props.insert("schedule_enabled".to_owned(), json!({ "type": "boolean" }));
    clone_pipeline_props.insert(
        "schedules".to_owned(),
        json!({
            "type": "array",
            "items": ref_schema("PipelineScheduleEntryInput"),
            "maxItems": 10
        }),
    );
    clone_pipeline_props.insert(
        "tag_ids".to_owned(),
        json!({
            "type": "array",
            "items": { "type": "string", "format": "uuid" },
            "maxItems": 10
        }),
    );
    clone_pipeline_props.insert("link_to_parent".to_owned(), json!({ "type": "boolean" }));
    add(
        "ClonePipelineRequest",
        json!({
            "type": "object",
            "additionalProperties": false,
            "required": ["name"],
            "properties": Value::Object(clone_pipeline_props)
        }),
    );
    add(
        "BulkPipelineScheduleRequest",
        json!({
            "type": "object",
            "required": ["pipeline_ids", "schedule_enabled"],
            "properties": {
                "pipeline_ids": {
                    "type": "array",
                    "items": { "type": "string", "format": "uuid" },
                    "minItems": 1
                },
                "schedule_enabled": { "type": "boolean" }
            }
        }),
    );
    add(
        "BulkPipelineScheduleSkipped",
        json!({
            "type": "object",
            "required": ["pipeline_id", "reason"],
            "properties": {
                "pipeline_id": { "type": "string", "format": "uuid" },
                "reason": { "type": "string" }
            }
        }),
    );
    add(
        "BulkPipelineScheduleError",
        json!({
            "type": "object",
            "required": ["pipeline_id", "code", "message"],
            "properties": {
                "pipeline_id": { "type": "string", "format": "uuid" },
                "code": { "type": "string" },
                "message": { "type": "string" }
            }
        }),
    );
    add(
        "BulkPipelineScheduleResponse",
        json!({
            "type": "object",
            "required": ["updated", "skipped", "errors"],
            "properties": {
                "updated": { "type": "array", "items": ref_schema("Pipeline") },
                "skipped": { "type": "array", "items": ref_schema("BulkPipelineScheduleSkipped") },
                "errors": { "type": "array", "items": ref_schema("BulkPipelineScheduleError") }
            }
        }),
    );
    add(
        "PlannedReadMode",
        json!({ "type": "string", "enum": ["streaming", "selective", "columnstore"] }),
    );
    add(
        "DryRunResponse",
        json!({
            "type": "object",
            "required": [
                "pipeline_id",
                "read_mode",
                "partition_count",
                "estimated_bytes",
                "estimated_rows",
                "partition_ids",
                "warnings",
                "provenance",
                "caveats"
            ],
            "properties": {
                "pipeline_id": { "type": "string", "format": "uuid" },
                "read_mode": ref_schema("PlannedReadMode"),
                "partition_count": { "type": "integer", "minimum": 0 },
                "estimated_bytes": { "type": "integer", "minimum": 0 },
                "estimated_rows": { "type": "integer", "minimum": 0 },
                "partition_ids": { "type": "array", "items": { "type": "string" } },
                "warnings": { "type": "array", "items": { "type": "string" } },
                "provenance": ref_schema("SubsetEstimateProvenance"),
                "caveats": { "type": "array", "items": { "type": "string" } }
            }
        }),
    );
    add(
        "RunStatus",
        json!({ "type": "string", "enum": ["planned", "running", "committing", "post_job", "committed", "failed", "aborted"] }),
    );
    add(
        "PartitionStatus",
        json!({ "type": "string", "enum": ["pending", "leased", "completed", "failed"] }),
    );
    add(
        "DeadLetterMode",
        json!({ "type": "string", "enum": ["fail_partition", "quarantine_continue"] }),
    );
    add(
        "DeadLetterPolicy",
        json!({
            "type": "object",
            "required": ["mode"],
            "properties": {
                "mode": ref_schema("DeadLetterMode"),
                "max_rejected_rows_per_partition": {
                    "type": ["integer", "null"],
                    "minimum": 1,
                    "maximum": 1_000_000
                },
                "uri_prefix": { "type": ["string", "null"], "maxLength": 512 },
                "encryption_key_id": { "type": ["string", "null"], "maxLength": 128 },
                "encryption_key_version": { "type": ["integer", "null"], "minimum": 1 },
                "allowed_columns": {
                    "type": "array",
                    "maxItems": 128,
                    "items": { "type": "string", "minLength": 1, "maxLength": 128 }
                }
            }
        }),
    );
    add(
        "DeadLetterArtifact",
        json!({
            "type": "object",
            "required": ["uri", "row_count", "byte_size"],
            "properties": {
                "uri": { "type": "string", "maxLength": 512 },
                "row_count": { "type": "integer", "minimum": 0 },
                "byte_size": { "type": "integer", "minimum": 0 },
                "key_id": { "type": ["string", "null"], "maxLength": 128 },
                "key_version": { "type": ["integer", "null"], "minimum": 1 }
            }
        }),
    );
    add(
        "PartitionWriteManifest",
        json!({
            "type": "object",
            "required": ["partition_id", "rows_in", "rows_out", "bytes_written", "artifact_ids"],
            "properties": {
                "partition_id": { "type": "string" },
                "rows_in": { "type": "integer", "minimum": 0 },
                "rows_out": { "type": "integer", "minimum": 0 },
                "bytes_written": { "type": "integer", "minimum": 0 },
                "artifact_ids": { "type": "array", "items": { "type": "string" } },
                "rows_rejected": { "type": "integer", "minimum": 0 },
                "rejection_reasons": { "type": "object", "additionalProperties": { "type": "integer", "minimum": 0 } },
                "dead_letter_artifacts": { "type": "array", "items": ref_schema("DeadLetterArtifact") }
            }
        }),
    );
    add(
        "PartitionAttemptOutcome",
        json!({ "type": "string", "enum": ["running", "completed", "failed", "lease_expired"] }),
    );
    add(
        "PartitionAttemptInterval",
        json!({
            "type": "object",
            "required": ["attempt", "worker_id", "started_at", "outcome"],
            "properties": {
                "attempt": { "type": "integer", "minimum": 1 },
                "worker_id": { "type": "string" },
                "started_at": { "type": "string", "format": "date-time" },
                "finished_at": { "type": ["string", "null"], "format": "date-time" },
                "outcome": ref_schema("PartitionAttemptOutcome"),
                "error_kind": { "type": ["string", "null"] }
            }
        }),
    );
    add(
        "RunPartition",
        json!({
            "type": "object",
            "required": ["id", "run_id", "partition_id", "table_schema", "table_name", "spec", "status", "attempts", "max_attempts"],
            "properties": {
                "id": { "type": "string", "format": "uuid" },
                "run_id": { "type": "string", "format": "uuid" },
                "partition_id": { "type": "string" },
                "table_schema": { "type": "string" },
                "table_name": { "type": "string" },
                "spec": {},
                "status": ref_schema("PartitionStatus"),
                "lease_owner": { "type": ["string", "null"] },
                "lease_expires_at": { "type": ["string", "null"], "format": "date-time" },
                "next_attempt_at": { "type": ["string", "null"], "format": "date-time" },
                "attempts": { "type": "integer", "minimum": 0 },
                "max_attempts": { "type": "integer", "minimum": 1 },
                "checkpoint": {},
                "write_manifest": { "anyOf": [ref_schema("PartitionWriteManifest"), { "type": "null" }] },
                "error_kind": { "type": ["string", "null"] },
                "error_detail": { "type": ["string", "null"] },
                "failure_origin": { "type": ["string", "null"] },
                "error_category": { "type": ["string", "null"] },
                "started_at": { "type": ["string", "null"], "format": "date-time" },
                "finished_at": { "type": ["string", "null"], "format": "date-time" },
                "wave_index": { "type": ["integer", "null"], "minimum": 0 },
                "attempt_history": { "type": "array", "items": ref_schema("PartitionAttemptInterval") },
                "memory_limit_bytes": {
                    "type": ["integer", "null"],
                    "minimum": 1_048_576_u64,
                    "maximum": u32::MAX
                },
                "dead_letter_policy": { "anyOf": [ref_schema("DeadLetterPolicy"), { "type": "null" }] },
                "rows_rejected": { "type": "integer", "minimum": 0 },
                "rejection_reasons": { "type": "object", "additionalProperties": { "type": "integer", "minimum": 0 } },
                "dead_letter_artifacts": { "type": "array", "items": ref_schema("DeadLetterArtifact") }
            }
        }),
    );
    let mut run_schema = json!({
        "type": "object",
        "required": ["id", "policy_version_id", "status", "read_mode", "key_versions", "rows_in", "rows_out", "bytes_written", "triggered_by", "started_at", "partitions_total", "partitions_completed", "data_committed", "post_job_results", "destination_targets", "partitions"],
        "properties": {
            "id": { "type": "string", "format": "uuid" },
            "pipeline_id": { "type": ["string", "null"], "format": "uuid" },
            "pipeline_name": { "type": ["string", "null"] },
            "connection_id": { "type": ["string", "null"], "format": "uuid" },
            "sink_id": { "type": ["string", "null"], "format": "uuid" },
            "policy_id": { "type": ["string", "null"], "format": "uuid" },
            "snapshot_id": { "type": ["string", "null"], "format": "uuid" },
            "policy_version_id": { "type": "string", "format": "uuid" },
            "status": ref_schema("RunStatus"),
            "read_mode": ref_schema("PlannedReadMode"),
            "stage_id": { "type": ["string", "null"] },
            "commit_id": { "type": ["string", "null"] },
            "key_versions": { "type": "object", "additionalProperties": { "type": "integer" } },
            "rows_in": { "type": "integer", "minimum": 0 },
            "rows_out": { "type": "integer", "minimum": 0 },
            "bytes_written": { "type": "integer", "minimum": 0 },
            "triggered_by": { "type": "string", "format": "uuid" },
            "started_at": { "type": "string", "format": "date-time" },
            "finished_at": { "type": ["string", "null"], "format": "date-time" },
            "commit_started_at": { "type": ["string", "null"], "format": "date-time" },
            "commit_finished_at": { "type": ["string", "null"], "format": "date-time" },
            "post_job_started_at": { "type": ["string", "null"], "format": "date-time" },
            "wave_order": { "type": "array", "items": { "type": "array", "items": { "type": "string" } } },
            "partitions_total": { "type": "integer", "minimum": 0 },
            "partitions_completed": { "type": "integer", "minimum": 0 },
            "data_committed": { "type": "boolean" },
            "post_job_results": { "type": "array", "items": ref_schema("PostJobScriptExecution") },
            "destination_namespace_mode": { "anyOf": [ref_schema("DestinationNamespaceMode"), { "type": "null" }] },
            "destination_namespace_format": { "type": ["string", "null"] },
            "destination_table_prefix": { "type": ["string", "null"] },
            "destination_targets": { "type": "array", "items": ref_schema("RunDestinationTarget") },
            "selected_tables": { "type": ["array", "null"], "items": { "type": "string" } },
            "policy_tables_total": { "type": ["integer", "null"], "minimum": 0 },
            "clear_only": { "type": "boolean" },
            "failure_reason": { "type": ["string", "null"] },
            "partitions": { "type": "array", "items": ref_schema("RunPartition") }
        }
    });
    if let Some(props) = run_schema
        .get_mut("properties")
        .and_then(Value::as_object_mut)
    {
        props.insert(
            "include_destination_metadata_columns".to_owned(),
            json!({ "type": "boolean" }),
        );
        props.insert(
            "diagnostic_logging".to_owned(),
            json!({ "type": "boolean" }),
        );
        props.insert(
            "diagnostic_expires_at".to_owned(),
            json!({ "type": ["string", "null"], "format": "date-time" }),
        );
        props.insert(
            "diagnostic_reason".to_owned(),
            json!({ "type": ["string", "null"] }),
        );
        props.insert(
            "worker_zone".to_owned(),
            json!({ "type": ["string", "null"], "maxLength": 63 }),
        );
        props.insert(
            "rows_rejected".to_owned(),
            json!({ "type": "integer", "minimum": 0 }),
        );
        props.insert(
            "rejection_reasons".to_owned(),
            json!({ "type": "object", "additionalProperties": { "type": "integer", "minimum": 0 } }),
        );
        props.insert(
            "dead_letter_policy".to_owned(),
            json!({ "anyOf": [ref_schema("DeadLetterPolicy"), { "type": "null" }] }),
        );
    }
    add("Run", run_schema);
    add(
        "StartRunRequest",
        json!({
            "type": "object",
            "properties": {
                "snapshot_id": { "type": ["string", "null"], "format": "uuid" },
                "partition_count": { "type": ["integer", "null"], "minimum": 1, "maximum": 1024 },
                "selected_tables": { "type": ["array", "null"], "items": { "type": "string" }, "minItems": 1 },
                "diagnostic_logging": { "type": "boolean", "description": "Opt-in diagnostic logging for this run (defaults to false; requires runs:diagnostic_logs)." },
                "diagnostic_reason": { "type": ["string", "null"], "maxLength": 500 }
            }
        }),
    );
    add(
        "ClearPipelineRequest",
        json!({
            "type": "object",
            "properties": {
                "selected_tables": { "type": ["array", "null"], "items": { "type": "string" }, "minItems": 1 }
            }
        }),
    );
    add(
        "CommitRunRequest",
        json!({
            "type": "object",
            "required": ["commit_id", "leak_scan_passed"],
            "properties": {
                "commit_id": { "type": "string" },
                "leak_scan_passed": { "type": "boolean" },
                "fuzzy_pages_measured": { "type": "integer", "minimum": 0 },
                "post_job_results": { "type": "array", "items": ref_schema("RecordPostJobResultRequest") }
            }
        }),
    );
    add(
        "StartPostJobRequest",
        json!({
            "type": "object",
            "additionalProperties": false,
            "required": ["commit_id"],
            "properties": {
                "commit_id": { "type": "string" }
            }
        }),
    );
    add(
        "RecordPostJobResultRequest",
        json!({
            "type": "object",
            "additionalProperties": false,
            "required": ["script_id", "script_name", "destination_kind", "status"],
            "properties": {
                "script_id": { "type": "string", "format": "uuid" },
                "script_name": { "type": "string" },
                "destination_kind": { "type": "string" },
                "status": ref_schema("PostJobScriptStatus"),
                "on_failure": ref_schema("PostJobFailurePolicy"),
                "duration_ms": { "type": "integer", "minimum": 0 },
                "output_summary": { "type": ["string", "null"] },
                "error_summary": { "type": ["string", "null"] }
            }
        }),
    );
    add(
        "AbortRunRequest",
        json!({
            "type": "object",
            "required": ["reason"],
            "properties": { "reason": { "type": "string" } }
        }),
    );
    add(
        "RetryFailedPartitionsRequest",
        json!({
            "type": "object",
            "properties": {
                "partition_ids": {
                    "type": ["array", "null"],
                    "items": { "type": "string" }
                },
                "additional_attempts": {
                    "type": ["integer", "null"],
                    "minimum": 1,
                    "maximum": 100
                },
                "reset_checkpoint": {
                    "type": "boolean",
                    "description": "When true, clears any persisted checkpoint cursor on the retried partitions so they restart from row 0 (default: false)."
                }
            }
        }),
    );
    add(
        "LeasePartitionRequest",
        json!({
            "type": "object",
            "required": ["worker_id"],
            "properties": {
                "worker_id": { "type": "string" },
                "run_id": { "type": ["string", "null"], "format": "uuid" },
                "lease_ttl_secs": { "type": ["integer", "null"], "minimum": 5, "maximum": 3600 },
                "default_memory_limit_bytes": { "type": ["integer", "null"], "minimum": 1 },
                "effective_memory_ceiling_bytes": { "type": ["integer", "null"], "minimum": 1 },
                "zone": { "type": ["string", "null"], "maxLength": 63 }
            }
        }),
    );
    add(
        "LeasePartitionResponse",
        json!({
            "type": "object",
            "required": ["partition"],
            "properties": { "partition": { "anyOf": [ref_schema("RunPartition"), { "type": "null" }] } }
        }),
    );
    add(
        "LeaseWorkRequest",
        json!({
            "type": "object",
            "required": ["worker_id"],
            "properties": {
                "worker_id": { "type": "string" },
                "run_id": { "type": ["string", "null"], "format": "uuid" },
                "lease_ttl_secs": { "type": ["integer", "null"], "minimum": 5, "maximum": 3600 },
                "default_memory_limit_bytes": { "type": ["integer", "null"], "minimum": 1 },
                "effective_memory_ceiling_bytes": { "type": ["integer", "null"], "minimum": 1 },
                "zone": { "type": ["string", "null"], "maxLength": 63 }
            }
        }),
    );
    add(
        "LeasedWork",
        json!({
            "oneOf": [
                {
                    "type": "object",
                    "required": ["kind", "lease"],
                    "properties": {
                        "kind": { "type": "string", "enum": ["probe"] },
                        "lease": ref_schema("LeasedProbeJob")
                    }
                },
                {
                    "type": "object",
                    "required": ["kind", "lease"],
                    "properties": {
                        "kind": { "type": "string", "enum": ["discovery"] },
                        "lease": ref_schema("LeasedDiscoveryJob")
                    }
                },
                {
                    "type": "object",
                    "required": ["kind", "partition"],
                    "properties": {
                        "kind": { "type": "string", "enum": ["partition"] },
                        "partition": ref_schema("RunPartition")
                    }
                },
                {
                    "type": "object",
                    "required": ["kind"],
                    "properties": {
                        "kind": { "type": "string", "enum": ["none"] }
                    }
                }
            ]
        }),
    );
    add(
        "HeartbeatRequest",
        json!({
            "type": "object",
            "required": ["worker_id"],
            "properties": {
                "worker_id": { "type": "string" },
                "lease_ttl_secs": { "type": ["integer", "null"], "minimum": 5, "maximum": 3600 },
                "checkpoint": {}
            }
        }),
    );
    add(
        "ReportedLineageEdge",
        json!({
            "type": "object",
            "required": ["source_table", "source_column", "rule", "dest_table", "dest_column"],
            "properties": {
                "source_table": { "type": "string" },
                "source_column": { "type": "string" },
                "rule": { "type": "string" },
                "dest_table": { "type": "string" },
                "dest_column": { "type": "string" }
            }
        }),
    );
    add(
        "CompletePartitionRequest",
        json!({
            "type": "object",
            "required": ["worker_id", "write_manifest"],
            "properties": {
                "worker_id": { "type": "string" },
                "write_manifest": ref_schema("PartitionWriteManifest"),
                "lineage_edges": { "type": "array", "items": ref_schema("ReportedLineageEdge") },
                "log_entries": { "type": "array", "items": ref_schema("PushPartitionLogItem") }
            }
        }),
    );
    add(
        "FailPartitionRequest",
        json!({
            "type": "object",
            "required": ["worker_id", "error_kind", "error_detail", "retryable"],
            "properties": {
                "worker_id": { "type": "string" },
                "error_kind": { "type": "string" },
                "error_detail": { "type": "string" },
                "retryable": { "type": "boolean" },
                "failure_origin": { "type": ["string", "null"] },
                "error_category": { "type": ["string", "null"] },
                "log_entries": { "type": "array", "items": ref_schema("PushPartitionLogItem") },
                "rows_rejected": { "type": "integer", "minimum": 0 },
                "rejection_reasons": { "type": "object", "additionalProperties": { "type": "integer", "minimum": 0 } },
                "dead_letter_artifacts": { "type": "array", "items": ref_schema("DeadLetterArtifact") }
            }
        }),
    );
    add(
        "RunLogLevel",
        json!({
            "type": "string",
            "enum": ["info", "warn", "error"]
        }),
    );
    add(
        "RunLogMode",
        json!({
            "type": "string",
            "enum": ["redacted", "diagnostic"]
        }),
    );
    add(
        "RunLogEntry",
        json!({
            "type": "object",
            "required": ["seq", "timestamp", "run_id", "partition_id", "attempt", "worker_id", "level", "stage", "message"],
            "properties": {
                "seq": { "type": "integer", "format": "uint64", "minimum": 1 },
                "timestamp": { "type": "string", "format": "date-time" },
                "run_id": { "type": "string", "format": "uuid" },
                "partition_id": { "type": "string" },
                "attempt": { "type": "integer", "format": "uint32", "minimum": 1 },
                "worker_id": { "type": "string" },
                "level": ref_schema("RunLogLevel"),
                "stage": { "type": "string" },
                "message": { "type": "string" }
            }
        }),
    );
    add(
        "PushPartitionLogItem",
        json!({
            "type": "object",
            "required": ["level", "stage", "message"],
            "properties": {
                "timestamp": { "type": ["string", "null"], "format": "date-time" },
                "level": ref_schema("RunLogLevel"),
                "stage": { "type": "string" },
                "message": { "type": "string" }
            }
        }),
    );
    add(
        "PushPartitionLogsRequest",
        json!({
            "type": "object",
            "required": ["worker_id", "entries"],
            "properties": {
                "worker_id": { "type": "string" },
                "entries": { "type": "array", "maxItems": 200, "items": ref_schema("PushPartitionLogItem") }
            }
        }),
    );
    add(
        "PushPartitionLogsResponse",
        json!({
            "type": "object",
            "required": ["accepted", "truncated", "total_retained"],
            "properties": {
                "accepted": { "type": "integer", "format": "uint32", "minimum": 0 },
                "truncated": { "type": "boolean" },
                "total_retained": { "type": "integer", "format": "uint32", "minimum": 0 }
            }
        }),
    );
    add(
        "RunLogsResponse",
        json!({
            "type": "object",
            "required": ["run_id", "mode", "diagnostic_enabled", "diagnostic_expired", "entries", "total_retained", "total_matching", "truncated", "dropped_count", "available_partitions", "available_attempts"],
            "properties": {
                "run_id": { "type": "string", "format": "uuid" },
                "mode": ref_schema("RunLogMode"),
                "diagnostic_enabled": { "type": "boolean" },
                "diagnostic_expired": { "type": "boolean" },
                "diagnostic_expires_at": { "type": ["string", "null"], "format": "date-time" },
                "entries": { "type": "array", "items": ref_schema("RunLogEntry") },
                "total_retained": { "type": "integer", "format": "uint32", "minimum": 0 },
                "total_matching": { "type": "integer", "format": "uint32", "minimum": 0 },
                "truncated": { "type": "boolean" },
                "dropped_count": { "type": "integer", "format": "uint64", "minimum": 0 },
                "next_cursor": { "type": ["integer", "null"], "format": "uint64", "minimum": 1 },
                "available_partitions": { "type": "array", "items": { "type": "string" } },
                "available_attempts": { "type": "array", "items": { "type": "integer", "format": "uint32", "minimum": 1 } }
            }
        }),
    );
    add(
        "ComplianceColumnSummary",
        json!({
            "type": "object",
            "required": ["table", "column", "classification", "rule"],
            "properties": {
                "table": { "type": "string" },
                "column": { "type": "string" },
                "classification": { "type": "string" },
                "rule": ref_schema("ColumnAction")
            }
        }),
    );
    add(
        "ComplianceReport",
        json!({
            "type": "object",
            "required": ["id", "run_id", "snapshot_hash", "policy_version_id", "approver_ids", "key_versions", "column_summary", "row_rule_hits", "leak_scan_passed", "fuzzy_pages_measured", "rows_in", "rows_out", "report_hash", "created_at"],
            "properties": {
                "id": { "type": "string", "format": "uuid" },
                "run_id": { "type": "string", "format": "uuid" },
                "snapshot_hash": { "type": "string" },
                "policy_version_id": { "type": "string", "format": "uuid" },
                "approver_ids": { "type": "array", "items": { "type": "string", "format": "uuid" } },
                "key_versions": { "type": "object", "additionalProperties": { "type": "integer" } },
                "column_summary": { "type": "array", "items": ref_schema("ComplianceColumnSummary") },
                "row_rule_hits": { "type": "object", "additionalProperties": { "type": "integer" } },
                "leak_scan_passed": { "type": "boolean" },
                "fuzzy_pages_measured": { "type": "integer", "minimum": 0 },
                "rows_in": { "type": "integer", "minimum": 0 },
                "rows_out": { "type": "integer", "minimum": 0 },
                "rows_rejected": { "type": "integer", "minimum": 0 },
                "rejection_reasons": { "type": "object", "additionalProperties": { "type": "integer", "minimum": 0 } },
                "dead_letter_artifacts": { "type": "array", "items": ref_schema("DeadLetterArtifact") },
                "report_hash": { "type": "string" },
                "created_at": { "type": "string", "format": "date-time" }
            }
        }),
    );
    add(
        "PrivacyRankCounts",
        json!({
            "type": "object",
            "required": ["rank_1", "rank_2", "rank_3", "rank_4", "rank_5", "rank_6"],
            "properties": {
                "rank_1": { "type": "integer", "minimum": 0 },
                "rank_2": { "type": "integer", "minimum": 0 },
                "rank_3": { "type": "integer", "minimum": 0 },
                "rank_4": { "type": "integer", "minimum": 0 },
                "rank_5": { "type": "integer", "minimum": 0 },
                "rank_6": { "type": "integer", "minimum": 0 }
            }
        }),
    );
    add(
        "RunPrivacyReportColumn",
        json!({
            "type": "object",
            "required": ["table", "column", "classification", "privacy_status", "action", "privacy_rank", "rationale"],
            "properties": {
                "table": { "type": "string" },
                "column": { "type": "string" },
                "classification": { "type": "string" },
                "privacy_status": ref_schema("PrivacyStatus"),
                "action": ref_schema("ColumnAction"),
                "privacy_rank": { "type": "integer", "minimum": 1, "maximum": 6 },
                "rationale": { "type": "string" }
            }
        }),
    );
    add(
        "RunPrivacyReport",
        json!({
            "type": "object",
            "required": [
                "id",
                "run_id",
                "policy_id",
                "policy_version_id",
                "policy_version",
                "environment",
                "snapshot_hash",
                "total_columns",
                "at_risk_columns",
                "protected_columns",
                "not_sensitive_columns",
                "rank_counts",
                "columns",
                "report_hash",
                "created_at"
            ],
            "properties": {
                "id": { "type": "string", "format": "uuid" },
                "run_id": { "type": "string", "format": "uuid" },
                "policy_id": { "type": "string", "format": "uuid" },
                "policy_version_id": { "type": "string", "format": "uuid" },
                "policy_version": { "type": "integer", "minimum": 1 },
                "environment": ref_schema("PolicyEnvironment"),
                "snapshot_hash": { "type": "string" },
                "total_columns": { "type": "integer", "minimum": 0 },
                "at_risk_columns": { "type": "integer", "minimum": 0 },
                "protected_columns": { "type": "integer", "minimum": 0 },
                "not_sensitive_columns": { "type": "integer", "minimum": 0 },
                "rank_counts": ref_schema("PrivacyRankCounts"),
                "columns": { "type": "array", "items": ref_schema("RunPrivacyReportColumn") },
                "report_hash": { "type": "string" },
                "created_at": { "type": "string", "format": "date-time" }
            }
        }),
    );
    add(
        "LineageEdge",
        json!({
            "type": "object",
            "required": ["id", "run_id", "policy_version_id", "source_table", "source_column", "rule", "dest_table", "dest_column", "created_at"],
            "properties": {
                "id": { "type": "string", "format": "uuid" },
                "run_id": { "type": "string", "format": "uuid" },
                "policy_version_id": { "type": "string", "format": "uuid" },
                "source_table": { "type": "string" },
                "source_column": { "type": "string" },
                "rule": { "type": "string" },
                "dest_table": { "type": "string" },
                "dest_column": { "type": "string" },
                "created_at": { "type": "string", "format": "date-time" }
            }
        }),
    );
    add(
        "AuditEntry",
        json!({
            "type": "object",
            "required": ["seq", "id", "occurred_at", "actor_role", "action", "status", "resource_kind", "resource_id", "metadata", "prev_hash", "entry_hash"],
            "properties": {
                "seq": { "type": "integer", "minimum": 1 },
                "id": { "type": "string", "format": "uuid" },
                "occurred_at": { "type": "string", "format": "date-time" },
                "actor_id": { "type": ["string", "null"], "format": "uuid" },
                "actor_role": { "type": "string" },
                "action": { "type": "string" },
                "status": { "type": "string", "enum": ["succeeded", "failed"] },
                "error_message": { "type": ["string", "null"] },
                "resource_kind": { "type": "string" },
                "resource_id": { "type": "string" },
                "metadata": {},
                "prev_hash": { "type": "string" },
                "entry_hash": { "type": "string" },
                "pqc_key_id": { "type": ["string", "null"] },
                "pqc_algorithm": { "type": ["string", "null"] },
                "pqc_signature_b64": { "type": ["string", "null"] }
            }
        }),
    );
    add(
        "ClassificationListResponse",
        json!({
            "type": "object",
            "required": [
                "items",
                "total",
                "snapshot_total",
                "has_reviewed",
                "tables",
                "limit",
                "offset",
                "has_more"
            ],
            "properties": {
                "items": { "type": "array", "items": ref_schema("ClassificationSuggestion") },
                "total": { "type": "integer", "minimum": 0 },
                "snapshot_total": { "type": "integer", "minimum": 0 },
                "has_reviewed": { "type": "boolean" },
                "tables": { "type": "array", "items": { "type": "string" } },
                "limit": { "type": "integer", "minimum": 1 },
                "offset": { "type": "integer", "minimum": 0 },
                "has_more": { "type": "boolean" }
            }
        }),
    );
    add(
        "RunListResponse",
        json!({
            "type": "object",
            "required": ["runs", "total", "limit", "offset", "has_more"],
            "properties": {
                "runs": { "type": "array", "items": ref_schema("Run") },
                "total": { "type": "integer", "minimum": 0 },
                "limit": { "type": "integer", "minimum": 1 },
                "offset": { "type": "integer", "minimum": 0 },
                "has_more": { "type": "boolean" }
            }
        }),
    );
    add(
        "TableSyncStatus",
        json!({
            "type": "string",
            "enum": ["committed", "failed", "running", "pending", "aborted"]
        }),
    );
    add(
        "PipelineSyncRunPoint",
        json!({
            "type": "object",
            "additionalProperties": false,
            "required": [
                "run_id",
                "status",
                "started_at",
                "finished_at",
                "duration_secs",
                "rows_in",
                "rows_out",
                "bytes_written",
                "tables_total",
                "tables_synced",
                "tables_failed"
            ],
            "properties": {
                "run_id": { "type": "string", "format": "uuid" },
                "status": ref_schema("RunStatus"),
                "started_at": { "type": "string", "format": "date-time" },
                "finished_at": { "type": ["string", "null"], "format": "date-time" },
                "duration_secs": { "type": ["integer", "null"], "minimum": 0 },
                "rows_in": { "type": "integer", "minimum": 0 },
                "rows_out": { "type": "integer", "minimum": 0 },
                "bytes_written": { "type": "integer", "minimum": 0 },
                "tables_total": { "type": "integer", "minimum": 0 },
                "tables_synced": { "type": "integer", "minimum": 0 },
                "tables_failed": { "type": "integer", "minimum": 0 }
            }
        }),
    );
    add(
        "PipelineTableFreshness",
        json!({
            "type": "object",
            "additionalProperties": false,
            "required": [
                "table_schema",
                "table_name",
                "latest_status",
                "last_committed_at",
                "rows_out",
                "bytes_written",
                "error_kind",
                "latest_run_id"
            ],
            "properties": {
                "table_schema": { "type": "string" },
                "table_name": { "type": "string" },
                "latest_status": ref_schema("TableSyncStatus"),
                "last_committed_at": { "type": ["string", "null"], "format": "date-time" },
                "rows_out": { "type": "integer", "minimum": 0 },
                "bytes_written": { "type": "integer", "minimum": 0 },
                "error_kind": { "type": ["string", "null"] },
                "latest_run_id": { "type": "string", "format": "uuid" },
                "backfill_queued": { "type": "boolean" }
            }
        }),
    );
    add(
        "PipelineSyncSummaryResponse",
        json!({
            "type": "object",
            "additionalProperties": false,
            "required": ["pipeline_id", "limit", "runs", "tables"],
            "properties": {
                "pipeline_id": { "type": "string", "format": "uuid" },
                "limit": { "type": "integer", "minimum": 1, "maximum": 30 },
                "runs": { "type": "array", "items": ref_schema("PipelineSyncRunPoint") },
                "tables": { "type": "array", "items": ref_schema("PipelineTableFreshness") }
            }
        }),
    );
    add(
        "PipelineTimelineCategory",
        json!({
            "type": "string",
            "enum": ["run", "config_schedule", "auto_pause", "schema_change"]
        }),
    );
    add(
        "PipelineTimelineItem",
        json!({
            "type": "object",
            "additionalProperties": false,
            "required": [
                "id",
                "occurred_at",
                "category",
                "action",
                "summary",
                "actor_display",
                "metadata"
            ],
            "properties": {
                "id": { "type": "string" },
                "occurred_at": { "type": "string", "format": "date-time" },
                "category": ref_schema("PipelineTimelineCategory"),
                "action": { "type": "string" },
                "summary": { "type": "string" },
                "actor_display": { "type": "string" },
                "actor_role": { "type": ["string", "null"] },
                "run_id": { "type": ["string", "null"], "format": "uuid" },
                "schema_change_id": { "type": ["string", "null"], "format": "uuid" },
                "metadata": { "type": "object", "additionalProperties": true }
            }
        }),
    );
    add(
        "PipelineTimelineResponse",
        json!({
            "type": "object",
            "additionalProperties": false,
            "required": ["pipeline_id", "items", "total", "limit", "offset", "has_more"],
            "properties": {
                "pipeline_id": { "type": "string", "format": "uuid" },
                "items": { "type": "array", "items": ref_schema("PipelineTimelineItem") },
                "total": { "type": "integer", "minimum": 0 },
                "limit": { "type": "integer", "minimum": 1, "maximum": 100 },
                "offset": { "type": "integer", "minimum": 0 },
                "has_more": { "type": "boolean" }
            }
        }),
    );
    add(
        "AuditListResponse",
        json!({
            "type": "object",
            "required": ["chain_valid", "pqc_verified", "entries", "total", "limit", "offset", "has_more"],
            "properties": {
                "chain_valid": { "type": "boolean" },
                "pqc_verified": { "type": "boolean" },
                "entries": { "type": "array", "items": ref_schema("AuditEntry") },
                "total": { "type": "integer", "minimum": 0 },
                "limit": { "type": "integer", "minimum": 1 },
                "offset": { "type": "integer", "minimum": 0 },
                "has_more": { "type": "boolean" }
            }
        }),
    );
    add(
        "RealtimeEventKind",
        json!({
            "type": "string",
            "enum": [
                "connection_created",
                "connection_updated",
                "connection_deleted",
                "sink_created",
                "sink_updated",
                "sink_deleted",
                "snapshot_discovered",
                "discovery_job_updated",
                "probe_job_updated",
                "schema_drift_detected",
                "schema_drift_breaking",
                "schema_drift_non_breaking",
                "catalog_doc_updated",
                "classification_reviewed",
                "classification_rule_pack_created",
                "classification_rule_pack_updated",
                "classification_rule_pack_deleted",
                "transform_preset_created",
                "transform_preset_updated",
                "transform_preset_deleted",
                "sample_unmasked",
                "policy_created",
                "policy_updated",
                "policy_archived",
                "policy_restored",
                "policy_version_created",
                "policy_version_submitted",
                "policy_version_approved",
                "policy_version_rejected",
                "pipeline_created",
                "pipeline_updated",
                "pipeline_deleted",
                "pipeline_failure_warning",
                "pipeline_auto_disabled",
                "run_started",
                "run_updated",
                "run_committed",
                "run_failed",
                "run_aborted",
                "user_created",
                "user_updated",
                "user_deleted",
                "user_password_reset",
                "user_sessions_revoked",
                "role_created",
                "role_updated",
                "role_deleted",
                "group_created",
                "group_updated",
                "group_deleted",
                "workspace_created",
                "workspace_updated",
                "workspace_membership_updated",
                "key_created",
                "key_updated",
                "key_deleted",
                "key_rotated",
                "pqc_keys_rotated",
                "notification_channel_created",
                "notification_channel_updated",
                "notification_channel_deleted",
                "notification_delivery_recorded",
                "worker_fleet_updated"
            ]
        }),
    );
    add(
        "EventSeverity",
        json!({
            "type": "string",
            "enum": ["info", "success", "warning"]
        }),
    );
    add(
        "RealtimeEventRouteContext",
        json!({
            "type": "object",
            "properties": {
                "connection_id": { "type": ["string", "null"], "format": "uuid" },
                "snapshot_id": { "type": ["string", "null"], "format": "uuid" },
                "table": { "type": ["string", "null"] },
                "column": { "type": ["string", "null"] },
                "pipeline_id": { "type": ["string", "null"], "format": "uuid" },
                "environment": { "oneOf": [ref_schema("PolicyEnvironment"), { "type": "null" }] }
            }
        }),
    );
    add(
        "SmtpTlsMode",
        json!({
            "type": "string",
            "enum": ["starttls", "tls"]
        }),
    );
    add(
        "WorkspaceSmtpSettings",
        json!({
            "type": "object",
            "required": ["configured"],
            "properties": {
                "configured": { "type": "boolean" },
                "host": { "type": ["string", "null"] },
                "port": { "type": ["integer", "null"], "minimum": 1, "maximum": 65535 },
                "tls_mode": { "oneOf": [ref_schema("SmtpTlsMode"), { "type": "null" }] },
                "from_address": { "type": ["string", "null"], "format": "email" },
                "username": { "type": ["string", "null"] },
                "secret_id": { "type": ["string", "null"], "format": "uuid" },
                "updated_at": { "type": ["string", "null"], "format": "date-time" }
            }
        }),
    );
    add(
        "UpdateWorkspaceSmtpSettingsRequest",
        json!({
            "type": "object",
            "required": ["host", "port", "tls_mode", "from_address"],
            "properties": {
                "host": { "type": "string" },
                "port": { "type": "integer", "minimum": 1, "maximum": 65535 },
                "tls_mode": ref_schema("SmtpTlsMode"),
                "from_address": { "type": "string", "format": "email" },
                "username": { "type": ["string", "null"] },
                "secret_id": { "type": ["string", "null"], "format": "uuid" }
            }
        }),
    );
    add(
        "SmtpTestMode",
        json!({
            "type": "string",
            "enum": ["connection_check", "test_email"]
        }),
    );
    add(
        "TestWorkspaceSmtpSettingsRequest",
        json!({
            "type": "object",
            "required": ["host", "port", "tls_mode", "from_address"],
            "properties": {
                "host": { "type": "string" },
                "port": { "type": "integer", "minimum": 1, "maximum": 65535 },
                "tls_mode": ref_schema("SmtpTlsMode"),
                "from_address": { "type": "string", "format": "email" },
                "username": { "type": ["string", "null"] },
                "secret_id": { "type": ["string", "null"], "format": "uuid" },
                "test_recipient": { "type": ["string", "null"], "format": "email" }
            }
        }),
    );
    add(
        "TestWorkspaceSmtpSettingsResponse",
        json!({
            "type": "object",
            "required": [
                "status",
                "mode",
                "tls_mode",
                "authenticated",
                "latency_ms",
                "detail",
                "tested_at"
            ],
            "properties": {
                "status": ref_schema("NotificationDeliveryStatus"),
                "mode": ref_schema("SmtpTestMode"),
                "tls_mode": ref_schema("SmtpTlsMode"),
                "authenticated": { "type": "boolean" },
                "latency_ms": { "type": "integer", "minimum": 0 },
                "smtp_status": { "type": ["integer", "null"], "minimum": 100, "maximum": 599 },
                "detail": { "type": "string" },
                "response_snippet": { "type": ["string", "null"] },
                "tested_at": { "type": "string", "format": "date-time" }
            }
        }),
    );
    add(
        "WebhookCustomHeader",
        json!({
            "type": "object",
            "additionalProperties": false,
            "required": ["name"],
            "properties": {
                "name": { "type": "string", "minLength": 1, "maxLength": 128 },
                "value": { "type": ["string", "null"], "maxLength": 2048 },
                "secret_id": { "type": ["string", "null"], "format": "uuid" },
                "value_prefix": { "type": ["string", "null"], "maxLength": 64 }
            }
        }),
    );
    add(
        "WebhookPayloadProperty",
        json!({
            "type": "object",
            "additionalProperties": false,
            "required": ["key", "value_template"],
            "properties": {
                "key": { "type": "string", "minLength": 1, "maxLength": 128 },
                "value_template": { "type": "string", "maxLength": 2048 }
            }
        }),
    );
    add(
        "TestNotificationChannelDraftRequest",
        json!({
            "type": "object",
            "required": ["kind"],
            "properties": {
                "name": { "type": "string", "default": "" },
                "kind": ref_schema("NotificationChannelKind"),
                "url": { "type": "string", "format": "uri", "default": "" },
                "recipients": { "type": "array", "items": { "type": "string", "format": "email" }, "maxItems": 20, "default": [] },
                "events": { "type": "array", "items": ref_schema("RealtimeEventKind"), "default": [] },
                "secret_id": { "type": ["string", "null"], "format": "uuid" },
                "channel_id": { "type": ["string", "null"], "format": "uuid" },
                "custom_headers": { "type": "array", "items": ref_schema("WebhookCustomHeader"), "maxItems": 16 },
                "payload_properties": { "type": "array", "items": ref_schema("WebhookPayloadProperty"), "maxItems": 32 }
            }
        }),
    );
    add(
        "TestNotificationChannelDraftResponse",
        json!({
            "type": "object",
            "required": [
                "status",
                "channel_kind",
                "event_kind",
                "latency_ms",
                "tested_at"
            ],
            "properties": {
                "status": ref_schema("NotificationDeliveryStatus"),
                "channel_kind": ref_schema("NotificationChannelKind"),
                "event_kind": ref_schema("RealtimeEventKind"),
                "http_status": { "type": ["integer", "null"], "minimum": 100, "maximum": 599 },
                "latency_ms": { "type": "integer", "minimum": 0 },
                "error_detail": { "type": ["string", "null"] },
                "request_payload_preview": { "type": ["string", "null"] },
                "response_body_snippet": { "type": ["string", "null"] },
                "tested_at": { "type": "string", "format": "date-time" }
            }
        }),
    );
    add(
        "NotificationChannelKind",
        json!({
            "type": "string",
            "enum": ["generic_webhook", "slack_webhook", "email"]
        }),
    );
    add(
        "NotificationChannel",
        json!({
            "type": "object",
            "required": ["id", "name", "kind", "url", "recipients", "events", "pipeline_ids", "environments", "enabled", "created_at", "updated_at"],
            "properties": {
                "id": { "type": "string", "format": "uuid" },
                "name": { "type": "string" },
                "kind": ref_schema("NotificationChannelKind"),
                "url": { "type": "string", "format": "uri" },
                "recipients": { "type": "array", "items": { "type": "string", "format": "email" }, "maxItems": 20 },
                "events": { "type": "array", "items": ref_schema("RealtimeEventKind") },
                "pipeline_ids": { "type": "array", "items": { "type": "string", "format": "uuid" } },
                "environments": { "type": "array", "items": ref_schema("PolicyEnvironment") },
                "enabled": { "type": "boolean" },
                "auto_paused_reason": { "type": ["string", "null"] },
                "secret_id": { "type": ["string", "null"], "format": "uuid" },
                "custom_headers": { "type": "array", "items": ref_schema("WebhookCustomHeader"), "maxItems": 16 },
                "payload_properties": { "type": "array", "items": ref_schema("WebhookPayloadProperty"), "maxItems": 32 },
                "created_at": { "type": "string", "format": "date-time" },
                "updated_at": { "type": "string", "format": "date-time" }
            }
        }),
    );
    add(
        "CreateNotificationChannelRequest",
        json!({
            "type": "object",
            "required": ["name", "kind", "events"],
            "properties": {
                "name": { "type": "string" },
                "kind": ref_schema("NotificationChannelKind"),
                "url": { "type": "string", "format": "uri", "default": "" },
                "recipients": { "type": "array", "items": { "type": "string", "format": "email" }, "maxItems": 20, "default": [] },
                "events": { "type": "array", "items": ref_schema("RealtimeEventKind"), "minItems": 1 },
                "pipeline_ids": { "type": "array", "items": { "type": "string", "format": "uuid" }, "default": [] },
                "environments": { "type": "array", "items": ref_schema("PolicyEnvironment"), "default": [] },
                "enabled": { "type": "boolean", "default": true },
                "secret_id": { "type": ["string", "null"], "format": "uuid" },
                "custom_headers": { "type": "array", "items": ref_schema("WebhookCustomHeader"), "maxItems": 16 },
                "payload_properties": { "type": "array", "items": ref_schema("WebhookPayloadProperty"), "maxItems": 32 }
            }
        }),
    );
    add(
        "UpdateNotificationChannelRequest",
        json!({
            "type": "object",
            "properties": {
                "name": { "type": ["string", "null"] },
                "kind": { "oneOf": [ref_schema("NotificationChannelKind"), { "type": "null" }] },
                "url": { "type": ["string", "null"], "format": "uri" },
                "recipients": { "type": ["array", "null"], "items": { "type": "string", "format": "email" }, "maxItems": 20 },
                "events": { "type": ["array", "null"], "items": ref_schema("RealtimeEventKind") },
                "pipeline_ids": { "type": ["array", "null"], "items": { "type": "string", "format": "uuid" } },
                "environments": { "type": ["array", "null"], "items": ref_schema("PolicyEnvironment") },
                "enabled": { "type": ["boolean", "null"] },
                "secret_id": { "type": ["string", "null"], "format": "uuid" },
                "custom_headers": { "type": ["array", "null"], "items": ref_schema("WebhookCustomHeader"), "maxItems": 16 },
                "payload_properties": { "type": ["array", "null"], "items": ref_schema("WebhookPayloadProperty"), "maxItems": 32 }
            }
        }),
    );
    add(
        "DeleteNotificationChannelResponse",
        json!({
            "type": "object",
            "required": ["id", "deleted"],
            "properties": {
                "id": { "type": "string", "format": "uuid" },
                "deleted": { "type": "boolean" }
            }
        }),
    );
    add(
        "NotificationDeliveryStatus",
        json!({
            "type": "string",
            "enum": ["delivered", "failed", "blocked"]
        }),
    );
    add(
        "NotificationDelivery",
        json!({
            "type": "object",
            "required": [
                "id",
                "workspace_id",
                "channel_id",
                "channel_name",
                "channel_kind",
                "event_id",
                "event_kind",
                "is_test",
                "status",
                "attempts",
                "attempted_at"
            ],
            "properties": {
                "id": { "type": "string", "format": "uuid" },
                "workspace_id": { "type": "string", "format": "uuid" },
                "channel_id": { "type": "string", "format": "uuid" },
                "channel_name": { "type": "string" },
                "channel_kind": ref_schema("NotificationChannelKind"),
                "event_id": { "type": "string", "format": "uuid" },
                "event_kind": ref_schema("RealtimeEventKind"),
                "is_test": { "type": "boolean" },
                "status": ref_schema("NotificationDeliveryStatus"),
                "http_status": { "type": ["integer", "null"], "minimum": 100, "maximum": 599 },
                "attempts": { "type": "integer", "minimum": 1 },
                "error_detail": { "type": ["string", "null"] },
                "request_payload_preview": { "type": ["string", "null"] },
                "response_body_snippet": { "type": ["string", "null"] },
                "replayed_from_delivery_id": { "type": ["string", "null"], "format": "uuid" },
                "attempted_at": { "type": "string", "format": "date-time" }
            }
        }),
    );
    add(
        "RealtimeEvent",
        json!({
            "type": "object",
            "required": [
                "id",
                "seq",
                "occurred_at",
                "kind",
                "screen",
                "actor_id",
                "actor_username",
                "actor_role",
                "resource_kind",
                "resource_id",
                "summary",
                "severity"
            ],
            "properties": {
                "id": { "type": "string", "format": "uuid" },
                "seq": { "type": "integer", "minimum": 1 },
                "occurred_at": { "type": "string", "format": "date-time" },
                "kind": ref_schema("RealtimeEventKind"),
                "screen": { "type": "string" },
                "actor_id": { "type": ["string", "null"], "format": "uuid" },
                "actor_username": { "type": "string" },
                "actor_role": { "type": "string" },
                "resource_kind": { "type": "string" },
                "resource_id": { "type": "string" },
                "parent_id": { "type": ["string", "null"] },
                "route_context": { "anyOf": [ref_schema("RealtimeEventRouteContext"), { "type": "null" }] },
                "summary": { "type": "string" },
                "affected_user_ids": {
                    "type": ["array", "null"],
                    "items": { "type": "string", "format": "uuid" }
                },
                "severity": ref_schema("EventSeverity")
            }
        }),
    );

    add(
        "DiscoveryJobStatus",
        json!({
            "type": "string",
            "enum": ["pending", "leased", "completed", "failed", "cancelled"]
        }),
    );
    add(
        "DiscoveryJobTrigger",
        json!({
            "type": "string",
            "enum": ["manual", "scheduler"]
        }),
    );
    add(
        "DiscoveryJob",
        json!({
            "type": "object",
            "required": [
                "id",
                "connection_id",
                "status",
                "trigger_source",
                "tables_discovered",
                "suggestions_registered",
                "created_at"
            ],
            "properties": {
                "id": { "type": "string", "format": "uuid" },
                "connection_id": { "type": "string", "format": "uuid" },
                "status": ref_schema("DiscoveryJobStatus"),
                "trigger_source": ref_schema("DiscoveryJobTrigger"),
                "requested_by": { "type": ["string", "null"], "format": "uuid" },
                "lease_owner": { "type": ["string", "null"] },
                "lease_expires_at": { "type": ["string", "null"], "format": "date-time" },
                "snapshot_id": { "type": ["string", "null"], "format": "uuid" },
                "tables_discovered": { "type": "integer", "minimum": 0 },
                "suggestions_registered": { "type": "integer", "minimum": 0 },
                "error_detail": { "type": ["string", "null"] },
                "created_at": { "type": "string", "format": "date-time" },
                "started_at": { "type": ["string", "null"], "format": "date-time" },
                "finished_at": { "type": ["string", "null"], "format": "date-time" },
                "worker_zone": { "type": ["string", "null"], "maxLength": 63 }
            }
        }),
    );
    add(
        "LeaseDiscoveryJobRequest",
        json!({
            "type": "object",
            "required": ["worker_id"],
            "properties": {
                "worker_id": { "type": "string" },
                "lease_ttl_secs": { "type": ["integer", "null"], "minimum": 5, "maximum": 3600 },
                "zone": { "type": ["string", "null"], "maxLength": 63 }
            }
        }),
    );
    add(
        "HeartbeatDiscoveryJobRequest",
        json!({
            "type": "object",
            "required": ["worker_id"],
            "properties": {
                "worker_id": { "type": "string" },
                "lease_ttl_secs": { "type": ["integer", "null"], "minimum": 5, "maximum": 3600 }
            }
        }),
    );
    add(
        "LeasedDiscoveryJob",
        json!({
            "type": "object",
            "required": ["job", "connection", "custom_rule_packs"],
            "properties": {
                "job": ref_schema("DiscoveryJob"),
                "connection": ref_schema("Connection"),
                "custom_rule_packs": { "type": "array", "items": ref_schema("RulePack") }
            }
        }),
    );
    add(
        "LeaseDiscoveryJobResponse",
        json!({
            "type": "object",
            "required": ["lease"],
            "properties": {
                "lease": {
                    "oneOf": [
                        ref_schema("LeasedDiscoveryJob"),
                        { "type": "null" }
                    ]
                }
            }
        }),
    );
    add(
        "ReportedClassificationSuggestion",
        json!({
            "type": "object",
            "required": ["table_ref", "column_name", "suggested_label", "detector", "score"],
            "properties": {
                "table_ref": { "type": "string" },
                "column_name": { "type": "string" },
                "suggested_label": ref_schema("ClassificationLabel"),
                "detector": { "type": "string" },
                "score": { "type": "number", "minimum": 0.0, "maximum": 1.0 },
                "match_rate": { "type": ["number", "null"], "minimum": 0.0, "maximum": 1.0 },
                "masked_samples": { "type": "array", "items": { "type": "string" } }
            }
        }),
    );
    add(
        "ReportedTableSampleRows",
        json!({
            "type": "object",
            "required": ["table_ref", "columns"],
            "properties": {
                "table_ref": { "type": "string" },
                "columns": { "type": "array", "items": { "type": "string" } },
                "masked_rows": {
                    "type": "array",
                    "items": {
                        "type": "array",
                        "items": { "type": ["string", "null"] }
                    }
                }
            }
        }),
    );
    add(
        "CompleteDiscoveryJobRequest",
        json!({
            "type": "object",
            "required": ["worker_id", "snapshot_key", "tables"],
            "properties": {
                "worker_id": { "type": "string" },
                "snapshot_key": { "type": "string" },
                "database_name": { "type": ["string", "null"] },
                "backup_lsn": { "type": ["string", "null"] },
                "tables": { "type": "array", "items": ref_schema("CatalogTableDto") },
                "suggestions": { "type": "array", "items": ref_schema("ReportedClassificationSuggestion") },
                "table_samples": { "type": "array", "items": ref_schema("ReportedTableSampleRows") },
                "json_schemas": { "type": "array", "items": ref_schema("JsonColumnSchemaDto") }
            }
        }),
    );
    add(
        "CompleteDiscoveryJobResponse",
        json!({
            "type": "object",
            "required": ["job", "snapshot", "schema_changes_detected", "breaking_changes_detected"],
            "properties": {
                "job": ref_schema("DiscoveryJob"),
                "snapshot": ref_schema("SourceSnapshot"),
                "schema_changes_detected": { "type": "integer", "minimum": 0 },
                "breaking_changes_detected": { "type": "integer", "minimum": 0 }
            }
        }),
    );
    add(
        "FailDiscoveryJobRequest",
        json!({
            "type": "object",
            "required": ["worker_id", "error_detail"],
            "properties": {
                "worker_id": { "type": "string" },
                "error_detail": { "type": "string" }
            }
        }),
    );

    Value::Object(schemas)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn openapi_spec_is_valid_3_1_and_all_refs_resolve() {
        let spec = build_openapi_spec();
        assert_eq!(spec["openapi"], "3.1.0");
        let schemas = spec["components"]["schemas"]
            .as_object()
            .expect("schemas object");
        let paths = spec["paths"].as_object().expect("paths object");
        assert!(paths.contains_key("/healthz"));
        assert!(paths.contains_key("/api/openapi.json"));
        assert!(paths.contains_key("/api/docs"));
        assert!(paths.contains_key("/api/events/ws"));
        assert!(paths.contains_key("/api/crypto/pqc-keys"));
        assert!(paths.contains_key("/api/crypto/pqc-challenge"));
        assert!(paths.contains_key("/api/crypto/pqc-keys/rotate"));
        assert!(paths.contains_key("/api/permissions"));
        assert!(paths.contains_key("/api/users"));
        assert!(paths.contains_key("/api/users/{id}"));
        assert!(paths.contains_key("/api/users/{id}/reset-password"));
        assert!(paths.contains_key("/api/users/{id}/revoke-sessions"));
        assert!(paths.contains_key("/api/scim/tokens"));
        assert!(paths.contains_key("/api/scim/tokens/{id}"));
        assert!(paths.contains_key("/api/scim/groups"));
        assert!(paths.contains_key("/api/scim/groups/{id}/mapping"));
        assert!(paths.contains_key("/api/scim/activity"));
        assert!(paths.contains_key("/api/roles"));
        assert!(paths.contains_key("/api/roles/{id}"));
        assert!(paths.contains_key("/api/connections/{id}"));
        assert!(paths["/api/connections/{id}"]["get"].is_object());
        assert!(paths.contains_key("/api/sinks/{id}"));
        assert!(paths["/api/sinks/{id}"]["get"].is_object());
        assert!(paths.contains_key("/api/policies/{id}"));
        assert!(paths["/api/policies/{id}"]["get"].is_object());
        assert!(paths.contains_key("/api/pipelines/{id}"));
        assert!(paths["/api/pipelines/{id}"]["get"].is_object());
        assert!(paths["/api/pipelines/{id}"]["patch"].is_object());
        assert!(paths["/api/pipelines/{id}"]["delete"].is_object());
        assert!(paths.contains_key("/api/keys/{id}"));
        assert!(paths["/api/keys/{id}"]["get"].is_object());
        assert!(paths.contains_key("/api/notifications/channels/{id}"));
        assert!(paths["/api/notifications/channels/{id}"]["get"].is_object());
        assert!(paths.contains_key("/api/policies/{id}/versions/{v}/approve"));
        assert!(paths.contains_key("/api/samples/{id}/unmask"));
        assert!(paths.contains_key("/api/connections/credential-keys"));
        assert!(paths.contains_key("/api/governance/readiness"));
        assert_eq!(
            schemas["Connection"]["properties"]["latest_snapshot_id"],
            json!({ "type": ["string", "null"], "format": "uuid" })
        );
        assert!(paths.contains_key("/api/connections/{id}/discover"));
        assert!(paths.contains_key("/api/connections/{id}/discovery-jobs"));
        assert!(paths.contains_key("/api/connections/{id}/discovery-jobs/{job_id}/cancel"));
        assert!(paths.contains_key("/api/worker/discovery/lease"));
        assert!(paths.contains_key("/api/worker/discovery/{job_id}/heartbeat"));
        assert!(paths.contains_key("/api/worker/discovery/{job_id}/complete"));
        assert!(paths.contains_key("/api/worker/discovery/{job_id}/fail"));
        assert!(
            paths["/api/connections/{id}/discover"]["post"]["responses"]["429"].is_object(),
            "/api/connections/{{id}}/discover must document 429 Too Many Requests"
        );
        assert!(paths.contains_key("/api/worker/lease"));
        assert!(paths.contains_key("/api/audit"));
        assert!(paths.contains_key("/api/audit/export"));
        assert!(paths.contains_key("/api/audit/verify"));
        assert!(
            paths["/api/audit"]["get"]["responses"]["422"].is_object(),
            "/api/audit must document 422 Unprocessable Entity"
        );
        assert!(
            paths["/api/audit"]["get"]["responses"]["429"].is_object(),
            "/api/audit must document 429 Too Many Requests"
        );
        assert!(
            paths["/api/audit/export"]["get"]["responses"]["422"].is_object(),
            "/api/audit/export must document 422 Unprocessable Entity"
        );
        assert!(
            paths["/api/audit/export"]["get"]["responses"]["429"].is_object(),
            "/api/audit/export must document 429 Too Many Requests"
        );
        assert!(
            paths["/api/audit/verify"]["get"]["responses"]["429"].is_object(),
            "/api/audit/verify must document 429 Too Many Requests"
        );

        let login_responses = &paths["/api/auth/login"]["post"]["responses"];
        let login_408 = &login_responses["408"];
        assert!(login_408.is_object(), "login must document 408 response");
        assert!(
            login_408.get("content").is_none(),
            "login 408 must not declare an ErrorEnvelope JSON body"
        );
        assert!(
            login_408["description"]
                .as_str()
                .is_some_and(|d| d.contains("10 s")),
            "login 408 must note the 10 s timeout"
        );
        let login_413 = &login_responses["413"];
        assert!(login_413.is_object(), "login must document 413 response");
        assert!(
            login_413.get("content").is_none(),
            "login 413 must not declare an ErrorEnvelope JSON body"
        );
        assert!(
            login_413["description"]
                .as_str()
                .is_some_and(|d| d.contains("16 KiB")),
            "login 413 must note the 16 KiB body limit"
        );
        let login_429 = &login_responses["429"];
        assert!(login_429.is_object(), "login must document 429 response");
        assert!(
            login_429["headers"]["Retry-After"].is_object(),
            "login 429 must document Retry-After header"
        );

        let challenge_responses = &paths["/api/crypto/pqc-challenge"]["post"]["responses"];
        let challenge_408 = &challenge_responses["408"];
        assert!(
            challenge_408.is_object() && challenge_408.get("content").is_none(),
            "pqc-challenge must document empty-body 408 response"
        );
        assert!(
            challenge_408["description"]
                .as_str()
                .is_some_and(|d| d.contains("10 s")),
            "pqc-challenge 408 must note the 10 s timeout"
        );
        let challenge_413 = &challenge_responses["413"];
        assert!(
            challenge_413.is_object() && challenge_413.get("content").is_none(),
            "pqc-challenge must document empty-body 413 response"
        );
        assert!(
            challenge_413["description"]
                .as_str()
                .is_some_and(|d| d.contains("1 KiB")),
            "pqc-challenge 413 must note the 1 KiB body limit"
        );
        let challenge_429 = &challenge_responses["429"];
        assert!(
            challenge_429.is_object()
                && challenge_429["headers"]["Retry-After"].is_object()
                && challenge_429["content"]["application/json"]["schema"]["$ref"]
                    == "#/components/schemas/ErrorEnvelope",
            "pqc-challenge must document 429 with Retry-After and ErrorEnvelope"
        );

        let ws_responses = &paths["/api/events/ws"]["get"]["responses"];
        assert!(
            ws_responses.get("401").is_none(),
            "GET /api/events/ws must not document HTTP 401"
        );
        assert!(
            ws_responses["101"]["description"]
                .as_str()
                .is_some_and(|d| d.contains("4401")),
            "GET /api/events/ws 101 description must document close code 4401"
        );
        assert!(
            ws_responses["403"]["content"]["application/json"]["schema"]["$ref"]
                == "#/components/schemas/ErrorEnvelope",
            "GET /api/events/ws must document HTTP 403 with ErrorEnvelope"
        );
        assert!(
            ws_responses["503"]["content"]["application/json"]["schema"]["$ref"]
                == "#/components/schemas/ErrorEnvelope",
            "GET /api/events/ws must document HTTP 503 with ErrorEnvelope"
        );

        let duckdb_408 = &paths["/api/lake/{sink}/duckdb.sql"]["get"]["responses"]["408"];
        assert!(
            duckdb_408.is_object() && duckdb_408.get("content").is_none(),
            "GET /api/lake/{{sink}}/duckdb.sql must document empty-body 408 timeout"
        );
        let healthz_408 = &paths["/healthz"]["get"]["responses"]["408"];
        assert!(
            healthz_408.is_object() && healthz_408.get("content").is_none(),
            "standard HTTP routes must document empty-body 408 timeout"
        );

        let bearer_auth = &spec["components"]["securitySchemes"]["bearerAuth"];
        assert_eq!(bearer_auth["bearerFormat"], "ML-DSA-65");
        assert!(
            bearer_auth["description"]
                .as_str()
                .is_some_and(|d| d.contains("unbak_pqt_")),
            "bearerAuth description must reference the unbak_pqt_ prefix"
        );

        let classifications_required: Vec<&str> = schemas["ClassificationListResponse"]["required"]
            .as_array()
            .expect("ClassificationListResponse.required array")
            .iter()
            .filter_map(Value::as_str)
            .collect();
        for field in [
            "items",
            "total",
            "snapshot_total",
            "has_reviewed",
            "tables",
            "limit",
            "offset",
            "has_more",
        ] {
            assert!(
                classifications_required.contains(&field),
                "ClassificationListResponse.required missing {field}"
            );
        }

        let runs_required: Vec<&str> = schemas["RunListResponse"]["required"]
            .as_array()
            .expect("RunListResponse.required array")
            .iter()
            .filter_map(Value::as_str)
            .collect();
        for field in ["runs", "total", "limit", "offset", "has_more"] {
            assert!(
                runs_required.contains(&field),
                "RunListResponse.required missing {field}"
            );
        }

        let audit_required: Vec<&str> = schemas["AuditListResponse"]["required"]
            .as_array()
            .expect("AuditListResponse.required array")
            .iter()
            .filter_map(Value::as_str)
            .collect();
        for field in [
            "chain_valid",
            "pqc_verified",
            "entries",
            "total",
            "limit",
            "offset",
            "has_more",
        ] {
            assert!(
                audit_required.contains(&field),
                "AuditListResponse.required missing {field}"
            );
        }

        let legacy_roles = ["Operator", "Admin", "DataSteward", "Approver", "Viewer"];
        for (path, methods) in paths {
            for (method, operation) in methods.as_object().expect("path item object") {
                if let Some(summary) = operation["summary"].as_str() {
                    for role in legacy_roles {
                        assert!(
                            !summary.contains(role),
                            "{method} {path} summary still references legacy role {role}: {summary}"
                        );
                    }
                }
            }
        }
        assert!(
            paths["/api/snapshots/{id}/classifications"]["get"]["summary"]
                .as_str()
                .is_some_and(|s| s.contains("samples:view_masked")),
            "listClassifications summary must reference samples:view_masked"
        );
        let preview_op = &paths["/api/policies/{id}/preview"]["post"];
        assert!(
            preview_op["summary"]
                .as_str()
                .is_some_and(|s| s.contains("samples:view_masked")
                    && s.contains("policies:author")
                    && s.contains("samples:unmask")),
            "previewPolicyColumns summary must reference canonical permissions"
        );
        let preview_413 = &preview_op["responses"]["413"];
        assert!(
            preview_413.is_object() && preview_413.get("content").is_none(),
            "POST /api/policies/{{id}}/preview must document empty-body 413 Payload Too Large"
        );

        // Recursively verify every $ref resolves to a defined component schema.
        fn check_refs(val: &Value, schemas: &serde_json::Map<String, Value>) {
            match val {
                Value::Object(map) => {
                    if let Some(Value::String(r)) = map.get("$ref") {
                        let name = r
                            .strip_prefix("#/components/schemas/")
                            .expect("schema ref prefix");
                        assert!(schemas.contains_key(name), "unresolved $ref: {r}");
                    }
                    for v in map.values() {
                        check_refs(v, schemas);
                    }
                }
                Value::Array(arr) => {
                    for v in arr {
                        check_refs(v, schemas);
                    }
                }
                _ => {}
            }
        }
        check_refs(&spec, schemas);
    }

    #[test]
    fn openapi_json_bytes_matches_spec_and_reuses_buffer() {
        let expected = serde_json::to_vec(&build_openapi_spec()).expect("serialize openapi spec");
        let first = openapi_json_bytes().expect("first cached openapi_json_bytes");
        let second = openapi_json_bytes().expect("second cached openapi_json_bytes");

        assert_eq!(first.as_ref(), expected.as_slice());
        assert_eq!(second.as_ref(), expected.as_slice());
        assert_eq!(
            first.as_ptr(),
            second.as_ptr(),
            "openapi_json_bytes must reuse the same cached Bytes allocation across calls"
        );
    }

    fn sample_value_for_schema(
        prop_schema: &Value,
        schemas: &serde_json::Map<String, Value>,
    ) -> Value {
        if let Some(ref_path) = prop_schema.get("$ref").and_then(Value::as_str) {
            let name = ref_path
                .strip_prefix("#/components/schemas/")
                .expect("schema ref prefix");
            let target = schemas
                .get(name)
                .unwrap_or_else(|| panic!("missing referenced schema {name}"));
            return sample_value_for_schema(target, schemas);
        }
        if let Some(any_of) = prop_schema.get("anyOf").and_then(Value::as_array) {
            for branch in any_of {
                if branch.get("type").and_then(Value::as_str) != Some("null") {
                    return sample_value_for_schema(branch, schemas);
                }
            }
            return Value::Null;
        }
        if let Some(enum_vals) = prop_schema.get("enum").and_then(Value::as_array) {
            return enum_vals.first().cloned().unwrap_or(Value::Null);
        }
        let ty = match prop_schema.get("type") {
            Some(Value::String(s)) => s.as_str(),
            Some(Value::Array(arr)) => arr
                .iter()
                .filter_map(Value::as_str)
                .find(|t| *t != "null")
                .unwrap_or("null"),
            _ => "object",
        };
        match ty {
            "string" => match prop_schema.get("format").and_then(Value::as_str) {
                Some("uuid") => json!("00000000-0000-0000-0000-000000000001"),
                _ => json!("sample"),
            },
            "integer" => prop_schema
                .get("minimum")
                .cloned()
                .unwrap_or_else(|| json!(1)),
            "number" => prop_schema
                .get("minimum")
                .cloned()
                .unwrap_or_else(|| json!(1.5)),
            "boolean" => json!(true),
            "array" => json!([]),
            "object" => {
                let mut obj = serde_json::Map::new();
                if let Some(props) = prop_schema.get("properties").and_then(Value::as_object) {
                    for (k, v) in props {
                        obj.insert(k.clone(), sample_value_for_schema(v, schemas));
                    }
                }
                Value::Object(obj)
            }
            _ => Value::Null,
        }
    }

    fn build_full_schema_payload(
        schema_name: &str,
        schemas: &serde_json::Map<String, Value>,
    ) -> serde_json::Map<String, Value> {
        let props = schemas[schema_name]["properties"]
            .as_object()
            .unwrap_or_else(|| panic!("{schema_name} properties object"));
        assert!(!props.is_empty(), "{schema_name} must declare properties");
        props
            .iter()
            .map(|(k, v)| (k.clone(), sample_value_for_schema(v, schemas)))
            .collect()
    }

    #[test]
    fn clone_pipeline_request_matches_openapi_properties_and_rejects_unknown_fields() {
        let spec = build_openapi_spec();
        let schemas = spec["components"]["schemas"]
            .as_object()
            .expect("components.schemas");
        assert_eq!(
            schemas["ClonePipelineRequest"]["additionalProperties"],
            json!(false),
            "ClonePipelineRequest OpenAPI schema must set additionalProperties: false to match #[serde(deny_unknown_fields)]"
        );

        let mut payload = build_full_schema_payload("ClonePipelineRequest", schemas);
        assert!(
            payload.contains_key("dead_letter_policy"),
            "ClonePipelineRequest OpenAPI schema must declare dead_letter_policy"
        );
        let parsed: crate::models::ClonePipelineRequest =
            serde_json::from_value(Value::Object(payload.clone()))
                .expect("every OpenAPI property on ClonePipelineRequest must deserialize");
        assert!(
            matches!(parsed.dead_letter_policy, Some(Some(_))),
            "populated dead_letter_policy must deserialize as Some(Some(_))"
        );

        payload.insert("dead_letter_policy".to_owned(), Value::Null);
        let cleared: crate::models::ClonePipelineRequest =
            serde_json::from_value(Value::Object(payload.clone()))
                .expect("null dead_letter_policy must deserialize");
        assert_eq!(cleared.dead_letter_policy, Some(None));

        payload.remove("dead_letter_policy");
        let omitted: crate::models::ClonePipelineRequest =
            serde_json::from_value(Value::Object(payload.clone()))
                .expect("omitted dead_letter_policy must deserialize");
        assert_eq!(omitted.dead_letter_policy, None);

        payload.insert("__unknown_contract_guard__".to_owned(), json!(true));
        let err =
            serde_json::from_value::<crate::models::ClonePipelineRequest>(Value::Object(payload))
                .expect_err("ClonePipelineRequest must reject unknown JSON fields");
        assert!(
            err.to_string().contains("unknown field"),
            "expected unknown field error, got: {err}"
        );
    }

    #[test]
    fn pipeline_export_config_matches_openapi_properties_and_supports_legacy_v1() {
        let spec = build_openapi_spec();
        let schemas = spec["components"]["schemas"]
            .as_object()
            .expect("components.schemas");

        let mut payload = build_full_schema_payload("PipelineExportConfig", schemas);
        assert!(
            payload.contains_key("dead_letter_policy"),
            "PipelineExportConfig OpenAPI schema must declare dead_letter_policy"
        );
        let parsed: crate::models::PipelineExportConfig =
            serde_json::from_value(Value::Object(payload.clone()))
                .expect("every OpenAPI property on PipelineExportConfig must deserialize");
        assert!(
            matches!(parsed.dead_letter_policy, Some(Some(_))),
            "populated dead_letter_policy must deserialize as Some(Some(_))"
        );

        payload.insert("dead_letter_policy".to_owned(), Value::Null);
        let cleared: crate::models::PipelineExportConfig =
            serde_json::from_value(Value::Object(payload.clone()))
                .expect("null dead_letter_policy must deserialize");
        assert_eq!(cleared.dead_letter_policy, Some(None));

        payload.remove("dead_letter_policy");
        let legacy: crate::models::PipelineExportConfig =
            serde_json::from_value(Value::Object(payload))
                .expect("legacy v1 bundle omitting dead_letter_policy must deserialize");
        assert_eq!(legacy.dead_letter_policy, None);
    }
}
