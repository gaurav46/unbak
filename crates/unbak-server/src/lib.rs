//! unbak control-plane REST API, RBAC, four-eyes approval governance, hash-chained audit log,
//! partition lease queue, and OpenAPI 3.1 publisher.
//!
//! Design references:
//! - `docs/plan/02-architecture.md` (§2.4–2.8)
//! - `docs/plan/03-governance-deid.md` (§3.1–3.6)
//! - `docs/adr/0003-control-plane-axum-postgres.md`
//! - `docs/adr/0008-keys-in-metadata-db.md`
//! - `docs/adr/0010-distributed-runs.md`

#![forbid(unsafe_code)]

pub mod api;
pub mod api_docs;
pub mod audit;
pub mod auth;
pub mod cron;
pub mod error;
pub mod events;
pub mod metrics;
pub mod models;
pub mod notifications;
pub mod oidc;
pub mod openapi;
pub mod policy_inheritance;
pub mod preview;
pub mod privacy;
pub mod probes;
pub mod sample_dataset;
pub mod scheduler;
pub mod scim;
pub mod store;
pub mod store_memory;
pub mod subset_estimate;

pub use api::{
    AppState, DEFAULT_AUDIT_EXPORT_CONCURRENCY_LIMIT, DEFAULT_HTTP_REQUEST_TIMEOUT,
    DEFAULT_LOGIN_REQUEST_TIMEOUT, DEFAULT_PQC_CHALLENGE_CONCURRENCY_LIMIT,
    DEFAULT_PROBE_MAX_CONCURRENCY, LOGIN_MAX_BODY_BYTES, PQC_CHALLENGE_MAX_BODY_BYTES,
    build_router, normalize_console_origin,
};
pub use audit::{
    AuditEvent, GENESIS_PREV_HASH, build_entry, build_signed_entry, compute_entry_hash,
    verify_chain, verify_chain_from, verify_chain_segment_with_pqc_decoded,
};
pub use auth::{
    Argon2Limiter, AuthUser, AuthenticatedToken, DEFAULT_ARGON2_MAX_CONCURRENCY, PQC_TOKEN_PREFIX,
    ZeroizingSecret, argon2_max_concurrency, authenticate_bearer_token, authenticate_token_hash,
    default_login_concurrency_limit, dummy_password_hash_async, enforce_four_eyes,
    hash_bearer_token, hash_password, hash_password_async, mint_pqc_bearer_token,
    resolve_effective_permissions, secret_string, verify_password, verify_pqc_bearer_token_decoded,
};
pub use cron::{CronError, CronSchedule, MAX_CRON_EXPR_BYTES};
pub use error::{ApiJson, ApiPath, ApiQuery, ErrorBody, ErrorEnvelope, Result, ServerError};
pub use events::{
    AtomicNotificationSubscriptionMask, BroadcastEvent, DEFAULT_MAX_WS_CONNECTIONS,
    DEFAULT_MAX_WS_CONNECTIONS_PER_USER, DEFAULT_MAX_WS_PRE_AUTH_CONNECTIONS,
    DEFAULT_WS_AUTH_RECHECK_INTERVAL, EventHub, EventSeverity, NotificationSubscriptionFilter,
    NotificationSubscriptionMask, RealtimeEvent, RealtimeEventDraft, RealtimeEventKind,
    RealtimeEventRouteContext, WS_AUTH_TIMEOUT, WS_CLOSE_GOING_AWAY, WS_CLOSE_INTERNAL_ERROR,
    WS_CLOSE_TRY_AGAIN_LATER, WS_CLOSE_UNAUTHORIZED, WS_CLOSE_WORKSPACE_FORBIDDEN,
    WS_MAX_FRAME_SIZE, WS_MAX_MESSAGE_SIZE, WsClientFrame, WsServerFrame, can_receive_event,
};
pub use metrics::{
    PROMETHEUS_CONTENT_TYPE, ServerMetrics, UNMATCHED_PATH_LABEL, build_metrics_router,
};
pub use oidc::{OIDC_TX_COOKIE_NAME, OidcConfig, OidcEnvInput, OidcRuntime};
pub use openapi::{build_openapi_spec, openapi_json_pretty};
pub use probes::ProbePolicy;
pub use scheduler::{
    DEFAULT_SCHEDULER_TICK_INTERVAL, DEFAULT_WORKER_SWEEP_INTERVAL,
    publish_worker_fleet_transition, run_scheduler_tick, spawn_scheduler,
    spawn_worker_fleet_sweeper, sweep_worker_fleet,
};
pub use store::{
    ALLOWED_CREDENTIAL_SECRET_PURPOSES, ALLOWED_SMTP_SECRET_PURPOSES,
    ALLOWED_SSH_TUNNEL_SECRET_PURPOSES, ALLOWED_TLS_CLIENT_SECRET_PURPOSES,
    ALLOWED_WEBHOOK_SECRET_PURPOSES, AuditExportResult, AuditListParams, AuditSortOrder,
    ClassificationListParams, ConnectionsOverviewParams, DEFAULT_AUDIT_PAGE_LIMIT,
    DEFAULT_CLASSIFICATIONS_PAGE_LIMIT, DEFAULT_OVERVIEW_DISCOVERY_JOB_LIMIT,
    DEFAULT_OVERVIEW_SNAPSHOT_LIMIT, DEFAULT_RUNS_PAGE_LIMIT, DEFAULT_SCHEMA_CHANGES_PAGE_LIMIT,
    MAX_AUDIT_EXPORT_BYTES, MAX_AUDIT_EXPORT_LIMIT, MAX_AUDIT_PAGE_LIMIT,
    MAX_CLASSIFICATIONS_PAGE_LIMIT, MAX_DISPLAY_NAME_LEN, MAX_ERROR_DETAIL_CHARS,
    MAX_NOTIFICATION_EMAIL_RECIPIENTS, MAX_OVERVIEW_DISCOVERY_JOB_LIMIT,
    MAX_OVERVIEW_SNAPSHOT_LIMIT, MAX_RUNS_PAGE_LIMIT, MAX_SCHEMA_CHANGES_PAGE_LIMIT,
    MAX_SIGNUP_ALLOWED_DOMAINS, MetadataStore, NewUser, NotificationRoutingSnapshot,
    NotificationRoutingSubscription, ParsedAzureUri, ParsedSshTunnelConfig, RunListParams,
    SecretTargetBinding, SshTunnelMethod, TransformPresetUsageParams,
    allowed_credential_secret_purposes_for_target, connector_supports_ssh_tunnel, email_domain,
    extract_secret_target_binding, extract_tls_client_secret_id, has_full_admin_permissions,
    hash_policy_definition, is_allowed_credential_secret_purpose,
    is_allowed_credential_secret_purpose_for_target, is_allowed_smtp_secret_purpose,
    is_allowed_ssh_tunnel_secret_purpose, is_allowed_tls_client_secret_purpose,
    is_allowed_webhook_secret_purpose, is_azure_object_store_scheme, is_high_risk_signup_role,
    is_selectable_connector_secret_purpose, is_valid_azure_account_name,
    is_valid_object_store_bucket, parse_azure_uri, parse_ssh_host_key_fingerprint,
    parse_ssh_tunnel_config, reject_credential_keys_in_config, render_duckdb_views_sql,
    resolve_azure_account_name, sanitize_error_detail, target_endpoint_changed,
    validate_connection_config, validate_object_store_url, validate_password_strength,
    validate_pem_ca_certificate, validate_policy_definition, validate_role_slug,
    validate_signup_allowed_domains, validate_signup_domain, validate_sql_ident, validate_username,
};
#[cfg(any(test, feature = "test-support"))]
pub use store_memory::NewClassificationSuggestion;
pub use store_memory::{InMemoryStore, StoreInitError};
